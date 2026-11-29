import { BadRequestException } from '@nestjs/common';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { LeaveShiftAssignmentSelection } from './leave-workflow.types';

export const LEAVE_SUBSTITUTE_PAGE_DRAFT_MAX_BYTES = 32 * 1024;

export function encodeLeaveSubstitutePageDraft(draft: LeaveShiftAssignmentSelection[]): string {
  return deflateRawSync(JSON.stringify(draft)).toString('base64url');
}

export function decodeLeaveSubstitutePageDraft(wire: unknown, maxBytes: number): unknown {
  if (typeof wire !== 'string' || wire.length > Math.ceil(maxBytes * 4 / 3) || !/^[A-Za-z0-9_-]+$/u.test(wire)) {
    throw new BadRequestException('替班分页草稿无效');
  }
  try {
    return JSON.parse(inflateRawSync(Buffer.from(wire, 'base64url'), { maxOutputLength: maxBytes }).toString('utf8'));
  } catch {
    throw new BadRequestException('替班分页草稿无效或过大');
  }
}
