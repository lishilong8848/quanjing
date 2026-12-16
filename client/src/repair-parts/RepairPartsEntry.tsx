import { useEffect, useMemo, useRef, useState } from 'react';
import { PackageOpen } from 'lucide-react';
import { axiosForBackend } from '@lark-apaas/client-toolkit/utils/getAxiosForBackend';
import { businessBuildingsForAction, businessModuleDefinition, isSignedInBusinessPrincipal } from '@shared/business-permissions';
import { accessBuildings } from '@shared/building-access';
import { useAccess } from '@/access/AccessProvider';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { REPAIR_PARTS_SCOPES, type RepairPartsResponse } from './contract';
import { mountBoard } from './board';
import { building, scopeCode, type Send } from './fields';
import { watchAssigned, type AssignedCounts } from './todos';
import { notifyPartsChange, refreshVisibleNativePage } from './native-refresh';

const send: Send = async (command, signal) => {
  try {
    const result = await axiosForBackend({
      url:'/api/inventory-management/repair-parts', method:'POST', data:command,
      signal, timeout:['act','create'].includes(command.action) ? 120000 : 15000,
    });
    const body: RepairPartsResponse = result.data;
    if (body?.ok !== true || !body.data) throw new Error('未收到有效的维修备件回执');
    return result.data.data;
  } catch (error) {
    const {response} = error as {response?: {status?:number; data?:{message?:string;error?:string}}};
    if (!response) throw error;
    const detail = response.data?.message || response.data?.error;
    throw Object.assign(new Error(typeof detail === 'string' ? detail : '维修备件请求失败，请重新核对'), {status:response.status});
  }
};

type Props = { buildingName?:string; repairId?:string; title?:string; header?:boolean };
export function RepairPartsEntry(props: Props) {
  const access = useAccess();
  if (!isSignedInBusinessPrincipal(access) || access.impersonation || access.isLoading ||
    access.isChangingIdentity || access.isConfirmingIdentity || !access.accountId) return null;
  return <PartsDialog key={JSON.stringify([access.accountId, access.authorizationVersion, access.principalFingerprint,
    access.pagePermissionsRevision, props.repairId, props.buildingName])} {...props} />;
}

function PartsDialog({buildingName, repairId, title, header}: Props) {
  const access = useAccess();
  const [open, setOpen] = useState(false);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const board = useRef<ReturnType<typeof mountBoard> | null>(null);
  const [counts,setCounts] = useState<AssignedCounts | null>({});
  const assigned = useRef<ReturnType<typeof watchAssigned> | null>(null);
  const currentCounts = useRef<AssignedCounts>({});
  const scopes = useMemo(() => {
    const requested = scopeCode(buildingName);
    if (repairId && !requested) return [];
    const allowed = access.effectiveAuthorization
      ? (['equipment_ledger','inventory','purchase'] as const).flatMap(module => {
        const definition = businessModuleDefinition(module);
        if (access.pagePaths && !access.pagePaths.includes(definition.page)) return [];
        return definition.actions.flatMap(action => businessBuildingsForAction(access, {module,action}));
      }) : accessBuildings(access);
    return REPAIR_PARTS_SCOPES.filter(code => (!requested || code === requested)
      && (allowed === null || allowed.some(value => value === building(code))));
  }, [access, buildingName, repairId]);
  const key = scopes.join(',');
  const standalone = !repairId && !!access.principalFingerprint;
  const showAssigned = standalone && !access.readOnlyPage;
  useEffect(() => {
    currentCounts.current = {};
    setCounts({});
    if (!standalone || !key) return;
    const monitor = watchAssigned(send,key.split(',') as typeof scopes, value => {
      if (!showAssigned) return;
      currentCounts.current = value || {};
      board.current?.updateAssigned(currentCounts.current);
      setCounts(value);
    }, refreshVisibleNativePage);
    assigned.current = monitor;
    return () => { monitor.stop(); assigned.current = null; };
  }, [standalone,key,showAssigned]);
  useEffect(() => {
    if (!open || !host || !key) return;
    const choices = key.split(',') as typeof scopes;
    const first = choices.find(code=>currentCounts.current[code]);
    const instance = mountBoard(host, { scopes:first ? [first,...choices.filter(s=>s!==first)] : choices,
      repairId, chooseFollowup:true, readOnly:access.readOnlyPage, showAssigned,
      onPartsChange(previous,items,op) {
        if (op === 'accept') assigned.current?.refresh();
        notifyPartsChange(previous,items,op);
      } }, send);
    instance.updateAssigned(currentCounts.current);
    board.current = instance;
    return () => { instance.destroy(); board.current = null; };
  }, [open, host, key, repairId, access.readOnlyPage, showAssigned]);
  if (!key) return null;
  const count = scopes.reduce((sum,scope)=>sum+(counts?.[scope] || 0),0);
  return <>
    <Button type="button" variant="outline" aria-label={count ? '维修备件，待接单 ' + count : '维修备件'}
      className={header ? 'h-11 bg-white text-blue-700 hover:bg-blue-50' : ''}
      onClick={() => setOpen(true)}><PackageOpen className="size-4" />维修备件
      {showAssigned && count > 0 && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-950" role="status">待接单 {count}</span>}
      {showAssigned && counts === null && <span className="text-xs">待办暂不可用</span>}
    </Button>
    <Dialog open={open} onOpenChange={value => {
      if (value || !board.current) setOpen(value);
      else board.current.requestClose(() => setOpen(false));
    }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto overscroll-contain sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>维修备件</DialogTitle>
          <DialogDescription>{title || '按维修楼栋查看需求、接单和办理'}</DialogDescription>
        </DialogHeader>
        <div className="min-w-0" ref={setHost} />
      </DialogContent>
    </Dialog>
  </>;
}
