import type {
  SystemMonthlyReportReviewRound,
  SystemMonthlyReportRoom,
  SystemMonthlyReportStage,
} from './system-monthly-report.interface';

export type SystemMonthlyReportPrimaryAction =
  | {
      kind: 'submit';
      stage: SystemMonthlyReportStage;
      label: string;
    }
  | {
      kind: 'review';
      round: SystemMonthlyReportReviewRound;
      label: string;
    };

export interface SystemMonthlyReportPersonalTodo {
  room: SystemMonthlyReportRoom;
  action: SystemMonthlyReportPrimaryAction;
}

export function getSystemMonthlyReportPrimaryAction(
  room: Pick<SystemMonthlyReportRoom, 'status'>,
): SystemMonthlyReportPrimaryAction | null {
  switch (room.status) {
    case 'initial_pending':
      return { kind: 'submit', stage: 'initial', label: '提交初版' };
    case 'initial_review':
      return { kind: 'review', round: 'initial', label: '审核初版' };
    case 'recheck_pending':
      return {
        kind: 'submit',
        stage: 'recheck',
        label: '提交复审版（初版修改稿）',
      };
    case 'recheck_review':
      return { kind: 'review', round: 'recheck', label: '审核复审版' };
    case 'final_pending':
      return { kind: 'submit', stage: 'final', label: '提交终版' };
    case 'completed':
      return null;
  }
}

export function getSystemMonthlyReportAuthorizedAction(
  room: Pick<SystemMonthlyReportRoom, 'status' | 'access'>,
) {
  const action = getSystemMonthlyReportPrimaryAction(room);
  if (!action || !room.access) return null;
  if (action.kind === 'submit') {
    return room.access.canSubmit ? action : null;
  }
  return room.access.reviewRounds.includes(action.round) ? action : null;
}

export function buildSystemMonthlyReportPersonalTodos(
  rooms: SystemMonthlyReportRoom[],
): SystemMonthlyReportPersonalTodo[] {
  return rooms.flatMap((room) => {
    const action = getSystemMonthlyReportAuthorizedAction(room);
    return action ? [{ room, action }] : [];
  });
}
