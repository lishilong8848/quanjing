import {
  equipmentRepairAssetIds,
  matchEquipmentRepair,
  mapEquipmentRepair,
} from '../../server/modules/equipment-lifecycle/equipment-history.model';
import { mapLedgerRecords } from '../../server/modules/equipment-lifecycle/equipment-ledger.model';

const ledger = (quantity: number | null = 1) =>
  mapLedgerRecords([
    {
      record_id: 'recAssetA',
      fields: {
        机楼: 'A楼',
        设备编号: 'A-311-CRAH-01',
        设备名称: '水冷空调',
        数量: quantity,
      },
    },
  ]);
const repair = (patch: Record<string, unknown> = {}) => ({
  record_id: 'repair-1',
  fields: {
    维修单号: '20261002-1',
    设备编号: 'A-311-CRAH-01',
    '设备编号-L': 'A-311-CRAH-01',
    '设备名称-L': '水冷型精密空调',
    '所属数据中心/楼栋-使用-L': '南通A楼',
    '流程-L': '维修完成',
    台账关联状态: '已关联',
    关联台账记录ID: 'recAssetA',
    ...patch,
  },
});

describe('two-table equipment repair identity', () => {
  it('matches only the uniquely identified single device', () =>
    expect(
      matchEquipmentRepair(ledger(), [repair()]).get('repair-1')?.assetId,
    ).toBe('recAssetA'));
  it.each([null, 0])('rejects missing or zero quantity %s', (quantity) =>
    expect(
      matchEquipmentRepair(ledger(quantity), [repair()]).get('repair-1')
        ?.assetId,
    ).toBeNull(),
  );
  it('rejects duplicate same-floor codes', () =>
    expect(
      matchEquipmentRepair(
        [...ledger(), { ...ledger()[0], id: 'duplicate' }],
        [repair()],
        false,
      ).get('repair-1')?.assetId,
    ).toBeNull());
  it('does not match another building', () =>
    expect(
      matchEquipmentRepair(ledger(), [
        repair({ '所属数据中心/楼栋-使用-L': 'B楼' }),
      ], false).get('repair-1')?.assetId,
    ).toBeNull());
  it('does not select a device using the superseded number when the current number differs', () =>
    expect(
      matchEquipmentRepair(ledger(), [
        repair({ '设备编号-L': 'A-311-CRAH-02' }),
      ], false).get('repair-1')?.assetId,
    ).toBeNull());
  it('preserves suffixes and leading zeroes', () =>
    expect(
      matchEquipmentRepair(ledger(), [
        repair({ 设备编号: 'A-311-CRAH-1', '设备编号-L': 'A-311-CRAH-1' }),
      ], false).get('repair-1')?.assetId,
    ).toBeNull());
  it('rejects a conflicting equipment name', () =>
    expect(
      matchEquipmentRepair(ledger(), [repair({ '设备名称-L': '风扇' })], false).get(
        'repair-1',
      )?.assetId,
    ).toBeNull());
  it('rejects a different complete equipment tag in fault text', () =>
    expect(
      matchEquipmentRepair(ledger(), [
        repair({ '故障发生现象描述-L': 'A-312-CRAH-01压力表故障' }),
      ], false).get('repair-1')?.assetId,
    ).toBeNull());
  it('does not use the superseded fault description to infer a match', () =>
    expect(
      matchEquipmentRepair(ledger(), [
        repair({ 故障发生现象描述: 'A-312-CRAH-01压力表故障' }),
      ], false).get('repair-1')?.assetId,
    ).toBe('recAssetA'));
  it('does not require CMDB or follow-up records', () =>
    expect(
      matchEquipmentRepair(ledger(), [
        repair({
          CMDB唯一id: [{ id: 'wrong-cmdb' }],
          维修跟进记录: [{ id: 'unused' }],
        }),
      ]).get('repair-1')?.assetId,
    ).toBe('recAssetA'));
  it('rejects stale bindings even if the new device number matches', () =>
    expect(
      matchEquipmentRepair(ledger(), [
        repair({ 关联台账记录ID: 'old-asset' }),
      ]).get('repair-1')?.assetId,
    ).toBeNull());
  it('uses the confirmed record ID when repair descriptions are incomplete or stale', () => {
    const asset = ledger()[0];
    const other = { ...asset, id: 'recAssetB' };
    const rows = [repair({
      设备编号: '',
      '设备编号-L': '',
      设备名称: '旧称',
      '所属数据中心/楼栋-使用-L': '',
      关联台账记录ID: 'recAssetB',
    })];
    expect(matchEquipmentRepair([asset, other], rows).get('repair-1')?.assetId).toBe('recAssetB');
    expect(matchEquipmentRepair([asset], rows).get('repair-1')?.assetId).toBeNull();
    expect(matchEquipmentRepair([other, other], rows).get('repair-1')?.assetId).toBeNull();
  });
  it('reads a canonical set from Feishu text fragments without inventing missing IDs', () => {
    expect(equipmentRepairAssetIds([{ type: 'text', text: 'recAssetB, ' }, { type: 'text', text: 'recAssetA' }])).toEqual(['recAssetA', 'recAssetB']);
    expect(equipmentRepairAssetIds([{ text: '  ', type: 'text' }])).toEqual([]);
    expect(equipmentRepairAssetIds(['recAssetA,', { type: 'url', text: 'recAssetB' }])).toBeNull();
    expect(equipmentRepairAssetIds('recAssetA,recAssetA')).toBeNull();
    expect(equipmentRepairAssetIds('recAssetA,,recAssetB')).toBeNull();
  });
  it('indexes each visible explicitly linked device without revealing absent or unconfirmed memberships', () => {
    const first = ledger()[0];
    const second = { ...first, id: 'recAssetB' };
    const unlinked = { ...first, id: 'recOther' };
    const rows = [repair({ 关联台账记录ID: 'recAssetB,recAssetA', 设备编号: '旧号' })];
    expect(matchEquipmentRepair([first,second,unlinked], rows).get('repair-1')).toMatchObject({ assetId: first.id, assetIds: [first.id, second.id] });
    expect(matchEquipmentRepair([second,unlinked], rows).get('repair-1')).toMatchObject({ assetId: second.id, assetIds: [second.id] });
    expect(matchEquipmentRepair([first,second], [repair({ 关联台账记录ID: 'recAssetA,recAssetB', 台账关联状态: '待确认' })]).get('repair-1')?.assetIds).toEqual([]);
  });
  it('honours a source pending-confirmation decision', () =>
    expect(
      matchEquipmentRepair(ledger(), [repair({ 台账关联状态: '待确认' })]).get(
        'repair-1',
      )?.assetId,
    ).toBeNull());
  it('allows preflight matching before writing binding metadata', () =>
    expect(
      matchEquipmentRepair(
        ledger(),
        [repair({ 台账关联状态: '', 关联台账记录ID: '' })],
        false,
      ).get('repair-1')?.assetId,
    ).toBe('recAssetA'));
  it('keeps not-started distinct from completed maintenance', () =>
    expect(mapEquipmentRepair(repair({ 流程: '维修完成', '流程-L': '未开始' })).status).toBe(
      '未开始',
    ));
  it('does not promote a missing current status from the legacy status', () =>
    expect(
      mapEquipmentRepair(repair({ 流程: '维修完成', '流程-L': undefined }))
        .status,
    ).toBe('待确认'));
  it('does not invent a date from record creation time', () =>
    expect(
      mapEquipmentRepair(repair({ 创建时间: '2026-10-02' })).faultAt,
    ).toBeNull());
});
