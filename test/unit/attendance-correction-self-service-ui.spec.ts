jest.mock('@lark-apaas/client-toolkit/utils/getAxiosForBackend', () => ({ axiosForBackend: jest.fn() }), { virtual: true });
import { axiosForBackend } from '@lark-apaas/client-toolkit/utils/getAxiosForBackend';
import { createAttendanceCorrection, listAttendanceCorrections, recordCorrectionOperation } from '../../client/src/api/attendance-corrections';
import { correctionReviewRecords, correctionStatus, formatCorrectionTime, hasCurrentCorrection, safeDingTalkUrl } from '../../client/src/pages/AttendanceCorrections/presentation';

describe('attendance correction self-service visibility', () => {
  it('uses only the existing list GET to show six real timestamps in Beijing time across midnight', async () => {
    const request = jest.mocked(axiosForBackend);
    request.mockClear();
    const start = Date.parse('2026-12-09T16:01:00Z');
    const punches = Array.from({ length: 7 }, (_, i) => start - i * 120_000);
    request.mockResolvedValueOnce({ data: { enabled: true, records: [{ isMine: false, actualAt: '2026-12-12T05:00' }],
      recentPunches: [0, 1735400000, NaN, 'bad', Number.MAX_SAFE_INTEGER, ...[...punches].reverse(), start] } } as never);
    const list = await listAttendanceCorrections(undefined, new AbortController().signal);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: 'GET', url: '/api/attendance/corrections' }));
    expect(list.recentPunches).toEqual(punches.slice(0, 6));
    expect(list.recentPunches?.slice(0, 2).map(at => formatCorrectionTime(new Date(at).toISOString()).slice(5)))
      .toEqual(['12-10 00:01', '12-09 23:59']);
  });
  it('discards punch times on a linked detail and clears them for older or disabled responses', async () => {
    const request = jest.mocked(axiosForBackend);
    const signal = new AbortController().signal;
    const sample = { records: [], recentPunches: [Date.parse('2026-12-09T16:01:00Z')] };
    request.mockResolvedValueOnce({ data: { ...sample, enabled: true } } as never)
      .mockResolvedValueOnce({ data: { ...sample, enabled: false } } as never)
      .mockResolvedValueOnce({ data: { enabled: true, records: [] } } as never);
    expect((await listAttendanceCorrections('other-user-request', signal)).recentPunches).toEqual([]);
    expect((await listAttendanceCorrections(undefined, signal)).recentPunches).toEqual([]);
    expect((await listAttendanceCorrections(undefined, signal)).recentPunches).toBeUndefined();
  });
  it('does not show the approval section when ordinary users only have their own applications', () => {
    expect(correctionReviewRecords([{ id: 'own', isMine: true, canApprove: false }])).toEqual([]);
  });

  it('does not hide reviewer history or server-approved actions, even on an owned record', () => {
    const history = { id: 'reviewed', isMine: false, canApprove: false };
    const own = { id: 'owned-only', isMine: true, canApprove: false };
    const assigned = { id: 'assigned-by-server', isMine: true, canApprove: true };
    expect(correctionReviewRecords([history, own, assigned])).toEqual([assigned, history]);
  });
  it('requests one shared OA approval by default and preserves an explicit approver and evidence', async () => {
    const request = jest.mocked(axiosForBackend);
    request.mockClear();
    const draft = { clientMutationId: 'one', workDate: '2026-12-12', pointId: 'start', actualAt: '2026-12-12T09:02', reason: '漏打卡' };
    for (const data of [draft, { ...draft, clientMutationId: 'two', approverAccountId: 'reviewer', evidenceIds: ['photo'] }]) {
      request.mockResolvedValueOnce({ data: { record: { id: data.clientMutationId, status: 'validating' } } } as never);
      expect((await createAttendanceCorrection(data)).status).toBe('validating');
      expect(request).toHaveBeenLastCalledWith(expect.objectContaining({
        method: 'POST', url: '/api/attendance/corrections', data: { ...data, dingTalkNative: true },
      }));
    }
    expect(request).toHaveBeenCalledTimes(2);
  });
  it('uses the existing record and revision and never assumes a decision has taken effect', async () => {
    const request = jest.mocked(axiosForBackend);
    request.mockClear();
    const data = { clientMutationId: 'review', revision: 2, decision: 'approve' as const };
    request.mockResolvedValueOnce({ data: { record: { id: 'shared', status: 'processing', canApprove: false } } } as never);
    expect(await recordCorrectionOperation('shared', data)).toMatchObject({ status: 'processing', canApprove: false });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      method: 'POST', url: '/api/attendance/corrections/shared/decision', data,
    }));
  });
  it('distinguishes native approval from attendance effectiveness and limits original links to DingTalk', () => {
    const native = { source: 'panorama' as const, dingTalkNative: true };
    expect(correctionStatus({ ...native, status: 'pending' }).label).toBe('待审批');
    expect(correctionStatus({ ...native, status: 'rejected' }).label).toBe('已驳回');
    expect(correctionStatus({ ...native, status: 'approved_sync' }).label).toContain('同步考勤中');
    expect(correctionStatus({ ...native, status: 'completed' }).label).toBe('补卡已生效');
    expect(correctionStatus({ source: 'dingtalk', status: 'completed' }).label).toBe('钉钉原单已同意');
    expect(safeDingTalkUrl('https://aflow.dingtalk.com/fixture')).toBe('https://aflow.dingtalk.com/fixture');
    for (const input of ['https://dingtalk.com.fake.org', 'javascript:void(0)', 'https://user@aflow.dingtalk.com'])
      expect(safeDingTalkUrl(input)).toBeUndefined();
  });
  it('avoids a second submission of the same point across channels but allows a correction after rejection', () => {
    const point = { id: 'point', workDate: '2026-12-01', expectedAt: '2026-12-01T09:00:00+08:00', label: '上班' };
    const row = { id: 'saved', source: 'panorama' as const, dingTalkNative: true, isMine: true, workDate: point.workDate,
      expectedAt: '2026-12-01T01:00:00Z', pointLabel: point.label, applicantName: '测试', status: 'pending' as const,
      canApprove: false, revision: 1, reason: '测试', actualAt: point.expectedAt, evidenceCount: 0 };
    expect(hasCurrentCorrection([row], point)).toBe(true);
    expect(hasCurrentCorrection([{ ...row, pointLabel: '正在核对卡点', expectedAt: '', status: 'validating' }], point, row.id)).toBe(true);
    expect(hasCurrentCorrection([{ ...row, status: 'rejected' }], point, row.id)).toBe(false);
    expect(hasCurrentCorrection([{ ...row, isMine: false }], point)).toBe(false);
    expect(hasCurrentCorrection([{ ...row, pointLabel: '下班' }], point)).toBe(false);
  });
});
