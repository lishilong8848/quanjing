import { axiosForBackend } from '@lark-apaas/client-toolkit/utils/getAxiosForBackend';
import { CORRECTION_IMAGE_LIMIT, CORRECTION_IMAGE_TYPES } from './attendance-correction-evidence-input';
import { getCurrentCsrfToken } from './csrf-token';

const PATH = '/api/attendance/corrections';

export interface CorrectionPoint {
  id: string;
  label: string;
  expectedAt: string;
  workDate: string;
}

export type CorrectionStatus =
  | 'validating'
  | 'pending'
  | 'processing'
  | 'approved_sync'
  | 'completed'
  | 'rejected'
  | 'cancelled'
  | 'review'
  | 'invalid';

export interface CorrectionRecord {
  id: string;
  source: 'panorama' | 'dingtalk';
  applicantName: string;
  workDate: string;
  pointLabel: string;
  expectedAt: string;
  actualAt: string;
  reason: string;
  status: CorrectionStatus;
  revision: number;
  isMine: boolean;
  canApprove: boolean;
  originalUrl?: string;
  dingTalkNative?: boolean;
  detail?: string;
  evidenceCount: number;
  nativeEvidenceCount?: number | null;
  canCancel?: boolean;
}

export interface CorrectionApprover {
  accountId: string;
  name: string;
}

export interface CorrectionApproverChoices {
  defaults: CorrectionApprover[];
  options: CorrectionApprover[];
}

export interface NativeCorrectionSyncStatus {
  nativeSyncAvailable?: boolean;
  nativeLastAttemptAt?: string;
  nativeNextManualAt?: string;
}

interface CorrectionList extends NativeCorrectionSyncStatus {
  enabled: boolean;
  recentPunches?: number[];
  evidenceRequired?: boolean;
  approverChoices?: CorrectionApproverChoices | null;
  records: CorrectionRecord[];
}

interface CreateCorrection {
  clientMutationId: string;
  workDate: string;
  pointId: string;
  actualAt: string;
  reason: string;
  evidenceIds?: string[];
  approverAccountId?: string;
}

interface CorrectionOperation {
  clientMutationId: string;
  revision: number;
  decision?: 'approve' | 'reject';
  reason?: string;
}

const recordPath = (id: string) => `${PATH}/${encodeURIComponent(id)}`;

async function get<T>(url: string, signal: AbortSignal, params?: Record<string, string>) {
  const response = await axiosForBackend<T>({ url, method: 'GET', signal, params, timeout: 15_000 });
  return response.data;
}

async function post<T>(url: string, data: object, signal?: AbortSignal) {
  const token = getCurrentCsrfToken();
  const response = await axiosForBackend<T>({
    url,
    method: 'POST',
    data,
    signal,
    timeout: 30_000,
    headers: token ? { 'X-Suda-Csrf-Token': token } : undefined,
  });
  return response.data;
}

export async function listAttendanceCorrections(requestId: string | undefined, signal: AbortSignal) {
  const list = await get<CorrectionList>(PATH, signal, requestId ? { id: requestId } : undefined);
  // Only the signed-in user's list can supply punches. Never derive them from review records.
  if (!list.recentPunches) return list;
  const raw = !requestId && list.enabled && Array.isArray(list.recentPunches) ? list.recentPunches : [];
  const recentPunches = [...new Set(raw.filter(at => Number.isSafeInteger(at) && at >= 1e12 && at < 1e13))]
    .sort((a, b) => b - a).slice(0, 6);
  return { ...list, recentPunches };
}

export function requestNativeCorrectionSync(signal: AbortSignal) {
  return post<NativeCorrectionSyncStatus & { queued: boolean }>(`${PATH}/native-sync`, {}, signal);
}

export async function getAttendanceCorrection(requestId: string, signal: AbortSignal) {
  return (await get<{ record: CorrectionRecord }>(recordPath(requestId), signal)).record;
}

export async function getCorrectionPoints(workDate: string, signal: AbortSignal) {
  const response = await get<{ points: CorrectionPoint[] }>(`${PATH}/points`, signal, { workDate });
  if (!Array.isArray(response?.points)) throw new Error('打卡点返回格式异常，请重新读取。');
  return response.points;
}

export async function createAttendanceCorrection(data: CreateCorrection, signal?: AbortSignal) {
  return (await post<{ record: CorrectionRecord }>(PATH, { ...data, dingTalkNative: true }, signal)).record;
}

export async function recordCorrectionOperation(id: string, data: CorrectionOperation, signal?: AbortSignal) {
  const action = data.decision ? 'decision' : 'cancel';
  return (await post<{ record: CorrectionRecord }>(`${recordPath(id)}/${action}`, data, signal)).record;
}

export async function uploadCorrectionImage(dataUrl: string, signal?: AbortSignal) {
  return (await post<{ evidenceId: string }>(`${PATH}/evidence`, { dataUrl }, signal)).evidenceId;
}

export async function getCorrectionImage(id: string, index: number, signal: AbortSignal) {
  const response = await axiosForBackend<Blob>({
    url: `${recordPath(id)}/evidence/${index}`,
    method: 'GET',
    responseType: 'blob',
    signal,
    timeout: 15_000,
  });
  const blob = response.data;
  if (!(blob instanceof Blob) || !CORRECTION_IMAGE_TYPES.includes(blob.type) ||
      blob.size === 0 || blob.size > CORRECTION_IMAGE_LIMIT) {
    throw new Error('补卡附件无法预览');
  }
  return blob;
}

function correctionHttpResponse(error: unknown): { status: number; data?: { message?: unknown } } | undefined {
  if (!error || typeof error !== 'object' || !('response' in error)) return;
  const response = error.response;
  if (!response || typeof response !== 'object' || !('status' in response) || typeof response.status !== 'number') return;
  const data = 'data' in response ? response.data : undefined;
  return {
    status: response.status,
    data: data && typeof data === 'object' && 'message' in data ? { message: data.message } : undefined,
  };
}

export function correctionHttpStatus(error: unknown): number | undefined {
  return correctionHttpResponse(error)?.status;
}

export function correctionError(error: unknown, fallback: string): string {
  const response = correctionHttpResponse(error);
  if (response?.status === 401) return '登录已失效，请登录后重试。';
  if (response?.status === 403) {
    if (response.data?.message === '当前账号未开通补卡') {
      return '当前账号还未绑定钉钉考勤，请联系管理员完成本人账号绑定。';
    }
    return '当前账号无权执行此操作。';
  }
  const message = response?.data?.message;
  if (typeof message === 'string' && message) return message;
  return response?.status === 409 ? '记录状态已变化，请刷新后重新确认。' : fallback;
}
