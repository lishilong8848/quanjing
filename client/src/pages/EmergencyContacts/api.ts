import { dispatchAccessInvalidated } from '@/access/access-events';
import { getCurrentCsrfToken } from '@/api/csrf-token';
import type { CreateContactRequest, EmergencyDirectorySnapshot, RenameGroupRequest, RenamePositionRequest, UpdateContactRequest } from '@shared/emergency-contacts';

const basePath = String(process.env.CLIENT_BASE_PATH || '').trim().replace(/^\/+|\/+$/g, '');
const API = `${basePath ? `/${basePath}` : ''}/api/emergency-contacts`;

export class DirectoryRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function request(path: string, method: 'GET' | 'POST' | 'PATCH', signal?: AbortSignal, body?: unknown): Promise<Response> {
  const headers = new Headers();
  const csrf = getCurrentCsrfToken();
  if (csrf) headers.set('X-Suda-Csrf-Token', csrf);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${API}${path}`, {
    method, signal, headers, credentials: 'include', cache: 'no-store',
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) dispatchAccessInvalidated(response.status);
    const result = await response.json().catch(() => null);
    throw new DirectoryRequestError(typeof result?.message === 'string' ? result.message : `应急通讯录请求失败（${response.status}）`, response.status);
  }
  return response;
}

async function json<T>(path: string, method: 'GET' | 'POST' | 'PATCH', signal?: AbortSignal, body?: unknown): Promise<T> {
  const response = await request(path, method, signal, body);
  return response.json() as Promise<T>;
}

export const directoryApi = {
  list: (signal?: AbortSignal) => json<EmergencyDirectorySnapshot>('', 'GET', signal),
  refresh: (signal?: AbortSignal) => json<EmergencyDirectorySnapshot>('/refresh', 'POST', signal),
  create: (body: CreateContactRequest, signal?: AbortSignal) => json<{ id: string }>('/records', 'POST', signal, body),
  update: (id: string, body: UpdateContactRequest, signal?: AbortSignal) => json<{ id: string }>(`/records/${encodeURIComponent(id)}`, 'PATCH', signal, body),
  remove: (id: string, revision: string, signal?: AbortSignal) => json<{ id: string }>(`/records/${encodeURIComponent(id)}/delete`, 'POST', signal, { revision }),
  renameGroup: (id: string, body: RenameGroupRequest, signal?: AbortSignal) => json<{ id: string }>(`/groups/${encodeURIComponent(id)}`, 'PATCH', signal, body),
  renamePosition: (body: RenamePositionRequest, signal?: AbortSignal) => json<{ count: number }>('/positions/rename', 'POST', signal, body),
  updateUpdater: (updater: string, previousUpdater: string, signal?: AbortSignal) => json<{ updater: string }>('/updater', 'PATCH', signal, { updater, previousUpdater }),
  async exportExcel(signal?: AbortSignal) {
    const response = await request('/export', 'GET', signal);
    if (!response.headers.get('Content-Type')?.includes('spreadsheetml.sheet')) throw new Error('Excel 下载内容异常');
    const encoded = response.headers.get('Content-Disposition')?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
    return { blob: await response.blob(), fileName: encoded ? decodeURIComponent(encoded) : '南通机房应急通讯录.xlsx' };
  },
};

export function createDirectoryRequestId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
