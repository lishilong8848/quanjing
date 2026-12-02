import type { AccessSessionResponse } from '../../shared/access-control.interface';
import { alarmReadScope, isAlarmReadDenied } from '../../client/src/pages/alarm-read-access';

const session = {
  role: 'professional_engineer',
  accountId: 'synthetic-a',
  principalFingerprint: 'synthetic-principal',
  buildings: ['A楼'],
  authorizationVersion: 1,
} as AccessSessionResponse;

it('登录续期不清空当前视图，换人、换楼或读取权限修订会重新读取', () => {
  const before = alarmReadScope(session);
  expect(alarmReadScope({ ...session, expiresAt: 9000 })).toBe(before);
  for (const next of [
    { ...session, accountId: 'synthetic-b' },
    { ...session, buildings: ['B楼'] as const },
    { ...session, authorizationVersion: 2 },
    { ...session, pagePermissionsRevision: 1 },
  ]) expect(alarmReadScope(next)).not.toBe(before);
});

it('只在身份或授权被拒时丢弃上次有效的读数', () => {
  expect([401, 403, 429, 500, 503].map((status) => isAlarmReadDenied({ response: { status } })))
    .toEqual([true, true, false, false, false]);
  expect(isAlarmReadDenied(new Error('timeout'))).toBe(false);
});
