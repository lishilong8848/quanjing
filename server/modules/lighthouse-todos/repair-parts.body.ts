import type { IncomingMessage } from 'node:http';
import { REPAIR_PARTS_FILE_LIMITS } from '../../../shared/repair-parts.interface';

export function repairPartsBodyOptions(apiMountPath: string) {
  const paths = new Set([`${apiMountPath}/inventory-management/repair-parts`, `${apiMountPath}/lighthouse/repair-parts`]);
  return {
    limit: REPAIR_PARTS_FILE_LIMITS.jsonBytes,
    type: (request: IncomingMessage) => request.method === 'POST' && paths.has(request.url?.split('?')[0] || '') &&
      /^application\/json(?:\s*;|$)/iu.test(String(request.headers['content-type'] || '')),
  };
}
