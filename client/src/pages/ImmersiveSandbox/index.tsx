import { Building2, ArrowLeft, ArrowRight, ArrowLeftRight, Box, Search, Shrink, Expand, Trash2, Zap } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  E_TRAINING_SCENE_ID,
  IMMERSIVE_SANDBOX_PAGE,
  UPS_BYPASS_SCENE_ID,
  type ImmersiveSandboxCatalog,
  type ImmersiveSandboxScene,
} from '@shared/immersive-sandbox';
import { useAccess } from '@/access/AccessProvider';
import { getImmersiveSandboxCatalog, getImmersiveSandboxDocument, getImmersiveSandboxUpsDocument, getTrainingDocument, getTrainingModel, ImmersiveSandboxRequestError, isUploadedSceneId, removeImmersiveSandboxScene, type ImmersiveSandboxSceneLabel } from '@/api/immersive-sandbox';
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
const training: ImmersiveSandboxScene = {
  id: E_TRAINING_SCENE_ID,
  title: 'E 楼设施运行训练',
  category: '综合 · 3D 模拟',
  description: '查看一层机房和设备，按 SOP 练习或考核。进入后可申请下载 Windows 客户端。',
};
const layout = 'mx-auto w-full max-w-[1600px] space-y-4 p-4 sm:p-6';

function CatalogLink() {
  return (
    <Button asChild variant="secondary">
      <Link to={IMMERSIVE_SANDBOX_PAGE}><ArrowLeft aria-hidden="true" className="size-4" /> 返回场景目录</Link>
    </Button>
  );
}

type SceneProps = { scene: ImmersiveSandboxScene; builtIn?: boolean; cache: SandboxPlaybackCache; storageScope?: string; preload?: boolean };

function Scene(props: SceneProps) {
  const [attempt, setAttempt] = useState(0);
  return <ScenePlayback key={attempt} {...props} onRetry={() => setAttempt(current => current + 1)} />;
}

function ScenePlayback({ scene, builtIn, cache, storageScope, preload = false, onRetry }: SceneProps & { onRetry: () => void }) {
  const isTraining = scene.id === training.id;
  const navigate = useNavigate();
  const [phase, setPhase] = useState<'access' | 'download' | 'model' | 'ready'>(
    () => (builtIn && cache.peek(scene.id)) || cache.peek(scene.id)?.etag ? 'access' : 'download',
  );
  const [document, setDocument] = useState<{ url: string; nonce?: string } | null>(null);
  const [error, setError] = useState('');
  const [removed, setRemoved] = useState(false);
  const [recheck, setRecheck] = useState(preload);
  const [slow, setSlow] = useState(false);
  const [label, setLabel] = useState<ImmersiveSandboxSceneLabel>();
  const frame = useRef<HTMLIFrameElement | null>(null);
  const [toolsLeft, setToolsLeft] = useState(false);
  const [fit, setFit] = useState(false);
  const [scale, setScale] = useState(1);
  const viewport = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    // Fixed-size uploads can use a larger virtual viewport without reading the opaque frame.
    const element = viewport.current;
    if (!fit || !element) return;
    const measure = () => {
      if (element.clientWidth && element.clientHeight) {
        setScale(Math.min(1, element.clientWidth / 1920, element.clientHeight / 1080));
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [fit]);
  const documentRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let model: Blob | undefined;
    let nonce: string | undefined;
    let modelSent = false;
    let trainingVersion: string | undefined;
    // The opaque UPS iframe reports actual model initialization, not just successful HTML navigation.
    const listen = (event: MessageEvent) => {
      const sourceWindow = frame.current?.contentWindow;
      if (!sourceWindow || event.source !== sourceWindow || event.origin !== 'null') return;
      if (isTraining) {
        if (!trainingVersion || event.data?.version !== trainingVersion) return;
        if (event.data.type === 'etraining-return') {
          navigate(IMMERSIVE_SANDBOX_PAGE);
        } else if (event.data.type === 'etraining-ready') {
          if (event.data.ok === true) setPhase('ready');
          else setError('E 楼训练网页打开失败，请重新加载。');
        } else if (event.data.type === 'etraining-model' && typeof event.data.key === 'string' && event.ports.length === 1) {
          const port = event.ports[0];
          void getTrainingModel(trainingVersion, event.data.key, controller.signal).then(bytes => {
            if (!controller.signal.aborted) port.postMessage(bytes, [bytes]);
          }).catch(failure => {
            if (controller.signal.aborted) return;
            port.postMessage(null);
            setError(failure instanceof ImmersiveSandboxRequestError && [401, 403].includes(failure.status)
              ? '当前会话已无法访问训练资源，请重新登录。' : '训练资源未能加载，请重新进入场景。');
          }).finally(() => port.close());
        }
        return;
      }
      if (!builtIn && !model) return;
      if (nonce && event.data?.nonce !== nonce) return;
      if (event.data?.type === 'vnet-ups-model-request' && model && !modelSent && event.ports.length === 1) {
        modelSent = true;
        const port = event.ports[0];
        void model.arrayBuffer().then(bytes => {
          if (!controller.signal.aborted) port.postMessage(bytes, [bytes]);
        }).catch(() => {
          if (!controller.signal.aborted) port.postMessage(null);
        }).finally(() => port.close());
      } else if (event.data?.type === 'vnet-ups-stage') {
        if (event.data.state === 'ready') setPhase('ready');
        if (event.data.state === 'error') setError('UPS 仿真页面未能启动，请重新加载场景。');
      }
    };
    window.addEventListener('message', listen);
    documentRequest.current = controller;
    let objectUrl: string | undefined;
    const sameScene = cache.peek(scene.id);
    const opening = cache.take(scene.id, controller.signal);
    const load = isTraining ? getTrainingDocument(controller.signal) : builtIn ? Promise.all([
      getImmersiveSandboxCatalog(controller.signal, true).then(catalog => {
        if (catalog.builtInRemoved) throw new ImmersiveSandboxRequestError('该仿真已从场景目录删除。', 404);
      }),
      sameScene ?? (opening ? opening.document.then(result => {
        controller.signal.throwIfAborted();
        return result ?? getImmersiveSandboxUpsDocument(controller.signal);
      }) : getImmersiveSandboxUpsDocument(controller.signal)),
    ]).then(([, document]) => document) :
      getImmersiveSandboxDocument(scene.id, controller.signal, sameScene, storageScope, { opening });
    load.then(
      response => {
        if (controller.signal.aborted) return;
        // A newer authorized 200 may have won while the old version is still in flight.
        opening?.controller.abort();
        objectUrl = URL.createObjectURL(response.blob);
        trainingVersion = response.trainingVersion;
        model = response.model;
        if (model || builtIn && typeof crypto?.randomUUID === 'function') nonce = crypto.randomUUID();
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
  }, [builtIn, isTraining, scene.id, cache, storageScope, navigate]);

  useEffect(() => {
    if (!builtIn) return;
    if (preload) { setRecheck(true); return; }
    if (!recheck) return;
    const controller = new AbortController();
    getImmersiveSandboxCatalog(controller.signal, true).then(current => {
      if (controller.signal.aborted) return;
      if (current.builtInRemoved) {
        cache.remove(scene.id);
        setRemoved(true);
        setError('仿真场景已删除或不存在，请返回场景目录。');
      }
      setRecheck(false);
    }, () => {
      if (controller.signal.aborted) return;
      cache.clear();
      setError('无法核对场景权限，请重试。');
      setRecheck(false);
    });
    return () => controller.abort();
  }, [builtIn, cache, scene.id, preload, recheck]);

  const hidden = preload || recheck;
  useEffect(() => {
    if (!builtIn || phase !== 'ready' || !document?.nonce) return;
    frame.current?.contentWindow?.postMessage({ type: 'vnet-ups-visible', nonce: document.nonce, visible: !hidden }, '*');
  }, [builtIn, phase, document, hidden]);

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
    <>
    {recheck && !preload && <div className="grid min-h-dvh place-content-center justify-items-center gap-4 bg-slate-950 text-slate-100">
      <p role="status">正在核对场景访问权限…</p>
      <CatalogLink />
    </div>}
    <section aria-labelledby={hidden ? undefined : 'scene-title'} aria-hidden={hidden || undefined}
      data-sandbox-preload={hidden || undefined} inert={hidden || undefined}
      className="fixed inset-0 z-20 overflow-hidden bg-[#101b26] text-white"
      style={{ top: 'var(--access-impersonation-height, 0px)', ...(hidden && {
        opacity: 0, pointerEvents: 'none', visibility: phase === 'ready' ? 'hidden' : undefined,
      }) }}>
      <h1 id={hidden ? undefined : 'scene-title'} className="sr-only">{label?.title || scene.title}</h1>
      {error ? (
        <div role="alert" className="flex h-full flex-wrap content-center items-center justify-center gap-4 overflow-auto p-5 text-sm">
          {error}
          {!removed && <Button type="button" variant="secondary" size="sm" onClick={onRetry}>重试</Button>}
          <CatalogLink />
        </div>
      ) : (
        <div ref={viewport} className="absolute inset-0 overflow-hidden">
          {phase !== 'ready' && <div className="absolute inset-0 z-10 flex flex-wrap content-center items-center justify-center gap-3 bg-[#101b26] px-5 text-sm text-slate-200">
            <p role="status">{phase === 'access' ? '正在核对场景访问权限…' : phase === 'download'
              ? slow ? '仿真文件仍在加载，网络较慢时可继续等待或重试。' : '正在下载仿真文件…'
              : slow ? '场景初始化用时较长，可继续等待或重试。' : builtIn || document?.nonce ? '正在初始化 UPS 3D 模型…' : '正在打开仿真网页…'}</p>
            <CatalogLink />
            {slow && <Button type="button" variant="secondary" size="sm" onClick={onRetry}>重新加载</Button>}
          </div>}
          {document !== null && (
            <iframe
              ref={frame}
              tabIndex={hidden ? -1 : undefined}
              title={label?.title || scene.title}
              src={document.url + (document.nonce ? '#' + document.nonce : '')}
              sandbox={isTraining ? 'allow-scripts allow-pointer-lock allow-popups allow-popups-to-escape-sandbox allow-downloads' : 'allow-scripts'}
              allowFullScreen={isTraining}
              referrerPolicy="no-referrer"
              className="absolute inset-0 block h-full w-full origin-top-left border-0"
              style={fit ? { width: 100 / scale + '%', height: 100 / scale + '%', transform: 'scale(' + scale + ')' } : undefined}
              onLoad={() => { if (!builtIn && !isTraining && !document.nonce) setPhase('ready'); }}
            />
          )}
        </div>
      )}
      {!isTraining && !hidden && !error && phase === 'ready' && (
        <nav aria-label="仿真工具"
          className={`absolute top-1/2 z-10 flex -translate-y-1/2 flex-col divide-y divide-white/20 rounded-xl border border-white/20 bg-slate-950/75 text-xs text-white shadow-md backdrop-blur-sm ${builtIn || document?.nonce ? 'max-sm:portrait:top-[max(16.75rem,32%)]' : ''}`}
          style={toolsLeft ? { left: 'max(4px, env(safe-area-inset-left))' } : { right: 'max(4px, env(safe-area-inset-right))' }}>
          <span className="py-1 text-center text-[10px] text-sky-100" title="本场景仅用于模拟训练，不连接现场设备。">
            模拟<span className="sr-only">训练，不连接现场设备。</span>
          </span>
          <Link to={IMMERSIVE_SANDBOX_PAGE} aria-label="返回场景目录" title="返回场景目录"
            className="flex size-11 flex-col items-center justify-center hover:bg-blue-600">
            <ArrowLeft aria-hidden="true" className="size-4" />目录
          </Link>
          {!builtIn && !document?.nonce && (
            <button type="button" onClick={() => setFit(current => !current)} aria-pressed={fit}
              aria-label="适配固定尺寸网页" title={fit ? '恢复原始比例' : '按大屏网页等比缩小'}
              className="flex size-11 flex-col items-center justify-center hover:bg-blue-600">
              {fit ? <Expand className="size-4" /> : <Shrink className="size-4" />}{fit ? '还原' : '适配'}
            </button>
          )}
          <button type="button" onClick={() => setToolsLeft(current => !current)}
            aria-label="移动仿真工具到另一侧" title="移动到另一侧"
            className="grid h-9 w-11 place-items-center rounded-b-xl hover:bg-blue-600"><ArrowLeftRight className="size-4" /></button>
        </nav>
      )}
    </section>
    </>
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
  const [playbackCache] = useState(() =>
    createSandboxPlaybackCache((globalThis.navigator as Navigator & { deviceMemory?: number })?.deviceMemory));
  const [upsPrepared, setUpsPrepared] = useState(false);
  const tiles = useRef<HTMLUListElement | null>(null);
  useEffect(() => () => deleteRequest.current?.abort(), []);
  useEffect(() => () => playbackCache.clear(), [playbackCache]);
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
  const scenes = useMemo(() => ready ? [...(ready.trainingAvailable ? [training] : []), ...(ready.builtInRemoved ? [] : [builtIn]), ...ready.scenes] : [], [ready]);
  const disciplines = sceneDisciplines(scenes);
  const activeDiscipline = disciplines.some(option => option.key === discipline) ? discipline : '';
  const shownScenes = useMemo(() => filterSandboxScenes(scenes, activeDiscipline, query), [scenes, activeDiscipline, query]);
  useEffect(() => {
    const connection = (navigator as Navigator & { connection?: EventTarget & { saveData?: boolean; effectiveType?: string; downlink?: number } }).connection;
    const canRender = ((navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 0) >= 4 &&
      typeof crypto?.randomUUID === 'function';
    const allowed = () => document.visibilityState === 'visible' && !connection?.saveData &&
      (!connection?.effectiveType || connection.effectiveType === '4g') && (connection?.downlink ?? 10) >= 4;
    if (sceneId) {
      playbackCache.cancelExcept(new Set([sceneId]));
      if (sceneId === builtIn.id) setUpsPrepared(canRender && allowed());
      else {
        // Do not tear down a paused WebGL context in the same frame in which
        // the newly selected scene asks the browser to create its context.
        const release = window.setTimeout(() => setUpsPrepared(false), 3000);
        return () => window.clearTimeout(release);
      }
      return;
    }
    if (!tiles.current) return;
    const byId = new Map(shownScenes.map(scene => [scene.id, scene]));
    playbackCache.cancelExcept(new Set(byId.keys()));
    let active = true;
    const visible = new Set<string>();
    const attempted = new Set<string>();
    const cost = (id: string) => id === builtIn.id ? Infinity : byId.get(id)?.transferBytes ?? byId.get(id)?.bytes ?? 0;
    const pump = (preferred?: string) => {
      if (!active) return;
      if (!allowed()) {
        playbackCache.cancelExcept(new Set());
        setUpsPrepared(false);
        return;
      }
      if (canRender && visible.has(builtIn.id) && playbackCache.peek(builtIn.id)) setUpsPrepared(true);
      // Spend the bounded document slots first on scenes with the slowest network paths.
      for (const id of preferred ? [preferred] : [...visible].sort((a, b) => cost(b) - cost(a))) {
        if (playbackCache.has(id) || (!preferred && attempted.has(id))) continue;
        const item = byId.get(id);
        if (!item) continue;
        const knownUps = id === builtIn.id;
        const transfer = item.transferBytes ?? item.bytes;
        if (!knownUps && (!item.bytes || !transfer || transfer > (preferred ? 100 : 8) * 1024 * 1024)) continue;
        // Include the CSP header and optional observer in the reservation.
        const bytes = (knownUps ? 24 * 1024 * 1024 : item.bytes!) + 4096;
        const job = playbackCache.prepare(id, bytes, !!preferred, (signal, prefetch) =>
          knownUps ? getImmersiveSandboxUpsDocument(signal, true) :
            getImmersiveSandboxDocument(id, signal, undefined, storageScope, { prefetch }));
        if (job) {
          attempted.add(id);
          void job.then(() => pump());
        }
      }
    };
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.scene;
        if (!id) continue;
        if (entry.isIntersecting) visible.add(id);
        else visible.delete(id);
      }
      if (!visible.has(builtIn.id)) setUpsPrepared(false);
      pump();
    });
    const cards = Array.from(tiles.current.querySelectorAll<HTMLElement>('[data-scene]'));
    const markIntent = (event: Event) => pump((event.currentTarget as HTMLElement).dataset.scene);
    for (const tile of cards) {
      observer?.observe(tile);
      tile.addEventListener('pointerenter', markIntent);
      tile.addEventListener('focusin', markIntent);
    }
    const resume = () => { attempted.clear(); pump(); };
    document.addEventListener('visibilitychange', resume);
    connection?.addEventListener('change', resume);
    return () => {
      active = false;
      observer?.disconnect();
      for (const tile of cards) {
        tile.removeEventListener('pointerenter', markIntent);
        tile.removeEventListener('focusin', markIntent);
      }
      document.removeEventListener('visibilitychange', resume);
      connection?.removeEventListener('change', resume);
    };
  }, [sceneId, shownScenes, playbackCache, storageScope]);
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

  if (sceneId && sceneId !== training.id && sceneId !== builtIn.id && !isUploadedSceneId(sceneId)) {
    return (
      <section className={layout}>
        <h1 className="text-xl font-semibold text-slate-900">仿真场景已删除或不存在</h1>
        <CatalogLink />
      </section>
    );
  }

  const openUps = sceneId === builtIn.id;
  return (
    <>
    {(openUps || (upsPrepared && shownScenes.some(s => s.id === builtIn.id))) &&
      <Scene key={builtIn.id} scene={builtIn} cache={playbackCache} builtIn preload={!openUps} />}
    {sceneId && !openUps && <Scene key={sceneId} cache={playbackCache} storageScope={storageScope}
      scene={sceneId === training.id ? training : ready?.scenes.find(item => item.id === sceneId) ?? { id: sceneId, title: '仿真场景', category: '网页仿真', description: '' }} />}
    {!sceneId && <section aria-labelledby="sandbox-title" className={layout}>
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
        <ul ref={tiles} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {shownScenes.map(item => (
            <li key={item.id} data-scene={item.id} className="flex min-w-0 flex-col rounded-xl border border-slate-200 bg-white transition-colors hover:border-blue-300">
              <Link to={IMMERSIVE_SANDBOX_PAGE + '/' + item.id} className="flex flex-1 flex-col gap-3 rounded-xl p-4 hover:bg-blue-50/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600">
                <div className="flex items-start gap-3">
                  <span className="shrink-0 rounded-lg bg-blue-50 p-2.5 text-blue-700">
                    {item.id === training.id ? <Building2 aria-hidden="true" className="size-5" /> : <Zap aria-hidden="true" className="size-5" />}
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
              {canManage && item.id !== training.id && <div className="flex justify-end border-t border-slate-100 px-4 py-1"><Button type="button" variant="ghost" size="sm" className="min-h-11 text-destructive hover:text-destructive sm:min-h-9" aria-label={`删除仿真场景 ${item.title}`} onClick={event => {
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
    </section>}
    </>
  );
}

export default function ImmersiveSandboxPage() {
  const { role, accountId, authorizationVersion, principalFingerprint, pagePermissionsRevision, impersonation, requiresPasswordChange } = useAccess();
  const scope = JSON.stringify([role, authorizationVersion, principalFingerprint, pagePermissionsRevision, impersonation?.actorAccountId]);
  return <SandboxContent key={JSON.stringify([scope, accountId, requiresPasswordChange])}
    storageScope={principalFingerprint && !requiresPasswordChange && !impersonation ? scope : undefined}
    canManageAccount={role === 'admin' && !impersonation && !requiresPasswordChange} />;
}
