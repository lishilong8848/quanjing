import { ArrowLeft, ArrowRight, Box, Search, Trash2, Zap } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  IMMERSIVE_SANDBOX_PAGE,
  UPS_BYPASS_SCENE_ID,
  type ImmersiveSandboxCatalog,
  type ImmersiveSandboxScene,
} from '@shared/immersive-sandbox';
import { useAccess } from '@/access/AccessProvider';
import { getImmersiveSandboxCatalog, getImmersiveSandboxDocument, getImmersiveSandboxUpsDocument, ImmersiveSandboxRequestError, isUploadedSceneId, removeImmersiveSandboxScene, type ImmersiveSandboxDocument, type ImmersiveSandboxSceneLabel } from '@/api/immersive-sandbox';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { SceneUploadDialog } from './SceneUploadDialog';
import { filterSandboxScenes, sceneDisciplines } from './scene-filters';
import { createSandboxPlaybackCache, type SandboxPlaybackCache } from './playback-cache';
import { canCacheSceneOnDevice, forgetEncryptedScene } from '@/api/immersive-sandbox-device-cache';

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

type UpsWarmup = { current: { controller: AbortController; document: Promise<ImmersiveSandboxDocument | null> } | null };
type SceneProps = { scene: ImmersiveSandboxScene; builtIn?: boolean; cache: SandboxPlaybackCache; warmup?: UpsWarmup; storageScope?: string };

function cancelUpsWarmup(warmup: UpsWarmup) {
  warmup.current?.controller.abort();
  warmup.current = null;
}

function takeUpsDocument(signal: AbortSignal, warmup?: UpsWarmup) {
  if (!warmup?.current) return getImmersiveSandboxUpsDocument(signal);
  const pending = warmup.current;
  warmup.current = null;
  const cancel = () => pending.controller.abort();
  signal.addEventListener('abort', cancel, { once: true });
  return pending.document.then(document => {
    signal.throwIfAborted();
    return document ?? getImmersiveSandboxUpsDocument(signal);
  }).finally(() => signal.removeEventListener('abort', cancel));
}

function Scene(props: SceneProps) {
  const [attempt, setAttempt] = useState(0);
  return <ScenePlayback key={attempt} {...props} onRetry={() => setAttempt(current => current + 1)} />;
}

function ScenePlayback({ scene, builtIn, cache, warmup, storageScope, onRetry }: SceneProps & { onRetry: () => void }) {
  const [phase, setPhase] = useState<'access' | 'download' | 'model' | 'ready'>(
    () => (builtIn && cache.peek(scene.id)) || cache.peek(scene.id)?.etag ? 'access' : 'download',
  );
  const [document, setDocument] = useState<{ url: string; nonce?: string } | null>(null);
  const [error, setError] = useState('');
  const [removed, setRemoved] = useState(false);
  const [slow, setSlow] = useState(false);
  const [label, setLabel] = useState<ImmersiveSandboxSceneLabel>();
  const frame = useRef<HTMLIFrameElement | null>(null);
  const documentRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let model: Blob | undefined;
    let nonce: string | undefined;
    let modelSent = false;
    // The opaque UPS iframe reports actual model initialization, not just successful HTML navigation.
    const listen = (event: MessageEvent) => {
      const sourceWindow = frame.current?.contentWindow;
      if (!sourceWindow || event.source !== sourceWindow || event.origin !== 'null' || (!builtIn && !model)) return;
      if (nonce && event.data?.nonce !== nonce) return;
      if (event.data?.type === 'vnet-ups-model-request' && model && !modelSent && event.ports.length === 1) {
        modelSent = true;
        const port = event.ports[0];
        void model.arrayBuffer().then(bytes => {
          if (!controller.signal.aborted) port.postMessage(bytes, [bytes]);
        }).catch(() => {
          if (!controller.signal.aborted) setError('UPS 3D 模型数据读取失败，请重试。');
        }).finally(() => port.close());
      } else if (event.data?.type === 'vnet-ups-stage') {
        if (event.data.state === 'ready') setPhase('ready');
        if (event.data.state === 'error') setError('UPS 3D 模型初始化失败，请重试或换用启用了 WebGL 的浏览器。');
      }
    };
    window.addEventListener('message', listen);
    documentRequest.current = controller;
    let objectUrl: string | undefined;
    const sameScene = cache.peek(scene.id);
    const load = builtIn ? Promise.all([
      getImmersiveSandboxCatalog(controller.signal, true).then(catalog => {
        if (catalog.builtInRemoved) throw new ImmersiveSandboxRequestError('该仿真已从场景目录删除。', 404);
      }),
      sameScene ?? takeUpsDocument(controller.signal, warmup),
    ]).then(([, document]) => document) : getImmersiveSandboxDocument(scene.id, controller.signal, sameScene, storageScope);
    load.then(
      response => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(response.blob);
        model = response.model;
        if (model) nonce = crypto.randomUUID();
        if (builtIn || response.etag) cache.remember(scene.id, response);
        else cache.remove(scene.id);
        if (response.label) setLabel(response.label);
        setDocument({ url: objectUrl, nonce });
        setPhase('model');
      },
      failure => {
        if (controller.signal.aborted) return;
        controller.abort();
        if (failure instanceof ImmersiveSandboxRequestError && [401, 403].includes(failure.status)) cache.clear();
        else if (failure instanceof ImmersiveSandboxRequestError && failure.status === 404) cache.remove(scene.id);
        if (failure instanceof ImmersiveSandboxRequestError && failure.status === 404) {
          setRemoved(true); setError('仿真场景已删除或不存在，请返回场景目录。');
        } else setError(failure instanceof ImmersiveSandboxRequestError && [401, 403].includes(failure.status)
          ? '当前会话无法打开此场景，请检查登录权限。' : '仿真网页读取失败。');
      },
    );
    return () => {
      controller.abort();
      window.removeEventListener('message', listen);
      documentRequest.current = null;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [builtIn, scene.id, cache, warmup, storageScope]);

  const waiting = phase !== 'ready' && !error;
  useEffect(() => {
    if (!waiting) return;
    // This is one total elapsed time across the download and the model, not one per stage.
    const showSlow = window.setTimeout(() => setSlow(true), 3_000);
    return () => window.clearTimeout(showSlow);
  }, [waiting]);

  useEffect(() => {
    if (!waiting) return;
    const stop = window.setTimeout(() => {
      documentRequest.current?.abort();
      setError(phase === 'model' ? '仿真初始化超时，请重试或返回场景目录。' : '仿真文件加载超时，请检查网络后重试。');
    }, phase === 'model' ? 45_000 : 90_000);
    return () => window.clearTimeout(stop);
  }, [phase, waiting]);

  useEffect(() => {
    if (error && document) URL.revokeObjectURL(document.url);
  }, [document, error]);

  return (
    <section aria-labelledby="scene-title" className={layout}>
      <header className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:px-6">
        <div className="min-w-0">
          <p className="break-words text-xs font-medium text-blue-700">实境沙盘 / {label?.category || scene.category || '网页仿真'}</p>
          <h1 id="scene-title" className="break-words text-xl font-semibold text-slate-900">{label?.title || scene.title}</h1>
        </div>
        <CatalogLink />
      </header>
      {error ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          {error}
          {!removed && <Button type="button" variant="outline" size="sm" onClick={onRetry}>重试</Button>}
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-[#101b26]">
          {phase !== 'ready' && <div className="flex flex-wrap items-center gap-2 px-4 py-2 text-sm text-slate-200">
            <p role="status">{phase === 'access' ? '正在核对场景访问权限…' : phase === 'download'
              ? slow ? '仿真文件仍在加载，网络较慢时可继续等待或重试。' : '正在下载仿真文件…'
              : slow ? '场景初始化用时较长，可继续等待或重试。' : builtIn || document?.nonce ? '正在初始化 UPS 3D 模型…' : '正在打开仿真网页…'}</p>
            {slow && <Button type="button" variant="secondary" size="sm" onClick={onRetry}>重新加载</Button>}
          </div>}
          {document !== null && (
            <iframe
              ref={frame}
              title={label?.title || scene.title}
              src={document.url + (document.nonce ? '#' + document.nonce : '')}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              className="block h-[80svh] min-h-[540px] w-full border-0"
              onLoad={() => { if (!builtIn && !document.nonce) setPhase('ready'); }}
            />
          )}
        </div>
      )}
      <p className="text-xs text-slate-600">本场景仅用于模拟训练，不连接现场设备。</p>
    </section>
  );
}

function SandboxContent({ canManageAccount, storageScope }: { canManageAccount: boolean; storageScope?: string }) {
  const { sceneId } = useParams();
  const [catalog, setCatalog] = useState<ImmersiveSandboxCatalog | 'failed' | null>(null);
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState('');
  const [query, setQuery] = useState('');
  const [discipline, setDiscipline] = useState('');
  const [selected, setSelected] = useState<ImmersiveSandboxScene | null>(null);
  const [deleteError, setDeleteError] = useState('');
  const [deleting, setDeleting] = useState(false);
  const deleteRequest = useRef<AbortController | null>(null);
  const deleteTrigger = useRef<HTMLButtonElement | null>(null);
  const catalogTitle = useRef<HTMLHeadingElement | null>(null);
  const [playbackCache] = useState(createSandboxPlaybackCache);
  const upsTile = useRef<HTMLLIElement | null>(null);
  const upsWarmup = useRef<UpsWarmup['current']>(null);
  const upsWarmupAttempted = useRef(false);
  useEffect(() => () => deleteRequest.current?.abort(), []);
  useEffect(() => () => { cancelUpsWarmup(upsWarmup); playbackCache.clear(); }, [playbackCache]);
  useEffect(() => {
    if (sceneId) return;
    const controller = new AbortController();
    getImmersiveSandboxCatalog(controller.signal).then(
      current => { if (!controller.signal.aborted) setCatalog(current); },
      () => { if (!controller.signal.aborted) setCatalog('failed'); },
    );
    return () => controller.abort();
  }, [revision, sceneId]);

  const retry = () => {
    setCatalog(null);
    setRevision(current => current + 1);
  };
  const ready = catalog && catalog !== 'failed' ? catalog : null;
  const canManage = canManageAccount && ready?.canUpload === true;
  const scenes = ready ? [...(ready.builtInRemoved ? [] : [builtIn]), ...ready.scenes] : [];
  const disciplines = sceneDisciplines(scenes);
  const activeDiscipline = disciplines.some(option => option.key === discipline) ? discipline : '';
  const shownScenes = filterSandboxScenes(scenes, activeDiscipline, query);
  const upsVisible = !sceneId && shownScenes.some(item => item.id === builtIn.id);
  useEffect(() => {
    if (sceneId === builtIn.id) return;
    const tile = upsTile.current;
    if (!upsVisible || !tile) { cancelUpsWarmup(upsWarmup); return; }
    if (typeof IntersectionObserver === 'undefined') return;
    const connection = (navigator as Navigator & { connection?: EventTarget & { saveData?: boolean; effectiveType?: string; downlink?: number } }).connection;
    let active = true;
    let visible = false;
    let intent = false;
    const tryWarm = () => {
      if (!active) return;
      if (!visible || document.visibilityState !== 'visible' || connection?.saveData !== false ||
          connection.effectiveType !== '4g' || (connection.downlink ?? 0) < (intent ? 6 : 8)) {
        cancelUpsWarmup(upsWarmup); return;
      }
      if (upsWarmupAttempted.current || playbackCache.peek(builtIn.id)) return;
      upsWarmupAttempted.current = true;
      const controller = new AbortController();
      upsWarmup.current = { controller, document: getImmersiveSandboxUpsDocument(controller.signal, true).catch(() => null) };
    };
    const markIntent = () => { intent = true; tryWarm(); };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? false;
      tryWarm();
    });
    observer.observe(tile);
    tile.addEventListener('pointerenter', markIntent);
    tile.addEventListener('focusin', markIntent);
    document.addEventListener('visibilitychange', tryWarm);
    connection?.addEventListener('change', tryWarm);
    return () => {
      active = false;
      observer.disconnect();
      tile.removeEventListener('pointerenter', markIntent);
      tile.removeEventListener('focusin', markIntent);
      document.removeEventListener('visibilitychange', tryWarm);
      connection?.removeEventListener('change', tryWarm);
    };
  }, [sceneId, upsVisible, playbackCache]);
  function updateCatalog(update: (current: ImmersiveSandboxCatalog) => ImmersiveSandboxCatalog) {
    setCatalog(current => current && current !== 'failed' ? update(current) : current);
  }
  async function deleteScene() {
    if (!selected || !canManage || deleteRequest.current) return;
    const controller = new AbortController();
    deleteRequest.current = controller;
    setDeleting(true); setDeleteError(''); setNotice('');
    try {
      await removeImmersiveSandboxScene(selected.id, controller.signal);
      if (controller.signal.aborted) return;
      playbackCache.remove(selected.id);
      if (canCacheSceneOnDevice(storageScope)) void forgetEncryptedScene(storageScope, selected.id);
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
    if (sceneId === builtIn.id) return <Scene key={sceneId} scene={builtIn} cache={playbackCache} warmup={upsWarmup} builtIn />;
    if (isUploadedSceneId(sceneId)) {
      return <Scene key={sceneId} cache={playbackCache} storageScope={storageScope}
        scene={ready?.scenes.find(item => item.id === sceneId) ?? { id: sceneId, title: '仿真场景', category: '网页仿真', description: '' }} />;
    }

    return (
      <section className={layout}>
        <h1 className="text-xl font-semibold text-slate-900">仿真场景已删除或不存在</h1>
        <CatalogLink />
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
          <SceneUploadDialog disciplines={disciplines.map(option => option.label).filter(label => label !== '未分类')} onRecheck={retry} onAdded={scene => {
            updateCatalog(current => ({ ...current, scenes: [scene, ...current.scenes.filter(entry => entry.id !== scene.id)] }));
            setQuery(''); setDiscipline('');
            setNotice('「' + scene.title + '」已添加，播放缓存已准备好。');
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
        {ready && scenes.length > 0 && (
          <div className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-3 sm:flex-row sm:items-end sm:gap-4">
            <div className="min-w-0 sm:w-56">
              <label htmlFor="sandbox-discipline" className="mb-1.5 block text-sm font-medium text-slate-700">专业</label>
              <select id="sandbox-discipline" className="h-9 w-full rounded-md border border-slate-300 bg-white px-3 text-sm outline-offset-2 focus-visible:outline-blue-600" value={activeDiscipline} onChange={event => setDiscipline(event.target.value)}>
                <option value="">全部专业</option>
                {disciplines.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}
              </select>
            </div>
            <div className="min-w-0 flex-1 sm:max-w-sm">
              <label htmlFor="sandbox-scene-search" className="mb-1.5 block text-sm font-medium text-slate-700">场景名称</label>
              <div className="relative">
                <Search aria-hidden="true" className="pointer-events-none absolute top-2.5 left-3 size-4 text-slate-500" />
                <Input id="sandbox-scene-search" className="pl-9" type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="输入名称关键词" />
              </div>
            </div>
            {(query || activeDiscipline) && <Button type="button" variant="ghost" className="self-start sm:self-end" onClick={() => { setQuery(''); setDiscipline(''); }}>清除筛选</Button>}
            <p aria-live="polite" className="shrink-0 text-sm text-slate-600 sm:pb-2">显示 {shownScenes.length} / {scenes.length} 个场景</p>
          </div>
        )}
        {ready && scenes.length > 0 && shownScenes.length === 0 && <p className="rounded-xl border bg-white p-4 text-sm text-slate-600">没有符合条件的场景，请更换专业或名称关键词。</p>}
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {shownScenes.map(item => (
            <li key={item.id} ref={item.id === builtIn.id ? upsTile : undefined} className="flex min-w-0 flex-col rounded-xl border border-slate-200 bg-white transition-colors hover:border-blue-300">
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
  const scope = JSON.stringify([role, authorizationVersion, principalFingerprint, pagePermissionsRevision, impersonation?.actorAccountId]);
  return <SandboxContent key={JSON.stringify([scope, accountId, requiresPasswordChange])}
    storageScope={principalFingerprint && !requiresPasswordChange && !impersonation ? scope : undefined}
    canManageAccount={role === 'admin' && !impersonation && !requiresPasswordChange} />;
}
