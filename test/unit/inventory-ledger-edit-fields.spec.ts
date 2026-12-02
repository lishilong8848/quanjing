import { getWarehouseInventoryLocationFieldName } from '../../server/common/config/warehouse-inventory-location.config';
import {
  encodeInventoryLedgerEditValue,
  inventoryLedgerEditFields,
} from '../../server/modules/inventory-management/inventory-ledger-edit-fields';
import type { InventoryWorkflowFieldSchema } from '../../server/modules/inventory-management/inventory-workflow.gateway';

const schema = (fieldName: string, type: number, optionNames?: string[]): InventoryWorkflowFieldSchema => ({
  fieldName, type, uiType: '', writable: type >= 1 && type <= 4, optionNames,
});

it('offers native ledger fields without exposing the inventory key, formula or fallback location', () => {
  const location = getWarehouseInventoryLocationFieldName();
  const fields = inventoryLedgerEditFields({
    record_id: 'recLedgerFixture',
    fields: {
      物品类别号: 'B2010',
      楼栋: 'B楼',
      名称: '工具',
      '规格型号、设备序列号': [{ text: 'AB/CD' }, { text: ',A1' }],
      [location]: 'B-01',
      入库存放位置: '旧库位',
      剩余库存: 8,
      最小库存量: 2,
    },
  }, [
    schema('物品类别号', 1),
    schema('楼栋', 3, ['B楼']),
    schema('名称', 3, ['工具', '备件']),
    schema('规格型号、设备序列号', 1),
    schema(location, 3, ['B-01', 'B-02']),
    schema('入库存放位置', 1),
    schema('剩余库存', 20),
    schema('最小库存量', 2),
  ]);

  expect(fields).toEqual([
    { key: '名称', label: '物品名称', input: 'select', value: '工具', options: ['工具', '备件'], required: true },
    { key: '规格型号、设备序列号', label: '规格型号 / 设备序列号', input: 'text', value: 'AB/CD,A1', required: true },
    { key: location, label: '存放位置', input: 'select', directory: 'storage-location', value: 'B-01', options: ['B-01', 'B-02'], required: true },
    { key: '最小库存量', label: '最小库存量', input: 'number', value: 2 },
  ]);
});

it('preserves the native single- or multi-select shape for the warehouse zone', () => {
  const record = { record_id: 'recLedgerFixture', fields: { 库内外: ['库外'] } };
  const multiSelect = [schema('库内外', 4)];
  expect(inventoryLedgerEditFields(record, multiSelect)).toEqual([
    { key: '库内外', label: '库内外', input: 'select', value: '库外', options: ['库内', '库外'] },
  ]);
  expect(encodeInventoryLedgerEditValue('库内外', '库内', multiSelect)).toEqual(['库内']);
  expect(encodeInventoryLedgerEditValue('库内外', null, multiSelect)).toEqual([]);
  expect(encodeInventoryLedgerEditValue('库内外', '库内', [schema('库内外', 3)])).toEqual('库内');
});
