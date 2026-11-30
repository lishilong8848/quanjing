import { axiosForBackend } from '@lark-apaas/client-toolkit/utils/getAxiosForBackend';
import type { OperationsToolsSnapshot } from '@shared/operations-tools.interface';

export async function getToolsSnapshot(
  refresh = false,
  signal?: AbortSignal,
): Promise<OperationsToolsSnapshot | null> {
  const result = await axiosForBackend({
    url: '/api/operations-tools/snapshot',
    method: 'GET',
    params: refresh ? { refresh: '1' } : undefined,
    timeout: 15000,
    signal,
  }).catch((error: unknown) => {
    const status = (error as { response?: { status?: number } } | null)?.response?.status;
    // Replace the cached snapshot on denial so a later network error cannot reveal it again.
    if (status === 401 || status === 403) return null;
    throw error;
  });
  if (result === null) return null;
  const data = result.data as OperationsToolsSnapshot;
  if (
    !data ||
    !Array.isArray(data.tools) ||
    !Array.isArray(data.flows) ||
    !data.sources
  )
    throw new Error('工具数据返回异常，请重试');
  return data;
}
