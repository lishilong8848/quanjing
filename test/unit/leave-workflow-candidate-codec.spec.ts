import {
  decodeLeaveApplicationCandidateLists,
  encodeLeaveApplicationCandidateLists,
  type SerializedLeaveWorkflowSnapshot,
} from '../../server/modules/leave-workflow/leave-workflow-candidate-codec';
import type { LeaveWorkflowSnapshot } from '../../server/modules/leave-workflow/leave-workflow.store';
import { fixture } from './fixtures/leave-two-level';

function snapshotWithCandidates() {
  const data = fixture();
  const applicants = Array.from({ length: 160 }, (_, index) => ({
    personRecordId: `rec_test_${index}`,
    name: `隔离候选人${index}`,
    openId: `ou_test_${index}`,
    position: '运维值班员',
    buildings: ['C楼', 'E楼'],
    extraMetadata: { version: 2, note: '✓ 候选人历史资料' },
  }));
  const changedPosition = { ...applicants[0], position: '主管' };
  return {
    ...data.application.snapshot,
    applicantNotificationOpenIds: [],
    substituteCandidates: applicants,
    candidateSets: ['白班', '跨夜班', '跨月班'].map((shiftKey, index) => ({
      shiftKey,
      candidates: index === 1 ? [changedPosition, ...applicants.slice(1).reverse()] : applicants,
      twoLevelCandidates: [{
        person: index === 1 ? changedPosition : applicants[0],
        originalGroups: data.originalGroups,
        backfillCandidates: applicants.slice(1),
        unknownPolicy: { pinned: true },
      }],
      unknownShiftMetadata: [null, '保留'],
    })),
    shiftAssignments: data.assignments,
    unknownSnapshotMetadata: { applicants },
  } satisfies LeaveWorkflowSnapshot & Record<string, unknown>;
}

describe('leave workflow candidate snapshot codec', () => {
  it('deduplicates exact candidate values without changing list order, revision data, or two-level substitution metadata', () => {
    const original = snapshotWithCandidates();
    const classicJson = JSON.stringify(original);
    const encoded = encodeLeaveApplicationCandidateLists(original);
    expect('candidatePoolV1' in encoded).toBe(true);
    if (!('candidatePoolV1' in encoded)) throw Error('Expected compact test fixture');
    expect(encoded.candidatePoolV1).toHaveLength(161);
    expect(encoded.candidatePoolV1[0]).toMatchObject({ personRecordId: 'rec_test_0', position: '运维值班员' });
    expect(encoded.candidatePoolV1[160]).toMatchObject({ personRecordId: 'rec_test_0', position: '主管' });
    expect(encoded.candidateSets?.[1].twoLevelCandidates?.[0].person).toBe(160);
    expect(encoded.candidateSets?.[1].candidates.slice(0, 3)).toEqual([160, 159, 158]);
    const encodedJson = JSON.stringify(encoded);
    expect(Buffer.byteLength(encodedJson)).toBeLessThan(Buffer.byteLength(classicJson) * 0.4);
    const restored = decodeLeaveApplicationCandidateLists(JSON.parse(encodedJson));
    expect(JSON.stringify(restored)).toBe(classicJson);
    expect(JSON.stringify(original)).toBe(classicJson);
    expect(restored.shiftAssignments).toEqual(original.shiftAssignments);
  });

  it('leaves classic input intact when there is no saving and preserves absent properties in compact input', () => {
    const original = snapshotWithCandidates();
    const { candidateSets: sets, substituteCandidates: people, ...base } = original;
    const minimal = { ...base, substituteCandidates: [people[0]] };
    expect(encodeLeaveApplicationCandidateLists(minimal)).toBe(minimal);
    expect(decodeLeaveApplicationCandidateLists(minimal)).toBe(minimal);

    const classicWithMissingFields = { ...base, candidateSets: [...sets, { shiftKey: '旧班次', candidates: people }] };
    const compact = encodeLeaveApplicationCandidateLists(classicWithMissingFields);
    expect(Object.hasOwn(compact, 'candidatePoolV1')).toBe(true);
    expect(JSON.stringify(decodeLeaveApplicationCandidateLists(JSON.parse(JSON.stringify(compact))))).toBe(JSON.stringify(classicWithMissingFields));
  });

  it.each([null, '0', -1, 161, 1.5, { personRecordId: 'rec_test_1' }])('rejects a malformed compact person reference (%p)', invalid => {
    const raw = JSON.parse(JSON.stringify(encodeLeaveApplicationCandidateLists(snapshotWithCandidates())));
    raw.candidateSets[1].twoLevelCandidates[0].backfillCandidates[0] = invalid;
    expect(() => decodeLeaveApplicationCandidateLists(raw)).toThrow('请休假台账候选人引用无效');
  });

  it('rejects a missing pool member instead of opening an incomplete approval candidate list', () => {
    const raw = JSON.parse(JSON.stringify(encodeLeaveApplicationCandidateLists(snapshotWithCandidates())));
    raw.candidatePoolV1[0] = null;
    expect(() => decodeLeaveApplicationCandidateLists(raw as SerializedLeaveWorkflowSnapshot)).toThrow('请休假台账候选人引用无效');
  });

  it('keeps malformed classic rows untouched but rejects missing required compact references', () => {
    const snapshot = snapshotWithCandidates();
    const rawClassic = JSON.parse(JSON.stringify(snapshot));
    delete rawClassic.candidateSets[1].twoLevelCandidates[0].person;
    expect(encodeLeaveApplicationCandidateLists(rawClassic)).toBe(rawClassic);
    const rawCompact = JSON.parse(JSON.stringify(encodeLeaveApplicationCandidateLists(snapshot)));
    delete rawCompact.candidateSets[1].twoLevelCandidates[0].person;
    expect(() => decodeLeaveApplicationCandidateLists(rawCompact)).toThrow('请休假台账候选人引用无效');
  });
});
