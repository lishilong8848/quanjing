import { ForbiddenException } from '@nestjs/common';
import { type AccessPrincipal } from '../../shared/access-control.interface';
import { canPerformBusinessAction, configurableBusinessActions, type PersonalPermissionRule } from '../../shared/business-permissions';
import { classifyBusinessRequest } from '../../shared/business-request-permission';
import type { InventoryBorrowMovementCreateRequest } from '../../shared/inventory-management.interface';
import { InventoryManagementController } from '../../server/modules/inventory-management/inventory-management.controller';
import { assertInventoryMovementScope } from '../../server/modules/inventory-management/inventory-access-policy';
import { projectInventoryMovementRows, queryInventoryMovements } from '../../server/modules/inventory-management/inventory-management.mapper';
import { readBorrowRecordTerms } from '../../server/modules/inventory-management/inventory-management.mapper';

const point = { module:'inventory', building:'E楼', specialty:'消防' } as const;
const rules = (effect:'allow'|'deny', action:'borrow'|'create'): PersonalPermissionRule =>
  ({ id:action+'-'+effect,module:'inventory',buildings:['E楼'],specialties:['消防'],actions:[action],effect });
const principal = (personalRules: PersonalPermissionRule[]):AccessPrincipal => ({
  role:'site_member',purchaseBuilding:null,personalRules,
});
const request = {type:'borrow',building:'E楼',destinationBuilding:'D楼',quantity:8,sku:'A2078'} as InventoryBorrowMovementCreateRequest;
describe('库存借调的独立权限',()=>{
  it('沿用原有办理范围，单独允许/禁止借调不影响出入库新增权限',()=>{
    expect(configurableBusinessActions('inventory')).toContain('borrow');
    const original=principal([rules('allow','create')]);
    expect(canPerformBusinessAction(original,{...point,action:'borrow'})).toBe(true);
    expect(canPerformBusinessAction(original,{...point,action:'borrow',building:'D楼'})).toBe(false);
    const onlyBorrow=principal([rules('deny','create'),rules('allow','borrow')]);
    expect(canPerformBusinessAction(onlyBorrow,{...point,action:'borrow'})).toBe(true);
    expect(canPerformBusinessAction(onlyBorrow,{...point,action:'create'})).toBe(false);
    expect(canPerformBusinessAction(onlyBorrow,{...point,action:'delete'})).toBe(false);
    const denied=principal([rules('allow','create'),rules('deny','borrow')]);
    expect(canPerformBusinessAction(denied,{...point,action:'borrow'})).toBe(false);
    expect(canPerformBusinessAction(denied,{...point,action:'create'})).toBe(true);
  });
  it('角色的旧新增授权可沿用，个人禁借调仅覆盖配置的楼栋与专业', () => {
    const identity: AccessPrincipal = {
      role: 'site_member', purchaseBuilding: null,
      effectiveAuthorization: {
        mode: 'follow', baseline: { nativeRole: null, pages: ['/inventory-management'], rules: [{...rules('allow','create'), buildings:['E楼','D楼']}] },
        overrides: { allowPages: [], denyPages: [], rules: [rules('deny','borrow')] },
      },
    };
    expect(canPerformBusinessAction(identity, {...point, action:'borrow'})).toBe(false);
    expect(canPerformBusinessAction(identity, {...point, action:'create'})).toBe(true);
    expect(canPerformBusinessAction(identity, {...point, action:'borrow', building:'D楼'})).toBe(true);
    expect(canPerformBusinessAction(identity, {...point, action:'borrow', building:['D楼','E楼']})).toBe(false);
  });
  it('来源和接收库房都能查看该笔借调，第三栋楼的库存管理员不能查看', () => {
    const source = [{ record_id:'transfer', fields:{ 借出楼栋:'E楼', 去向楼栋:'D楼', 借调数量:8, 是否需要归还:'否' } }];
    for (const building of ['E楼', 'D楼', 'A楼'] as const) {
      const viewer = { role:'inventory_admin' as const, purchaseBuilding:building };
      const rows = projectInventoryMovementRows(source, 'borrow', [], [], viewer);
      const page = queryInventoryMovements({borrow:rows}, {type:'borrow', building});
      expect(page.items.map(item=>item.recordId)).toEqual(building === 'A楼' ? [] : ['transfer']);
      if (building !== 'A楼') expect(page.items[0]).toMatchObject({status:'无需归还', expectedReturnAt:null, overdue:false});
    }
  });
  it('旧单可按明确的借入楼栋查看；去向冲突或仅出现在借调原因时，不会展示给猜测的接收楼', () => {
    const viewer: AccessPrincipal = { role:'inventory_admin', purchaseBuilding:'D楼' };
    const raw = [
      { record_id:'legacy', fields:{ 借入楼栋:'D楼' } },
      { record_id:'conflict', fields:{ 去向楼栋:'D楼', 借入楼栋:'A楼' } },
      { record_id:'multiple', fields:{ 去向楼栋:'D楼/A楼' } },
      { record_id:'reason', fields:{ 借调原因:'D楼使用' } },
    ].map(row=>({...row,fields:{...row.fields,借出楼栋:'E楼',借调数量:1}}));
    const rows = projectInventoryMovementRows(raw,'borrow',[],[],viewer);
    expect(rows.map(row=>[row.recordId,row.destinationBuilding])).toEqual([['legacy','D楼']]);
  });
  it('真实归还时间、原状态和免还标记用于同一列表，已还和免还均不计逾期', () => {
    const rows = [
      {record_id:'pending',fields:{物品状态:'待归还'}},
      {record_id:'returned',fields:{物品状态:'未归还',实际归还时间:'2026-11-26T08:00:00+08:00'}},
      {record_id:'exempt',fields:{是否需要归还:false,物品状态:'未归还'}},
      {record_id:'unknown',fields:{是否需要归还:'待核实',物品状态:'未归还'}},
    ].map(row=>({...row,fields:{...row.fields,借出楼栋:'E楼',借入楼栋:'D楼',预期归还时间:'2026-11-26T09:00:00+08:00'}}));
    const list = projectInventoryMovementRows(rows,'borrow',[],[],undefined,new Date('2026-11-26T10:00:00+08:00'));
    const page = queryInventoryMovements({borrow:list},{type:'borrow',building:'D楼'});
    expect(page.summary.overdueItems).toBe(1);
    expect(Object.fromEntries(page.items.map(row=>[row.recordId,[row.status,row.overdue]]))).toMatchObject({
      pending:['待归还',true], returned:['已归还',false], exempt:['无需归还',false], unknown:['未归还',false],
    });
  });
  it('人员、物品选项和新接口按借调授权，旧入口也核准实际请求类型',()=>{
    const base='/api/inventory-management/';
    for(const url of ['movement-options','applicant-search']){
      expect(classifyBusinessRequest(base+url+'?type=borrow','GET').permissions).toEqual([{module:'inventory',action:'borrow'}]);
    }
    expect(classifyBusinessRequest(base+'borrows','POST').permission).toEqual({module:'inventory',action:'borrow'});
    expect(classifyBusinessRequest(base+'borrows/rec123/return','POST').permission).toEqual({module:'inventory',action:'borrow'});
    expect(classifyBusinessRequest(base+'borrows/rec123/return','GET').candidatePermissions).toEqual([
      {module:'inventory',action:'read'}, {module:'inventory',action:'borrow'},
    ]);
    const borrow = {create:jest.fn().mockReturnValue('borrow')};
    const inbound = {acceptManual:jest.fn()};
    const controller = new InventoryManagementController({} as never,{} as never,{} as never,{} as never,{} as never,{} as never,{} as never,{} as never,undefined,undefined,inbound as never,undefined,borrow as never);
    const identity = {accessPrincipal:principal([rules('allow','borrow'),rules('deny','create')]),accessPrincipalFingerprint:'test-session'};
    expect(controller.createMovement(identity as never,request)).toBe('borrow');
    expect(inbound.acceptManual).not.toHaveBeenCalled();
    expect(()=>controller.createMovement(identity as never,{...request,type:'inbound'} as never)).toThrow(ForbiddenException);
    const denied = {...identity,accessPrincipal:principal([rules('allow','create'),rules('deny','borrow')])};
    expect(()=>controller.createBorrow(denied as never,request)).toThrow(ForbiddenException);
    expect(()=>controller.createMovement(denied as never,request)).toThrow(ForbiddenException);
    expect(borrow.create).toHaveBeenCalledTimes(1);
  });
  it('同一借调须双方确认，损坏凭证或仅登记实际时间不会误显示已归还',()=>{
    const t = Date.parse('2026-11-26T09:00:00+08:00');
    const row = {借调创建标识:'借调:fixture', 是否需要归还:'是', 物品状态:'未归还', 实际归还时间:t, 归还办理状态:'待借出方确认'};
    const proof = (stage:string)=>[{text:'{"v":1,"stage":'}, {text:JSON.stringify(stage)+',"revision":"r1"}'}];
    expect(readBorrowRecordTerms({...row,借调归还办理凭证:proof('awaiting-receipt')})).toMatchObject({status:'待借出方确认',outstanding:false});
    expect(readBorrowRecordTerms(row).status).toBe('归还待核对');
    expect(readBorrowRecordTerms({...row,借调归还办理凭证:'损坏'}).status).toBe('归还待核对');
    expect(readBorrowRecordTerms({...row,归还办理状态:'双方已确认归还',借调归还办理凭证:proof('completed'),物品状态:'已归还',借出方确认时间:t+1}).status).toBe('已归还');
  });
  it('授权来源楼可将借调交给其他库房，但不能动用外楼库存作来源',()=>{
    const warehouse = {role:'inventory_admin' as const, purchaseBuilding:'E楼' as const};
    expect(assertInventoryMovementScope(warehouse,request)).toBe(request);
    expect(()=>assertInventoryMovementScope(warehouse,{...request,building:'D楼',destinationBuilding:'E楼'})).toThrow(ForbiddenException);
  });
});
