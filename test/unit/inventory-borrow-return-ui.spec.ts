jest.mock('@lark-apaas/client-toolkit/logger', () => ({logger:{error:jest.fn()}}), {virtual:true});
jest.mock('@lark-apaas/client-toolkit/utils/getAxiosForBackend', () => ({axiosForBackend:jest.fn()}), {virtual:true});
import { axiosForBackend } from '@lark-apaas/client-toolkit/utils/getAxiosForBackend';
import { inventoryBorrowReturn } from '../../client/src/api';
import { buildBorrowReturnSubmission, readBorrowReturnSubmission } from '../../client/src/pages/InventoryManagement/InventoryBorrowReturnDialog';
import type { InventoryBorrowReturnDetail } from '../../shared/inventory-borrow-return';

const detail: InventoryBorrowReturnDetail = {
  recordId:'recTransfer', revision:'v1', stage:'awaiting-return', actions:['report-return','extend'],
  sourceBuilding:'E楼', destinationBuilding:'D楼', itemName:'灯具', quantity:8, unit:'个', sku:'A2078',
  expectedReturnAt:'2026-11-26T01:00:00Z',returnedAt:null,confirmedAt:null,
};
const now=Date.parse('2026-11-26T07:00:00Z');

describe('借调双边归还页面', () => {
  it('缺少入账凭证的历史记录只能查看，即使旧页面保留了可操作列表', () => {
    expect(()=>buildBorrowReturnSubmission({...detail, legacyReadOnly:true},'extend','2026-11-29T09:30',now)).toThrow('权限已变化');
  });
  it('按北京时间校验归还与延期日期，只发送当前分支的字段', () => {
    const returned=buildBorrowReturnSubmission(detail,'report-return','2026-11-26T11:55',now);
    expect(returned).toMatchObject({revision:'v1',returnedAt:'2026-11-26T03:55:00.000Z'});
    expect(returned).not.toHaveProperty('expectedReturnAt');
    expect(()=>buildBorrowReturnSubmission(detail,'report-return','2026-11-26T16:00',now)).toThrow('晚于当前');
    expect(()=>buildBorrowReturnSubmission(detail,'extend','2026-11-26T08:58',now)).toThrow('新的预计');
    expect(()=>buildBorrowReturnSubmission(detail,'extend','2027-02-30T08:58',now)).toThrow('请填写');
    expect(buildBorrowReturnSubmission({...detail,expectedReturnAt:'2026-12-15T08:00:00Z'},'extend','2026-12-05T09:00',now))
      .toHaveProperty('expectedReturnAt','2026-12-05T01:00:00.000Z');
    expect(buildBorrowReturnSubmission(detail,'extend','2026-12-01T00:01',now))
      .toMatchObject({expectedReturnAt:'2026-11-30T16:01:00.000Z',action:'extend'});
  });
  it('两栋和每个阶段只可使用服务端授予的操作', () => {
    expect(()=>buildBorrowReturnSubmission({...detail,actions:[]},'extend','',now)).toThrow('权限');
    expect(()=>buildBorrowReturnSubmission(detail,'confirm-receipt','',now)).toThrow('权限');
    expect(()=>buildBorrowReturnSubmission({...detail,stage:'completed'},'extend','',now)).toThrow('权限');
    const source={...detail,stage:'awaiting-receipt' as const,actions:['confirm-receipt' as const,'extend' as const]};
    expect(buildBorrowReturnSubmission(source,'confirm-receipt','',now)).toEqual({action:'confirm-receipt',revision:'v1',clientMutationId:expect.any(String)});
  });
  it('核对原提交保留标识、版本和时间，拒绝无法识别的本地申请', () => {
    const previous=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
    const values=new Map<string,string>();
    Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{getItem:(key:string)=>values.get(key)??null}});
    try {
      expect(readBorrowReturnSubmission('D:recTransfer')).toBeNull();
      const submission=buildBorrowReturnSubmission(detail,'report-return','2026-11-26T11:55',now);
      values.set('D:recTransfer',JSON.stringify(submission));
      expect(readBorrowReturnSubmission('D:recTransfer')).toEqual(submission);
      expect(readBorrowReturnSubmission('E:recTransfer')).toBeNull();
      values.set('D:recTransfer',JSON.stringify({...submission,returnedAt:'invalid'}));
      expect(()=>readBorrowReturnSubmission('D:recTransfer')).toThrow('原提交');
    } finally {
      if(previous)Object.defineProperty(globalThis,'sessionStorage',previous);
      else Reflect.deleteProperty(globalThis,'sessionStorage');
    }
  });
  it('深链只读取指定借调，驳回不匹配的回执和无效日期', async () => {
    const http=jest.mocked(axiosForBackend);
    http.mockResolvedValueOnce({data: detail});
    await expect(inventoryBorrowReturn(detail.recordId)).resolves.toEqual(detail);
    expect(http).toHaveBeenCalledWith(expect.objectContaining({url:'/api/inventory-management/borrows/recTransfer/return',method:'GET'}));
    http.mockResolvedValueOnce({data:{...detail,recordId:'recOther'}});
    await expect(inventoryBorrowReturn(detail.recordId,buildBorrowReturnSubmission(detail,'extend','2026-12-01T00:01',now))).rejects.toThrow('回执未确认');
    http.mockResolvedValueOnce({data:{...detail,confirmedAt:'unknown'}});
    await expect(inventoryBorrowReturn(detail.recordId)).rejects.toThrow('详情不完整');
    await expect(inventoryBorrowReturn('../another')).rejects.toThrow('编号无效');
  });
});
