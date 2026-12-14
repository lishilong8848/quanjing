import { Controller, Get, Req, Res, type INestApplication } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import express, { type Request, type Response } from 'express';
import { type AddressInfo, Socket } from 'node:net';
import { NANTONG_ASSISTANT_BUSINESS_SOURCES as sources } from '../../shared/nantong-assistant-business-sources';
import type { NantongAssistantBusinessQuery } from '../../shared/nantong-assistant.interface';
import type { AccessPrincipal, AccessRole } from '../../shared/access-control.interface';
import { canPerformBusinessAction } from '../../shared/business-permissions';
import { effectivePagePaths } from '../../shared/page-access';
import { ProfessionalScoped } from '../../server/common/access/unified-access.decorators';
import { UnifiedAccessGuard } from '../../server/common/access/unified-access.guard';
import type { UnifiedAccessService } from '../../server/common/access/unified-access.service';
import { assistantSourceAuthorizer, readAssistantBusinessSource } from '../../server/modules/bitable-sync/nantong-assistant-business-reader';

type Guarded = Request & {accessPrincipal: AccessPrincipal; accessPrincipalFingerprint: string};
const principal: AccessPrincipal = {role:'building_admin', purchaseBuilding:'A楼', buildings:['A楼']};
const administrator: AccessPrincipal = {role:'admin', purchaseBuilding:null};
const professional: AccessPrincipal = {
  role:'professional_engineer', accountId:'local-professional-reader', authorizationVersion:1,
  purchaseBuilding:'A楼', buildings:['A楼'], specialties:['电气'],
};
const custom: AccessPrincipal = {
  role:'guest', accountId:'local-custom-reader', authorizationVersion:1, purchaseBuilding:null,
  effectiveAuthorization: {
    mode:'independent',
    baseline:{nativeRole:null, pages:[], rules:[{
      id:'inventory-a-reader', module:'inventory', effect:'allow', actions:['read'], buildings:['A楼'], specialties:['电气'],
    }]},
    overrides:{allowPages:[], denyPages:[], rules:[]},
  },
};
const caller = (p = principal) => p.accountId || p.role;
const identity = (p: AccessPrincipal) => ({principal:p, principalFingerprint:'session-' + caller(p)});
const token = (p: AccessPrincipal) => 'fixture-' + caller(p);
const principals = [principal, administrator, professional, custom];
const findIdentity = (cookie: string) => {
  const p = principals.find(item => cookie === token(item));
  return p ? identity(p) : null;
};
const access = {
  cookieName: 'vnet_access_session',
  isAccessControlEnabled: jest.fn(() => true),
  pagePermissions: jest.fn((role: AccessRole, _accountId?: string, _authorizationVersion?: number) =>
    ({paths:effectivePagePaths(role), revision:0, configured:false})),
  getUnrestrictedPrincipalFingerprint: () => 'unrestricted',
  readSessionIdentity: jest.fn((cookie: string) => findIdentity(cookie) || {principal:{role:'guest'}, principalFingerprint:null}),
  renew: jest.fn(findIdentity),
} as const;
const accessSvc = access as unknown as UnifiedAccessService;
const fixtureRows = [
  {sku:'C4019', name:'瓶装水', quantity:9, building:'A楼', specialty:'电气', unit:'箱', secret:'private-secret', images:[{url:'https://example.invalid/a'}]},
  {sku:'C40190', name:'其他测试物品', quantity:99, building:'A楼', specialty:'电气'},
  {sku:'C4019', name:'隔离楼栋物品', quantity:300, building:'B楼', specialty:'电气'},
];
let observed: Guarded | undefined;
let inventoryResult: ((req: Guarded, res: Response) => void) | undefined;
let app: INestApplication;
let purchase = {requests:[] as Record<string,unknown>[], summary:{totalRequests:0}};
let alarms: unknown;
let schedule: unknown;
let training: unknown;
let cross: unknown;
let siteRisk: unknown;
let devices: unknown;
let history: unknown;
let profiles: unknown;
let person: unknown;
let hours: unknown;
let thresholds: unknown;
let detailCalled: string[];
@Controller('api')
class Fixture {
  @ProfessionalScoped()
  @Get('inventory-management/items')
  inventory(@Req() req: Guarded, @Res() res: Response) {
    observed = req;
    if (inventoryResult) { inventoryResult(req,res); return; }
    const p = req.accessPrincipal;
    const rows = fixtureRows.filter(r => p.effectiveAuthorization
      ? canPerformBusinessAction(p, {module:'inventory', action:'read', building:r.building, specialty:r.specialty})
      : p.role === 'admin' || p.buildings?.includes(r.building as 'A楼'));
    const filtered = rows.filter(r => !req.query.building || r.building === req.query.building)
      .filter(r => !req.query.search || r.sku.includes(String(req.query.search)));
    res.json({items:filtered, total:filtered.length});
  }
  // Deliberately lacks the production controller's @ProfessionalScoped declaration.
  @Get('inventory-management/dashboard') overview(@Req() req: Guarded) {
    observed = req;
    return {buildings:[{building:'A楼',name:'库房总览测试'}],summary:{inventoryLines:11}};
  }
  @Get('attendance/corrections') myCases(@Req() req: Guarded) {
    observed = req;
    return {enabled:true,records:[{applicantName:'示例甲',workDate:'2026-12-05',status:'pending',
      reason:'非公开事由',evidence:['举证链接'],id:'recInternal'}],approverChoices:['禁列名单']};
  }
  @Get('immersive-sandbox/scenes') scenes(@Req() req:Guarded) {
    observed=req;
    return {scenes:[{title:'测试冷机',category:'暖通',html:'私有脚本',id:'recSandbox'}]};
  }
  @Get('risk-inspection/ali-drill-review') drill(@Req() req:Guarded) {
    observed=req;
    return {issues:[{code:'AL-125',building:'A楼',scene:'测试演练',specialty:'电气',grade:'合格',
      recordId:'recSecret',people:['禁列名单'],reviewUrl:'https://example.invalid'}]};
  }
  @ProfessionalScoped()
  @Get('risk-inspection/cross/guides') standards(@Req() req:Guarded) {
    observed=req;
    return {items:[{item:'巡查现场',standard:'检查标识',method:'目视',id:'recGuide'}],total:1,page:1,pageSize:12};
  }
  @Get('purchase-inventory/dashboard') purchases(@Req() req: Guarded) { observed = req; return purchase; }
  @Get('bitable/today-operations-alarms') alarm(@Req() req: Guarded) { observed = req; return alarms; }
  @Get('bitable/campus-training-dashboard') training(@Req() req: Guarded) { observed = req; return training; }
  @ProfessionalScoped()
  @Get('risk-inspection/cross') crossIssues(@Req() req: Guarded) { observed = req; return cross; }
  @ProfessionalScoped()
  @Get('risk-inspection/ali') siteIssues(@Req() req: Guarded) { observed = req; return siteRisk; }
  @Get('personnel-time-insights') time(@Req() req: Guarded) {observed=req;return hours;}
  @Get('threshold-management/records') limits(@Req() req: Guarded) {observed=req;return thresholds;}
  @Get('monthly-schedules/:year/:month') schedules(@Req() req: Guarded) { observed = req; return schedule; }
  @Get('equipment-ledger/history-devices') devices() { return devices; }
  @Get('equipment-ledger/history') history(@Req() req: Guarded) { detailCalled.push(String(req.query.assetId)); return history; }
  @Get('bitable/organizations') organizations() {return profiles;}
  @Get('bitable/organization-person-profile/organization/:id') profile(@Req() req: Guarded) {
    detailCalled.push(String(req.params.id)); return person;
  }
}
function outer(p = principal, expressApp = app.getHttpAdapter().getInstance()): Guarded {
  return {
    app: expressApp, socket:{remoteAddress:'192.0.2.12',encrypted:true},
    headers:{cookie:`vnet_access_session=${token(p)}; unrelated=private; suda-csrf-token=csrf-fixture`, 'x-suda-csrf-token':'csrf-fixture',
      authorization:'unrelated', 'x-forwarded-for':'127.0.0.1', host:'untrusted.invalid'},
    accessPrincipal:p, accessPrincipalFingerprint:identity(p).principalFingerprint,
  } as unknown as Guarded;
}
const byId = (id: string) => sources.find(s => s.id === id)!;
const read = (id: string, q: Partial<NantongAssistantBusinessQuery> = {}, req = outer()) =>
  readAssistantBusinessSource(byId(id), {question:'fixture', ...q}, req, accessSvc);

describe('in-process assistant reads through the application guard', () => {
  const previousPrefix = process.env.CLIENT_BASE_PATH;
  beforeAll(async () => {
    delete process.env.CLIENT_BASE_PATH;
    const fixture = await Test.createTestingModule({controllers:[Fixture],providers:[
      {provide:APP_GUARD,useFactory: (reflector:Reflector) => new UnifiedAccessGuard(reflector,accessSvc), inject:[Reflector]},
    ]}).compile();
    app = fixture.createNestApplication({logger:false});
    await app.init();
  });
  beforeEach(() => { inventoryResult=undefined; observed=undefined; detailCalled=[]; jest.clearAllMocks(); });
  afterAll(async () => {
    if (previousPrefix === undefined) delete process.env.CLIENT_BASE_PATH; else process.env.CLIENT_BASE_PATH=previousPrefix;
    await app.close();
  });
  it('uses a fresh, independently authenticated GET, retains a legacy accountless identity, and opens no socket',async () => {
    expect(app.getHttpServer().address() as AddressInfo | null).toBeNull();
    const connect = jest.spyOn(Socket.prototype,'connect');
    try {
      const result = await read('inventory-ledger',{keyword:'C4019'});
      expect(result.source.status).toBe('partial');
      expect(result.text).toContain('匹配 1 条');
      expect(result.text).toContain('瓶装水');
      expect(result.text).toContain('数量 9');
      expect(result.text).not.toMatch(/隔离楼栋|private|example.invalid|其他测试物品/);
      expect(access.renew).toHaveBeenCalled();
      expect(observed?.accessPrincipal.role).toBe('building_admin');
      expect(observed?.socket.remoteAddress).toBe('192.0.2.12');
      expect(observed?.secure).toBe(true);
      expect(observed?.query).toMatchObject({page:'1',pageSize:'12',search:'C4019'});
      expect(observed?.headers).not.toHaveProperty('authorization');
      expect(observed?.headers).not.toHaveProperty('x-forwarded-for');
      expect(observed?.headers.cookie).not.toContain('unrelated');
      expect(observed?.headers.host).not.toBe('untrusted.invalid');
      expect(connect).not.toHaveBeenCalled();
    } finally {connect.mockRestore();}
  });
  it('prevents access above the directory/API role scope', async () => {
    expect((await read('inventory-ledger',{building:'B楼'})).source.status).toBe('denied');
    expect((await read('inventory-ledger',{building:'B楼'},outer(administrator))).text).toContain('隔离楼栋物品');
    expect((await read('schedule-month')).source.status).toBe('denied');
  });
  it('checks configured source-page access before dispatching a native read', async () => {
    access.pagePermissions.mockReturnValueOnce({paths:['/purchase-inventory-management'],revision:3,configured:true});
    expect((await read('inventory-ledger')).source.status).toBe('denied');
    expect(access.pagePermissions).toHaveBeenCalledWith('building_admin',undefined,undefined);
    expect(access.renew).not.toHaveBeenCalled();
    expect(observed).toBeUndefined();
  });
  it('still enforces original handler authorization when the assistant catalog admits the source', async () => {
    const selected = outer(custom);
    expect(assistantSourceAuthorizer(selected,accessSvc)(byId('inventory-overview'))).toBe(true);
    expect((await read('inventory-overview',{},selected)).source.status).toBe('denied');
    expect(access.renew).toHaveBeenCalled();
    expect(observed).toBeUndefined();
    expect((await read('inventory-overview',{},outer(administrator))).text).toContain('库房总览测试');
  });
  it.each([
    ['native building', principal, true],
    ['native professional', professional, false],
    ['independent building and specialty', custom, false],
  ] as const)('filters leaked upstream rows and hides upstream counts for %s authorization',async (_case, p, allSpecialties) => {
    inventoryResult=(_req,res)=>res.json({items:[
      {name:'本楼电气物品',building:'A楼',specialty:'电气',quantity:9},
      {name:'本楼暖通物品',building:'A楼',specialty:'暖通',quantity:43},
      {name:'跨楼物品',building:'B楼',specialty:'电气',quantity:731},
      {name:'楼栋未知物品',specialty:'电气',quantity:732},
      {name:'本楼专业未知物品',building:'A楼',quantity:44},
      {name:'混合楼栋物品',buildings:['A楼','B楼'],specialty:'电气',quantity:733},
    ],total:813,currentPage:1,pageSize:12,totalPages:68});
    const selected = outer(p);
    const result=await read('inventory-ledger',{},selected);
    expect(result.source.status).toBe('partial');
    expect(result.text).toContain('本楼电气物品');
    expect(result.text).not.toMatch(/跨楼物品|楼栋未知物品|混合楼栋物品|731|732|733|813|共 68 页/);
    if (allSpecialties) {
      expect(result.text).toContain('本楼暖通物品');
      expect(result.text).toContain('本楼专业未知物品');
    } else {
      expect(result.text).not.toMatch(/本楼暖通物品|本楼专业未知物品/);
    }
    expect((await read('inventory-ledger',{building:'A楼'},selected)).text).toContain('本楼电气物品');
    expect((await read('inventory-ledger',{building:'B楼'},selected)).source.status).toBe('denied');
  });
  it('uses the original read permission and row scope for a verified role-less session', async () => {
    const selected = outer(custom);
    const result = await read('inventory-ledger',{keyword:'C4019'},selected);
    expect(result.source.status).toBe('partial');
    expect(result.text).toContain('瓶装水');
    expect(result.text).not.toMatch(/隔离楼栋|private-secret|其他测试物品/);
    expect(observed?.accessPrincipal.accountId).toBe(custom.accountId);
    expect(access.renew).toHaveBeenCalledWith(token(custom), expect.any(Number));
    expect((await read('inventory-ledger',{building:'B楼',keyword:'C4019'},selected)).text).not.toContain('隔离楼栋物品');
    expect((await read('purchase-orders',{},selected)).source.status).toBe('denied');

    const previousRenewCount = access.renew.mock.calls.length;
    const stale = outer({...custom, authorizationVersion:2});
    expect((await read('inventory-ledger',{},stale)).source.status).toBe('denied');
    selected.headers.cookie = 'vnet_access_session=invalid';
    expect((await read('inventory-ledger',{},selected)).source.status).toBe('denied');
    expect(access.renew).toHaveBeenCalledTimes(previousRenewCount);
  });
  it('hides counts and checks the returned row buildings if the upstream maps the selected building to a different one',async () => {
    inventoryResult=(_req,res)=>res.json({items:[{name:'异楼物品',building:'A楼',quantity:600}],total:456});
    const result=await read('inventory-ledger',{building:'H楼'},outer(administrator));
    expect(result.source.status).toBe('partial');
    expect(result.source.note).toContain('楼栋');
    expect(result.text).not.toMatch(/异楼物品|456|600|返回 1 条/);
  });
  it('reads the current inventory snapshot for today and distinguishes a past date from a zero balance',async () => {
    const today=new Date(Date.now()+8*3600_000).toISOString().slice(0,10);
    expect((await read('inventory-ledger',{date:today,month:today.slice(0,7),year:+today.slice(0,4),keyword:'C4019'})).text).toContain('数量 9');
    const old=await read('inventory-ledger',{date:'2020-12-01',keyword:'C4019'});
    expect(old.source.status).toBe('partial');
    expect(old.text).toContain('仅提供当前快照');
    expect(old.text).not.toContain('数量 9');
  });
  it('fails closed on sign-out, changed identity, unsigned/unrestricted state or a pre-guard middleware response',async () => {
    const req = outer();
    req.headers.cookie = 'vnet_access_session=invalid';
    expect((await read('inventory-ledger',{},req)).source.status).toBe('denied');
    const mismatch = outer(); mismatch.accessPrincipal = administrator;
    expect((await read('inventory-ledger',{},mismatch)).source.status).toBe('denied');
    access.isAccessControlEnabled.mockReturnValueOnce(false);
    expect((await read('inventory-ledger')).source.status).toBe('denied');
    expect(observed).toBeUndefined();
    const unguarded=express();
    unguarded.get('/api/inventory-management/items',(_req,res)=>res.json({items:[{name:'private'}]}));
    expect((await read('inventory-ledger',{},outer(principal,unguarded))).source.status).toBe('denied');
    inventoryResult=(_req,res)=>{access.isAccessControlEnabled.mockReturnValueOnce(false);res.json({items:[{name:'private'}]});};
    expect((await read('inventory-ledger')).source.status).toBe('denied');
  });
  it('only runs registered paths and never follows redirects or includes a malformed response',async () => {
    const base=byId('inventory-ledger');
    const altered={...base, read:{...base.read!,path:'https://elsewhere.invalid/'}};
    expect((await readAssistantBusinessSource(altered,{question:''},outer(administrator),accessSvc)).source.status).toBe('ok');
    expect(observed?.path).toBe('/api/inventory-management/items');
    for (const respond of [
      (_req:Guarded,res:Response)=>res.redirect('https://elsewhere.invalid/'),
      (_req:Guarded,res:Response)=>res.json({items:[{name:'x'.repeat(2*1024*1024)}]}),
      (_req:Guarded,res:Response)=>res.type('json').send('{'),
      (_req:Guarded,res:Response)=>res.json({unrelated:[{name:'private'}]}),
    ]) {
      inventoryResult=respond;
      expect((await read('inventory-ledger')).source.status).toBe('unavailable');
    }
  });
  it('uses Beijing business dates for purchase requests, exact codes, and rejects unusable filters',async () => {
    purchase={requests:[{requestCode:'CG261201-601',createdAt:'2026-11-30T16:15:00Z', title:'采购夹具',building:'A楼',statusLabel:'待下单'},
      {requestCode:'CG261201-6010',createdAt:'2026-12-01T03:00:00Z',title:'同前缀排除'}],summary:{totalRequests:2}};
    const r = await read('purchase-orders',{date:'2026-12-01',keyword:'CG261201-601'});
    expect(r.text).toContain('采购夹具');
    expect(r.text).toContain('匹配 1 条');
    expect(r.text).not.toContain('同前缀排除');
    expect(observed?.query).toMatchObject({view:'orders'});
    expect((await read('inventory-ledger',{keyword:'https://elsewhere.invalid/'})).source.status).toBe('unavailable');
    expect((await read('schedule-month',{date:'2026-02-30'},outer(administrator))).source.status).toBe('unavailable');
  });
  it('reports only the returned page and strips secret keys, attachment links and phone-like strings',async () => {
    alarms={page:{items:[{building:'D楼',level:'I2',description:'冷却泵',handlingStatus:'待处理',owner:'138-0000-0000',
      password:'private-password',monitorObject:'https://example.invalid/trace',tagIssues:[{label:'private-issue'}]}],total:53},summary:{total:53}};
    const r=await read('daily-alarms',{date:'2026-11-01',month:'2026-11',year:2026,building:'D楼',page:2},outer(administrator));
    expect(r.source.status).toBe('partial');
    expect(r.source.note).toContain('当前返回页');
    expect(r.text).toContain('接口报告总数 53 条');
    expect(r.text).toContain('冷却泵');
    expect(r.text).not.toMatch(/private|138-|example.invalid/);
  });
  it('does not present the first month of a cross-month schedule or year as the entire period',async () => {
    schedule={schedules:[{dutyCode:'NT-TEST',scheduleDate:'2026-11-30',building:'D楼',actualDutyStaff:'测试人员',shift:'夜班'}]};
    const r=await read('schedule-month',{start:'2026-11-30',end:'2026-12-03',building:'D楼'},outer(administrator));
    expect(r.source.status).toBe('partial');
    expect(r.source.note).toContain('首月');
    expect(r.text).toContain('测试人员');
    expect(observed?.path).toBe('/api/monthly-schedules/2026/11');
    expect((await read('schedule-month',{year:2025},outer(administrator))).source.note).toContain('指定年份');
    expect(observed?.path).toBe('/api/monthly-schedules/2025/1');
  });
  it('uses the page participation calculation with synthetic D building detail rather than copied rates',async () => {
    const assessments=Array.from({length:10},(_,index)=>({signedIn:true,status:index<7?'passed':'pending'}));
    training={month:'2026-11', participation:[{building:'D楼',trainingCompletionRate:50,assessmentPassRate:40}],
      details:{participants:[{building:'D楼',assessments:[...assessments,{plannedOnly:true,signedIn:false,status:'absent'}]},
        {building:'D楼',trainingExempt:true,assessments:[{signedIn:false,status:'absent'}]}]}};
    const r=await read('training-progress',{building:'D楼',month:'2026-11'},outer(administrator));
    expect(r.text).toContain('培训完成率 100%');
    expect(r.text).toContain('考核通过率 70%');
  });
  it('weights training totals by eligible course assignments, not by buildings or participants', async () => {
    const passed = {signedIn:true,status:'passed'};
    const absent = {signedIn:false,status:'absent'};
    training={month:'2026-11',details:{participants:[
      {building:'D楼', assessments:[passed, {...absent,plannedOnly:true}]},
      {building:'D楼', trainingExempt:true, assessments:[absent]},
      {building:'A楼', assessments:[passed, {signedIn:true,status:'pending'}, absent]},
    ]}};
    const r = await read('training-progress',{month:'2026-11'},outer(administrator));
    expect(r.text).toContain('应训 4 人次，已签到 3 人次，培训完成率 75%，已通过 2 人次，考核通过率 50%，待考核 1 人次');
    const waiting = await read('training-assessment',{month:'2026-11',status:'待考核'},outer(administrator));
    expect(waiting.text).toContain('待考核 1 人次');
    expect(waiting.text).not.toContain('D楼');
  });
  it('shows outstanding people and their actual courses without counting exempt or unregistered assignments',async () => {
    const pending={status:'pending',signedIn:true};
    const participants=[
      {building:'A楼',name:'学员甲',pendingCourses:10,assessments:[
        {...pending,course:'UPS01'},{...pending,course:'演练复盘'},
        {...pending,course:'计划内未登记',plannedOnly:true},
        {status:'absent',signedIn:false,course:'消防演练'},
      ]},
      {building:'A楼',name:'学员乙',trainingExempt:true,assessments:[{...pending,course:'UPS01'}]},
      {building:'B楼',name:'学员丙',assessments:[{...pending,course:'UPS01'}]},
    ];
    training={month:'2026-11',details:{participants}};
    const result=await read('training-participants',{building:'A楼',status:'待考核',month:'2026-11'},outer(administrator));
    expect(result.text).toContain('待考核 1 人，共 2 人次');
    expect(result.text).toContain('待考核课程 UPS01、演练复盘');
    expect(result.text).not.toMatch(/学员乙|学员丙|计划内未登记|消防演练|待考核课程数 10/);
    const course=await read('training-participants',{building:'A楼',status:'待考核',month:'2026-11',keyword:'UPS01'},outer(administrator));
    expect(course.text).toContain('待考核 1 人，共 1 人次');
    expect(course.text).not.toContain('演练复盘');
    const missing=await read('training-participants',{building:'A楼',status:'未签到',month:'2026-11'},outer(administrator));
    expect(missing.text).toContain('未签到课程 消防演练');
    training={month:'2026-11',details:{participants,participationRolesUnavailable:true}};
    const unsafe=await read('training-participants',{status:'待考核',month:'2026-11'},outer(administrator));
    expect(unsafe.source.status).toBe('partial');
    expect(unsafe.text).not.toMatch(/学员/);
  });
  it('counts only unique, scoped cross-inspection issues for the requested period, including unknown statuses', async () => {
    const common={building:'A楼',month:'2026年11月',tag:'消防设施',type:'演练'};
    const rows = [
      {...common,id:'recA',status:'closed',description:'关闭样例'},
      {...common,id:'recB',status:'pending',description:'未完成样例'},
      {...common,id:'recC',status:'verification',description:'验收样例'},
      {...common,id:'recD',status:'unknown',description:'未知样例'},
      {...common,id:'recE',month:'2025年11月',status:'unresolved',description:'去年样例'},
      {...common,id:'recF',building:'B楼',status:'closed',description:'跨楼不可见'},
    ];
    cross = {selectedMonth:'2026年11月', issues:[...rows,rows[0]], legacyIssues:[rows[4]],summary:{total:555}};
    const result=await read('cross-inspection',{month:'2026-11',building:'A楼'});
    expect(result.text).toContain('互查问题 4 项，已销项 1 项，销项率 25%，待核对 1 项');
    expect(result.text).toContain('状态 待验收');
    expect(result.text).not.toMatch(/跨楼不可见|去年样例|555|rec[A-F]|verification/);
    expect(observed?.query.month).toBe('2026-11');
    expect(observed?.query.includeDetails).toBe('1');
    const filtered=await read('cross-inspection',{status:'待验收',month:'2026-11',keyword:'消防设施'});
    expect(filtered.text).toContain('匹配 1 条');
    expect(filtered.text).toContain('验收样例');
    expect(filtered.text).not.toMatch(/销项率|关闭样例/);
    const legacy=await read('cross-inspection',{legacy:true,month:'2026-11',status:'未解决'});
    expect(legacy.text).toContain('去年样例');
    expect(legacy.text).not.toMatch(/销项率|未完成样例|关闭样例/);
    expect((await read('cross-inspection',{})).text).toContain('互查问题 5 项，已销项 1 项，销项率 20%');
    const quarter=await read('cross-inspection',{start:'2026-10-01',end:'2026-12-31'},outer(administrator));
    expect(quarter.text).toContain('互查问题 5 项，已销项 2 项，销项率 40%');
    expect(quarter.source.status).toBe('ok');
    const day=await read('cross-inspection',{date:'2026-11-01'});
    expect(day.text).toContain('不能精确筛选到天');
  });
  it('keeps only authorized cross-inspection detail fields for the requested kind',async () => {
    const item = {id:'recItemA',month:'2026年11月',building:'A楼',type:'演练',status:'verification',specialty:'电气',
      inspectionItem:'泵组切换',issueLevel:'一般',description:'问题说明',owner:'测试人员',rectification:'整改措施样例',
      rectificationComplete:true,rectificationReviewed:false,attachment:'不能出现在回复中'};
    cross = {issues:[item,{...item,id:'recItemB',building:'B楼',description:'跨楼不可见'},
      {...item,id:'recItemC',type:'其他',description:'其他类不可见'}]};
    const result=await read('cross-inspection',{month:'2026-11',inspectionType:'演练',question:'检查项和问题等级，整改完成和整改复核'});
    expect(result.text).toContain('检查项 泵组切换');
    expect(result.text).toContain('问题等级 一般');
    expect(result.text).toContain('整改复核 否');
    expect(result.text).toContain('整改完成 是');
    expect(result.text).not.toMatch(/跨楼不可见|其他类不可见|不能出现在回复中|recItem/);
  });

  it('uses participant identity for corrections and projects only safe page fields', async () => {
    const session = outer(custom);
    expect(assistantSourceAuthorizer(session,accessSvc)(byId('attendance-corrections'))).toBe(true);
    const result=await read('attendance-corrections',{month:'2026-12'},session);
    expect(result.text).toContain('示例甲');
    expect(result.text).toContain('待审批');
    expect(result.text).not.toMatch(/非公开事由|举证链接|禁列名单|recInternal/);
    expect((await read('attendance-corrections',{},outer(administrator))).source.status).toBe('denied');
    const scenes=await read('immersive-sandbox',{},outer(professional));
    expect(scenes.text).toContain('测试冷机');
    expect(scenes.text).not.toMatch(/私有脚本|recSandbox/);
    const drill=await read('ali-drill-review',{},outer(administrator));
    expect(drill.text).toContain('测试演练');
    expect(drill.text).not.toMatch(/禁列名单|recSecret|example.invalid/);
    const guide=await read('cross-guides',{});
    expect(guide.text).toContain('检查标识');
    expect(guide.text).not.toContain('recGuide');
  });

  it('filters site risk by discovery or closure rather than the month displayed by the dashboard',async () => {
    siteRisk={month:'2026-11',issues:[
      {building:'A楼',description:'本月发现',status:'rectifying',discoveredAt:'2026-10-31T16:30:00Z'},
      {building:'A楼',description:'本月闭环',status:'completed',discoveredAt:'2026-10-01',closedAt:'2026-11-12'},
    ]};
    const result=await read('site-risk',{month:'2026-11'},outer(administrator));
    expect(result.text).toContain('本月发现');
    expect(result.text).not.toContain('本月闭环');
    const closed=await read('site-risk',{month:'2026-11',status:'已整改'},outer(administrator));
    expect(closed.text).toContain('本月闭环');
    expect(closed.text).not.toContain('本月发现');
  });
  it('matches the status on authorized purchase rows without displaying unfiltered summary totals',async () => {
    purchase={requests:[{title:'夹具甲',building:'A楼',statusLabel:'待下单'},{title:'夹具乙',building:'A楼',statusLabel:'已签收'},{title:'未核实状态',building:'A楼'}],
      summary:{totalRequests:350}};
    const r=await read('purchase-orders',{status:'待下单'});
    expect(r.text).toContain('夹具甲');
    expect(r.source.status).toBe('partial');
    expect(r.text).not.toMatch(/夹具乙|未核实状态|350/);
  });
  it('requires a full authorized unique equipment directory and checks returned detail identity',async () => {
    const asset={id:'private-device-id',name:'测试冷却泵',code:'P1234',building:'A楼'};
    devices={status:'ready',stale:false,devices:[{asset}]};
    history={assetId:asset.id,status:'ready',items:[{repairNumber:'R-1',faultAt:'2026-12-01',status:'已维修'}]};
    const q={keyword:'P1234',building:'A楼',month:'2026-12'};
    const result=await read('equipment-history',q);
    expect(['ok','partial']).toContain(result.source.status);
    expect(result.text).toContain('已维修');
    expect(result.text).not.toContain(asset.id);
    expect(detailCalled).toEqual([asset.id]);
    history={assetId:'unrelated',items:[{name:'不得返回'}]};
    expect((await read('equipment-history',q)).source.status).toBe('unavailable');
    for (const changes of [{stale:true},{devices:[{asset},{asset:{...asset,id:'other'}}]}]) {
      devices={status:'ready',devices:[{asset}],...changes}; detailCalled=[];
      expect((await read('equipment-history',q)).source.status).toBe('partial');
      expect(detailCalled).toEqual([]);
    }
    devices={status:'ready',stale:false,devices:[{asset:{...asset,id:'foreign-device',building:'B楼'}}]};
    history={assetId:'foreign-device',status:'ready',items:[{repairNumber:'R-SECRET',faultAt:'2026-12-01',status:'异楼维修记录'}]};
    expect((await read('equipment-history',{keyword:'P1234',month:'2026-12'})).text).not.toMatch(/foreign-device|异楼维修记录|R-SECRET/);
    expect(detailCalled).toEqual([]);
  });
  it('resolves people by an authorized directory row, keeps profile fields private and independently guards the second GET',async () => {
    profiles={organizations:[{recordId:'fixture-record',supervisorText:'测试姓名',code:'E100',buildingsSpecialties:['A楼/电气']}]};
    person={profile:{recordId:'fixture-record',name:'测试姓名',position:'值班长',phone:'010-12345678',email:'u@example.invalid',certificates:[]}};
    const query={keyword:'测试姓名',building:'A楼'};
    const r=await read('organization-profile-detail',query,outer(administrator));
    expect(r.text).toContain('值班长');
    expect(r.text).not.toMatch(/fixture-record|example.invalid|12345678/);
    expect(detailCalled).toEqual(['fixture-record']);
    const renewCalls=access.renew.mock.calls.length;
    expect(renewCalls).toBe(2);
    detailCalled=[];
    access.renew.mockImplementationOnce(()=>identity(administrator)).mockReturnValueOnce(null);
    expect((await read('organization-profile-detail',query,outer(administrator))).source.status).toBe('denied');
    expect(detailCalled).toEqual([]);
  });
  it.each([12,20])('every native page is displayed, including when the source enforces a minimum of %i rows', async minimum => {
    const all=Array.from({length:37},(_,i)=>({name:'编号#'+String(i+1).padStart(3,'0'),building:'A楼'}));
    inventoryResult=(req,res)=>{
      const pageSize=Math.max(minimum,Number(req.query.pageSize));
      const totalPages=Math.ceil(all.length/pageSize);
      const page=Math.min(totalPages,Number(req.query.page));
      res.json({items:all.slice((page-1)*pageSize,page*pageSize),page,pageSize,totalPages,total:all.length});
    };
    const ids:string[]=[];
    const pages=Math.ceil(all.length/minimum);
    for (let page=1;page<=pages;page++) {
      const result=await read('inventory-ledger',{page},outer(administrator));
      expect(result.text).toContain(`来源第 ${page} 页 / 共 ${pages} 页`);
      ids.push(...(result.text.match(/编号#\d{3}/g) || []));
    }
    expect(ids).toEqual(all.map(r=>r.name));
    const beyond=await read('inventory-ledger',{page:pages+1},outer(administrator));
    expect(beyond.source.note).toContain('末页');
    expect(beyond.text).not.toMatch(/编号#\d{3}/);
  });
  it('scans all rows of an unpaginated bounded response before keyword matching and paginates matching rows',async () => {
    const requests=Array.from({length:625},(_,i)=>({requestCode:'ABC'+String(i+1).padStart(4,'0'),title:i%2?'其他':'测试阀门',building:'A楼'}));
    purchase={requests,summary:{totalRequests:requests.length}};
    const one=await read('purchase-orders',{keyword:'ABC0601'});
    expect(one.text).toContain('ABC0601');
    expect(one.text).toContain('匹配 1 条');
    const first=await read('purchase-orders',{keyword:'测试阀门'});
    const second=await read('purchase-orders',{keyword:'测试阀门',page:2});
    expect(first.text).toContain('匹配 313 条');
    expect(first.text).toContain('ABC0023');
    expect(first.text).not.toContain('ABC0025');
    expect(second.text).toContain('筛选结果第 2 页 / 共 27 页');
    expect(second.text).toContain('ABC0025');
    expect(second.text).not.toContain('ABC0023');
    const last=await read('purchase-orders',{keyword:'测试阀门',page:27});
    expect(last.text).toContain('ABC0625');
    expect(last.text).not.toContain('下一页');
    const beyond=await read('purchase-orders',{keyword:'测试阀门',page:28});
    expect(beyond.text).toContain('末页为第 27 页');
  });
  it('marks local exact filtering on a native page as incomplete while later source pages can have a match',async () => {
    inventoryResult=(req,res)=>res.json({items:Number(req.query.page)===1 ? [{sku:'C40190'}] : [{sku:'C4019'}],pageSize:12,page:Number(req.query.page),total:13});
    const first=await read('inventory-ledger',{keyword:'C4019'},outer(administrator));
    expect(first.text).toContain('匹配 0 条');
    expect(first.source.note).toContain('全源匹配数未核对');
    expect(first.text).toContain('下一页');
    expect((await read('inventory-ledger',{keyword:'C4019',page:2},outer(administrator))).text).toContain('物品类别号 C4019');
  });
  it.each(['from/through','startDate/endDate','start/end','partial'] as const)('reads leave/overtime rows from the declared %s range',async shape=>{
    const from='2026-11-01',through='2026-11-30';
    const range=shape==='from/through'?{from,through}:shape==='startDate/endDate'?{startDate:from,endDate:through}:
      shape==='partial'?{from}:{start:from,end:through};
    hours={range,people:[{name:'合成人员',building:'D楼',details:{
      leave:[{recordId:'test-leave',date:'2026-11-03',hours:4,leaveType:'年假',travel:false}],
      overtime:[{recordId:'test-overtime',startAt:'2026-11-04T10:00:00Z',hours:3,disposition:'调休'}],
    }}]};
    const q={month:'2026-11',building:'D楼'};
    const leave=await read('leave-hour-details',q,outer(administrator));
    expect(leave.text).toContain('工时 4');
    const overtime=await read('overtime-hour-details',q,outer(administrator));
    expect(overtime.text).toContain('工时 3');
    expect(observed?.query).toMatchObject({from,through});
    expect(leave.source.status).toBe(shape==='partial'?'partial':'ok');
    hours={range:{from:'2026-10-01',through},people:[]};
    expect((await read('leave-hour-details',q,outer(administrator))).text).toContain('区间不一致');
  });
  it('labels stale and partial procurement and threshold snapshots even when records are returned',async()=>{
    for (const status of ['stale','partial','refreshPending']) {
      purchase=Object.assign({requests:[{title:'测试采购记录',building:'A楼'}],summary:{totalRequests:1}},
        status==='refreshPending'?{refreshPending:true}:{refreshState:status});
      const result=await read('purchase-orders');
      expect(result.source.status).toBe('partial');
      expect(result.text).toContain('测试采购记录');
    }
    for (const state of ['loading','error']) {
      thresholds={sourceSync:{state},updatedAt:'2026-12-01T04:00:00Z',records:[{device:'测试阈值'}]};
      const result=await read('threshold-records',{},outer(administrator));
      expect(result.source.status).toBe('partial');
      expect(result.text).toContain('来源更新时间');
      expect(result.text).toContain('测试阈值');
    }
  });
});
