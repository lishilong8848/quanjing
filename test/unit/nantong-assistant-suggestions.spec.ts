import { assistantRequestHistory, assistantSuggestions, canAskNextPage, type AssistantMessage } from '../../client/src/components/nantong-assistant-suggestions';
import { planAssistantBusinessQuery } from '../../server/modules/bitable-sync/nantong-assistant-query';
import { NANTONG_ASSISTANT_BUSINESS_SOURCES as catalog } from '../../shared/nantong-assistant-business-sources';
import { CROSS_INSPECTION_PAGE } from '../../shared/page-access';

const admin = { role: 'admin' as const, purchaseBuilding: null, accountId: 'test' };
const question = (content: string): AssistantMessage => ({ role: 'user', content });
const reply: AssistantMessage = {
  role: 'assistant', content: '库存台账\n来源第 1 页 / 共 3 页，可查询下一页。\n私有记录',
  questions: [question('查 H 楼库存')],
  sources: [{ id: 'inventory-ledger', title: '库存台账', pagePath: '/inventory-management', status: 'partial', readAt: '2026-12-01', note: '仅当前页' }],
};

describe('全景小帮手的页面建议', () => {
  it('uses real read plans without accidentally filtering by question fragments', () => {
    const paths = new Set([...catalog.map(s => s.pagePath), '/training-certification-management', '/nantong-base']);
    const checked = new Set<string>();
    for (const path of paths) {
      for (const text of assistantSuggestions(admin, path)) {
        const plan = planAssistantBusinessQuery([question(text)], catalog, [], path);
        if (text === '可以查什么？') {
          expect(plan.kind).toBe('directory');
          continue;
        }
        if (plan.kind !== 'read') throw new Error(text + ' 未识别');
        expect(plan.sources).toHaveLength(1);
        expect(plan.sources[0].read).toBeTruthy();
        expect({ text, keyword: plan.query.keyword }).toEqual({ text, keyword: undefined });
        checked.add(plan.sources[0].id);
      }
    }
    for (const source of ['inventory-overview', 'purchase-orders', 'schedule-month',
      'training-progress', 'cross-inspection', 'cross-guides', 'threshold-adjustments', 'equipment-repair-status']) {
      expect(checked.has(source)).toBe(true);
    }
  });

  it('does not offer other buildings or controls outside the effective scope', () => {
    const member = { role: 'site_member' as const, purchaseBuilding: null, pagePaths: [CROSS_INSPECTION_PAGE] };
    expect(assistantSuggestions(member, CROSS_INSPECTION_PAGE)).toContain('本月交叉互查销项率是多少？');
    expect(assistantSuggestions(member, '/purchase-inventory-management')).toEqual(['可以查什么？']);
    expect(assistantSuggestions({ ...member, pagePaths: ['/risk-inspection-dashboard'] }, CROSS_INSPECTION_PAGE)).toEqual(['可以查什么？']);
    expect(assistantSuggestions({ ...admin, requiresPasswordChange: true }, '/inventory-management')).toEqual([]);
    expect(assistantSuggestions({ ...admin, impersonation: { actorAccountId: 'a', actorName: '甲', targetName: '乙', expiresAt: 1 } },
      '/attendance-corrections')).toEqual(['可以查什么？']);
    expect(assistantSuggestions({ role: 'guest', purchaseBuilding: null }, '/nantong-base')).toEqual([]);
  });

  it('restricts the current-range alarm suggestion to the monthly alarm panel', () => {
    expect(assistantSuggestions(admin, '/monthly-operations', 'monthly')[0]).toBe('智舱告警明细');
    expect(assistantSuggestions(admin, '/monthly-operations')).not.toContain('智舱告警明细');
    expect(assistantSuggestions(admin, '/today-operations-panorama', 'today')[0]).toBe('今日告警分析');
  });
});

describe('全景小帮手追问', () => {
  const first = question('查 H 楼库存');
  it('includes only confirmed prior questions and usable source IDs, never returned rows or notes', () => {
    expect(assistantRequestHistory(reply, '下一页')).toEqual({ messages: [first, question('第 2 页')], previousSourceIds: ['inventory-ledger'] });
    expect(canAskNextPage(reply)).toBe(true);
    expect(canAskNextPage({ ...reply, content: '没有下一页' })).toBe(false);
    expect(canAskNextPage({ ...reply, sources: [] })).toBe(false);
    expect(assistantRequestHistory(first, '下一页')).toBeNull();
  });
  it('stops at unrelated or unavailable replies and preserves complete recent turns within the request limit', () => {
    for (const status of ['denied', 'unavailable'] as const) {
      const unreadable = { ...reply, sources: [{ ...reply.sources![0], status }] };
      expect(canAskNextPage(unreadable)).toBe(false);
      expect(assistantRequestHistory(unreadable, '下一页')).toBeNull();
      expect(assistantRequestHistory(unreadable, '查采购单')).toEqual({ messages: [question('查采购单')], previousSourceIds: [] });
    }
    const long = question('测'.repeat(2000));
    expect(assistantRequestHistory({ ...reply, questions: Array(4).fill(long) }, '下一页')).toBeNull();
    expect(assistantRequestHistory({ ...reply, questions: [question('第 9 页')] }, '下一页')).toBeNull();
    expect(assistantRequestHistory({ ...reply, questions: Array(4).fill(long) }, '查采购单')?.messages).toEqual([long, long, long, question('查采购单')]);
  });
  it('preserves the initial building, dates and item when continuing past the 12-turn and 40-message limits', () => {
    const initial = question('查 H 楼 2026年11月 库存“矿泉水”');
    let previous: AssistantMessage = { ...reply, questions: [initial] };
    for (let page = 2; page <= 30; page++) {
      const request = assistantRequestHistory(previous, '下一页')!;
      expect(request.messages).toEqual([initial, question('第 ' + page + ' 页')]);
      expect(planAssistantBusinessQuery(request.messages, catalog, request.previousSourceIds)).toMatchObject({
        kind: 'read', query: { building: 'H楼', month: '2026-11', keyword: '矿泉水', page },
      });
      previous = { ...reply, content: '筛选结果第 ' + page + ' 页 / 共 40 页，可查询下一页。', questions: request.messages };
    }
    expect(assistantRequestHistory(previous, '上一页')?.messages).toEqual([initial, question('第 29 页')]);
    expect(assistantRequestHistory(previous, '那 D 楼呢')?.messages).toEqual([initial, question('那 D 楼呢')]);
  });
});
