import { ArrowLeft, ArrowRight, Box, Trash2, Zap } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  IMMERSIVE_SANDBOX_PAGE,
  UPS_BYPASS_SCENE,
  UPS_BYPASS_SCENE_ID,
  type ImmersiveSandboxCatalog,
  type ImmersiveSandboxScene,
} from '@shared/immersive-sandbox';
import { useAccess } from '@/access/AccessProvider';
import { getImmersiveSandboxCatalog, getImmersiveSandboxDocument, ImmersiveSandboxRequestError, isUploadedSceneId, removeImmersiveSandboxScene } from '@/api/immersive-sandbox';
import { Button } from '@/components/ui/button';
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { SceneUploadDialog } from './SceneUploadDialog';

const builtIn: ImmersiveSandboxScene = {
  id: UPS_BYPASS_SCENE_ID,
  title: 'UPS 维修旁路仿真',
  category: '电气 · 3D 模拟',
  description: '练习 UPS 旁路切换与恢复，支持练习和考核。',
};
const layout = 'mx-auto w-full max-w-[1600px] space-y-4 p-4 sm:p-6';

function CatalogLink() {
  return (
    <Button asChild variant="outline">
      <Link to={IMMERSIVE_SANDBOX_PAGE}><ArrowLeft aria-hidden="true" className="size-4" /> 返回场景目录</Link>
    </Button>
  );
}

function Scene({ scene, asset }: { scene: ImmersiveSandboxScene; asset?: string }) {
  const [loaded, setLoaded] = useState(false);
  const [document, setDocument] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [removed, setRemoved] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (asset) return;
    const controller = new AbortController();
    getImmersiveSandboxDocument(scene.id, controller.signal).then(
      html => { if (!controller.signal.aborted) setDocument(html); },
      failure => {
        if (controller.signal.aborted) return;
        if (failure instanceof ImmersiveSandboxRequestError && failure.status === 404) {
          setRemoved(true); setError('仿真场景已删除或不存在，请返回场景目录。');
        } else setError(failure instanceof ImmersiveSandboxRequestError && [401, 403].includes(failure.status)
          ? '当前会话无法打开此场景，请检查登录权限。' : '仿真网页读取失败。');
      },
    );
    return () => controller.abort();
  }, [asset, scene.id, attempt]);

  return (
    <section aria-labelledby="scene-title" className={layout}>
      <header className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:px-6">
        <div className="min-w-0">
          <p className="break-words text-xs font-medium text-blue-700">实境沙盘 / {scene.category}</p>
          <h1 id="scene-title" className="break-words text-xl font-semibold text-slate-900">{scene.title}</h1>
        </div>
        <CatalogLink />
      </header>
      {error ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          {error}
          {!removed && <Button type="button" variant="outline" size="sm" onClick={() => {
            setError('');
            setAttempt(current => current + 1);
          }}>重试</Button>}
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-[#101b26]">
          {!loaded && <p role="status" className="px-4 py-2 text-sm text-slate-200">正在加载仿真场景…</p>}
          {(asset || document !== null) && (
            <iframe
              title={scene.title}
              src={asset ? '/' + asset : undefined}
              srcDoc={asset ? undefined : document ?? undefined}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              className="block h-[80svh] min-h-[540px] w-full border-0"
              onLoad={() => setLoaded(true)}
            />
          )}
        </div>
      )}
      <p className="text-xs text-slate-600">本场景仅用于模拟训练，不连接现场设备。</p>
    </section>
  );
}

function SandboxContent({ canManageAccount }: { canManageAccount: boolean }) {
  const { sceneId } = useParams();
  const scope = sceneId || '';
  const requiresCatalog = !sceneId || sceneId === builtIn.id || isUploadedSceneId(sceneId);
  const [result, setResult] = useState<{ scope: string; catalog: ImmersiveSandboxCatalog | 'failed' } | null>(null);
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState('');
  const [selected, setSelected] = useState<ImmersiveSandboxScene | null>(null);
  const [deleteError, setDeleteError] = useState('');
  const [deleting, setDeleting] = useState(false);
  const deleteRequest = useRef<AbortController | null>(null);
  const deleteTrigger = useRef<HTMLButtonElement | null>(null);
  const catalogTitle = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => () => deleteRequest.current?.abort(), []);
  useEffect(() => {
    if (!requiresCatalog) return;
    const controller = new AbortController();
    getImmersiveSandboxCatalog(controller.signal).then(
      catalog => { if (!controller.signal.aborted) setResult({ scope, catalog }); },
      () => { if (!controller.signal.aborted) setResult({ scope, catalog: 'failed' }); },
    );
    return () => controller.abort();
  }, [requiresCatalog, revision, scope]);

  const retry = () => {
    setResult(null);
    setRevision(current => current + 1);
  };
  const catalog = result?.scope === scope ? result.catalog : null;
  const ready = catalog && catalog !== 'failed' ? catalog : null;
  const canManage = canManageAccount && ready?.canUpload === true;
  const scenes = ready ? [...(ready.builtInRemoved ? [] : [builtIn]), ...ready.scenes] : [];
  function updateCatalog(update: (current: ImmersiveSandboxCatalog) => ImmersiveSandboxCatalog) {
    setResult(current => current?.scope === scope && current.catalog !== 'failed' ? { ...current, catalog: update(current.catalog) } : current);
  }
  async function deleteScene() {
    if (!selected || !canManage || deleteRequest.current) return;
    const controller = new AbortController();
    deleteRequest.current = controller;
    setDeleting(true); setDeleteError(''); setNotice('');
    try {
      await removeImmersiveSandboxScene(selected.id, controller.signal);
      if (controller.signal.aborted) return;
      updateCatalog(current => selected.id === builtIn.id ? { ...current, builtInRemoved: true } : { ...current, scenes: current.scenes.filter(item => item.id !== selected.id) });
      setNotice('「' + selected.title + '」已从场景目录删除。');
      setSelected(null);
    } catch (failure) {
      if (!controller.signal.aborted) setDeleteError(failure instanceof ImmersiveSandboxRequestError
        ? failure.message : '未能确认删除结果。可在此重试，系统不会重复删除。');
    } finally {
      deleteRequest.current = null;
      if (!controller.signal.aborted) setDeleting(false);
    }
  }

  if (sceneId) {
    const scene = scenes.find(item => item.id === sceneId);
    if (scene) return <Scene key={scene.id} scene={scene} asset={scene.id === builtIn.id ? UPS_BYPASS_SCENE : undefined} />;

    return (
      <section className={layout}>
        {requiresCatalog && catalog === null ? <p role="status" className="text-sm text-slate-600">正在读取场景目录…</p> :
          <h1 className="text-xl font-semibold text-slate-900">
            {requiresCatalog && catalog === 'failed' ? '暂时无法读取场景目录' : '仿真场景已删除或不存在'}
          </h1>}
        <div className="flex flex-wrap gap-2">
          <CatalogLink />
          {requiresCatalog && catalog === 'failed' && <Button variant="outline" onClick={retry}>重试</Button>}
        </div>
      </section>
    );
  }

  return (
    <section aria-labelledby="sandbox-title" className={layout}>
      <header className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-gradient-to-r from-blue-950 to-blue-800 px-5 py-5 text-white sm:px-7">
        <div className="flex min-w-0 items-center gap-4">
          <Box aria-hidden="true" className="size-8 shrink-0 text-blue-200" />
          <div>
            <p className="text-sm text-blue-200">知识交付</p>
            <h1 id="sandbox-title" className="text-2xl font-semibold">实境沙盘</h1>
          </div>
        </div>
        {canManage && (
          <SceneUploadDialog onRecheck={retry} onAdded={scene => {
            updateCatalog(current => ({ ...current, scenes: [scene, ...current.scenes.filter(entry => entry.id !== scene.id)] }));
            setNotice('「' + scene.title + '」已添加到场景目录。');
          }} />
        )}
      </header>
      <section aria-labelledby="scene-list-title" className="space-y-3">
        <h2 ref={catalogTitle} id="scene-list-title" tabIndex={-1} className="text-base font-semibold text-slate-900">仿真场景</h2>
        {notice && <p role="status" className="break-words text-sm text-emerald-700">{notice}</p>}
        {catalog === null && <p role="status" className="text-sm text-slate-600">正在读取仿真场景…</p>}
        {catalog === 'failed' && (
          <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-amber-800">
            场景目录暂时无法读取。
            <Button type="button" size="sm" variant="outline" onClick={retry}>重试</Button>
          </div>
        )}
        {ready && !scenes.length && <p className="rounded-xl border bg-white p-4 text-sm text-slate-600">场景目录暂无可用内容。</p>}
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {scenes.map(item => (
            <li key={item.id} className="flex min-w-0 flex-col rounded-xl border border-slate-200 bg-white transition-colors hover:border-blue-300">
              <Link to={IMMERSIVE_SANDBOX_PAGE + '/' + item.id} className="flex flex-1 flex-col gap-3 rounded-xl p-4 hover:bg-blue-50/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600">
                <div className="flex items-start gap-3">
                  <span className="shrink-0 rounded-lg bg-blue-50 p-2.5 text-blue-700">
                    <Zap aria-hidden="true" className="size-5" />
                  </span>
                  <div className="min-w-0 space-y-1">
                    <p className="break-words text-xs font-medium text-blue-700">{item.category}</p>
                    <h3 className="break-words font-semibold text-slate-900">{item.title}</h3>
                    {item.description && <p className="break-words text-sm text-slate-600">{item.description}</p>}
                  </div>
                </div>
                <span className="mt-auto inline-flex items-center gap-1 self-end text-sm font-medium text-blue-700">
                  进入仿真 <ArrowRight aria-hidden="true" className="size-4" />
                </span>
              </Link>
              {canManage && <div className="flex justify-end border-t border-slate-100 px-4 py-1"><Button type="button" variant="ghost" size="sm" className="min-h-11 text-destructive hover:text-destructive sm:min-h-9" aria-label={`删除仿真场景 ${item.title}`} onClick={event => {
                deleteTrigger.current = event.currentTarget; setDeleteError(''); setSelected(item);
              }}><Trash2 aria-hidden="true" className="size-4" />删除</Button></div>}
            </li>
          ))}
        </ul>
      </section>
      <AlertDialog open={!!selected} onOpenChange={open => { if (!open && !deleteRequest.current) setSelected(null); }}>
        <AlertDialogContent onCloseAutoFocus={event => { event.preventDefault(); (deleteTrigger.current?.isConnected ? deleteTrigger.current : catalogTitle.current)?.focus(); }}>
          <AlertDialogHeader><AlertDialogTitle>删除仿真场景</AlertDialogTitle><AlertDialogDescription className="break-words">删除「{selected?.title}」后，所有用户都不能再从实境沙盘打开此场景。</AlertDialogDescription></AlertDialogHeader>
          {deleteError && <p role="alert" className="text-sm text-destructive">{deleteError}</p>}
          <AlertDialogFooter><AlertDialogCancel disabled={deleting}>取消</AlertDialogCancel><Button type="button" variant="destructive" disabled={deleting || !canManage} onClick={() => void deleteScene()}>{deleting ? '正在删除…' : deleteError ? '重试删除' : '确认删除'}</Button></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

export default function ImmersiveSandboxPage() {
  const { role, accountId, authorizationVersion, principalFingerprint, pagePermissionsRevision, impersonation, requiresPasswordChange } = useAccess();
  return <SandboxContent key={[role, accountId, authorizationVersion, principalFingerprint, pagePermissionsRevision, !!impersonation].join(':')} canManageAccount={role === 'admin' && !impersonation && !requiresPasswordChange} />;
}
