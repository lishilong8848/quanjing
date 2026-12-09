import { ServiceUnavailableException } from '@nestjs/common';
import type { CorrectionMember } from './attendance-correction.store';

export interface CorrectionRouting {
  buildings: Record<string, string[]>;
  fallbackAccountId: string;
  additionalApprovers: string[];
  selfApprovalAccountId?: string;
}

export function parseCorrectionRouting(raw: string, members: CorrectionMember[]): CorrectionRouting | undefined {
  if (!raw) return;
  const invalid = () => new ServiceUnavailableException('补卡审批人配置与人员绑定不一致，请联系管理员');
  let config: CorrectionRouting;
  try { config = JSON.parse(raw); } catch { throw invalid(); }
  const accounts = new Set(members.map(row => row.accountId));
  function validIds(value: unknown): value is string[] {
    return Array.isArray(value) && value.length <= 20 && value.every(id => accounts.has(id)) &&
      new Set(value).size === value.length;
  }
  if (!config || !accounts.has(config.fallbackAccountId) || !validIds(config.additionalApprovers) ||
    !config.buildings || typeof config.buildings !== 'object' || Array.isArray(config.buildings) ||
    !Object.entries(config.buildings).every(([building, ids]) => /^(?:[ABCDEH]楼|110站)$/u.test(building) && validIds(ids) && ids.length) ||
    (config.selfApprovalAccountId !== undefined && config.selfApprovalAccountId !== config.fallbackAccountId)) throw invalid();
  return config;
}

export function routingAccounts(config: CorrectionRouting) {
  return new Set([config.fallbackAccountId, ...config.additionalApprovers, ...Object.values(config.buildings).flat()]);
}
