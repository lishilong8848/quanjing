import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ThresholdStore } from '../../server/modules/threshold-management/threshold.store';
import { ThresholdController } from '../../server/modules/threshold-management/threshold.controller';
import { thresholdContentFingerprint } from '../../shared/threshold-bitable';
import {
  applyThresholdOverlay,
  type ThresholdRecord,
} from '../../shared/threshold-management.interface';

const input = {
  profession: '电气',
  device: 'UPS',
  section: '输出设定',
  parameter: '电压',
  building: 'A楼',
  location: '300K UPS',
  value: '220',
  unit: 'V',
  kind: '设定',
  enabled: '',
  note: '',
};
describe('阈值持久化与幂等', () => {
  let dir: string;
  let store: ThresholdStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nt-threshold-'));
    store = new ThresholdStore(join(dir, 'records.json'), []);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  test('小助手只读已保存快照，沿用楼栋权限并保持账本字节不变', () => {
    const path = join(dir, 'records.json');
    const first = { ...input, id: 'electric-a', version: 1, updatedAt: '', source: null } as ThresholdRecord;
    const second = { ...first, id: 'electric-b', building: 'B楼' };
    const store = new ThresholdStore(path, [first, second], [], true);
    const sync = { refreshSource: jest.fn(), sourceStatus: () => ({ state: 'ready' }) };
    const controller = new ThresholdController(store, sync as never);
    const req = { accessPageRead: true, accessPrincipal: { role: 'building_admin', purchaseBuilding: 'A楼' } } as never;
    expect(() => controller.list(req, undefined, 'snapshot')).toThrow('尚无已核对的快照');
    store.mutate({ operation: 'update', clientMutationId: 'fixture-threshold', id: first.id,
      expectedVersion: 1, record: { ...first, value: '240' } }, 'fixture');
    const before = readFileSync(path);
    const snapshot = controller.list(req, undefined, 'snapshot');
    expect(snapshot.records.map(r => r.id)).toEqual(['electric-a']);
    expect(snapshot.syncResults).toBeUndefined();
    expect(readFileSync(path)).toEqual(before);
    expect(sync.refreshSource).not.toHaveBeenCalled();
  });
  test('只有管理员可以直接保存已有阈值，重复提交不重复修改', () => {
    const controller = new ThresholdController(store);
    const request = (role: string) =>
      ({ accessPrincipal: { role, accountId: 'qa' } }) as never;
    expect(() => controller.list(request('guest'))).toThrow('权限');
    expect(() =>
      controller.mutate(
        { operation: 'create', clientMutationId: 'qa-guest-1', record: input },
        request('guest'),
      ),
    ).toThrow('权限');
    expect(() =>
      controller.mutate(
        {
          operation: 'delete',
          clientMutationId: 'qa-editor-1',
          id: 'missing',
          expectedVersion: 1,
        },
        request('editor'),
      ),
    ).toThrow('审批');
    const existing = store.mutate({ operation: 'create', clientMutationId: 'qa-base-1', record: input }, 'fixture').record!;
    const command = {
      operation: 'update' as const,
      clientMutationId: 'threshold-direct-qa-save-1',
      id: existing.id,
      expectedVersion: existing.version,
      expectedContent: thresholdContentFingerprint(existing),
      record: { ...existing, value: '225' },
    };
    for (const role of ['editor', 'professional_admin', 'professional_engineer'])
      expect(() => controller.mutate(command, request(role))).toThrow('审批');
    expect(() => controller.mutate({ ...command, operation: 'create' }, request('admin'))).toThrow('提交标识');
    expect(() => controller.mutate({ ...command, expectedContent: undefined }, request('admin'))).toThrow('提交标识');
    expect(() => controller.mutate({ ...command, clientMutationId: 'approved-qa-save-1' }, request('admin'))).toThrow('提交标识');
    const saved = controller.mutate(command, request('admin'));
    expect(saved.record).toMatchObject({ value: '225', version: existing.version + 1 });
    expect(saved.directChange).toMatchObject({ thresholdId: existing.id, previousValue: '220', value: '225' });
    expect(controller.mutate(command, request('admin'))).toEqual(saved);
    expect(controller.list(request('admin')).directChanges).toEqual([saved.directChange]);
    expect(controller.list(request('editor')).directChanges).toBeUndefined();
    expect(() => controller.mutate({ ...command, clientMutationId: 'threshold-direct-qa-save-2' }, request('admin'))).toThrow('已被修改');
    expect(controller.list(request('editor')).records).toHaveLength(1);
    const deletion = { operation: 'delete' as const, id: existing.id,
      clientMutationId: 'threshold-direct-qa-delete-1', expectedVersion: saved.record!.version,
      expectedContent: thresholdContentFingerprint(saved.record!) };
    for (const role of ['guest', 'editor', 'professional_admin', 'professional_engineer'])
      expect(() => controller.mutate(deletion, request(role))).toThrow(/权限|审批/);
    expect(() => controller.mutate({ ...deletion, expectedContent: 'stale' }, request('admin'))).toThrow('阈值已变化');
    const deleted = controller.mutate(deletion, request('admin'));
    expect(deleted.record).toBeNull();
    expect(controller.mutate(deletion, request('admin'))).toEqual(deleted);
    expect(controller.list(request('admin')).records).toHaveLength(0);
    expect(controller.list(request('admin')).directChanges).toBeUndefined();
  });

  test('工程师只可在授权范围内读写备注，不能借备注接口改变设定值', () => {
    const a = { ...input, id: 'electric-a', version: 1, updatedAt: '', source: null } as ThresholdRecord;
    const b = { ...a, id: 'electric-b', building: 'B楼' };
    const hvac = { ...a, id: 'hvac-a', profession: '暖通' };
    const controller = new ThresholdController(new ThresholdStore(join(dir, 'records.json'), [a, b, hvac], [], true));
    const engineer = { accessPrincipal: {
      role: 'professional_engineer', accountId: 'test-engineer', displayName: '工程师',
      purchaseBuilding: 'A楼', buildings: ['A楼'], specialties: ['电气'],
    } } as never;
    const admin = { accessPrincipal: { role: 'admin', accountId: 'test-admin' } } as never;
    const command = { thresholdId: a.id, text: '  按现场铭牌执行\n复核时间待定  ', expectedThresholdVersion: 1, expectedRemarkVersion: 0 };
    controller.saveRemark({ ...command, thresholdId: b.id }, admin);
    const added = controller.saveRemark(command, engineer);
    expect(added).toMatchObject({ text: '按现场铭牌执行\n复核时间待定', operator: '工程师' });
    expect(controller.saveRemark(command, engineer)).toEqual(added);
    expect(controller.list(engineer).remarks).toEqual([added]);
    expect(controller.list(admin).remarks).toHaveLength(2);
    for (const thresholdId of [b.id, hvac.id]) {
      expect(() => controller.saveRemark({ ...command, thresholdId }, engineer)).toThrow('无权修改');
    }
    expect(() => controller.saveRemark(command, { accessPrincipal: { role: 'guest' } } as never)).toThrow('无权修改');
    expect(() => controller.saveRemark({ ...command, value: '900' } as never, engineer)).toThrow('备注内容');
    expect(() => controller.saveRemark({ ...command, text: '   ' }, engineer)).toThrow('备注内容');
    expect(() => controller.saveRemark({ ...command, text: 'x'.repeat(4001) }, engineer)).toThrow('备注内容');
    expect(controller.list(engineer).records).toEqual([a]);
  });

  test('修改备注有独立版本，保留原表、审批和云端同步，删除阈值时移除对应备注', () => {
    const path = join(dir, 'records.json');
    const record = { ...input, id: 'electric-a', note: '原表备注', version: 1, updatedAt: '', source: null } as ThresholdRecord;
    const store = new ThresholdStore(path, [record], [], true);
    const controller = new ThresholdController(store);
    const admin = { accessPrincipal: { role: 'admin', accountId: 'test-admin' } } as never;
    const initial = store.list();
    const command = { thresholdId: record.id, text: '现场说明', expectedThresholdVersion: 1, expectedRemarkVersion: 0 };
    const added = controller.saveRemark(command, admin);
    expect(store.adoptCloud([record], initial.revision)).toBe(true);
    const updated = controller.saveRemark({ ...command, expectedRemarkVersion: added.version, text: '已复核' }, admin);
    expect(() => controller.saveRemark({ ...command, text: '旧窗口提交' }, admin)).toThrow('备注已被修改');
    expect(controller.sourceStatus(admin).remarksRevision).toBe(updated.version);
    expect(store.list().revision).toBe(initial.revision);
    expect(store.list().records).toEqual(initial.records);
    expect(store.pendingSync()).toEqual([]);
    expect(store.list().directChanges).toBeUndefined();
    const reloaded = new ThresholdStore(path, [], [], true);
    expect(reloaded.list().remarks).toEqual([updated]);
    const applied = reloaded.mutateApprovedBatch([{
      operation: 'update', clientMutationId: 'approved-ta-00000000-0000-0000-0000-000000000001',
      id: record.id, expectedVersion: record.version, expectedContent: thresholdContentFingerprint(record),
      record: { ...record, value: '230' },
    }])[0];
    expect(applied).toHaveProperty('result.record.value', '230');
    expect(reloaded.list().remarks).toEqual([updated]);
    expect(reloaded.list().records[0].note).toBe('原表备注');
    expect(() => controller.saveRemark({ ...command, text: '旧数值上的备注' }, admin)).toThrow('阈值已变化');
    reloaded.finishSync('approved-ta-00000000-0000-0000-0000-000000000001', { state: 'success' });
    expect(reloaded.adoptCloud([], reloaded.list().revision)).toBe(true);
    expect(reloaded.list().remarks).toBeUndefined();
  });

  test('管理员直接调整只在同步成功后记录一次，普通读取不返回直接编辑历史', () => {
    const record = { ...input, id: 'electric-1', version: 1, updatedAt: '', source: null } as ThresholdRecord;
    const store = new ThresholdStore(join(dir, 'records.json'), [record], [], true);
    const controller = new ThresholdController(store);
    const admin = { accessPrincipal: { role: 'admin', accountId: 'qa', displayName: '王工' } } as never;
    const editor = { accessPrincipal: { role: 'editor', accountId: 'other' } } as never;
    const id = 'threshold-direct-qa-edit-1';
    const result = controller.mutate({
      operation: 'update', clientMutationId: id, id: record.id, expectedVersion: record.version,
      expectedContent: thresholdContentFingerprint(record), record: { ...record, value: '230' },
    }, admin);
    expect(result.directChange).toBeUndefined();
    expect(controller.list(admin).directChanges).toBeUndefined();
    store.finishSync(id, { state: 'error', error: '同步失败' });
    expect(controller.list(admin).directChanges).toBeUndefined();
    store.finishSync(id, { state: 'success' });
    const change = {
      id, thresholdId: record.id, previousValue: '220', value: '230',
      changedAt: result.updatedAt, operator: '王工',
    };
    expect(controller.status(id, admin)[0].directChange).toEqual(change);
    expect(controller.list(admin).directChanges).toEqual([change]);
    expect(controller.status(id, editor)[0].directChange).toBeUndefined();
    expect(controller.list(admin, undefined, 'snapshot').directChanges).toBeUndefined();
  });

  test('弱电一次导入，直存后重启和电气暖通云端刷新均保留修改', () => {
    const path = join(dir, 'records.json');
    const cloud = { ...input, id: 'electric-1', version: 1, updatedAt: '', source: null } as ThresholdRecord;
    const weak = { ...cloud, profession: '弱电', id: 'weak-current-1', value: '告警 > 20\n恢复 < 19' };
    new ThresholdStore(path, [cloud]).mutate({ operation: 'update', clientMutationId: 'prepare-1', id: cloud.id,
      expectedVersion: 1, record: cloud }, 'fixture');
    const make = () => new ThresholdStore(path, [cloud], [{ key: 'weak-current-initial-v1', records: [weak] }], true);
    const imported = make();
    expect(imported.list().records).toHaveLength(2);
    const direct = (record: ThresholdRecord, value: string, suffix: string) => ({
      operation: 'update' as const, clientMutationId: `threshold-direct-${suffix}`, id: record.id,
      expectedVersion: record.version, expectedContent: thresholdContentFingerprint(record), record: { ...record, value },
    });
    const request = { accessPrincipal: { role: 'admin', accountId: 'qa' } } as never;
    const kick = jest.fn();
    const controller = new ThresholdController(imported, { kick } as never);
    const saved = controller.mutate(direct(weak, '告警 > 21\n恢复 < 19', 'local-save-1'), request);
    expect(saved.sync).toBeUndefined();
    expect(kick).not.toHaveBeenCalled();
    const move = direct(saved.record!, 'x', 'move-save-1');
    expect(() => controller.mutate({ ...move, record: { ...move.record, profession: '电气' } }, request)).toThrow('不能跨专业移动');
    const active = make();
    expect(active.adoptCloud([cloud], active.list().revision)).toBe(true);
    expect(active.list().records.filter((r) => r.profession === '弱电')).toEqual([saved.record]);
    const cloudSaved = new ThresholdController(active, { kick } as never).mutate(direct(cloud, '240', 'cloud-save-1'), request);
    expect(cloudSaved.sync?.state).toBe('pending');
    expect(kick).toHaveBeenCalledTimes(1);
    expect(active.pendingSync().map((job) => job.result.id)).toEqual([cloud.id]);
    const removed = new ThresholdController(active, { kick } as never).mutate({
      operation: 'delete', id: weak.id, expectedVersion: saved.record!.version,
      expectedContent: thresholdContentFingerprint(saved.record!), clientMutationId: 'threshold-direct-local-delete-1',
    }, request);
    expect(removed).toMatchObject({ record: null, operation: 'delete' });
    expect(removed.sync).toBeUndefined();
    const reloaded = make();
    expect(reloaded.adoptCloud([cloud], reloaded.list().revision)).toBe(true);
    expect(reloaded.list().records.some((record) => record.id === weak.id)).toBe(false);
  });
  test('新增、修改、删除在重启后保留；同一 mutation 重放不重复写入', () => {
    const command = {
      operation: 'create' as const,
      clientMutationId: 'test-create-1',
      record: input,
    };
    const created = store.mutate(command, 'admin');
    expect(store.mutate(command, 'admin')).toEqual(created);
    store = new ThresholdStore(join(dir, 'records.json'), []);
    expect(store.list().records).toHaveLength(1);
    const updated = store.mutate(
      {
        operation: 'update',
        clientMutationId: 'test-update-1',
        id: created.record!.id,
        expectedVersion: 1,
        record: { ...input, value: '230' },
      },
      'admin',
    );
    expect(updated.record?.version).toBe(2);
    expect(() =>
      store.mutate(
        {
          operation: 'update',
          clientMutationId: 'test-update-stale',
          id: created.record!.id,
          expectedVersion: 1,
          record: input,
        },
        'admin',
      ),
    ).toThrow('已被修改');
    store.mutate(
      {
        operation: 'delete',
        clientMutationId: 'test-delete-1',
        id: created.record!.id,
        expectedVersion: 2,
      },
      'admin',
    );
    expect(
      new ThresholdStore(join(dir, 'records.json'), []).list().records,
    ).toEqual([]);
  });
  test('同一 mutation 不得换内容或身份；越权、异常字段和口令拒绝写入', () => {
    store.mutate(
      { operation: 'create', clientMutationId: 'test-create-1', record: input },
      'admin',
    );
    expect(() =>
      store.mutate(
        {
          operation: 'create',
          clientMutationId: 'test-create-1',
          record: { ...input, value: '240' },
        },
        'admin',
      ),
    ).toThrow('标识');
    expect(() =>
      store.mutate(
        {
          operation: 'create',
          clientMutationId: 'test-create-1',
          record: input,
        },
        'editor:other',
      ),
    ).toThrow('标识');
    expect(() =>
      store.mutate(
        {
          operation: 'create',
          clientMutationId: 'test-invalid',
          record: { ...input, parameter: '' },
        },
        'admin',
      ),
    ).toThrow('参数');
    expect(() =>
      store.mutate(
        {
          operation: 'create',
          clientMutationId: 'test-password',
          record: { ...input, parameter: '密码' },
        },
        'admin',
      ),
    ).toThrow('口令');
  });
  test('文件损坏或锁占用不会被重置成种子数据', () => {
    writeFileSync(join(dir, 'records.json'), 'broken');
    expect(() => store.list()).toThrow('台账');
    writeFileSync(join(dir, 'records.json.lock'), '');
    expect(() =>
      store.mutate(
        { operation: 'create', clientMutationId: 'test-locked', record: input },
        'admin',
      ),
    ).toThrow('写入');
    expect(readFileSync(join(dir, 'records.json'), 'utf8')).toBe('broken');
  });
});
test('接入暖通时保留旧电气台账、删除记录和幂等回执，重启不重复导入', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nt-threshold-adoption-'));
  const path = join(dir, 'records.json');
  const electrical = ['edited', 'deleted'].map((id) => ({
    ...input,
    id,
    version: 1,
    updatedAt: '',
    source: null,
  })) as ThresholdRecord[];
  const warm = {
    ...electrical[0],
    id: 'hvac-qa',
    profession: '暖通',
    range: '18-24',
  };
  try {
    const old = new ThresholdStore(path, electrical);
    const command = {
      operation: 'update' as const,
      clientMutationId: 'adopt-edit-1',
      id: 'edited',
      expectedVersion: 1,
      record: { ...input, value: '230' },
    };
    const receipt = old.mutate(command, 'admin');
    old.mutate(
      {
        operation: 'delete',
        clientMutationId: 'adopt-delete-1',
        id: 'deleted',
        expectedVersion: 1,
      },
      'admin',
    );
    // Model a legacy ledger written before importedSeeds existed.
    const legacy = JSON.parse(readFileSync(path, 'utf8'));
    delete legacy.importedSeeds;
    writeFileSync(path, JSON.stringify(legacy));
    const batches = [{ key: 'hvac-initial-v1', records: [warm] }];
    const upgraded = new ThresholdStore(path, electrical, batches);
    expect(upgraded.list().records.map((r) => r.id)).toEqual([
      'edited',
      'hvac-qa',
    ]);
    expect(upgraded.list().records[0].value).toBe('230');
    expect(upgraded.mutate(command, 'admin')).toEqual(receipt);
    upgraded.mutate(
      {
        operation: 'delete',
        clientMutationId: 'hvac-delete-1',
        id: warm.id,
        expectedVersion: 1,
      },
      'admin',
    );
    const after = new ThresholdStore(path, electrical, batches).list();
    expect(after.records.map((r) => r.id)).toEqual(['edited']);
    expect(new ThresholdStore(path, electrical, batches).list().revision).toBe(
      after.revision,
    );
    expect(JSON.parse(readFileSync(path, 'utf8')).importedSeeds).toEqual([
      'hvac-initial-v1',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('暖通批次接入遇到锁或台账损坏时保留原字节；运行范围校验及持久化', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nt-threshold-adoption-'));
  const path = join(dir, 'records.json');
  try {
    const old = new ThresholdStore(path, []);
    old.mutate(
      {
        operation: 'create',
        clientMutationId: 'range-create-1',
        record: { ...input, range: '18-24' },
      },
      'admin',
    );
    const store = new ThresholdStore(
      path,
      [],
      [{ key: 'hvac-initial-v1', records: [] }],
    );
    const original = readFileSync(path, 'utf8');
    writeFileSync(`${path}.lock`, '');
    expect(() => store.list()).toThrow('正在写入');
    expect(readFileSync(path, 'utf8')).toBe(original);
    rmSync(`${path}.lock`);
    expect(store.list().records[0].range).toBe('18-24');
    const current = store.list().records[0];
    store.mutate(
      {
        operation: 'update',
        clientMutationId: 'legacy-range-update',
        id: current.id,
        expectedVersion: current.version,
        record: { ...input, value: '231' },
      },
      'admin',
    );
    expect(store.list().records[0].range).toBe('18-24');
    expect(() =>
      store.mutate(
        {
          operation: 'create',
          clientMutationId: 'range-invalid-1',
          record: { ...input, range: 123 } as never,
        },
        'admin',
      ),
    ).toThrow('运行范围');
    writeFileSync(path, 'broken');
    expect(() => store.list()).toThrow('原数据已保留');
    expect(readFileSync(path, 'utf8')).toBe('broken');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('批次登记前已删除的来源记录不复活，首次写入也安全接管批次', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nt-threshold-adoption-'));
  const path = join(dir, 'records.json');
  const warm = {
    ...input,
    profession: '暖通',
    id: 'hvac-existing',
    version: 1,
    updatedAt: '',
    source: null,
  } as ThresholdRecord;
  const second = { ...warm, id: 'hvac-new' };
  try {
    new ThresholdStore(path, [warm]).mutate(
      {
        operation: 'delete',
        clientMutationId: 'before-batch-delete',
        id: warm.id,
        expectedVersion: 1,
      },
      'admin',
    );
    const store = new ThresholdStore(
      path,
      [],
      [{ key: 'hvac-initial-v1', records: [warm, second] }],
    );
    store.mutate(
      {
        operation: 'create',
        clientMutationId: 'during-batch-create',
        record: input,
      },
      'admin',
    );
    expect(store.list().records.map((r) => r.id)).not.toContain(warm.id);
    expect(store.list().records.filter((r) => r.id === second.id)).toHaveLength(
      1,
    );
    const adopted = JSON.parse(readFileSync(path, 'utf8'));
    expect(adopted.importedSeeds).toEqual(['hvac-initial-v1']);
    adopted.mutations.corrupt = { fingerprint: 'broken' };
    const bytes = JSON.stringify(adopted);
    writeFileSync(path, bytes);
    expect(() => store.list()).toThrow('原数据已保留');
    expect(readFileSync(path, 'utf8')).toBe(bytes);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('旧查询不覆盖同步中记录；删除覆盖层阻止旧快照复活记录', () => {
  const record = {
    ...input,
    id: 'one',
    version: 1,
    updatedAt: '',
    source: null,
  } as ThresholdRecord;
  const pending = { ...record, value: '230' };
  expect(
    applyThresholdOverlay([record], {
      one: { record: pending, mutationId: 'm1' },
    })[0].value,
  ).toBe('230');
  expect(
    applyThresholdOverlay([record], {
      one: { record: null, mutationId: 'm2' },
    }),
  ).toEqual([]);
});
