import { planAssistantBusinessQuery } from '../../server/modules/bitable-sync/nantong-assistant-query';
import { analyzeAssistantData } from '../../server/modules/bitable-sync/nantong-assistant-analysis';
import { NANTONG_ASSISTANT_BUSINESS_SOURCES as catalog } from '../../shared/nantong-assistant-business-sources';
import type { NantongAssistantBusinessQuery as Query } from '../../shared/nantong-assistant.interface';

const now = new Date('2026-12-31T16:00:00Z');
const ask = (question:string) => planAssistantBusinessQuery([{role:'user',content:question}],catalog,[],undefined,now);
function parsed(question:string) {
  const plan = ask(question);
  if (plan.kind !== 'read') throw new Error(question + ' => ' + plan.kind);
  return { source:plan.sources[0], query:plan.query };
}
describe('按业务权限核对全景明细', () => {
  it.each([
    ['D楼昨日迟到','attendance-history'],['H楼上周早退','attendance-history'],
    ['C楼昨天未打卡的人','attendance-history'],['本月已补卡','attendance-history'],
    ['已确认加班','overtime-hour-details'],['D楼昨天请假替班安排','shift-leave-assignments'],
    ['本月互查互纠数据','cross-inspection'],['本月互查变更类的检查项和问题等级','cross-inspection'],
    ['发布台账目录','publication-table'],['文件发布预存台账','publication-presets'],
    ['阿里演练问题归集','ali-drill-review'],['H楼库位目录','inventory-storage-locations'],
    ['D楼设备台账生命周期','ledger-lifecycle'],['实境沙盘场景目录','immersive-sandbox'],
    ['阿里月报','ali-report'], ['现场风险检查销项率','site-risk'],
  ])('%s 不引入额外的关键词', (question,id) => {
    const {source,query} = parsed(question);
    expect(source.id).toBe(id);
    expect(query.keyword).toBeUndefined();
  });

  it('按类型、状态和真实关键词查询，原单不猜审批结果', () => {
    expect(parsed('本月互查“消防”演练类待验收').query).toMatchObject({keyword:'消防',inspectionType:'演练',status:'待验收'});
    expect(parsed('查D楼张三的请假工时').query).toMatchObject({building:'D楼',keyword:'张三'});
    expect(parsed('哪些互查没销项').query.status).toBe('未销项');
    expect(parsed('查请假原单').source.read).toBeNull();
    expect(parsed('查自己的加班审批进度').source.read).toBeNull();
    expect(parsed('追溯采购单 CG261120-601 的签收和入库库存').query).toMatchObject({keyword:'CG261120-601',purchaseTrace:true});
  });

  it('以北京时间划分跨年月度，限制跨度，不将引号内的业务词当成指令', () => {
    expect(parsed('对比A、B、H楼本月互查销项率环比').query.analysis).toMatchObject({months:['2026-12','2027-01'], buildings:['A楼','B楼','H楼']});
    expect(parsed('考核通过率同比').query.analysis?.months).toEqual(['2026-01','2027-01']);
    expect(parsed('互查近3个月趋势').query.analysis?.months).toEqual(['2026-11','2026-12','2027-01']);
    expect(parsed('2026年11月至2027年1月互查趋势').query.analysis?.months).toEqual(['2026-11','2026-12','2027-01']);
    expect(ask('互查近20个月趋势').kind).toBe('clarify');
    expect(parsed('互查“C楼趋势”').query.analysis).toBeUndefined();
  });

  const rows = [
    {id:'recBefore',month:'2026年12月',building:'A楼',type:'演练',status:'closed'},
    {id:'recA',month:'2027年1月',building:'A楼',type:'演练',status:'verification',tag:'消防'},
    {id:'recA',month:'2027年1月',building:'A楼',type:'演练',status:'verification',tag:'消防'},
    {id:'recB',month:'2027年1月',building:'A楼',type:'演练',status:'closed'},
    {id:'recC',month:'2027年1月',building:'B楼',type:'演练',status:'unresolved',tag:'隔离专业'},
    {id:'recD',month:'2027年1月',building:'A楼',type:'其他',status:'closed'},
  ];
  it('跨月整表仅发起一次授权读取，去重、分组、分专业后计算，不根据未授权行猜测基数',async () => {
    const {source,query} = parsed('对比A楼和B楼上月和本月演练类互查销项率并分析原因');
    const read = jest.fn(async () => ({
      data:{issues:rows,summary:{total:9999}},actual:new Map([['month','2026-12']]),detail:false,
      scope:(r:Record<string,unknown>) => r.building === 'A楼',
    }));
    const r = await analyzeAssistantData(source,query,read);
    expect(read).toHaveBeenCalledTimes(1);
    expect(r.answer).toContain('已销项 1/2，销项率 50%');
    expect(r.answer).toContain('-50个百分点');
    expect(r.answer).toContain('待验收 1');
    expect(r.answer).toContain('消防 1');
    expect(r.answer).toContain('B楼\n2026-12 无可核对明细');
    expect(r.answer).not.toMatch(/隔离专业|9999|recA/);
  });

  it('历史遗留逐月复核，不用本月遗留表倒推上月',async () => {
    const {source,query} = parsed('A楼互查历史遗留问题环比');
    const read = jest.fn(async (_id:string,q:Query) => ({
      data:{issues:rows,selectedMonth:q.month,legacyIssues:[rows[0]]},actual:new Map([['month',q.month!]]),detail:false,
    }));
    const r = await analyzeAssistantData(source,query,read);
    expect(read).toHaveBeenCalledTimes(2);
    expect(r.answer).toContain('2027-01 1项');
    expect(r.answer).not.toContain('销项率');
  });

  it('培训按有效人次加权，待考核、未签到和计划占位不混算',async () => {
    const {source,query} = parsed('培训考核通过率环比，分析原因');
    const read = async (_id:string,q:Query) => ({
      data:{month:q.month,details:{participants:[
        {building:'A楼',assessments:[{signedIn:true,status:'passed'}]},
        {building:'B楼',assessments:[{signedIn:true,status:'pending'},{signedIn:true,status:q.month === '2026-12' ? 'pending':'passed'},
          {signedIn:false,status:'absent'},{signedIn:false,status:'absent',plannedOnly:true}]},
      ]}},actual:new Map([['month',q.month!]]),detail:false,
    });
    const r = await analyzeAssistantData(source,query,read);
    expect(r.answer).toContain('应训 4 人次，培训完成率 75%，考核通过率 50%');
    expect(r.answer).toContain('未签到 1，待考核 1');
    expect(r.answer).toContain('+25个百分点');
  });

  it('追问沿用用户选择的基准月，不能移到当前月', () => {
    const result = planAssistantBusinessQuery([{role:'user',content:'2025年12月D楼互查问题'},
      {role:'user',content:'环比呢？'}],catalog,['cross-inspection'],undefined,now);
    expect(result).toMatchObject({kind:'read',query:{building:'D楼',analysis:{months:['2025-11','2025-12']}}});
    expect(parsed('查看本月互查中问题提出人是张三的整改进度').query).toMatchObject({proposer:'张三'});
    expect(parsed('本月各楼互查待整改和待验收各有多少').query.status).toBeUndefined();
  });

  it('当前库存对比不推算历史余额，精确匹配楼栋和物品类别号',async () => {
    const {source,query}=parsed('对比A、B楼 C4019 的库存');
    const read = jest.fn(async () => ({
      actual:new Map([['keyword','C4019']]),detail:false,
      data:{items:[{sku:'C4019',building:'A楼',unit:'箱',quantity:5},
        {sku:'C40190',building:'B楼',unit:'箱',quantity:18},{sku:'C4019',building:'B楼',unit:'箱',quantity:3}],total:3},
    }));
    const r = await analyzeAssistantData(source,query,read);
    expect(r.answer).toContain('5箱');
    expect(r.answer).toContain('3箱');
    expect(r.answer).not.toContain('18箱');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('现场整改率只计算已完成和整改中，与互查口径区分',async () => {
    const {source,query}=parsed('2026年12月现场风险检查整改率环比');
    const read = jest.fn(async () => ({
      actual:new Map([['month','2026-11']]),detail:false,
      data:{month:'2026-11',issues:['completed','rectifying','suspended','unknown'].map(status => ({
        status,building:'D楼',discoveredAt:'2026-12-01',
      }))},
    }));
    const r = await analyzeAssistantData(source,query,read);
    expect(r.answer).toContain('已整改 1/2，整改率 50%');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('缺失、过期、截断或没有权限的月份均不参与差值计算', async () => {
    const {source,query}=parsed('A楼本月互查环比');
    for (const invalid of [null,{issues:rows,stale:true},{issues:rows,partial:true},{issues:rows,totalPages:3},{issues:rows,month:'2026-05'}]) {
      const result = await analyzeAssistantData(source,query,async () => invalid === null ? null :
        {data:invalid,detail:false,actual:new Map([['month','2026-12']])});
      expect(result.answer).not.toMatch(/个百分点|已销项/);
      expect(result.sources?.[0].status).not.toBe('ok');
    }
    const snapshot = parsed('H楼库存台账近3个月趋势');
    const read = jest.fn();
    expect((await analyzeAssistantData(snapshot.source,snapshot.query,read)).answer).toContain('不能可靠');
    expect(read).not.toHaveBeenCalled();
  });
});
