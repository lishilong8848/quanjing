import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { inventoryAlertsSearch } from '../../client/src/pages/InventoryManagement/InventorySectionNav';
import InventoryManagementPage from '../../client/src/pages/InventoryManagement';
import { StocktakeDraftJournal } from '../../client/src/pages/InventoryManagement/stocktake-draft-journal';
import type { AccessPrincipal } from '../../shared/access-control.interface';

const mockPrincipal = {role:'inventory_admin',purchaseBuilding:'C楼',buildings:['C楼'],accountId:'fixture-zch',authorizationVersion:1,principalFingerprint:'fixture-zch',capabilities:{canEdit:true,canDelete:true,canForceRefresh:true},isLoading:false};
jest.mock('../../client/src/access/AccessProvider',()=>({useAccess:()=>mockPrincipal}));
jest.mock('../../client/src/api',()=>({getInventoryManagementDashboard:jest.fn(),getInventoryManagementItems:jest.fn()}));
jest.mock('../../client/src/pages/PurchaseInventoryManagement/ManagementHeader',()=>({ManagementHeader:()=>null}));
jest.mock('../../client/src/pages/InventoryManagement/InventoryMovementPage',()=>({InventoryMovementPage:()=>null}));
jest.mock('../../client/src/pages/InventoryManagement/InventoryDetailDialog',()=>({InventoryDetailDialog:()=>null}));
jest.mock('../../client/src/pages/InventoryManagement/InventoryLedgerDeleteAction',()=>({InventoryLedgerDeleteAction:()=>null}));

it.each(['sample', 'review'])('removes the old %s route parameters and exposes only inventory alerts', scope => {
  const original = new URLSearchParams({view:'stocktake', action:'execute',scope,month:'2026-12',building:'C楼',filter:'pending',theme:'compact'});
  expect(inventoryAlertsSearch(original).toString()).toBe('view=alerts&theme=compact');
  expect(original.get('scope')).toBe(scope);
  const html=renderToStaticMarkup(React.createElement(MemoryRouter, {initialEntries:['/inventory-management?'+original.toString()]}, React.createElement(InventoryManagementPage)));
  expect(html).toContain('库存预警');
  expect(html).toContain('入库管理');
  expect(html).toContain('出库管理');
  expect(html).toContain('借调管理');
  expect(html).not.toMatch(/重点抽盘|库存核盘|月度盘点进度|生成本月清单|全部记录导出/);
});
class StorageMock implements Storage {
 readonly values=new Map<string,string>();get length(){return this.values.size;}key(i:number){return [...this.values.keys()][i]??null;}
 getItem(k:string){return this.values.get(k)??null;}setItem(k:string,v:string){this.values.set(k,v);}removeItem(k:string){this.values.delete(k);}clear(){this.values.clear();}
}
function existingDrafts(): StocktakeDraftJournal {
 return new StocktakeDraftJournal(mockPrincipal as unknown as AccessPrincipal);
}
it('preserves existing draft data for migration after a journal remount or refresh',()=>{
 const storage=new StorageMock();Object.defineProperty(globalThis,'window',{value:{sessionStorage:storage},configurable:true});
 try {
  const first=existingDrafts();expect(first).toBeInstanceOf(StocktakeDraftJournal);
  const key='sample:2026-11:C楼:fixture-item-0';
  const draft={baseVersion:1,quantity:'13',person:{recordId:'recPerson',openId:'ou_person',name:'朱春华',employeeNo:'1',building:'C楼',position:'',specialty:''},note:'隔离验收草稿',dirty:true,retry:null};
  first.set(key,draft);expect(storage.length).toBe(1);
  const remounted=existingDrafts();expect(remounted).not.toBe(first);expect(remounted.get(key)).toEqual(draft);
  const refreshed=existingDrafts();expect(refreshed.get(key)).toEqual(draft);
 } finally {Reflect.deleteProperty(globalThis,'window');}
});

it('journal restoration preserves pending IDs and isolates permission/account changes',()=>{
 const storage=new StorageMock();Object.defineProperty(globalThis,'window',{value:{sessionStorage:storage},configurable:true});
 try {
  const key='sample:2026-11:C楼:fixture-item-0';
  const payload={scope:'sample' as const,month:'2026-11',building:'C楼' as const,recordId:'fixture-item-0',expectedVersion:1,actualQuantity:13,confirmer:null,note:'保留原请求'};
  const pending={baseVersion:1,quantity:'13',person:null,note:payload.note,dirty:true,retry:{signature:JSON.stringify(['draft',payload]),request:{...payload,clientMutationId:'original-request-id'}}};
  existingDrafts().set(key,pending);
  expect(existingDrafts().get(key)?.retry?.request.clientMutationId).toBe('original-request-id');
  mockPrincipal.authorizationVersion=2;
  const changed=existingDrafts();expect(changed.get(key)).toBeUndefined();expect(changed.issue(key)).toContain('权限变更');
  mockPrincipal.accountId='different-user';expect(existingDrafts().size).toBe(0);
  expect(storage.length).toBe(1);
 } finally {mockPrincipal.authorizationVersion=1;mockPrincipal.accountId='fixture-zch';Reflect.deleteProperty(globalThis,'window');}
});
