import {
  Controller, ForbiddenException, Get, Header, Headers,
} from '@nestjs/common';
import { lighthousePeerKey, publicPeerKey } from './peer-key';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { PublicAccess } from '../../common/access/unified-access.decorators';
import { AccessConfigurationDirectory } from '../../common/access/access-configuration.directory';
import { AccessConfigurationService } from '../../common/access/access-configuration.service';
import { DEFAULT_ACTIVE_PERSONNEL_TABLE_ID } from '../bitable-sync/active-personnel-directory';
import { AttendanceCorrectionService, CorrectionMemberUnboundError } from '../attendance-correction/attendance-correction.service';
import { SystemMonthlyReportService } from '../system-monthly-report/system-monthly-report.service';
import { MeetingService } from '../meeting-management/meeting.service';
import { canUseOwnAttendanceCorrection } from '../../../shared/staff-self-service-access';
import { canPerformBusinessAction, createPagePermissionChecker } from '../../../shared/business-permissions';
import { LeaveWorkflowService } from '../leave-workflow/leave-workflow.service';
import { OvertimeWorkflowService } from '../overtime-workflow/overtime-workflow.service';
import { InventoryOutboundApprovalService } from '../inventory-outbound-approval/inventory-outbound-approval.service';
import { PurchaseInventoryService } from '../purchase-inventory/purchase-inventory.service';
import { PurchaseWorkflowStore } from '../purchase-inventory/purchase-workflow.store';
import { mapExecutionRecord } from '../purchase-inventory/purchase-workflow.gateway';
import { purchaseTasks } from './purchase-tasks';
import { reportTasks, meetingTasks, building, type Task } from './personal-tasks';

interface Selection {
  tableId: string;
  recordId: string;
  scopes: string[];
  timestamp: number;
  nonce: string;
}

const deny = (): never => { throw new ForbiddenException('全景待办身份未核验'); };

@Controller('api/lighthouse')
export class LighthouseTodosController {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly directory: AccessConfigurationDirectory,
    private readonly access: AccessConfigurationService,
    private readonly reports: SystemMonthlyReportService,
    private readonly meetings: MeetingService,
    private readonly attendance: AttendanceCorrectionService,
    private readonly leave: LeaveWorkflowService,
    private readonly overtime: OvertimeWorkflowService,
    private readonly outbound: InventoryOutboundApprovalService,
    private readonly purchases: PurchaseInventoryService,
    private readonly batches: PurchaseWorkflowStore,
  ) {}

  private readonly keys = lighthousePeerKey;

  @Get('peer-key')
  @PublicAccess()
  @Header('Cache-Control', 'no-store')
  peerKey() {
    return publicPeerKey();
  }

  private async verify(body: Selection, signature: string) {
    const now = Math.floor(Date.now() / 1000);
    if (!body || Object.keys(body).length !== 5 || body.tableId !== DEFAULT_ACTIVE_PERSONNEL_TABLE_ID ||
        typeof body.recordId !== 'string' || !/^rec[a-zA-Z0-9]{1,97}$/.test(body.recordId) ||
        !Array.isArray(body.scopes) || !body.scopes.length || body.scopes.length > 7 ||
        body.scopes.some(scope => typeof scope !== 'string' || !/^(?:[A-EH]|110)$/.test(scope)) ||
        new Set(body.scopes).size !== body.scopes.length ||
        !Number.isSafeInteger(body.timestamp) || Math.abs(now - body.timestamp) > 60 ||
        typeof body.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(body.nonce) ||
        typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) return deny();
    const text = ['v1', body.tableId, body.recordId, body.scopes.join(','), body.timestamp, body.nonce].join('\n');
    const valid = (key: Buffer) => timingSafeEqual(createHmac('sha256', key).update(text).digest(), Buffer.from(signature, 'hex'));
    if (!valid(await this.keys.get()) && !valid(await this.keys.get(true))) return deny();
    if (Math.abs(Math.floor(Date.now()/1000)-body.timestamp)>60) return deny();
    for (const [nonce, expires] of this.seen) if (expires < now) this.seen.delete(nonce);
    if (this.seen.size >= 10000 || this.seen.has(body.nonce)) return deny();
    this.seen.set(body.nonce, body.timestamp + 60);
  }

  private async account(body: Selection) {
    const snapshot = await this.directory.read(false);
    const source = snapshot.personnelAuthority;
    if (!source || !snapshot.personnelComplete || !snapshot.appId || source.source.appId !== snapshot.appId ||
        source.source.tableId !== body.tableId || snapshot.snapshotAt < Date.now() - 300000) return deny();
    const people = source.people.filter(person => person.active && person.openId);
    const matches = people.filter(person => person.recordId === body.recordId);
    const person = matches[0];
    if (matches.length !== 1 || !person?.openId || person.type !== 'employee' ||
        people.filter(row => row.openId === person.openId).length !== 1) return deny();
    const principal = this.access.feishuPrincipal(person.openId, snapshot.appId);
    if (!principal?.accountId || principal.impersonation || principal.requiresPasswordChange) return deny();
    const { paths, revision } = this.access.pagePermissions(principal.role, principal.accountId, principal.authorizationVersion);
    return { principal, openId: person.openId, appId: snapshot.appId, paths, revision, people, version: source.version };
  }

  // Machine-to-machine only. Never exchange browser cookies, session data, or names.
  @Get('personal-todos')
  @PublicAccess()
  @Header('Cache-Control', 'private, no-store')
  async read(@Headers('x-lighthouse-request') encoded: string, @Headers('x-lighthouse-signature') signature: string) {
    if (typeof encoded !== 'string' || !/^[A-Za-z0-9_-]{1,1024}$/.test(encoded)) return deny();
    let body: Selection;
    try { body = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')); }
    catch { return deny(); }
    await this.verify(body, signature);
    const account = await this.account(body);
    const { principal, openId, paths, people } = account;
    const allowed = createPagePermissionChecker(principal);
    const unavailable: string[] = [];
    const jobs: Promise<Task[]>[] = [];
    const add = (kind: string, read: () => Promise<Task[]>) => {
      // Leave time for the second identity check and the return trip to Lighthouse.
      // A slow source must not discard results already available from its siblings.
      let timer: ReturnType<typeof setTimeout>;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('待办来源暂未返回')), 1800);
      });
      jobs.push(Promise.race([read(), timeout]).catch(error => {
        if (!(error instanceof CorrectionMemberUnboundError)) unavailable.push(kind);
        return [];
      }).finally(() => clearTimeout(timer)));
    };
    if (paths.includes('/system-monthly-report') && allowed({ module: 'system_reports', action: 'read' })) {
      add('monthly_report', async () => reportTasks(await this.reports.readTodoDashboard(), openId, body.scopes,
        action => allowed({ module: 'system_reports', action })));
    }
    if (paths.includes('/meeting-management') && allowed({ module: 'meetings', action: 'read' })) {
      add('meeting', async () => meetingTasks(await this.meetings.weeklySnapshot(false), openId, body.scopes));
    }
    if (canUseOwnAttendanceCorrection(principal)) {
      add('attendance', async () => this.attendance.personalApprovals(principal, openId).flatMap(record => {
        const applicants = people.filter(person => person.openId === record.ownerOpenId);
        const buildings = applicants[0]?.buildings;
        if (applicants.length !== 1 || buildings?.length !== 1) return [];
        const scope = building(buildings[0]);
        if (!scope || !body.scopes.includes(scope)) return [];
        return [{ kind: 'attendance', id: record.id, scope, title: record.workDate + ' 补卡申请', status: '待审批' }];
      }));
    }
    const purchasePage=paths.includes('/purchase-inventory-management');
    const inventoryPage=paths.includes('/inventory-management');
    if (purchasePage || inventoryPage) {
      add('purchase', async () => {
        const rows = await this.purchases.personalTaskRows();
        return purchaseTasks(rows.map(row=>mapExecutionRecord(row)), await this.batches.todoAssignments(openId),
          this.access, principal, account.appId, openId, body.scopes, purchasePage, inventoryPage);
      });
    }
    // Feishu card authority is tied to the actual recipient, not the ability to open the application form.
    const cardTask = (kind:'leave'|'overtime'|'outbound', id:string, location:string,
      title:string, status='待审批'):Task[] => {
      const scope=building(location);
      if (!scope || !body.scopes.includes(scope) || !title.trim()) return [];
      return [{kind,id,scope,title:title.trim().slice(0,260),status}];
    };
    const startDate = (text:string) => {
      const stamp=Date.parse(text);
      return Number.isFinite(stamp) ? new Date(stamp+8*3600000).toISOString().slice(0,10) : '';
    };
    add('leave',async () => (await this.leave.personalApprovals(openId)).flatMap(item=>
      cardTask('leave',item.id,item.building,[item.applicant,startDate(item.start)].filter(Boolean).join(' '))));
    add('overtime',async () => (await this.overtime.personalTasks(openId)).flatMap(item=>
      cardTask('overtime',item.id,item.building,[item.applicant,startDate(item.start)].filter(Boolean).join(' '),
        item.confirm?'待确认':'待审批')));
    if (inventoryPage) add('outbound',async () => (await this.outbound.personalApprovals(openId))
      .filter(item => canPerformBusinessAction(principal,{module:'inventory',action:'read',building:item.building}) &&
        canPerformBusinessAction(principal,{module:'inventory',action:'confirm',building:item.building}))
      .flatMap(item=>cardTask('outbound',item.id,item.building,[item.number,item.name].filter(Boolean).join(' · '))));
    const items = (await Promise.all(jobs)).flat();
    const latest = await this.account(body);
    if (latest.openId !== openId || latest.principal.accountId !== principal.accountId ||
        latest.principal.authorizationVersion !== principal.authorizationVersion ||
        latest.revision !== account.revision || latest.version !== account.version) return deny();
    return { nonce: body.nonce, items, unavailable: unavailable.sort(),
      ...(items.some(row=>['leave','overtime','outbound'].includes(row.kind)) ? {botAppId:account.appId} : {}) };
  }
}
