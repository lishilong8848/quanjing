import {
  buildLeaveApprovalCard,
  buildLeaveRejectionPromptCard,
  buildLeaveSubstituteAdjustmentCard,
  buildLeaveSubstituteAdjustmentTerminalCard,
  buildLeaveSubstituteChangeNotificationCard,
  buildLeaveSubstitutePageCard,
  buildLeaveTerminalCard,
  readLeaveSubstitutePageViewKey,
} from './leave-workflow.card';
import { originalPostSignature } from './leave-two-level-substitution';
import { LEAVE_SUBSTITUTE_CANDIDATES_PER_PAGE } from './leave-workflow.types';
import type { LeaveShiftAssignmentSelection } from './leave-workflow.types';
import { parseLeaveLongConnectionCardAction } from './leave-workflow.callback';
import { calculateLeaveRequestImpact, createLeaveRequestShiftGroups } from '../../../shared/leave-request-impact';
import { createHash } from 'node:crypto';

describe('leave workflow cards', () => {
  const context = {
    recordId: 'rec_leave_1',
    applicationKey: 'leave:rec_leave_1',
    stageKey: 'supervisor' as const,
    stageVersion: 1,
    applicantName: '张三',
    building: 'A楼',
    position: '运维值班员',
    leaveType: '年假',
    startAt: '2026-08-17T09:00:00+08:00',
    endAt: '2026-08-17T18:00:00+08:00',
    leaveHours: 8,
    approvalDayCount: 1,
    reason: '家庭事务',
  };

  it('creates a compact approval card with strictly typed leave callback values', () => {
    const card = buildLeaveApprovalCard(context);
    const serialized = JSON.stringify(card);

    expect(serialized).toContain('请休假申请 · 待主管审批');
    expect(serialized).not.toContain('wide_screen_mode');
    expect(card).toEqual(
      expect.objectContaining({
        schema: '2.0',
        body: expect.objectContaining({
          padding: '12px 12px 12px 12px',
          vertical_spacing: '8px',
        }),
      }),
    );
    expect(serialized).toContain('申请概览');
    expect(serialized).toContain('2026-08-17 09:00 至 2026-08-17 18:00');
    expect(serialized).toContain('workflowType');
    expect(serialized).toContain('"leave"');
    expect(serialized).toContain('"stageVersion":1');
    expect(serialized).toContain('同意');
    expect(serialized).toContain('驳回');
    expect(serialized.match(/"tag":"/g)?.length).toBeLessThanOrEqual(6);
    expect(serialized).not.toContain('substitute_page');
    expect(serialized).not.toContain('leave_rejection_reason');
    expect(serialized).toContain('open_rejection');
  });

  it('uses travel wording and neutral field labels for a travel application', () => {
    const serialized = JSON.stringify(
      buildLeaveApprovalCard({ ...context, leaveType: '差旅' }),
    );

    expect(serialized).toContain('差旅申请 · 待主管审批');
    expect(serialized).toContain('**申请概览**');
    expect(serialized).toContain('类型');
    expect(serialized).toContain('原因');
    expect(serialized).toContain('审批天数 1 天');
    expect(serialized).not.toContain('请假天数');
    expect(serialized).not.toContain('休假类型');
    expect(serialized).not.toContain('请假原因');
  });

  it.each([
    { leaveHours: 4, approvalDayCount: 1, startAt: '2026-11-30T14:00:00+08:00', endAt: '2026-11-30T18:00:00+08:00', shown: '0.5' },
    { leaveHours: 8, approvalDayCount: 1, startAt: '2026-11-30T09:00:00+08:00', endAt: '2026-11-30T18:00:00+08:00', shown: '1' },
    { leaveHours: 20, approvalDayCount: 3, startAt: '2026-11-30T09:00:00+08:00', endAt: '2026-12-02T12:00:00+08:00', shown: '2.5' },
    { leaveHours: 15, approvalDayCount: 2, startAt: '2026-11-30T18:00:00+08:00', endAt: '2026-12-01T09:00:00+08:00', shown: '1.875' },
  ])('shows $leaveHours leave hours as $shown days in both summaries, regardless of routing dates', ({ shown, ...input }) => {
    const request = { ...context, ...input, stageKey: 'manager' as const, position: '综合管理' };
    const compact = JSON.stringify(buildLeaveApprovalCard(request));
    const withSubstitution = JSON.stringify(buildLeaveApprovalCard({ ...request, substituteName: '替班测试人员' }));
    expect(compact).toContain(`请假天数 ${shown} 天`);
    expect(compact).toContain('待经理审批');
    expect(withSubstitution).toContain(`**${shown} 天**\\n<font color=\\"grey\\">请假天数</font>`);
    expect(compact).not.toContain('审批天数');
    expect(withSubstitution).not.toContain('审批天数');
    expect(request.approvalDayCount).toBe(input.approvalDayCount);
  });

  it('retains the original routing-day display for legacy snapshots without recorded leave hours', () => {
    const historical = { ...context, leaveHours: 0, approvalDayCount: 3 };
    expect(JSON.stringify(buildLeaveApprovalCard(historical))).toContain('审批天数 3 天');
    expect(JSON.stringify(buildLeaveApprovalCard({ ...historical, substituteName: '替班测试人员' })))
      .toContain('**3 天**\\n<font color=\\"grey\\">审批天数</font>');
  });

  it.each([
    { building: 'D楼', date: '2026-12-03', nextDate: '2026-12-04', startHour: 18, endHour: '09', hours: 15 },
    { building: '110站', date: '2026-12-31', nextDate: '2027-01-01', startHour: 20, endHour: '08', hours: 12 },
  ])('shows a fully covered $building night shift as one shift in all card summaries', ({
    building, date, nextDate, startHour, endHour, hours,
  }) => {
    const affected = {
      recordId: 'schedule_night',
      date,
      building,
      team: 'C班',
      shift: '夜',
      scheduledHours: hours,
      leaveHours: hours,
      countedHours: hours,
    };
    const request = {
      ...context,
      building,
      leaveType: '调休',
      startAt: `${date}T${startHour}:00:00+08:00`,
      endAt: `${nextDate}T${endHour}:00:00+08:00`,
      leaveHours: hours,
      approvalDayCount: 2,
      shiftGroups: createLeaveRequestShiftGroups([affected]),
    };

    expect(JSON.stringify(buildLeaveApprovalCard(request)))
      .toContain(`申请工时 ${hours} 小时 · 请假班次 1 个夜班`);
    expect(JSON.stringify(buildLeaveSubstitutePageCard(request, {
      step: 'summary', shiftIndex: 0, candidatePage: 0, draft: [],
    }))).toContain(`申请工时 ${hours} 小时 · 请假班次 1 个夜班`);
    const terminal = JSON.stringify(buildLeaveTerminalCard({
      ...request, outcome: 'approved', actorName: '测试审批人', message: '审批通过',
    }));
    expect(terminal).toContain('**1 个夜班**\\n<font color=\\"grey\\">请假班次</font>');
    expect(terminal).toContain(`**${hours} 小时**\\n<font color=\\"grey\\">申请工时</font>`);
    expect(terminal).not.toContain('请假天数');

    const partial = {
      ...request,
      startAt: `${date}T${startHour + 4}:00:00+08:00`,
      leaveHours: hours - 4,
      shiftGroups: createLeaveRequestShiftGroups([{ ...affected, leaveHours: hours - 4 }]),
    };
    expect(JSON.stringify(buildLeaveApprovalCard(partial)))
      .toContain(`请假班次 夜班 ${hours - 4} 小时`);
    expect(JSON.stringify(buildLeaveApprovalCard({ ...request, leaveType: '差旅' })))
      .toContain('审批天数 2 天');
  });

  describe('duration from actual schedules', () => {
    const schedule = (date: string, shift: string, building = 'D楼') => ({ date, building, shift });

    it.each([
      {
        startAt: '2026-11-29T09:00',
        endAt: '2026-12-02T09:00',
        schedules: [
          schedule('2026-11-29', '白'),
          schedule('2026-11-30', '白'),
          schedule('2026-12-01', '夜'),
          schedule('2026-12-01', '夜', 'E楼'),
        ],
        hours: 31,
        expected: '请假班次 2 天 + 1 个夜班',
      },
      {
        startAt: '2026-11-30T18:00',
        endAt: '2026-12-03T09:00',
        schedules: [schedule('2026-11-30', '夜'), schedule('2026-12-02', '夜')],
        hours: 30,
        expected: '请假班次 2 个夜班',
      },
      {
        startAt: '2026-11-30T14:00',
        endAt: '2026-12-03T00:00',
        schedules: [
          schedule('2026-11-30', '白', '110站'),
          schedule('2026-11-30', '夜', '110站'),
          schedule('2026-12-02', '夜', '110站'),
        ],
        hours: 22,
        expected: '请假班次 0.5 天 + 1 个夜班 + 夜班 4 小时',
      },
      {
        startAt: '2026-11-30T08:00',
        endAt: '2026-11-30T20:00',
        schedules: [schedule('2026-11-30', '白', '110站')],
        hours: 12,
        expected: '请假天数 1 天',
      },
      {
        startAt: '2026-11-30T14:00',
        endAt: '2026-11-30T18:00',
        schedules: [schedule('2026-11-30', '长白')],
        hours: 4,
        expected: '请假天数 0.5 天',
      },
      {
        startAt: '2026-11-30T08:00',
        endAt: '2026-11-30T20:00',
        schedules: [schedule('2026-11-30', '白'), schedule('2026-11-30', '白', '110站')],
        hours: 12,
        expected: '请假班次 排班待核对',
      },
    ])('renders $expected for $startAt–$endAt', ({ startAt, endAt, schedules, hours, expected }) => {
      const impact = calculateLeaveRequestImpact(schedules.map(({ date, building, shift }, index) => ({
        recordId: `rec_schedule_${index}`,
        scheduleDate: date,
        building,
        shift,
        dutyStaffActual: [context.applicantName],
      })), { leaveStaffName: context.applicantName, startAt, endAt });
      expect(impact.rawHours).toBe(hours);
      const card = buildLeaveApprovalCard({
        ...context,
        startAt: `${startAt}:00+08:00`,
        endAt: `${endAt}:00+08:00`,
        leaveHours: impact.rawHours,
        shiftGroups: createLeaveRequestShiftGroups(impact.affectedSchedules),
      });
      expect(JSON.stringify(card)).toContain(`申请工时 ${hours} 小时 · ${expected}`);
    });
  });

  it('places the leave screenshot evidence between the summary and approval controls', () => {
    const card = buildLeaveApprovalCard({
      ...context,
      screenshotImageKeys: ['img_v3_leave_evidence_1'],
      screenshotStatus: 'ready',
    });
    const elements = (card.body as { elements: Array<Record<string, unknown>> })
      .elements;
    const imageIndex = elements.findIndex((element) => element.tag === 'img');
    const approvalIndex = elements.findIndex((element) =>
      JSON.stringify(element).includes('"action":"approve"'),
    );

    expect(elements[imageIndex]).toEqual({
      tag: 'img',
      img_key: 'img_v3_leave_evidence_1',
      alt: { tag: 'plain_text', content: '请休假流程截图' },
    });
    expect(imageIndex).toBeGreaterThan(0);
    expect(approvalIndex).toBeGreaterThan(imageIndex);
    expect(JSON.stringify(elements.slice(0, imageIndex))).toContain('流程截图');
    expect(JSON.stringify(card).match(/"tag":"/g)?.length).toBeLessThanOrEqual(8);
  });

  it('keeps approval available when the screenshot cannot be previewed', () => {
    const serialized = JSON.stringify(
      buildLeaveApprovalCard({
        ...context,
        screenshotImageKeys: [],
        screenshotStatus: 'unavailable',
      }),
    );

    expect(serialized).toContain('截图暂不可预览');
    expect(serialized).not.toContain('"tag":"img"');
    expect(serialized).toContain('"action":"approve"');
  });

  it('omits input properties rejected by the Feishu card schema', () => {
    const card = buildLeaveApprovalCard(context);

    expect(JSON.stringify(card)).not.toContain('"min_length"');
  });

  it('requires an eligible personnel selection only on a substitute-required supervisor card', () => {
    const card = buildLeaveApprovalCard({
      ...context,
      substituteRequired: true,
      substituteCandidates: [
        {
          personRecordId: 'rec_substitute',
          name: '李四',
          openId: '',
          position: '实习生（备岗）',
          buildings: ['D楼'],
        },
      ],
    });
    const serialized = JSON.stringify(card);

    expect(serialized).toContain('select_static');
    expect(serialized).toContain('leave_substitute_person_record_id');
    expect(serialized).toContain('rec_substitute');
    expect(serialized).toContain('李四');
    expect(serialized).toContain('form_action_type');
    expect(serialized).toContain(
      'leave_approve_submit:rec_leave_1:supervisor:1',
    );
    expect(serialized).not.toContain('ou_substitute');
    expect(serialized).not.toContain('"selected"');
  });

  describe('cross-month multi-shift card element budget', () => {
    const dates = ['2026-11-29', '2026-11-30', '2026-12-03', '2026-12-05'];
    const shiftGroups = dates.map((date, index) => ({
      shiftKey: `${date}T09:00__${date}T18:00`, scheduleDate: date, startAt: `${date}T09:00:00+08:00`,
      endAt: `${date}T18:00:00+08:00`, kind: 'white' as const, shift: '白班',
      buildings: ['B楼'], teams: ['一班'], scheduleRecordIds: [`schedule-${index}`], leaveHours: 8,
    }));
    function fixture(counts: number[], reason = context.reason) {
      return {
        ...context, reason, shiftGroups, substituteRequired: true,
        startAt: shiftGroups[0].startAt, endAt: shiftGroups[3].endAt,
        leaveHours: shiftGroups.reduce((total, group) => total + group.leaveHours, 0),
        approvalDayCount: shiftGroups.length,
        screenshotImageKeys: ['img_demo_1'],
        candidateSets: counts.map((count, shift) => ({
          shiftKey: shiftGroups[shift].shiftKey,
          candidates: Array.from({ length: count }, (_, i) => ({
            personRecordId: `rec_${shift}_${i}`, openId: '', name: `候选${i}`, position: '值班员', buildings: ['B楼'],
          })),
        })),
      };
    }

    const elements = (card: Record<string, unknown>) => (card.body as { elements: Array<Record<string, any>> }).elements;
    const options = (card: Record<string, unknown>) => elements(card).find((element) => element.tag === 'form')?.elements[0].options.map((option: { value: string }) => option.value);
    function openFromEntry(card: Record<string, unknown>, label: string) {
      const button = elements(card).find((element) => element.tag === 'button' && element.text?.content === label);
      const parsed = parseLeaveLongConnectionCardAction({
        event_type: 'card.action.trigger',
        operator: { open_id: 'ou_approver' },
        context: { open_message_id: 'om_leave_1' },
        action: { tag: 'button', value: button?.behaviors[0].value },
      });
      if (parsed.kind !== 'view' || parsed.view !== 'substitute_page' || !parsed.pageState) {
        throw new Error('替班入口未打开分页操作');
      }
      return parsed;
    }

    it.each([[60, 23, 60, 23], [65, 65, 65, 65]])('paginates all eligible values for %j without truncation', (...counts) => {
      const input = fixture(counts);
      const initial = buildLeaveApprovalCard(input);
      const original = JSON.stringify(initial);
      expect(options(initial)).toBeUndefined();
      expect(original).not.toContain('select_static');
      expect(original).not.toContain('rec_0_0');
      expect(original).not.toContain('rec_1_0');
      expect(original).not.toContain('"action":"approve"');
      expect(original.match(/"tag":"/g)?.length).toBeLessThanOrEqual(8);
      for (const label of ['流程截图', '申请概览', '申请工时 32 小时', '请假天数 4 天', '驳回', context.reason, dates[0]]) {
        expect(original).toContain(label);
      }
      expect(elements(initial).find((element) => element.tag === 'img')?.img_key).toBe('img_demo_1');
      expect(elements(initial).filter((element) => element.tag === 'button').map((element) => element.behaviors[0].value.action))
        .toEqual(['substitute_page', 'open_rejection']);
      const entry = openFromEntry(initial, '安排替班');
      expect(entry).toMatchObject({ recordId: context.recordId, stageKey: context.stageKey, stageVersion: context.stageVersion, messageId: 'om_leave_1', pageState: { step: 'substitute', shiftIndex: 0, candidatePage: 0, draft: [] } });
      const opened = buildLeaveSubstitutePageCard(input, entry.pageState!);
      expect(options(opened)).toHaveLength(LEAVE_SUBSTITUTE_CANDIDATES_PER_PAGE);
      expect(JSON.stringify(opened)).toContain('下一页人员');
      input.candidateSets.forEach((set, shiftIndex) => {
        const reachable: string[] = [];
        const pageCount = Math.ceil(set.candidates.length / LEAVE_SUBSTITUTE_CANDIDATES_PER_PAGE);
        for (let candidatePage = 0; candidatePage < pageCount; candidatePage++) {
          const card = buildLeaveSubstitutePageCard(input, { step: 'substitute', shiftIndex, candidatePage, draft: [] });
          const serialized = JSON.stringify(card);
          expect(serialized.match(/"tag":"/g)?.length).toBeLessThan(50);
          expect(Buffer.byteLength(serialized)).toBeLessThan(9000);
          reachable.push(...options(card));
        }
        expect(reachable).toEqual(set.candidates.map((person) => person.personRecordId));
      });
    });

    it('pages moderate candidate sets early and keeps a small set inline', () => {
      const mediumInput = fixture([13, 13, 13, 13]);
      const initial = buildLeaveApprovalCard(mediumInput);
      expect(options(initial)).toBeUndefined();
      const medium = buildLeaveSubstitutePageCard(mediumInput, openFromEntry(initial, '安排替班').pageState!);
      expect(options(medium)).toHaveLength(13);
      expect(JSON.stringify(medium)).toContain('"name":"leave_page_candidate"');
      expect(JSON.stringify(medium)).not.toContain('rec_1_0');
      const small = buildLeaveApprovalCard(fixture([5, 5, 5, 5]));
      const form = elements(small).find((element) => element.tag === 'form');
      expect(form?.elements.filter((element: { tag: string }) => element.tag === 'select_static')).toHaveLength(4);
      expect(JSON.stringify(small)).not.toContain('"name":"leave_page_candidate"');
    });

    it('opens the actual picker immediately after the optional substitute decision', () => {
      const optional = {
        ...fixture([60, 23, 60, 23]), substituteDecisionRequired: true, substituteRequiredChoice: true,
      };
      const card = buildLeaveApprovalCard(optional);
      expect(options(card)).toHaveLength(LEAVE_SUBSTITUTE_CANDIDATES_PER_PAGE);
      expect(JSON.stringify(card)).not.toContain('"content":"安排替班"');
    });

    it('binds editor buttons to the visible page instead of their individual next destinations', () => {
      const input = fixture([60, 23, 60, 23]);
      const startingPage = { step: 'substitute' as const, shiftIndex: 0, candidatePage: 0, draft: [] };
      const entry = buildLeaveApprovalCard(input);
      const card = buildLeaveSubstitutePageCard(input, startingPage);
      const origin = readLeaveSubstitutePageViewKey(card);
      expect(origin).toMatch(/^[A-Za-z0-9_-]{22}$/u);
      expect(readLeaveSubstitutePageViewKey(entry)).not.toBe(origin);
      const buttons = elements(card).flatMap((element) => element.tag === 'form' ? element.elements : [element]);
      const pageActions = buttons.flatMap((button: Record<string, any>) => button.behaviors || [])
        .map((behavior) => behavior.value).filter((value) => value?.action === 'substitute_page');
      expect(pageActions).toHaveLength(4);
      expect(pageActions.map((value) => value.pageViewKey)).toEqual(Array.from({ length: 4 }, () => origin));
      expect(pageActions.some((value) => value.pageState.candidatePage === 1)).toBe(true);
      expect(pageActions.some((value) => value.pageState.step === 'summary')).toBe(true);
      const next = buildLeaveSubstitutePageCard(input, { ...startingPage, candidatePage: 1 });
      const retry = buildLeaveSubstitutePageCard({ ...input, submissionError: '候选已更新' }, startingPage);
      const saved = buildLeaveSubstitutePageCard(input, { ...startingPage, draft: [{
        shiftKey: input.shiftGroups[0].shiftKey,
        substitutePersonRecordId: input.candidateSets[0].candidates[0].personRecordId,
      }] });
      expect(new Set([origin, ...[entry, next, retry, saved].map(readLeaveSubstitutePageViewKey)]).size).toBe(5);
      expect(readLeaveSubstitutePageViewKey(buildLeaveApprovalCard(context))).toBeUndefined();
    });

    it('opens a prefilled review when saved assignments already cover the shifts', () => {
      const input = fixture([60, 23, 60, 23]);
      const draft = input.candidateSets.map((set) => ({ shiftKey: set.shiftKey, substitutePersonRecordId: set.candidates[0].personRecordId }));
      const shiftAssignments = input.shiftGroups.map((group, index) => ({
        ...group, ...draft[index], substituteName: '候选0', substituteOpenId: 'ou_previous',
        updatedByOpenId: 'ou_approver', updatedByName: '审批人', updatedAt: group.startAt,
      }));
      const current = { ...input, shiftAssignments };
      const initial = buildLeaveApprovalCard(current);
      const serialized = JSON.stringify(initial);
      expect(options(initial)).toBeUndefined();
      expect(serialized).not.toContain('"action":"approve"');
      expect(serialized).not.toContain('finish_substitute_page');
      const entry = openFromEntry(initial, '核对替班');
      expect(entry.pageState).toEqual({ step: 'summary', shiftIndex: 0, candidatePage: 0, draft });
      const reviewCard = buildLeaveSubstitutePageCard(current, entry.pageState!);
      const review = JSON.stringify(reviewCard);
      expect(review).toContain('已完成 4/4 班');
      expect(review).toContain('finish_substitute_page');
      const finish = elements(reviewCard).find((element) => element.tag === 'button' && element.text?.content === '确认审批')!;
      expect(finish.behaviors[0].value.pageViewKey).toBe(readLeaveSubstitutePageViewKey(reviewCard));
    });

    it('paginates original-post candidates and enables finish only after all shifts are complete', () => {
      const input = fixture([65, 65, 65, 65]);
      const originalGroups = [input.shiftGroups[1]];
      const backfills = input.candidateSets[1].candidates;
      const candidateSets = input.candidateSets.map((set, index) => ({
        ...set,
        twoLevelCandidates: set.candidates.map((person, personIndex) => ({
          person,
          originalGroups: index === 0 && personIndex === 0 ? originalGroups : [],
          backfillCandidates: index === 0 && personIndex === 0 ? backfills : [],
        })),
      }));
      const paged = { ...input, candidateSets };
      const draft: LeaveShiftAssignmentSelection[] = input.candidateSets.map((set) => ({ shiftKey: set.shiftKey, substitutePersonRecordId: set.candidates[0].personRecordId }));
      const base = { draft, shiftIndex: 0, candidatePage: 2 };
      const backfillPage = buildLeaveSubstitutePageCard(paged, { ...base, step: 'backfill' }, 3);
      expect(options(backfillPage)).toEqual(backfills.slice(48).map((person) => person.personRecordId));
      expect(JSON.stringify(backfillPage)).toContain('"expectedRevision":3');
      expect(JSON.stringify(backfillPage)).toContain('"command":"choose_backfill"');
      const summaryPage = { ...base, candidatePage: 0, step: 'summary' as const };
      expect(JSON.stringify(buildLeaveSubstitutePageCard(paged, summaryPage))).not.toContain('finish_substitute_page');
      const completed = [...draft];
      completed[0] = {
        ...completed[0], backfillPersonRecordId: backfills[64].personRecordId, originalPostSignature: originalPostSignature(originalGroups),
      };
      const approved = JSON.stringify(buildLeaveSubstitutePageCard(paged, { ...summaryPage, draft: completed }));
      expect(approved).toContain('finish_substitute_page');
      expect(approved).toContain('补位 候选64');
      expect(approved).toContain('已完成 4/4 班');
    });

    it('renders a bounded navigation card with one payload for a 64-shift draft', () => {
      const person = (seed: string) => ({
        personRecordId: `rec${createHash('sha256').update(seed).digest('hex').slice(0, 17)}`,
        name: '测试候选', openId: '', position: '值班员', buildings: ['B楼'],
      });
      const groups = Array.from({ length: 64 }, (_, index) => {
        const scheduleDate = new Date(Date.UTC(2026, 7, 1 + index)).toISOString().slice(0, 10);
        const startAt = `${scheduleDate}T09:00`;
        const endAt = `${scheduleDate}T18:00`;
        return { ...shiftGroups[0], shiftKey: `${startAt}__${endAt}`, scheduleDate, startAt, endAt, scheduleRecordIds: [`schedule-${index}`] };
      });
      const candidateSets = groups.map((group, index) => {
        const primary = person(`primary-${index}`);
        const backup = person(`backup-${index}`);
        const original = { ...group, buildings: ['C楼'], scheduleRecordIds: [`original-${index}`] };
        const candidates = [primary, ...Array.from({ length: 64 }, (_, extra) => person(`extra-${index}-${extra}`))];
        return {
          shiftKey: group.shiftKey, candidates,
          twoLevelCandidates: [{ person: primary, originalGroups: [original], backfillCandidates: [backup] }],
        };
      });
      const draft = candidateSets.map((set) => {
        const [primary] = set.twoLevelCandidates;
        return {
          shiftKey: set.shiftKey, substitutePersonRecordId: primary.person.personRecordId,
          backfillPersonRecordId: primary.backfillCandidates[0].personRecordId,
          originalPostSignature: originalPostSignature(primary.originalGroups),
        };
      });
      const card = buildLeaveSubstitutePageCard({ ...context, shiftGroups: groups, candidateSets, substituteRequired: true }, { step: 'substitute', shiftIndex: 30, candidatePage: 1, draft });
      const serialized = JSON.stringify(card);
      const editor = elements(card).find((element) => element.tag === 'form')!;
      const callback = editor.elements[1].behaviors[0].value;
      expect(callback.command).toBe('perform');
      expect(callback.pageViewKey).toBe(readLeaveSubstitutePageViewKey(card));
      expect(parseLeaveLongConnectionCardAction({
        operator: { open_id: 'ou_approver' },
        context: { open_message_id: 'om_leave_1' },
        action: { tag: 'button', value: callback, form_value: { leave_page_candidate: 'page:substitute:31:0' } },
      })).toMatchObject({ kind: 'view', view: 'substitute_page', pageState: { shiftIndex: 31, candidatePage: 0, draft } });
      expect(options(card)).toEqual([
        ...candidateSets[30].candidates.slice(24, 48).map((candidate) => `person:${candidate.personRecordId}`),
        'page:substitute:30:0', 'page:substitute:30:2', 'page:backfill:30:0',
        'page:substitute:29:0', 'page:substitute:31:0', 'page:summary:30:0',
      ]);
      expect(serialized.match(/"draft":/g)).toHaveLength(1);
      expect(serialized.match(/"tag":"/g)?.length).toBeLessThan(50);
      expect(Buffer.byteLength(serialized)).toBeLessThan(15 * 1024);
    });

    it('requires an effective change to finish the adjustment from its summary', () => {
      const input = fixture([2, 2, 2, 2]);
      const draft = input.candidateSets.map((set) => ({ shiftKey: set.shiftKey, substitutePersonRecordId: set.candidates[0].personRecordId }));
      const shiftAssignments = input.shiftGroups.map((group, index) => ({
        ...group, ...draft[index], substituteName: '候选0', substituteOpenId: 'ou_previous',
        updatedByOpenId: 'ou_approver', updatedByName: '审批人', updatedAt: group.startAt,
      }));
      const initial = { step: 'summary' as const, shiftIndex: 0, candidatePage: 0, draft };
      const current = { ...input, shiftAssignments };
      const unchanged = JSON.stringify(buildLeaveSubstitutePageCard(current, initial, 3));
      expect(unchanged).toContain('替班人员未变更，无需提交。');
      expect(unchanged).not.toContain('finish_substitute_page');
      const revised = [...draft];
      revised[0] = { ...revised[0], substitutePersonRecordId: input.candidateSets[0].candidates[1].personRecordId };
      expect(JSON.stringify(buildLeaveSubstitutePageCard(current, { ...initial, draft: revised }, 3))).toContain('finish_substitute_page');
    });

    it('keeps the card body size check for unusually large mandatory evidence text', () => {
      expect(() => buildLeaveApprovalCard(fixture([1, 1, 1, 1], '大'.repeat(12000)))).toThrow('30 KB');
    });
  });

  it('renders one required substitute selector for every actual shift', () => {
    const shiftGroups = [
      {
        shiftKey: '2026-08-26T09:00__2026-08-26T18:00',
        scheduleDate: '2026-08-26',
        startAt: '2026-08-26T09:00',
        endAt: '2026-08-26T18:00',
        kind: 'white' as const,
        shift: '白班',
        buildings: ['A楼'],
        teams: ['一班'],
        scheduleRecordIds: ['schedule_1'],
        leaveHours: 8,
      },
      {
        shiftKey: '2026-08-27T18:00__2026-08-28T09:00',
        scheduleDate: '2026-08-27',
        startAt: '2026-08-27T18:00',
        endAt: '2026-08-28T09:00',
        kind: 'night' as const,
        shift: '夜班',
        buildings: ['B楼'],
        teams: ['二班'],
        scheduleRecordIds: ['schedule_2'],
        leaveHours: 15,
      },
    ];
    const card = buildLeaveApprovalCard({
      ...context,
      applicantName: '曹雷',
      substituteRequired: true,
      shiftGroups,
      candidateSets: [
        {
          shiftKey: shiftGroups[0].shiftKey,
          candidates: [
            {
              personRecordId: 'rec_zhang',
              name: '张三',
              openId: 'ou_zhang',
              position: '运维值班员',
              buildings: ['A楼'],
            },
          ],
        },
        {
          shiftKey: shiftGroups[1].shiftKey,
          candidates: [
            {
              personRecordId: 'rec_li',
              name: '李四',
              openId: 'ou_li',
              position: '运维值班员',
              buildings: ['B楼'],
            },
          ],
        },
      ],
      shiftAssignments: [],
      assignmentRevision: 0,
    });
    const serialized = JSON.stringify(card);

    expect(serialized).toContain(
      'leave_shift_substitute_MjAyNi0wOC0yNlQwOTowMF9fMjAyNi0wOC0yNlQxODowMA',
    );
    expect(serialized).toContain('2026-08-26');
    expect(serialized).toContain('2026-08-27');
    expect(serialized).toContain('曹雷');
    expect(serialized).toContain('张三');
    expect(serialized).toContain('李四');
    expect(serialized.match(/"required":true/gu)).toHaveLength(2);
    expect(serialized).toContain(
      'leave_approve_submit:rec_leave_1:supervisor:1:g2:r1',
    );
  });

  it('renders the optional long-white decision before any substitute rows', () => {
    const shiftGroups = [
      {
        shiftKey: '2026-08-26T09:00__2026-08-26T18:00',
        scheduleDate: '2026-08-26',
        startAt: '2026-08-26T09:00',
        endAt: '2026-08-26T18:00',
        kind: 'long_white' as const,
        shift: '长白',
        buildings: ['E楼'],
        teams: ['长白'],
        scheduleRecordIds: ['schedule_long_white_1'],
        leaveHours: 8,
      },
    ];
    const card = buildLeaveApprovalCard({
      ...context,
      applicantName: '曹雷',
      substituteDecisionRequired: true,
      shiftGroups,
      candidateSets: [
        {
          shiftKey: shiftGroups[0].shiftKey,
          candidates: [
            {
              personRecordId: 'rec_zhang',
              name: '张三',
              openId: 'ou_zhang',
              position: '长白',
              buildings: ['E楼'],
            },
          ],
        },
      ],
    });
    const serialized = JSON.stringify(card);
    const elements = (card.body as { elements: Array<Record<string, unknown>> })
      .elements;
    const decisionForm = elements.find(
      (element) => element.name === 'leave_substitute_decision',
    ) as { elements: Array<Record<string, unknown>> };
    const decisionSelector = decisionForm.elements.find(
      (element) => element.name === 'leave_substitute_requirement',
    );

    expect(decisionForm).toMatchObject({ tag: 'form' });
    expect(decisionSelector).toMatchObject({
      tag: 'select_static',
      required: true,
    });
    expect(serialized).toContain('leave_substitute_requirement');
    expect(serialized).toContain(
      'leave_substitute_decision_submit:rec_leave_1:supervisor:1',
    );
    expect(serialized).toContain('需要替班');
    expect(serialized).toContain('无需替班');
    expect(serialized).toContain('确认审批');
    expect(serialized).toContain('驳回');
    expect(serialized).not.toContain('逐班次替班安排');
    expect(serialized).not.toContain('rec_zhang');
    expect(serialized).not.toContain('leave_approve_submit:');
  });

  it('renders per-shift rows only after choosing that a substitute is required', () => {
    const shiftGroups = [
      {
        shiftKey: '2026-08-26T09:00__2026-08-26T18:00',
        scheduleDate: '2026-08-26',
        startAt: '2026-08-26T09:00',
        endAt: '2026-08-26T18:00',
        kind: 'long_white' as const,
        shift: '长白',
        buildings: ['E楼'],
        teams: ['长白'],
        scheduleRecordIds: ['schedule_long_white_1'],
        leaveHours: 8,
      },
    ];
    const serialized = JSON.stringify(
      buildLeaveApprovalCard({
        ...context,
        substituteDecisionRequired: true,
        substituteRequiredChoice: true,
        shiftGroups,
        candidateSets: [
          {
            shiftKey: shiftGroups[0].shiftKey,
            candidates: [
              {
                personRecordId: 'rec_zhang',
                name: '张三',
                openId: 'ou_zhang',
                position: '长白',
                buildings: ['E楼'],
              },
            ],
          },
        ],
      }),
    );

    expect(serialized).toContain('逐班次替班安排');
    expect(serialized).toContain('rec_zhang');
    expect(serialized).toContain(
      'leave_approve_submit:rec_leave_1:supervisor:1:g1:r1:d1',
    );
    expect(serialized).not.toContain('leave_substitute_decision_submit:');
  });

  it('hides every substitute row after choosing no substitute', () => {
    const serialized = JSON.stringify(
      buildLeaveApprovalCard({
        ...context,
        substituteDecisionRequired: true,
        substituteRequiredChoice: false,
        shiftGroups: [
          {
            shiftKey: '2026-08-26T09:00__2026-08-26T18:00',
            scheduleDate: '2026-08-26',
            startAt: '2026-08-26T09:00',
            endAt: '2026-08-26T18:00',
            kind: 'long_white',
            shift: '长白',
            buildings: ['H楼'],
            teams: ['长白'],
            scheduleRecordIds: ['schedule_long_white_1'],
            leaveHours: 8,
          },
        ],
      }),
    );

    expect(serialized).toContain('确认审批');
    expect(serialized).toContain('驳回');
    expect(serialized).toContain('"substituteRequired":false');
    expect(serialized).not.toContain('leave_substitute_requirement');
    expect(serialized).not.toContain('leave_substitute_decision_submit:');
    expect(serialized).not.toContain('leave_approve_submit:');
    expect(serialized).not.toContain('逐班次替班安排');
    expect(serialized).not.toContain('leave_shift_substitute_');
  });

  it('shows the rejection reason field only after the reject action is opened', () => {
    const serialized = JSON.stringify(buildLeaveRejectionPromptCard(context));

    expect(serialized).toContain('leave_rejection_reason');
    expect(serialized).toContain(
      'leave_reject_submit:rec_leave_1:supervisor:1',
    );
    expect(serialized).toContain('return_to_approval');
    expect(serialized).toContain('确认驳回');
  });

  it('requires the same substitute selection on a manager-direct card', () => {
    const serialized = JSON.stringify(
      buildLeaveApprovalCard({
        ...context,
        stageKey: 'manager',
        substituteRequired: true,
        substituteCandidates: [
          {
            personRecordId: 'rec_liaoxu',
            name: '廖栩',
            openId: '',
            position: '实习生（备岗）',
            buildings: ['E楼'],
          },
        ],
      }),
    );

    expect(serialized).toContain('select_static');
    expect(serialized).toContain('leave_approve_submit:rec_leave_1:manager:1');
  });

  it('renders absolute timestamps in Asia/Shanghai instead of raw UTC', () => {
    const serialized = JSON.stringify(
      buildLeaveApprovalCard({
        ...context,
        startAt: '2026-08-18T01:00:00.000Z',
        endAt: '2026-08-18T10:00:00.000Z',
      }),
    );

    expect(serialized).toContain('2026-08-18 09:00 至 2026-08-18 18:00');
    expect(serialized).not.toContain('2026-08-18 01:00');
  });

  it('keeps a disabled terminal action while removing every callback', () => {
    const card = buildLeaveTerminalCard({
      ...context,
      screenshotImageKeys: ['img_v3_leave_evidence_1'],
      screenshotStatus: 'ready',
      outcome: 'approved',
      actorName: '施小东',
      message: '主管已同意，待经理审批',
    });
    const serialized = JSON.stringify(card);
    const elements = (card.body as { elements: Array<Record<string, unknown>> })
      .elements;
    const imageIndex = elements.findIndex((element) => element.tag === 'img');
    const resultIndex = elements.findIndex((element) =>
      JSON.stringify(element).includes('处理结果'),
    );

    expect(serialized).not.toContain('callback');
    expect(serialized).toContain('主管已同意，待经理审批');
    expect(serialized).toContain('处理结果');
    expect(serialized).toContain('已处理');
    expect(serialized).toContain('"disabled":true');
    expect(serialized).toContain('img_v3_leave_evidence_1');
    expect(imageIndex).toBeGreaterThan(0);
    expect(resultIndex).toBeGreaterThan(imageIndex);
  });

  it('shows the rejection reason on the terminal result card', () => {
    const serialized = JSON.stringify(
      buildLeaveTerminalCard({
        ...context,
        outcome: 'rejected',
        actorName: '施小东',
        message: '请休假申请已驳回',
        rejectionReason: '当日值守力量不足',
      }),
    );

    expect(serialized).toContain('驳回原因');
    expect(serialized).toContain('当日值守力量不足');
    expect(serialized).not.toContain('callback');
  });

  it('renders a rerouted approval card as terminal and removes every callback', () => {
    const serialized = JSON.stringify(
      buildLeaveTerminalCard({
        ...context,
        outcome: 'rerouted',
        actorName: '系统路由修复',
        message: '审批已转交正确负责人，原卡片不可操作',
      }),
    );

    expect(serialized).toContain('请休假审批已转交');
    expect(serialized).toContain('审批已转交正确负责人');
    expect(serialized).toContain('原审批已失效');
    expect(serialized).toContain('"disabled":true');
    expect(serialized).not.toContain('callback');
  });

  it('initially shows the current substitute and a versioned editing entry after approval', () => {
    const serialized = JSON.stringify(
      buildLeaveSubstituteAdjustmentCard(
        {
          ...context,
          substituteName: '李四',
          substituteRequired: true,
          substituteCandidates: [
            {
              personRecordId: 'rec_substitute_new',
              name: '王五',
              openId: '',
              position: '实习生（备岗）',
              buildings: ['E楼'],
            },
          ],
        },
        2,
      ),
    );

    expect(serialized).toContain('替班调整');
    expect(serialized).toContain('当前替班');
    expect(serialized).toContain('李四');
    expect(serialized).toContain('调整人员');
    expect(serialized).toContain('人员无误，无需点击调整');
    expect(serialized).toContain('return_to_substitute_adjustment');
    expect(serialized).toContain('"expectedRevision":2');
    expect(serialized).not.toContain('rec_substitute_new');
    expect(serialized).not.toContain('select_static');
    expect(serialized).not.toContain('form_action_type');
    expect(serialized).not.toContain('提交替班调整');
  });

  it('shows the legacy single-person editor and reset only after opening editing', () => {
    const serialized = JSON.stringify(buildLeaveSubstituteAdjustmentCard({
      ...context,
      substituteName: '李四',
      substituteCandidates: [{ personRecordId: 'rec_substitute_new', name: '王五', openId: '', position: '备岗', buildings: ['E楼'] }],
    }, 2, true));
    expect(serialized).toContain('select_static');
    expect(serialized).toContain('rec_substitute_new');
    expect(serialized).toContain('leave_substitute_update_submit:rec_leave_1:2');
    expect(serialized).toContain('提交替班调整');
    expect(serialized).toContain('重新选择');
    expect(serialized).not.toContain('"content":"调整人员"');
  });

  it('terminalizes a substitute adjustment card without any callback', () => {
    const serialized = JSON.stringify(
      buildLeaveSubstituteAdjustmentTerminalCard(
        { ...context, substituteName: '王五' },
        '施小东',
      ),
    );

    expect(serialized).toContain('替班调整已提交');
    expect(serialized).toContain('王五');
    expect(serialized).not.toContain('callback');
    expect(serialized).not.toContain('form_action_type');
  });

  it.each([
    ['previous_substitute', '原替班安排已取消', '您原承担的替班已取消'],
    ['new_substitute', '新的替班安排', '您已被安排为新的替班人员'],
    ['stakeholder', '替班人员已变更', '审批完成后的替班安排已更新'],
  ] as const)(
    'creates a compact %s substitute-change notification without callbacks',
    (audience, title, message) => {
      const serialized = JSON.stringify(
        buildLeaveSubstituteChangeNotificationCard(
          { ...context, substituteName: '王五' },
          {
            audience,
            previousSubstituteName: '李四',
            substituteName: '王五',
            actorName: '陶必亮',
          },
        ),
      );

      expect(serialized).toContain(title);
      expect(serialized).toContain(message);
      expect(serialized).toContain('李四');
      expect(serialized).toContain('王五');
      expect(serialized).toContain('陶必亮');
      expect(serialized).not.toContain('callback');
      expect(serialized).not.toContain('form_action_type');
    },
  );
});
