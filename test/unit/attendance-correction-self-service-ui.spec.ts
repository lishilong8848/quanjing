import { correctionReviewRecords } from '../../client/src/pages/AttendanceCorrections/presentation';

describe('attendance correction self-service visibility', () => {
  it('does not show the approval section when ordinary users only have their own applications', () => {
    expect(correctionReviewRecords([{ id: 'own', isMine: true, canApprove: false }])).toEqual([]);
  });

  it('does not hide reviewer history or server-approved actions, even on an owned record', () => {
    const history = { id: 'reviewed', isMine: false, canApprove: false };
    const own = { id: 'owned-only', isMine: true, canApprove: false };
    const assigned = { id: 'assigned-by-server', isMine: true, canApprove: true };
    expect(correctionReviewRecords([history, own, assigned])).toEqual([assigned, history]);
  });
});
