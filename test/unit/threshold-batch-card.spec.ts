import type { ThresholdAdjustment } from '../../shared/threshold-adjustment.interface';
import { parseThresholdBatchAction, thresholdBatchCard, THRESHOLD_BATCH_PAGE_SIZE } from '../../server/modules/threshold-management/threshold-batch.card';

const groupId = 'tg-00000000-0000-4000-8000-000000000000';
const person = (name: string) => ({ name, openId: 'ou_test_' + name });
function group(size: number, confirmation = false): ThresholdAdjustment[] {
  return Array.from({ length: size }, (_, i) => ({
    id: 'ta-00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
    batch: { id: 'tb-demo', groupId, index: i, size }, revision: 1, policyVersion: 'threshold-dual-approval-v1',
    clientMutationId: 'threshold-batch-test-' + i, applicant: person('A'), engineer: person('B'), managers: [],
    before: { id: 'before-' + i, profession: '电气', building: 'B楼', device: 'UPS-' + (i + 1), section: '输出', parameter: '电压',
      location: '东区', value: '220', unit: 'V', kind: '设定', enabled: '', note: '', version: 1, source: null, updatedAt: '' },
    value: '225', reason: '新方案', plannedAt: '2026-10-08T08:30:00Z', submittedAt: '2026-10-07T05:00:00Z',
    state: confirmation ? 'awaiting_completion' : 'pending', syncState: 'success',
    ...(confirmation ? { execution: { round: 1, replies: [], nextReminderAt: '2020-01-01T00:00:00Z' } } : {}),
    stages: [{ role: 'building', approver: person('C') }, { role: 'professional', approver: person('D') }],
  }));
}
function components(node: unknown): any[] {
  if (Array.isArray(node)) return node.flatMap(components);
  if (!node || typeof node !== 'object') return [];
  return [...('tag' in node ? [node] : []), ...Object.values(node).flatMap(components)];
}
function button(card: object, title: string) {
  const result = components(card).find(c => c.tag === 'button' && c.text?.content === title);
  if (!result) throw new Error('未找到动作 ' + title);
  return result;
}
function payload(control: any, form_value?: object) {
  return { event_type: 'card.action.trigger', operator: { open_id: 'ou_test_C' }, context: { open_message_id: 'om_test_original' },
    action: { tag: 'button', name: control.name, value: control.behaviors?.[0].value, form_value } };
}
const click = (card: object, title: string, form?: object) => parseThresholdBatchAction(payload(button(card, title), form))!;

describe('阈值批次飞书卡片', () => {
  it('100 项分组只发送当前页，全部通过覆盖本组所有页，选择操作仅提交勾选 ID', () => {
    const rows = group(100);
    const summary = thresholdBatchCard(rows, 'building');
    expect(JSON.stringify(summary)).toContain('本组共 100 项');
    expect(JSON.stringify(summary)).toContain('所有页面');
    expect(click(summary, '下一页')).toMatchObject({ groupId, action: 'page', page: 1 });
    const all = click(summary, '全部同意');
    expect(all).toMatchObject({ groupId, role: 'building', action: 'approve', actorOpenId: 'ou_test_C', messageId: 'om_test_original' });
    expect(all.ids).toBeUndefined();
    expect(click(summary, '选择审批')).toMatchObject({ action: 'select', select: true });
    const page = thresholdBatchCard(rows, 'building', { page: 1, select: true });
    const options = components(page).find(c => c.tag === 'multi_select_static').options;
    expect(options.map((o: { value: string }) => o.value)).toEqual(rows.slice(5, 10).map(a => a.id));
    const subset = [rows[5].id, rows[8].id];
    expect(click(page, '同意勾选项', { threshold_item_ids: subset })).toMatchObject({ action: 'approve', ids: subset, page: 1 });
    expect(click(page, '下一页')).toMatchObject({ action: 'page', page: 2, select: true });
    expect(click(page, '同意本项')).toMatchObject({ action: 'approve', ids: [rows[5].id] });
    expect(click(page, '返回批量操作')).toMatchObject({ action: 'return', select: false });
    expect(components(page).filter(c => c.tag === 'button' && c.text.content === '同意本项')).toHaveLength(THRESHOLD_BATCH_PAGE_SIZE);
    expect(JSON.stringify(page)).not.toContain('全部同意');
    for (const ids of [[], [rows[5].id, rows[5].id], ['forged'], subset.join(','), rows.slice(0, 6).map(r => r.id)]) {
      expect(() => click(page, '同意勾选项', { threshold_item_ids: ids })).toThrow();
    }
  });

  it('专业主管可以驳回本项或全部，驳回必须有明确且非空的原因', () => {
    const rows = group(6);
    const summary = thresholdBatchCard(rows, 'professional');
    expect(click(summary, '全部驳回').ids).toBeUndefined();
    const selected = thresholdBatchCard(rows, 'professional', { page: 1, select: true });
    const item = click(selected, '驳回本项');
    expect(item).toMatchObject({ action: 'open_reject', role: 'professional', ids: [rows[5].id] });
    const reason = { threshold_rejection_reason: '  复核数值  ' };
    const form = thresholdBatchCard(rows, 'professional', { page: 1, rejectIds: item.ids });
    expect(click(form, '确认驳回', reason)).toMatchObject({ action: 'reject', page: 1, ids: [rows[5].id], reason: '复核数值' });
    expect(JSON.stringify(form)).toContain('仅驳回第 6 项');
    const all = thresholdBatchCard(rows, 'professional', { rejectAll: true });
    expect(click(all, '确认驳回', reason).ids).toBeUndefined();
    expect(JSON.stringify(all)).toContain('所有页面的 6 项');
    for (const text of ['', '  ', 'z'.repeat(501), '原因\x01']) {
      expect(() => click(all, '确认驳回', { threshold_rejection_reason: text })).toThrow(/驳回原因/);
    }
    expect(() => click(all, '确认驳回')).toThrow();
  });

  it('进度卡汇总已生效、待确认和未同步项，不能直接办理', () => {
    const rows = group(4);
    rows[0].state = 'completed';
    rows[1].state = 'awaiting_completion';
    rows[2].state = 'applying';
    rows[2].syncState = 'error';
    const card = thresholdBatchCard(rows, 'viewer');
    const text = JSON.stringify(card);
    for (const label of ['本组共 4 项', '已生效 1 项', '待审批 1 项', '待确认 1 项', '待生效 1 项', '同步异常 1 项']) {
      expect(text).toContain(label);
    }
    const buttons = components(card).filter(c => c.tag === 'button');
    expect(buttons.every(c => c.behaviors[0].value.action === 'detail')).toBe(true);
  });

  it('工程师可确认全部、本项、勾选项和延期，旧确认回执不再可用', () => {
    const rows = group(6, true);
    const inactiveIds = [rows[0].id];
    const summary = thresholdBatchCard(rows, 'engineer', { inactiveIds });
    expect(click(summary, '全部已完成')).toMatchObject({ action: 'complete', role: 'engineer' });
    expect(click(summary, '全部未完成')).toMatchObject({ action: 'not_completed' });
    expect(JSON.stringify(summary)).toContain('本人待确认 5 项');
    expect(JSON.stringify(summary)).toContain('本轮已反馈');
    const page = thresholdBatchCard(rows, 'engineer', { select: true, inactiveIds });
    const picker = components(page).find(c => c.tag === 'multi_select_static');
    expect(picker.options.map((o: { value: string }) => o.value)).not.toContain(rows[0].id);
    expect(click(page, '本项未完成').ids).toEqual([rows[1].id]);
    expect(click(page, '确认勾选项已完成', { threshold_item_ids: [rows[1].id, rows[2].id] }))
      .toMatchObject({ role: 'engineer', action: 'complete', ids: [rows[1].id, rows[2].id] });
    expect(JSON.stringify(thresholdBatchCard(rows, 'engineer', { readonly: true }))).not.toContain('全部已完成');
    expect(JSON.stringify(thresholdBatchCard(rows, 'engineer', { inactiveIds, detailId: rows[0].id }))).not.toContain('本项未完成');
    rows.forEach(a => { a.execution!.nextReminderAt = '2100-01-01T00:00:00Z'; });
    expect(JSON.stringify(thresholdBatchCard(rows, 'engineer'))).not.toContain('全部已完成');
  });

  it('长内容按段完整查看，最多 100 项的整批不随记录数增加卡片体积，文字不会注入飞书标签', () => {
    const rows = group(100);
    rows.forEach(a => {
      a.before.device = '<at id=all></at>' + '*'.repeat(200);
      a.before.value = '电'.repeat(4000);
      a.value = '😃'.repeat(1998) + '末尾';
      a.reason = '&'.repeat(1999);
    });
    const selected = thresholdBatchCard(rows, 'building', { page: 4, select: true });
    const controls = components(selected);
    expect(controls.length).toBeLessThan(150);
    expect(Buffer.byteLength(JSON.stringify(selected))).toBeLessThan(28 * 1024);
    expect(controls.filter(c => c.tag === 'markdown').every(c => !c.content.includes('<at'))).toBe(true);
    const open = click(selected, '详情');
    expect(open).toMatchObject({ action: 'detail', page: 4, ids: [rows[20].id] });
    let text = '';
    for (let part = 0; part < 20; part++) {
      const detail = thresholdBatchCard(rows, 'building', { page: 4, detailId: rows[20].id, detailPage: part });
      const elements = components(detail);
      text += elements.find(c => c.tag === 'div').text.content;
      if (!elements.some(c => c.text?.content === '下一段')) break;
      expect(click(detail, '下一段')).toMatchObject({ action: 'detail', detailPage: part + 1, page: 4, ids: [rows[20].id] });
    }
    expect(text).toContain(rows[0].before.value);
    expect(text).toContain(rows[0].value);
    expect(text).toContain(rows[0].reason);
    const readonly = thresholdBatchCard(rows, 'viewer');
    expect(click(readonly, '下一页')).toMatchObject({ role: 'viewer', action: 'page' });
    expect(JSON.stringify(readonly)).not.toContain('全部同意');
  });

  it('拒绝篡改角色、批号、空选、未指定范围、假表单、无效身份和跨组卡片', () => {
    const rows = group(2);
    const raw = payload(button(thresholdBatchCard(rows, 'building'), '全部同意'));
    const value = raw.action.value;
    expect(parseThresholdBatchAction({ action: { value: { workflowType: 'threshold_adjustment', requestId: rows[0].id } } })).toBeUndefined();
    for (const bad of [{ groupId: 'tg-invalid' }, { role: 'engineer' }, { role: 'viewer' }, { action: 'reject' },
      { page: -1 }, { page: 20 }, { scope: undefined }, { scope: undefined, ids: [] }, { ids: [rows[1].id] }, { requestId: rows[1].id }]) {
      expect(() => parseThresholdBatchAction({ ...raw, action: { ...raw.action, value: { ...value, ...bad } } })).toThrow();
    }
    expect(() => parseThresholdBatchAction({ ...raw, context: {} })).toThrow();
    expect(() => parseThresholdBatchAction({ ...raw, operator: { open_id: 'untrusted' } })).toThrow();
    expect(() => parseThresholdBatchAction({ ...raw, action: { ...raw.action, name: 'threshold_batch_pick:malformed' } })).toThrow();
    rows[1].batch!.groupId = 'tg-00000000-0000-4000-8000-000000000009';
    expect(() => thresholdBatchCard(rows, 'building')).toThrow();
  });
});
