import { useEffect, useRef, useState } from 'react';
import { Download, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useAccess } from '@/access/AccessProvider';
import { Button } from '@/components/ui/button';
import { hasBusinessPermissionSomewhere } from '@shared/business-permissions';
import { inventoryReadScope } from './inventory-read-cache';
import type { InventoryRecordExportQuery } from './inventory-record.export';

const labels = { ledger: '导出库存台账', inbound: '导出入库记录', outbound: '导出出库记录', borrow: '导出借调记录' };

export function InventoryRecordExportButton({ query }: { query: InventoryRecordExportQuery }) {
  const access = useAccess();
  const scope = !access.isLoading && !access.isChangingIdentity && !access.isConfirmingIdentity &&
    hasBusinessPermissionSomewhere(access, { module: 'inventory', action: 'export' }) && inventoryReadScope(access);
  const key = JSON.stringify([scope, query]);
  const activeKey = useRef(key);
  activeKey.current = key;
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setBusy(false);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [key]);
  if (!scope) return null;

  async function download() {
    if (request.current || !scope) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    const current = () => !controller.signal.aborted && activeKey.current === key && Boolean(inventoryReadScope(access));
    try {
      const { prepareInventoryRecordExport } = await import('./inventory-record.export');
      if (!current()) return;
      const file = await prepareInventoryRecordExport(query, controller.signal);
      if (!current()) return;
      const blob = new Blob([new Uint8Array(file.bytes)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const url = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = url;
        link.download = file.filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        toast.success(`已导出 ${file.count} 条记录`);
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (error) {
      if (current()) {
        const status = (error as { response?: { status?: number } })?.response?.status;
        toast.error(status === 401 || status === 403 ? '当前账号无权导出这些记录' :
          error instanceof Error ? error.message : '导出失败，请稍后重试');
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void download()}
      title="导出当前筛选下有权导出的全部记录（含所有分页）" className="border-blue-200 text-blue-700 hover:bg-blue-50">
      {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
      {busy ? '正在导出' : labels[query.type]}
    </Button>
  );
}
