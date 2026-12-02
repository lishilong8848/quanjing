import { HttpService } from '@nestjs/axios';
import { Inject, Injectable, Logger, Optional, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { dirname, join, resolve } from 'node:path';
import { BORROW_FIELDS } from '../../../shared/inventory-borrow-schema';
import { BORROW_RETURN_FIELDS, hasBorrowReturnEvidence, parseBorrowReturnEvidence } from '../../../shared/inventory-borrow-return';
import { WAREHOUSE_BUILDINGS, type WarehouseBuilding } from '../../../shared/inventory-management.interface';
import { parseFeishuBitableLink, readEnv } from '../../common/config/external-services.config';
import { readPublicApplicationUrl } from '../../common/config/public-application-url';
import { extractDisplayText, extractNumberValue, getRecordId, resolveBitableAppToken, type BitableRecordItem } from '../../common/feishu/bitable-direct-read';
import { cancelHotfixInitialization, currentHotfixActivation, runHotfixInitialization } from '../../common/hotfix-runtime-activation';
import { InventoryOutboundApprovalGateway } from '../inventory-outbound-approval/inventory-outbound-approval.gateway';
import { InventoryWarehouseRoleDirectory } from '../inventory-outbound-approval/inventory-warehouse-role-directory';
import { inventoryBorrowLedgerPath, InventoryBorrowStore, type InventoryBorrowReceipt, type InventoryBorrowReturnNoticeItem } from './inventory-borrow.store';
import { InventoryBorrowService } from './inventory-borrow.service';
import { InventoryBorrowReturnService } from './inventory-borrow-return.service';
import { InventoryBorrowCancellationService } from './inventory-borrow-cancellation.service';
import { InventoryMovementOperationCoordinator } from './inventory-movement-operation-coordinator';
import { InventoryBorrowNoticeStore } from './inventory-borrow-notice.store';
import { parseDeterministicDateTime, readBorrowRecordTerms } from './inventory-management.mapper';
import { InventoryWorkflowGateway } from './inventory-workflow.gateway';

export const BORROW_NOTICE_RUNTIME = Symbol('BORROW_NOTICE_RUNTIME');
const MINUTE = 60_000;
const localTime = (value: number) => new Date(value + 8 * 3_600_000).toISOString();
const field = (value: unknown) => extractDisplayText(value).trim();
const isBuilding = (value: string): value is WarehouseBuilding => (WAREHOUSE_BUILDINGS as readonly string[]).includes(value);
interface Runtime {
  now(): number;
  enabled(): boolean;
  directory: string;
  legacyDirectory?: string;
  appId(): string;
}
const runtime: Runtime = {
  now: Date.now,
  enabled: () => process.env.NODE_ENV === 'production' &&
    !/^(?:1|true|on|yes)$/iu.test(process.env.NANTONG_HOTFIX_SMOKE_MODE || '') &&
    currentHotfixActivation().isAcceptingNewWork(),
  get directory() {
    return join(dirname(inventoryBorrowLedgerPath()), 'inventory-borrow-notices');
  },
  get legacyDirectory() { return resolve('.runtime/inventory-borrow-notices'); },
  appId: () => readEnv('FEISHU_APP_ID'),
};
type CardItem = Pick<InventoryBorrowReceipt, 'recordId' | 'building' | 'destinationBuilding' | 'itemName' | 'sku' | 'quantity' | 'unit' | 'expectedReturnAt'> &
  { revision?: string; returnedAt?: string | null };
type NoticeKind = 'created' | 'due' | 'confirm';
type CompletedBorrow = Awaited<ReturnType<InventoryBorrowStore['listCompleted']>>[number];

/** A legacy row must identify a real destination; free-text borrow reasons cannot establish a recipient. */
export function dueBorrow(record: BitableRecordItem, receipt: CompletedBorrow | undefined, day: string): CardItem | 'unverified' | null {
  const f = record.fields || {};
  const recordId = getRecordId(record);
  const raw = f[BORROW_RETURN_FIELDS.evidence];
  const evidence = parseBorrowReturnEvidence(raw);
  if (hasBorrowReturnEvidence(raw) && (!evidence || !receipt)) return 'unverified';
  if (receipt?.returnStage === 'unverified') return 'unverified';
  if (receipt?.returnStage === 'awaiting-receipt' || receipt?.returnStage === 'completed') return null;
  if (evidence && evidence.stage !== 'awaiting-return') return null;
  if (receipt?.returnRevision !== evidence?.revision) return 'unverified';
  const terms = readBorrowRecordTerms(f);
  if (receipt?.requiresReturn === false || terms.requiresReturn === false ||
    ['已归还', '无需归还', '已撤销', '已取消'].includes(terms.status)) return null;
  if (!terms.outstanding || terms.requiresReturn === undefined) return 'unverified';
  if (field(f[BORROW_FIELDS.mutation]) && !receipt) return 'unverified';
  const due = terms.expectedReturnAt;
  if (!due) return 'unverified';
  if (evidence && Date.parse(receipt?.currentExpectedReturnAt || '') !== Date.parse(due)) return 'unverified';
  if (localTime(Date.parse(due)).slice(0, 10) !== day) return null;
  const from = field(f['借出楼栋']);
  const destination = terms.destinationBuilding;
  if (destination === '未配置') return 'unverified';
  if (receipt && ((from && from !== receipt.building) || (destination && destination !== receipt.destinationBuilding))) return 'unverified';
  const building = from || receipt?.building || '';
  const destinationBuilding = destination || receipt?.destinationBuilding || '';
  const itemName = field(f['名称']) || receipt?.itemName || field(f['物品类别号']);
  const quantity = extractNumberValue(f['借调数量']) ?? receipt?.quantity;
  if (!recordId || !isBuilding(building) || !isBuilding(destinationBuilding) || building === destinationBuilding ||
    !itemName || !Number.isFinite(quantity) || !quantity || quantity <= 0) return 'unverified';
  return { recordId, building, destinationBuilding, itemName, sku: receipt?.sku || '',
    quantity, unit: field(f['计数单位']) || receipt?.unit || '', expectedReturnAt: due,
    ...(evidence ? { revision: evidence.revision } : {}) };
}

function borrowCard(item: CardItem, kind: NoticeKind) {
  const dueTime = item.expectedReturnAt ? localTime(Date.parse(item.expectedReturnAt)).slice(0, 16).replace('T', ' ') : undefined;
  const details = [
    `来源楼栋：${item.building}　去向楼栋：${item.destinationBuilding}`,
    `物品：${item.itemName}${item.sku && item.sku !== item.itemName ? ' · ' + item.sku : ''}`,
    `借调数量：${item.quantity}${item.unit ? ' ' + item.unit : ''}`,
    dueTime ? `预计归还时间：${dueTime}（北京时间）` : '无需归还',
    ...(kind === 'confirm' && item.returnedAt ? [`登记归还时间：${localTime(Date.parse(item.returnedAt)).slice(0, 16).replace('T', ' ')}（北京时间）`] : []),
    kind === 'created' ? `${item.destinationBuilding}已为此物品创建库存台账。` : kind === 'due'
      ? '请登记是否已归还，尚未归还时填写新的预计归还时间。'
      : `${item.destinationBuilding}已登记归还，请${item.building}库管核对实物并确认收回。`,
  ];
  const elements: object[] = details.map(content => ({ tag: 'div', text: { tag: 'plain_text', content } }));
  try {
    const url = new URL(readPublicApplicationUrl(['FEISHU_PUBLIC_BASE_URL', 'APP_PUBLIC_URL']));
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) {
      url.pathname = url.pathname.replace(/\/$/u, '') + '/inventory-management';
      url.searchParams.set('view', 'borrow');
      url.searchParams.set('borrowRecordId', item.recordId);
      elements.push({ tag: 'action', actions: [{ tag: 'button', type: 'primary', text: { tag: 'plain_text',
        content: kind === 'confirm' ? '核对归还' : kind === 'due' ? '办理归还' : '查看借调记录' }, url: url.toString() }] });
    }
  } catch { /* The card contains all information required to identify the loan. */ }
  return { config: { wide_screen_mode: true }, header: { template: kind === 'created' ? 'blue' : 'orange',
    title: { tag: 'plain_text', content: kind === 'created' ? '借调物品已建立库存台账' : kind === 'confirm' ? '借调归还待收回确认' : '借调物品今日到期' } }, elements };
}

@Injectable()
export class InventoryBorrowNoticeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(InventoryBorrowNoticeService.name);
  private readonly receipts: InventoryBorrowNoticeStore;
  private timer?: NodeJS.Timeout;
  private notices?: Promise<void>;
  private recovery?: Promise<unknown>;
  private unsubscribe?: () => void;
  private unsubscribeReturn?: () => void;
  private wakeQueued = false;
  private readonly pendingCreated = new Map<string, InventoryBorrowReceipt>();
  private readonly pendingSource = new Map<string, InventoryBorrowReturnNoticeItem>();
  private returnEpoch = 0;
  private nextHistoryScan = 0;
  private nextDueScan = 0;
  private lastDay = '';

  constructor(
    private readonly borrows: InventoryBorrowStore,
    private readonly commands: InventoryBorrowService,
    private readonly roles: InventoryWarehouseRoleDirectory,
    private readonly sender: InventoryOutboundApprovalGateway,
    private readonly gateway: InventoryWorkflowGateway,
    private readonly http: HttpService,
    @Optional() @Inject(BORROW_NOTICE_RUNTIME) private readonly options: Runtime = runtime,
    @Optional() private readonly returns?: InventoryBorrowReturnService,
    @Optional() private readonly cancellations?: InventoryBorrowCancellationService,
    private readonly coordinator: InventoryMovementOperationCoordinator = new InventoryMovementOperationCoordinator(),
  ) { this.receipts = new InventoryBorrowNoticeStore(options.directory, options.legacyDirectory); }

  onModuleInit() {
    return runHotfixInitialization(this, () => {
      if (process.env.NODE_ENV !== 'production' || this.timer || /^(?:1|true|on|yes)$/iu.test(process.env.NANTONG_HOTFIX_SMOKE_MODE || '')) return;
      this.timer = setInterval(() => this.tick(), MINUTE);
      this.timer.unref();
      this.unsubscribe = this.borrows.onCompleted(receipt => this.wake(receipt));
      this.unsubscribeReturn = this.borrows.onReturnChanged(item => {
        this.returnEpoch++;
        if (item.stage === 'awaiting-receipt') this.pendingSource.set(item.recordId, item);
        else this.pendingSource.delete(item.recordId);
        if (item.stage === 'awaiting-return' && item.expectedReturnAt &&
          localTime(Date.parse(item.expectedReturnAt)).slice(0, 10) === localTime(this.options.now()).slice(0, 10)) this.nextDueScan = 0;
        this.queueDrain();
      });
      this.tick();
    });
  }

  async onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.unsubscribe?.();
    this.unsubscribeReturn?.();
    await cancelHotfixInitialization(this);
    await Promise.allSettled([this.recovery, this.notices]);
  }

  private wake(receipt: InventoryBorrowReceipt) {
    if (receipt.createdDestinationInventory) this.pendingCreated.set(receipt.recordId, receipt);
    if (receipt.requiresReturn && receipt.expectedReturnAt &&
      localTime(Date.parse(receipt.expectedReturnAt)).slice(0, 10) === localTime(this.options.now()).slice(0, 10)) this.nextDueScan = 0;
    this.queueDrain();
  }

  private queueDrain() {
    if (this.wakeQueued) return;
    this.wakeQueued = true;
    void (this.notices || Promise.resolve()).catch(() => {}).then(() => {
      this.wakeQueued = false;
      if (this.timer) return this.runPending();
    }).catch(() => this.logger.warn('借调通知暂未完成，等待定时重试'));
  }

  private tick() {
    if (!this.options.enabled()) return;
    this.recovery ??= Promise.all([this.commands.recoverPending(), this.returns?.recoverPending(), this.cancellations?.recoverPending()]).catch(() => this.logger.warn('借调待处理记录恢复失败，稍后重试'))
      .finally(() => { this.recovery = undefined; });
    void this.runPending().catch(() => this.logger.warn('借调通知读取失败，稍后重试'));
  }

  runPending(): Promise<void> {
    if (!this.options.enabled()) return Promise.resolve();
    return this.notices ??= this.drain().catch(error => {
      this.nextDueScan = 0;
      throw error;
    }).finally(() => { this.notices = undefined; });
  }

  private async drain() {
    const now = this.options.now(), beijing = localTime(now), day = beijing.slice(0, 10);
    const scanDue = beijing.slice(11, 13) >= '09' && (day !== this.lastDay || now >= this.nextDueScan);
    const scanHistory = now >= this.nextHistoryScan;
    const epoch = this.returnEpoch;
    if (scanDue) {
      this.lastDay = day;
      this.nextDueScan = now + 10 * MINUTE;
    }
    const rows = scanHistory || scanDue ? await this.borrows.listCompleted() : [];
    if (scanHistory) {
      for (const row of rows) {
        if (row.createdDestinationInventory) this.pendingCreated.set(row.recordId, row);
      }
      const waiting = await this.borrows.listAwaitingSource();
      if (epoch === this.returnEpoch) {
        this.pendingSource.clear();
        for (const row of waiting) this.pendingSource.set(row.recordId, row);
        this.nextHistoryScan = now + 60 * MINUTE;
      }
    }
    const roles = new Map<string, Promise<string[]>>();
    for (const row of this.pendingCreated.values()) {
      if (await this.whileActive(row, () => this.notify(row, 'created', '', roles))) this.pendingCreated.delete(row.recordId);
    }
    for (const row of this.pendingSource.values()) {
      if (await this.whileActive(row, () => this.notifySource(row, roles)) && this.pendingSource.get(row.recordId)?.revision === row.revision) {
        this.pendingSource.delete(row.recordId);
      }
    }
    if (scanDue) {
      if (epoch === this.returnEpoch) await this.scanDue(day, rows, roles);
      else this.nextDueScan = 0;
    }
  }

  private async source() {
    const parsed = parseFeishuBitableLink(readEnv('FEISHU_WAREHOUSE_SOURCE_URL'));
    const tableId = readEnv('FEISHU_WAREHOUSE_BORROW_TABLE_ID');
    if (!tableId) throw new Error('借调表未配置');
    const appToken = await resolveBitableAppToken(this.http, { appToken: readEnv('FEISHU_WAREHOUSE_APP_TOKEN') || parsed.appToken,
      wikiToken: parsed.wikiToken, tableName: '借调填写' });
    return { appToken, tableId };
  }

  private async notifySource(item: InventoryBorrowReturnNoticeItem, roles: Map<string, Promise<string[]>>) {
    const event = this.eventKey(item, 'confirm', '');
    try {
      if (this.receipts.closed(event)) return true;
      const { appToken, tableId } = await this.source();
      const record = await this.gateway.getRecord(appToken, tableId, item.recordId, '借调填写');
      const f = record.fields || {};
      const evidence = parseBorrowReturnEvidence(f[BORROW_RETURN_FIELDS.evidence]);
      const terms = readBorrowRecordTerms(f);
      if (!evidence || getRecordId(record) !== item.recordId || !item.returnedAt || !Number.isFinite(Date.parse(item.returnedAt)) ||
        field(f['借出楼栋']) !== item.building || terms.destinationBuilding !== item.destinationBuilding ||
        extractNumberValue(f['借调数量']) !== item.quantity) throw new Error('借调归还凭证待核对');
      if (evidence.stage !== 'awaiting-receipt' || evidence.revision !== item.revision) {
        // Feishu can briefly return the preceding round after a verified return.
        if (this.pendingSource.get(item.recordId)?.revision !== item.revision) return true;
        const plan = await this.borrows.getByBorrowRecord(item.recordId);
        const latest = plan?.returnHistory?.at(-1)?.next;
        return !!latest && (latest.stage !== 'awaiting-receipt' || latest.revision !== item.revision);
      }
      if (terms.status !== '待借出方确认' || parseDeterministicDateTime(f[BORROW_RETURN_FIELDS.returnedAt]) !== new Date(item.returnedAt).toISOString()) {
        throw new Error('借调归还登记尚未核对');
      }
      return await this.notify(item, 'confirm', '', roles, () => this.pendingSource.get(item.recordId)?.revision === item.revision);
    } catch {
      this.logger.warn(`借调归还提醒 ${item.recordId} 待核对，稍后重试`);
      return false;
    }
  }

  private async scanDue(day: string, rows: CompletedBorrow[], roles: Map<string, Promise<string[]>>) {
    const epoch = this.returnEpoch;
    const { appToken, tableId } = await this.source();
    const records = await this.gateway.searchRecords({ appToken, tableId, tableName: '借调填写', filter: { conjunction: 'and', conditions: [
      { field_name: '预期归还时间', operator: 'is', value: ['ExactDate', String(Date.parse(day + 'T00:00:00+08:00'))] },
    ] } });
    const byRecord = new Map(rows.map(row => [row.recordId, row]));
    let unverified = 0;
    for (const record of records) {
      const item = dueBorrow(record, byRecord.get(getRecordId(record)), day);
      if (item === 'unverified') { unverified++; continue; }
      if (item && !(await this.whileActive(item, () => this.notify(item, 'due', day, roles, () => this.returnEpoch === epoch)))) this.nextDueScan = 0;
    }
    if (unverified) this.logger.warn(`${day} 有 ${unverified} 条到期借调资料待核对`);
  }

  private eventKey(item: CardItem, kind: NoticeKind, day: string) {
    return `borrow:${kind}:${item.recordId}${day ? ':' + day : ''}${item.revision ? ':' + item.revision : ''}`;
  }

  private whileActive(item: CardItem, send: () => Promise<boolean>) {
    return this.coordinator.run(['movement:borrow:' + item.recordId], async () =>
      await this.borrows.getCancellation(item.recordId) ? true : send());
  }

  private async notify(item: CardItem, kind: NoticeKind, day: string, roles: Map<string, Promise<string[]>>, current: () => boolean = () => true) {
    const event = this.eventKey(item, kind, day);
    try {
      if (this.receipts.closed(event)) return true;
      if (!this.options.enabled()) return false;
      const building = kind === 'confirm' ? item.building : item.destinationBuilding;
      let lookup = roles.get(building);
      if (!lookup) {
        lookup = this.roles.resolveApprovers(building, true).then(people => [...new Set(people.map(person => person.openId))]);
        roles.set(building, lookup);
      }
      const recipients = await lookup;
      const appId = this.options.appId();
      if (!recipients.length || !/^cli_[A-Za-z0-9_-]+$/u.test(appId)) throw new Error('借调通知接收人或应用未配置');
      const card = borrowCard(item, kind);
      let pending = false, needsReview = false;
      for (const id of recipients) {
        const now = this.options.now();
        if (!current() || !this.options.enabled() || (day && day !== localTime(now).slice(0, 10))) return false;
        const claim = this.receipts.claim(event, id, appId, card, now);
        if (claim.status === 'wait') { pending = true; continue; }
        if (claim.status === 'review') { needsReview = true; continue; }
        if (claim.status === 'send') {
          try {
            const messageId = await this.sender.sendInteractiveCard(id, card, claim.uuid, event);
            this.receipts.sent(event, id, messageId);
          } catch { pending = true; this.logger.warn(`借调通知 ${event} 未取得送达回执`); }
        }
      }
      if (!pending) {
        this.receipts.finish(event, needsReview);
        if (needsReview) this.logger.warn(`借调通知 ${event} 投递结果待核对`);
      }
      return !pending;
    } catch {
      this.logger.warn(`借调通知 ${event} 路由或账本暂不可用，稍后重试`);
      return false;
    }
  }
}
