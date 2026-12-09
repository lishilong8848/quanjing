import { BadRequestException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import {
  fetchBitableRecords,
  getTenantAccessToken,
  invalidateBitableRecordCache,
} from '../../server/common/feishu/bitable-direct-read';
import {
  EQUIPMENT_INSPECTION_FIELDS,
  EQUIPMENT_INSPECTION_TABLE,
  EQUIPMENT_REPAIR_BASE,
  EQUIPMENT_REPAIR_FIELDS,
  EQUIPMENT_REPAIR_TABLE,
  EquipmentRepairLinkGateway,
} from '../../server/modules/equipment-lifecycle/equipment-repair-link.gateway';

jest.mock('../../server/common/feishu/bitable-direct-read', () => ({
  ...jest.requireActual('../../server/common/feishu/bitable-direct-read'),
  fetchBitableRecords: jest.fn(),
  getTenantAccessToken: jest.fn(),
  invalidateBitableRecordCache: jest.fn(),
}));

const repairId = 'recRepairOne';
const inspectionId = 'recInspectionOne';
const readEnvelope = (id: string, fieldNames: readonly string[], cells: Record<string, unknown>) => ({
  data: {
    code: 0,
    data: {
      record_id_list: [id],
      fields: [...fieldNames].reverse(),
      data: [[...fieldNames].reverse().map(name => cells[name] ?? null)],
    },
  },
});

describe('equipment repair link gateway', () => {
  const http = { axiosRef: { post: jest.fn(), put: jest.fn() } };
  const gateway = new EquipmentRepairLinkGateway(http as never);

  beforeEach(() => {
    jest.resetAllMocks();
    jest.mocked(getTenantAccessToken).mockResolvedValue('test-tenant');
  });

  it('projects inspection records and returns only completed candidates', async () => {
    jest.mocked(fetchBitableRecords).mockResolvedValue([
      { record_id: inspectionId, fields: { 检修状态: '结束' } },
      { record_id: 'recActive', fields: { 检修状态: '开始' } },
    ]);
    expect(await gateway.listInspections()).toEqual([
      { record_id: inspectionId, fields: { 检修状态: '结束' } },
    ]);
    expect(fetchBitableRecords).toHaveBeenCalledWith(http, expect.objectContaining({
      appToken: EQUIPMENT_REPAIR_BASE,
      tableId: EQUIPMENT_INSPECTION_TABLE,
      fieldNames: EQUIPMENT_INSPECTION_FIELDS,
      strict: true,
      allowStale: false,
    }));
  });

  it('reads exact v3 rows including the formal workflow and native relation', async () => {
    http.axiosRef.post
      .mockResolvedValueOnce(readEnvelope(repairId, EQUIPMENT_REPAIR_FIELDS, {
        流程: '维修中',
        设备检修关联: [{ id: inspectionId }],
      }))
      .mockResolvedValueOnce(readEnvelope(inspectionId, EQUIPMENT_INSPECTION_FIELDS, {
        '名称（标题）': '模拟检修',
        检修状态: '结束',
      }));
    await expect(gateway.readRepair(repairId)).resolves.toMatchObject({
      record_id: repairId,
      fields: { 流程: '维修中', 设备检修关联: [{ id: inspectionId }] },
    });
    await expect(gateway.readInspection(inspectionId)).resolves.toMatchObject({
      record_id: inspectionId,
      fields: { '名称（标题）': '模拟检修', 检修状态: '结束' },
    });
    expect(http.axiosRef.post).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining(`/v3/bases/${EQUIPMENT_REPAIR_BASE}/tables/${EQUIPMENT_REPAIR_TABLE}/records/batch_get`),
      { record_id_list: [repairId], select_fields: EQUIPMENT_REPAIR_FIELDS },
      expect.objectContaining({ maxRedirects: 0 }),
    );
    expect(http.axiosRef.post).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining(`/tables/${EQUIPMENT_INSPECTION_TABLE}/records/batch_get`),
      { record_id_list: [inspectionId], select_fields: EQUIPMENT_INSPECTION_FIELDS },
      expect.anything(),
    );
  });

  it('distinguishes a missing row from invalid or mislabeled response data', async () => {
    http.axiosRef.post
      .mockResolvedValueOnce({ data: { code: 0, data: { record_not_found: [repairId], record_id_list: [repairId] } } })
      .mockResolvedValueOnce(readEnvelope('recWrongRecord', EQUIPMENT_REPAIR_FIELDS, {}));
    await expect(gateway.readRepair(repairId)).rejects.toBeInstanceOf(NotFoundException);
    await expect(gateway.readRepair(repairId)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('updates the existing relation and writable cells with the v1 native-link wire shape', async () => {
    const fields = {
      设备检修关联: [inspectionId],
      '维修结束时间（2026）-L': Date.parse('2026-11-30T18:00:00+08:00'),
      '维修进展描述-L': '模拟更换损坏的模块',
    };
    http.axiosRef.put.mockResolvedValue({ data: { code: 0 } });
    await gateway.updateRepair(repairId, fields);
    expect(http.axiosRef.put).toHaveBeenCalledWith(
      expect.stringContaining(`/v1/apps/${EQUIPMENT_REPAIR_BASE}/tables/${EQUIPMENT_REPAIR_TABLE}/records/${repairId}`),
      { fields },
      expect.objectContaining({ maxRedirects: 0 }),
    );
    expect(invalidateBitableRecordCache).toHaveBeenCalledWith({
      appToken: EQUIPMENT_REPAIR_BASE,
      tableId: EQUIPMENT_INSPECTION_TABLE,
      deletePersisted: true,
    });
  });

  it('writes only the three confirmed binding fields for an existing repair', async () => {
    const fields = { 台账关联状态: '已关联', 关联台账记录ID: 'recAssetOne', 台账关联说明: '设备台账前端人工确认' };
    http.axiosRef.put.mockResolvedValue({ data: { code: 0 } });
    await gateway.updateRepair(repairId, fields);
    expect(http.axiosRef.put).toHaveBeenCalledWith(expect.stringContaining(`/records/${repairId}`), { fields }, expect.anything());
    expect(invalidateBitableRecordCache).toHaveBeenCalledTimes(1);
    await expect(gateway.updateRepair(repairId, { ...fields, 流程: '维修完成' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(gateway.updateRepair(repairId, { ...fields, 关联台账记录ID: 'unverified' })).rejects.toBeInstanceOf(BadRequestException);
    expect(http.axiosRef.put).toHaveBeenCalledTimes(1);
  });

  it('writes multiple verified ledger IDs as one text field and never sends malformed or duplicate IDs', async () => {
    const fields = { 台账关联状态: '已关联', 关联台账记录ID: 'recAssetOne,recAssetTwo', 台账关联说明: '设备台账前端人工确认' };
    http.axiosRef.put.mockResolvedValue({ data: { code: 0 } });
    await gateway.updateRepair(repairId, fields);
    expect(http.axiosRef.put).toHaveBeenCalledWith(expect.stringContaining(`/records/${repairId}`), { fields }, expect.anything());
    for (const id of ['recAssetOne,', 'recAssetOne,invalid', 'recAssetOne,recAssetOne', ['recAssetOne', 'recAssetTwo']]) {
      await expect(gateway.updateRepair(repairId, { ...fields, 关联台账记录ID: id })).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(http.axiosRef.put).toHaveBeenCalledTimes(1);
  });

  it.each([
    { 流程: '维修完成' },
    { 台账关联状态: '已关联' },
    { 设备检修关联: [{ id: inspectionId }] },
    { '维修开始时间-L': '2026-11-30' },
  ])('refuses unsupported writable cells before contacting Feishu (%j)', async fields => {
    await expect(gateway.updateRepair(repairId, fields)).rejects.toBeInstanceOf(BadRequestException);
    expect(getTenantAccessToken).not.toHaveBeenCalled();
    expect(http.axiosRef.put).not.toHaveBeenCalled();
  });
});
