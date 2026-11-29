import { parseLeaveLongConnectionCardAction } from './leave-workflow.callback';
import { encodeLeaveSubstitutePageDraft } from './leave-substitute-page-payload';

describe('parseLeaveLongConnectionCardAction', () => {
  it('parses only the explicit leave workflow callback payload', () => {
    const parsed = parseLeaveLongConnectionCardAction({
      event_type: 'card.action.trigger',
      operator: { open_id: 'ou_approver' },
      context: { open_message_id: 'om_leave_1' },
      action: {
        tag: 'button',
        value: {
          version: 1,
          workflowType: 'leave',
          action: 'approve',
          recordId: 'rec_leave_1',
          applicationKey: 'leave:rec_leave_1',
          stageKey: 'supervisor',
          stageVersion: 1,
        },
      },
    });

    expect(parsed).toMatchObject({
      action: 'approve',
      actorOpenId: 'ou_approver',
      recordId: 'rec_leave_1',
      stageKey: 'supervisor',
      stageVersion: 1,
    });
    expect(parsed.eventId).toMatch(/^ws_leave_/u);
  });

  it('parses final approval from the rebuilt no-substitute card', () => {
    const parsed = parseLeaveLongConnectionCardAction({
      event_type: 'card.action.trigger',
      operator: { open_id: 'ou_approver' },
      context: { open_message_id: 'om_leave_1' },
      action: {
        tag: 'button',
        value: {
          version: 1,
          workflowType: 'leave',
          action: 'approve',
          recordId: 'rec_leave_1',
          applicationKey: 'leave:rec_leave_1',
          stageKey: 'supervisor',
          stageVersion: 1,
          substituteRequired: false,
        },
      },
    });

    expect(parsed).toMatchObject({
      kind: 'approval',
      action: 'approve',
      substituteRequired: false,
    });
  });

  it.each([
    ['required', 'view', 'substitute_required'],
    ['not_required', 'approval', undefined],
  ] as const)(
    'parses the submitted %s substitute decision form',
    (decision, kind, view) => {
      const parsed = parseLeaveLongConnectionCardAction({
        event_type: 'card.action.trigger',
        operator: { open_id: 'ou_approver' },
        context: { open_message_id: 'om_leave_1' },
        action: {
          tag: 'button',
          name: 'leave_substitute_decision_submit:rec_leave_1:supervisor:1',
          form_value: {
            leave_substitute_requirement: decision,
          },
        },
      });

      expect(parsed).toMatchObject({
        kind,
        recordId: 'rec_leave_1',
        stageKey: 'supervisor',
        stageVersion: 1,
        ...(view ? { view } : { action: 'approve', substituteRequired: false }),
      });
    },
  );

  it.each([
    ['required', 'substitute_required'],
    ['not_required', 'substitute_not_required'],
  ] as const)(
    'parses an immediate %s substitute decision card view',
    (option, view) => {
      const parsed = parseLeaveLongConnectionCardAction({
        event_type: 'card.action.trigger',
        operator: { open_id: 'ou_approver' },
        context: { open_message_id: 'om_leave_1' },
        action: {
          tag: 'select_static',
          option,
          value: {
            version: 1,
            workflowType: 'leave',
            action: 'select_substitute_requirement',
            recordId: 'rec_leave_1',
            applicationKey: 'leave:rec_leave_1',
            stageKey: 'supervisor',
            stageVersion: 1,
          },
        },
      });

      expect(parsed).toMatchObject({
        kind: 'view',
        view,
        recordId: 'rec_leave_1',
        stageKey: 'supervisor',
        stageVersion: 1,
      });
    },
  );

  it('parses an in-form substitute decision from the real Feishu form_value shape', () => {
    const parsed = parseLeaveLongConnectionCardAction({
      event_type: 'card.action.trigger',
      operator: { open_id: 'ou_approver' },
      context: { open_message_id: 'om_leave_1' },
      action: {
        tag: 'select_static',
        form_value: {
          leave_substitute_requirement: 'required',
        },
        value: {
          version: 1,
          workflowType: 'leave',
          action: 'select_substitute_requirement',
          recordId: 'rec_leave_1',
          applicationKey: 'leave:rec_leave_1',
          stageKey: 'supervisor',
          stageVersion: 1,
        },
      },
    });

    expect(parsed).toMatchObject({
      kind: 'view',
      view: 'substitute_required',
      recordId: 'rec_leave_1',
      stageKey: 'supervisor',
      stageVersion: 1,
    });
  });

  it('parses a rebuilt required-substitute form without trusting hidden form state', () => {
    const parsed = parseLeaveLongConnectionCardAction({
      event_type: 'card.action.trigger',
      operator: { open_id: 'ou_approver' },
      context: { open_message_id: 'om_leave_1' },
      action: {
        tag: 'button',
        name: 'leave_approve_submit:rec_leave_1:supervisor:1:g1:r1:d1',
        form_value: {
          leave_shift_substitute_MjAyNi0wOC0yNlQwOTowMF9fMjAyNi0wOC0yNlQxODowMA:
            'rec_zhang',
        },
      },
    });

    expect(parsed).toMatchObject({
      kind: 'approval',
      substituteRequired: true,
    });
  });

  it('rejects another workflow before it can enter the leave handler', () => {
    expect(() =>
      parseLeaveLongConnectionCardAction({
        action: { tag: 'button', value: { workflowType: 'overtime' } },
      }),
    ).toThrow('非请休假审批卡片回调');
  });

  it('parses the substitute person selected by a supervisor form submit', () => {
    const parsed = parseLeaveLongConnectionCardAction({
      event_type: 'card.action.trigger',
      operator: { open_id: 'ou_approver' },
      context: { open_message_id: 'om_leave_1' },
      action: {
        tag: 'button',
        name: 'leave_approve_submit:rec_leave_1:supervisor:1',
        form_value: {
          leave_substitute_person_record_id: 'rec_substitute',
        },
      },
    });

    expect(parsed).toMatchObject({
      action: 'approve',
      recordId: 'rec_leave_1',
      stageKey: 'supervisor',
      stageVersion: 1,
      substitutePersonRecordId: 'rec_substitute',
    });
  });

  it('parses an exact multi-shift substitute mapping', () => {
    const parsed = parseLeaveLongConnectionCardAction({
      event_type: 'card.action.trigger',
      operator: { open_id: 'ou_approver' },
      context: { open_message_id: 'om_leave_multi_1' },
      action: {
        tag: 'button',
        name: 'leave_approve_submit:rec_leave_1:supervisor:1:g2:r1',
        form_value: {
          leave_shift_substitute_MjAyNi0wOC0yNlQwOTowMF9fMjAyNi0wOC0yNlQxODowMA:
            'rec_zhang',
          leave_shift_substitute_MjAyNi0wOC0yN1QxODowMF9fMjAyNi0wOC0yOFQwOTowMA:
            'rec_li',
        },
      },
    });

    expect(parsed).toMatchObject({
      kind: 'approval',
      shiftSelections: [
        {
          shiftKey: '2026-08-26T09:00__2026-08-26T18:00',
          substitutePersonRecordId: 'rec_zhang',
        },
        {
          shiftKey: '2026-08-27T18:00__2026-08-28T09:00',
          substitutePersonRecordId: 'rec_li',
        },
      ],
    });
  });

  it.each([
    ['required', true, 'rec_zhang'],
    ['not_required', false, undefined],
  ] as const)(
    'parses a long-white %s decision with conditional shift selections',
    (decision, substituteRequired, selectedRecordId) => {
      const fieldName =
        'leave_shift_substitute_MjAyNi0wOC0yNlQwOTowMF9fMjAyNi0wOC0yNlQxODowMA';
      const parsed = parseLeaveLongConnectionCardAction({
        event_type: 'card.action.trigger',
        operator: { open_id: 'ou_approver' },
        context: { open_message_id: 'om_leave_long_white_1' },
        action: {
          tag: 'button',
          name: 'leave_approve_submit:rec_leave_1:supervisor:1:g1:r0:o1',
          form_value: {
            leave_substitute_requirement: decision,
            ...(selectedRecordId ? { [fieldName]: selectedRecordId } : {}),
          },
        },
      });

      expect(parsed).toMatchObject({
        kind: 'approval',
        substituteRequired,
        shiftSelections: selectedRecordId
          ? [
              {
                shiftKey: '2026-08-26T09:00__2026-08-26T18:00',
                substitutePersonRecordId: selectedRecordId,
              },
            ]
          : [],
      });
    },
  );

  it('rejects a long-white approval form without the required decision', () => {
    expect(() =>
      parseLeaveLongConnectionCardAction({
        event_type: 'card.action.trigger',
        operator: { open_id: 'ou_approver' },
        context: { open_message_id: 'om_leave_long_white_missing' },
        action: {
          tag: 'button',
          name: 'leave_approve_submit:rec_leave_1:supervisor:1:g1:r0:o1',
          form_value: {},
        },
      }),
    ).toThrow('请选择是否需要替班');
  });

  it.each([
    [
      'malformed token',
      {
        leave_shift_substitute_not_valid$: 'rec_zhang',
      },
    ],
    [
      'unknown form field',
      {
        unexpected_field: 'rec_zhang',
      },
    ],
    [
      'absent required selection',
      {
        leave_shift_substitute_MjAyNi0wOC0yNlQwOTowMF9fMjAyNi0wOC0yNlQxODowMA:
          'rec_zhang',
      },
    ],
  ])('rejects %s in a multi-shift form', (_label, formValue) => {
    expect(() =>
      parseLeaveLongConnectionCardAction({
        operator: { open_id: 'ou_approver' },
        context: { open_message_id: 'om_leave_multi_invalid' },
        action: {
          tag: 'button',
          name: 'leave_approve_submit:rec_leave_1:supervisor:1:g2:r1',
          form_value: formValue,
        },
      }),
    ).toThrow();
  });

  it('rejects duplicate decoded shift keys', () => {
    expect(() =>
      parseLeaveLongConnectionCardAction({
        operator: { open_id: 'ou_approver' },
        context: { open_message_id: 'om_leave_multi_duplicate' },
        action: {
          tag: 'button',
          name: 'leave_approve_submit:rec_leave_1:supervisor:1:g2:r1',
          form_value: {
            leave_shift_substitute_MA: 'rec_zhang',
            leave_shift_substitute_MB: 'rec_li',
          },
        },
      }),
    ).toThrow();
  });

  it('limits mapping field count and total decoded payload size', () => {
    const tooMany = Object.fromEntries(
      Array.from({ length: 65 }, (_, index) => [
        `leave_shift_substitute_${Buffer.from(`shift-${index}`).toString('base64url')}`,
        'rec_zhang',
      ]),
    );
    const oversized = Object.fromEntries(
      Array.from({ length: 64 }, (_, index) => [
        `leave_shift_substitute_${Buffer.from(`shift-${index}`).toString('base64url')}`,
        `rec_${'x'.repeat(300)}`,
      ]),
    );
    const parse = (formValue: Record<string, string>) =>
      parseLeaveLongConnectionCardAction({
        operator: { open_id: 'ou_approver' },
        context: { open_message_id: 'om_leave_multi_limit' },
        action: {
          tag: 'button',
          name: 'leave_approve_submit:rec_leave_1:manager:1:g64:r0',
          form_value: formValue,
        },
      });

    expect(() => parse(tooMany)).toThrow();
    expect(() => parse(oversized)).toThrow();
  });

  it('preserves the manager stage on a manager-direct substitute form submit', () => {
    const parsed = parseLeaveLongConnectionCardAction({
      event_type: 'card.action.trigger',
      operator: { open_id: 'ou_manager' },
      context: { open_message_id: 'om_leave_manager_1' },
      action: {
        tag: 'button',
        name: 'leave_approve_submit:rec_leave_manager:manager:1',
        form_value: {
          leave_substitute_person_record_id: 'rec_substitute',
        },
      },
    });

    expect(parsed).toMatchObject({
      action: 'approve',
      recordId: 'rec_leave_manager',
      stageKey: 'manager',
      stageVersion: 1,
      substitutePersonRecordId: 'rec_substitute',
    });
  });

  it('parses a required rejection reason from the reject form', () => {
    const parsed = parseLeaveLongConnectionCardAction({
      event_type: 'card.action.trigger',
      operator: { open_id: 'ou_manager' },
      context: { open_message_id: 'om_leave_manager_2' },
      action: {
        tag: 'button',
        name: 'leave_reject_submit:rec_leave_manager:manager:2',
        form_value: { leave_rejection_reason: '当日保障力量不足' },
      },
    });

    expect(parsed).toMatchObject({
      action: 'reject',
      recordId: 'rec_leave_manager',
      stageKey: 'manager',
      stageVersion: 2,
      rejectionReason: '当日保障力量不足',
    });
  });

  it('parses opening the rejection view without treating it as a business decision', () => {
    const parsed = parseLeaveLongConnectionCardAction({
      event_type: 'card.action.trigger',
      operator: { open_id: 'ou_manager' },
      context: { open_message_id: 'om_leave_manager_2' },
      action: {
        tag: 'button',
        value: {
          version: 1,
          workflowType: 'leave',
          action: 'open_rejection',
          recordId: 'rec_leave_manager',
          applicationKey: 'leave:rec_leave_manager',
          stageKey: 'manager',
          stageVersion: 2,
        },
      },
    });

    expect(parsed).toMatchObject({
      kind: 'view',
      view: 'rejection',
      recordId: 'rec_leave_manager',
      stageKey: 'manager',
      stageVersion: 2,
    });
  });

  it('parses a versioned substitute adjustment form', () => {
    const parsed = parseLeaveLongConnectionCardAction({
      event_type: 'card.action.trigger',
      operator: { open_id: 'ou_manager' },
      context: { open_message_id: 'om_leave_adjustment_1' },
      action: {
        tag: 'button',
        name: 'leave_substitute_update_submit:rec_leave_manager:2',
        form_value: {
          leave_substitute_person_record_id: 'rec_substitute_new',
        },
      },
    });

    expect(parsed).toMatchObject({
      kind: 'substitute_update',
      recordId: 'rec_leave_manager',
      expectedRevision: 2,
      substitutePersonRecordId: 'rec_substitute_new',
    });
  });
});

describe('paged substitution card callbacks', () => {
  const shiftKey = '2026-11-29T20:00__2026-11-30T08:00';
  const selection = { shiftKey, substitutePersonRecordId: 'rec_substitute' };
  const sign = 'a'.repeat(64);
  const completed = { ...selection, backfillPersonRecordId: 'rec_backfill', originalPostSignature: sign };
  const pageState = { step: 'substitute', shiftIndex: 0, candidatePage: 1, draft: [selection] };

  function parse(value: Record<string, unknown> = {}, formValue?: unknown) {
    return parseLeaveLongConnectionCardAction({
      event_type: 'card.action.trigger',
      operator: { open_id: 'ou_supervisor' },
      context: { open_message_id: 'om_leave_page' },
      action: {
        tag: 'button',
        name: 'leave_page_choose',
        form_value: formValue,
        value: {
          version: 1,
          workflowType: 'leave',
          action: 'substitute_page',
          recordId: 'rec_leave',
          applicationKey: 'leave:rec_leave',
          stageKey: 'supervisor',
          stageVersion: 2,
          pageState,
          ...value,
        },
      },
    });
  }

  it('keeps a prior shift selection during navigation and preserves stage and message identity', () => {
    expect(parse()).toMatchObject({
      kind: 'view', view: 'substitute_page', pageState,
      recordId: 'rec_leave', stageKey: 'supervisor', stageVersion: 2,
      actorOpenId: 'ou_supervisor', messageId: 'om_leave_page',
    });
  });

  it('reads the selected candidate from the Feishu form submit as navigation only', () => {
    expect(parse({ command: 'choose_substitute' }, { leave_page_candidate: 'rec_other_substitute' })).toMatchObject({
      kind: 'view', view: 'substitute_page', pageCommand: 'choose_substitute', pageCandidate: 'rec_other_substitute', pageState,
    });
    const backfillPage = { ...pageState, step: 'backfill', draft: [{ ...selection, originalPostSignature: sign }] };
    expect(parse({ pageState: backfillPage, expectedRevision: 0, command: 'choose_backfill' }, { leave_page_candidate: 'rec_backfill' })).toMatchObject({
      kind: 'adjustment_view', view: 'substitute_page', expectedRevision: 0,
      pageCommand: 'choose_backfill', pageCandidate: 'rec_backfill', pageState: backfillPage,
    });
  });

  it('routes the summary confirmation through the existing approval and adjustment actions', () => {
    const summary = { ...pageState, step: 'summary', draft: [completed] };
    const finish = { action: 'finish_substitute_page', pageState: summary };
    expect(parse(finish)).toMatchObject({ kind: 'approval', action: 'approve', substituteRequired: true, shiftSelections: [completed] });
    expect(parse({ ...finish, expectedRevision: 3 })).toMatchObject({ kind: 'substitute_update', expectedRevision: 3, shiftSelections: [completed] });
  });

  it('preserves a valid page view key through navigation and final submission', () => {
    const pageViewKey = `${'a'.repeat(21)}_`;
    const finish = { action: 'finish_substitute_page', pageState: { ...pageState, step: 'summary', draft: [completed] }, pageViewKey };
    expect(parse()).not.toHaveProperty('pageViewKey');
    expect(parse({ pageViewKey })).toMatchObject({ kind: 'view', pageViewKey });
    expect(parse({ pageViewKey, expectedRevision: 3 })).toMatchObject({ kind: 'adjustment_view', pageViewKey });
    expect(parse(finish)).toMatchObject({ kind: 'approval', pageViewKey });
    expect(parse({ ...finish, expectedRevision: 3 })).toMatchObject({ kind: 'substitute_update', pageViewKey });
    expect(parse({ command: 'perform', pageViewKey }, { leave_page_candidate: 'page:substitute:0:2' })).toMatchObject({ kind: 'view', pageViewKey });
    expect(() => parse({ pageViewKey: 'a'.repeat(21) })).toThrow('替班分页卡片视图无效');
    expect(() => parse({ ...finish, pageViewKey: `${'a'.repeat(21)}=` })).toThrow('替班分页卡片视图无效');
  });

  it('restores the draft from the compact form and restricts a compact submit to the summary', () => {
    const draft = encodeLeaveSubstitutePageDraft([completed]);
    expect(parse({ command: 'perform', pageState: { ...pageState, draft } },
      { leave_page_candidate: 'page:summary:0:1' })).toMatchObject({
      kind: 'view', view: 'substitute_page', pageState: { step: 'summary', candidatePage: 1, draft: [completed] },
    });
    expect(parse({ command: 'perform', pageState: { ...pageState, draft } },
      { leave_page_candidate: 'person:rec_alternate' })).toMatchObject({
      kind: 'view', pageCommand: 'choose_substitute', pageCandidate: 'rec_alternate',
    });
    expect(() => parse({ command: 'perform', pageState: { ...pageState, draft } }, { leave_page_candidate: 'finish' })).toThrow();
    expect(parse({ command: 'perform', pageState: { ...pageState, draft, step: 'summary' } },
      { leave_page_candidate: 'finish' })).toMatchObject({ kind: 'approval', shiftSelections: [completed] });
    expect(() => parse({ pageState: { ...pageState, draft: 'not_encoded_json' } })).toThrow('草稿无效');
  });

  it.each([
    { applicationKey: 'leave:rec_other' },
    { expectedRevision: -1 },
    { pageState: { ...pageState, candidatePage: -1 } },
    { pageState: { ...pageState, draft: [selection, selection] } },
    { pageState: { ...pageState, draft: [{ ...selection, backfillPersonRecordId: 'rec_backfill' }] } },
    { pageState: { ...pageState, draft: [{ ...completed, backfillPersonRecordId: completed.substitutePersonRecordId }] } },
    { action: 'finish_substitute_page' },
  ])('rejects malformed paging scope, state, or unfinished confirmation (%#)', (patch) => {
    expect(() => parse(patch)).toThrow();
  });

  it('rejects tampered candidate inputs and oversized drafts', () => {
    expect(() => parse({ command: 'choose_backfill' }, { leave_page_candidate: 'rec_backfill' })).toThrow();
    expect(() => parse({ command: 'choose_substitute' }, { leave_page_candidate: 'rec_new', unknown: 'rec_other' })).toThrow();
    expect(() => parse({}, { leave_page_candidate: 'rec_new' })).toThrow();
    const oversized = encodeLeaveSubstitutePageDraft([{ ...selection, substitutePersonRecordId: 'x'.repeat(33 * 1024) }]);
    expect(() => parse({ pageState: { ...pageState, draft: oversized } })).toThrow('草稿无效或过大');
  });

  it('roundtrips 65 legitimately selected shifts within the decoded byte limit', () => {
    const draft = Array.from({ length: 65 }, (_, index) => ({
      ...completed,
      shiftKey: `${new Date(Date.UTC(2026, 10, 29, index)).toISOString().slice(0, 16)}__${new Date(Date.UTC(2026, 10, 29, index + 12)).toISOString().slice(0, 16)}`,
      substitutePersonRecordId: 's'.repeat(100),
      backfillPersonRecordId: 'b'.repeat(100),
    }));
    const wire = encodeLeaveSubstitutePageDraft(draft);
    expect(parse({ pageState: { ...pageState, draft: wire } })).toMatchObject({
      kind: 'view', pageState: { draft },
    });
    expect(parse({ action: 'finish_substitute_page', pageState: { ...pageState, step: 'summary', draft: wire } })).toMatchObject({
      kind: 'approval', shiftSelections: draft,
    });
    expect(() => parse({ pageState: { ...pageState, draft: [...draft, completed] } })).toThrow('逐班次替班草稿无效');
  });
});
