import type { TwoLevelSubstituteCandidate } from './leave-two-level-substitution';
import type { LeaveWorkflowSnapshot } from './leave-workflow.store';
import type { LeaveShiftCandidateSet, LeaveSubstituteCandidate } from './leave-workflow.types';

type TwoLevelChoice<Person> = Omit<TwoLevelSubstituteCandidate, 'person' | 'backfillCandidates'> & {
  person: Person;
  backfillCandidates: Person[];
};

type ShiftCandidates<Person> = Omit<LeaveShiftCandidateSet, 'candidates' | 'twoLevelCandidates'> & {
  candidates: Person[];
  twoLevelCandidates?: TwoLevelChoice<Person>[];
};

type SnapshotCandidates<Person> = Omit<LeaveWorkflowSnapshot, 'substituteCandidates' | 'candidateSets'> & {
  substituteCandidates?: Person[];
  candidateSets?: ShiftCandidates<Person>[];
};

interface CompactLeaveWorkflowSnapshot extends SnapshotCandidates<number> {
  candidatePoolV1: LeaveSubstituteCandidate[];
}

export type SerializedLeaveWorkflowSnapshot = LeaveWorkflowSnapshot | CompactLeaveWorkflowSnapshot;

function plainObject(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function candidateRecord(value: unknown): value is LeaveSubstituteCandidate {
  if (!plainObject(value)) return false;
  const id = (value as LeaveSubstituteCandidate).personRecordId;
  return typeof id === 'string' && id.trim().length > 0;
}

function invalidCandidateEncoding(): Error {
  return new Error('请休假台账候选人引用无效');
}

function mapList<From, To>(items: From[], transform: (item: From) => To): To[] {
  if (!Array.isArray(items)) throw invalidCandidateEncoding();
  return Array.from(items, transform);
}

function remapCandidates<From, To>(source: SnapshotCandidates<From>, person: (value: From) => To): SnapshotCandidates<To> {
  const mapped = { ...source } as unknown as SnapshotCandidates<To>;
  if (source.substituteCandidates !== undefined) {
    mapped.substituteCandidates = mapList(source.substituteCandidates, person);
  }
  if (source.candidateSets !== undefined) {
    mapped.candidateSets = mapList(source.candidateSets, set => {
      if (!plainObject(set)) throw invalidCandidateEncoding();
      const mappedSet = { ...set } as unknown as ShiftCandidates<To>;
      mappedSet.candidates = mapList(set.candidates, person);
      if (set.twoLevelCandidates !== undefined) {
        mappedSet.twoLevelCandidates = mapList(set.twoLevelCandidates, choice => {
          if (!plainObject(choice) || !Array.isArray(choice.originalGroups)) throw invalidCandidateEncoding();
          return { ...choice, person: person(choice.person), backfillCandidates: mapList(choice.backfillCandidates, person) };
        });
      }
      return mappedSet;
    });
  }
  return mapped;
}

export function encodeLeaveApplicationCandidateLists(snapshot: LeaveWorkflowSnapshot): SerializedLeaveWorkflowSnapshot {
  if (!plainObject(snapshot) || Object.hasOwn(snapshot, 'candidatePoolV1')) return snapshot;
  const pool: LeaveSubstituteCandidate[] = [];
  const references = new Map<string, number>();
  // The additional JSON property adds a leading comma, its key, and the array delimiters.
  let poolBytes = ',"candidatePoolV1":[]'.length;
  let savedBytes = 0;
  try {
    const compact = remapCandidates(snapshot, candidate => {
      if (!candidateRecord(candidate)) throw invalidCandidateEncoding();
      const value = JSON.stringify(candidate);
      if (!value.startsWith('{')) throw invalidCandidateEncoding();
      const valueBytes = Buffer.byteLength(value);
      let index = references.get(value);
      if (index === undefined) {
        index = pool.length;
        pool.push(candidate);
        references.set(value, index);
        poolBytes += valueBytes + (index > 0 ? 1 : 0);
      }
      savedBytes += valueBytes - String(index).length;
      return index;
    });
    // References replace only the byte spans we measured, with no need to serialize both snapshots.
    return savedBytes > poolBytes ? { ...compact, candidatePoolV1: pool } : snapshot;
  } catch {
    // Keep malformed legacy values in the classic representation for the existing reader to handle.
    return snapshot;
  }
}

export function decodeLeaveApplicationCandidateLists(snapshot: SerializedLeaveWorkflowSnapshot): LeaveWorkflowSnapshot {
  if (!plainObject(snapshot) || !Object.hasOwn(snapshot, 'candidatePoolV1')) return snapshot as LeaveWorkflowSnapshot;
  const { candidatePoolV1: pool, ...compact } = snapshot as CompactLeaveWorkflowSnapshot;
  if (!Array.isArray(pool) || !pool.length || !Array.from(pool).every(candidateRecord)) throw invalidCandidateEncoding();
  return remapCandidates(compact, index => {
    if (!Number.isSafeInteger(index) || index < 0 || index >= pool.length) throw invalidCandidateEncoding();
    return pool[index];
  });
}
