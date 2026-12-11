import { HttpService } from '@nestjs/axios';
import { ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { canUseAliDrillReview } from '../../../shared/ali-drill-review-access';
import type { AliDrillIssue, AliDrillReviewResponse } from '../../../shared/ali-drill-review.interface';
import { createBusinessPermissionEvaluator, hasBusinessPermissionSomewhere, normalizedBusinessBuildings } from '../../../shared/business-permissions';
import { normalizeProfessionalScope } from '../../../shared/professional-access';
import { parseFeishuBitableLink, readEnv } from '../../common/config/external-services.config';
import { fetchBitableRecords, isTransientFeishuError, resolveBitableAppToken } from '../../common/feishu/bitable-direct-read';
import { ALI_DRILL_FIELDS, aliDrillFeishuLink, mapAliDrillRecord } from './ali-drill-review.mapper';

const TABLE_NAME = '阿里演练问题归集';
const CACHE_TTL_MS = 5 * 60_000;
const MAX_STALE_MS = 24 * 60 * 60_000;
const MIN_REFRESH_MS = 30_000;
const READ_DEADLINE_MS = 18_000;
const MAX_RECORDS = 5_000;
const BUILDING_ROLES = ['building_admin', 'inventory_admin', 'purchase_applicant', 'professional_engineer'];
const PROFESSIONAL_ROLES = ['professional_admin', 'professional_engineer'];
const riskRead = { module: 'risk', action: 'read' } as const;
type Snapshot = { issues: AliDrillIssue[]; fetchedAt: number };
type SourceState = { source: string; retryAfter?: number; snapshot?: Snapshot; inFlight?: Promise<Snapshot> };

@Injectable()
export class AliDrillReviewService {
  private state?: SourceState;

  constructor(private readonly http: HttpService) {}

  async read(principal: AccessPrincipal | undefined, refresh: boolean): Promise<AliDrillReviewResponse> {
    if (!principal || !canUseAliDrillReview(principal)) throw new ForbiddenException('请先登录再查看演练复盘');
    const canRefresh = hasBusinessPermissionSomewhere(principal, { module: 'risk', action: 'refresh' });
    if (refresh && !canRefresh) throw new ForbiddenException('当前账号没有刷新演练数据的权限');

    const source = aliDrillFeishuLink(readEnv('ALI_DRILL_REVIEW_SOURCE_URL'))?.href;
    if (!source) {
      this.state = undefined;
      throw new ServiceUnavailableException('演练复盘数据源未配置或不可用');
    }
    if (this.state?.source !== source) this.state = { source };
    const state = this.state;
    let snapshot: Snapshot;
    let stale = false;
    try {
      snapshot = await this.load(state, refresh);
    } catch {
      if (!state.snapshot || Date.now() - state.snapshot.fetchedAt > MAX_STALE_MS) {
        throw new ServiceUnavailableException('暂时无法读取飞书演练问题，请稍后重试');
      }
      snapshot = state.snapshot;
      stale = true;
    }
    if (this.state !== state) throw new ServiceUnavailableException('演练复盘数据源已变化，请重试');

    const issues = scopeIssues(snapshot.issues, principal);
    return { issues, syncedAt: new Date(snapshot.fetchedAt).toISOString(), stale, canRefresh };
  }

  private async load(state: SourceState, refresh: boolean): Promise<Snapshot> {
    if (state.inFlight) return state.inFlight;
    const now = Date.now();
    if (state.retryAfter && now < state.retryAfter) throw new Error('Waiting before retrying the drill source');
    if (state.snapshot && now - state.snapshot.fetchedAt < (refresh ? MIN_REFRESH_MS : CACHE_TTL_MS)) return state.snapshot;
    state.inFlight = this.fetchSnapshot(state.source);
    try {
      state.snapshot = await state.inFlight;
      state.retryAfter = undefined;
      return state.snapshot;
    } catch (error) {
      state.retryAfter = Date.now() + MIN_REFRESH_MS;
      // Do not keep data if the app loses its source permission or the source is no longer valid.
      if (!isTransientFeishuError(error) && (error as { code?: unknown } | null)?.code !== 'ERR_CANCELED') state.snapshot = undefined;
      throw error;
    } finally {
      state.inFlight = undefined;
    }
  }

  private async fetchSnapshot(source: string): Promise<Snapshot> {
    const { appToken: baseToken, wikiToken, tableId, viewId } = parseFeishuBitableLink(source);
    if (!(baseToken || wikiToken) || !tableId) throw new Error('Invalid drill review Bitable source');
    const http = new HttpService(this.http.axiosRef.create({ signal: AbortSignal.timeout(READ_DEADLINE_MS) }));
    const appToken = await resolveBitableAppToken(http, { appToken: baseToken, wikiToken, tableName: TABLE_NAME });
    const records = await fetchBitableRecords(http, {
      appToken, tableId, viewId, tableName: TABLE_NAME, fieldNames: ALI_DRILL_FIELDS,
      cacheTtlMs: 0, strict: true, allowStale: false,
      validateRecords: rows => {
        if (rows.length > MAX_RECORDS) throw new Error('Drill review snapshot exceeds its bounded record count');
      },
    });
    const issues = records.map(record => mapAliDrillRecord(record, source)).filter((issue): issue is AliDrillIssue => !!issue)
      .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || a.code.localeCompare(b.code, 'zh-CN', { numeric: true }));
    return { issues, fetchedAt: Date.now() };
  }
}

function scopeIssues(issues: AliDrillIssue[], principal: AccessPrincipal) {
  const buildings = normalizedBusinessBuildings(principal.buildings?.length ? principal.buildings : principal.purchaseBuilding);
  const specialties = normalizeProfessionalScope(principal.specialties);
  const byBuilding = buildings.length > 0 || BUILDING_ROLES.includes(principal.role);
  const bySpecialty = specialties.length > 0 || PROFESSIONAL_ROLES.includes(principal.role);
  const decide = createBusinessPermissionEvaluator(principal);
  const profile = principal.effectiveAuthorization;
  const riskRules = (profile ? [...profile.baseline.rules, ...profile.overrides.rules,
    ...(profile.baseline.grantSnapshots || []).flatMap(grant => [
      ...grant.baseline.rules, ...grant.overrides.rules, ...(grant.overrideLayers || []).flatMap(layer => layer.rules),
    ])] : principal.personalRules || []).filter(rule => rule.module === 'risk' && rule.actions.includes('read'));
  const hasRiskAllow = riskRules.some(rule => rule.effect === 'allow');
  const hasBuildingDeny = riskRules.some(rule => rule.effect === 'deny' && rule.buildings !== null);
  const hasSpecialtyDeny = riskRules.some(rule => rule.effect === 'deny' && rule.specialties !== null);
  const originals = !byBuilding && !bySpecialty && ['admin', 'editor'].includes(principal.role) && decide(riskRead).allowed;
  return issues.flatMap(issue => {
    const rowBuildings = normalizedBusinessBuildings(issue.building);
    const rowSpecialties = issue.specialty.split(/[、,，;；/]/u).map(part => normalizeProfessionalScope(part)[0]);
    if (byBuilding && (!rowBuildings.length || !rowBuildings.every(building => buildings.includes(building)))) return [];
    if (bySpecialty && !rowSpecialties.every(part => part && specialties.includes(part))) return [];
    if ((hasBuildingDeny && !rowBuildings.length) || (hasSpecialtyDeny && !rowSpecialties.every(Boolean))) return [];
    const decision = decide({ ...riskRead, building: issue.building, specialty: issue.specialty });
    if (decision.source === 'deny' || (hasRiskAllow && !decision.allowed)) return [];
    return [originals ? { ...issue, people: [...issue.people] } : { ...issue, people: [...issue.people], reviewUrl: '', sourceUrl: '', hasEopLink: false }];
  });
}
