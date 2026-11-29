import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from 'react';
import { Camera, ImageOff, Images, Loader2, RotateCw, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  STOCKTAKE_PHOTO_LIMIT,
  STOCKTAKE_PHOTO_MAX_BYTES,
  type StocktakePhoto,
  type StocktakePhotoSource,
} from '@shared/inventory-stocktake.interface';
import { stocktakePhotoUrl, uploadStocktakePhoto, type StocktakePhotoTarget } from './inventory-stocktake.api';
import { stocktakeError } from './inventory-stocktake.logic';

const accept = 'image/jpeg,image/png,image/webp';
const sourceLabels: Record<StocktakePhotoSource, string> = {
  camera: '拍照入口', album: '相册或文件', paste: '剪贴板', drop: '拖放',
};
type Upload = { file: File; source: StocktakePhotoSource; id: string };

function photoError(caught: unknown): string {
  const failure = caught as { code?: string; response?: { status?: number } } | null;
  if (['ECONNABORTED', 'ETIMEDOUT', 'ERR_NETWORK'].includes(failure?.code || '') ||
      [502, 504].includes(failure?.response?.status || 0)) {
    return '暂未收到照片保存回执，可点击重试上传。';
  }
  return stocktakeError(caught);
}

export function StocktakePhotoRow({
  target, name, photos = [], canUpload, onBusy, onPhotoSaved, children,
}: {
  target: StocktakePhotoTarget;
  name: string;
  photos?: StocktakePhoto[];
  canUpload: boolean;
  onBusy: (value: boolean) => void;
  onPhotoSaved: (target: StocktakePhotoTarget, photo: StocktakePhoto) => void;
  children: (photoControls: ReactNode) => ReactNode;
}) {
  const camera = useRef<HTMLInputElement>(null);
  const album = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [failedQueue, setFailedQueue] = useState<Upload[]>([]);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [preview, setPreview] = useState<StocktakePhoto | null>(null);
  const full = photos.length >= STOCKTAKE_PHOTO_LIMIT;
  const capacityNote = full ? `已达到每条 ${STOCKTAKE_PHOTO_LIMIT} 张照片上限` : undefined;
  const locked = !canUpload || uploading || full || failedQueue.length > 0;
  useEffect(() => () => active.current?.abort(), []);

  async function upload(queue: Upload[]) {
    if (!canUpload || active.current || !queue.length) return;
    const controller = new AbortController();
    active.current = controller;
    setUploading(true);
    setError('');
    setFeedback('');
    setFailedQueue([]);
    onBusy(true);
    let index = 0;
    try {
      for (; index < queue.length; index++) {
        const item = queue[index];
        const photo = await uploadStocktakePhoto(target, item.file, item.source, item.id, controller.signal);
        onPhotoSaved(target, photo);
      }
      setFeedback(`已保存 ${queue.length} 张`);
    } catch (caught) {
      if (!controller.signal.aborted) {
        setFailedQueue(queue.slice(index));
        setError(`${queue[index].file.name}：${photoError(caught)}`);
      }
    } finally {
      active.current = null;
      setUploading(false);
      onBusy(false);
    }
  }

  function add(files: File[], source: StocktakePhotoSource) {
    if (!files.length || locked || active.current) return;
    setFeedback('');
    if (files.length + photos.length > STOCKTAKE_PHOTO_LIMIT) {
      setError(`每条记录最多 ${STOCKTAKE_PHOTO_LIMIT} 张，还可添加 ${STOCKTAKE_PHOTO_LIMIT - photos.length} 张。`);
      return;
    }
    const invalid = files.find(file => !accept.split(',').includes(file.type) || !file.size || file.size > STOCKTAKE_PHOTO_MAX_BYTES);
    if (invalid) {
      setError(`${invalid.name}：请选择 JPEG、PNG 或 WebP 图片，每张不超过 ${STOCKTAKE_PHOTO_MAX_BYTES / 1024 / 1024} MB。`);
      return;
    }
    void upload(files.map(file => ({ file, source, id: crypto.randomUUID() })));
  }

  function paste(event: ClipboardEvent<HTMLElement>) {
    if (!event.currentTarget.contains(event.target as Node)) return;
    const clipboardFiles = Array.from(event.clipboardData.files);
    const files = clipboardFiles.length ? clipboardFiles : Array.from(event.clipboardData.items)
      .filter(item => item.kind === 'file')
      .map(item => item.getAsFile()).filter((file): file is File => file !== null);
    if (files.length && !locked) {
      event.preventDefault();
      add(files, 'paste');
    }
  }
  function drop(event: DragEvent<HTMLElement>) {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    setDragging(false);
    if (!event.currentTarget.contains(event.target as Node)) return;
    add(Array.from(event.dataTransfer.files), 'drop');
  }

  return (
    <article className={`stocktake-row stocktake-photo-row${dragging ? ' is-dragging' : ''}`}
      aria-label={`${name}盘点`} tabIndex={canUpload ? 0 : undefined}
      onPaste={paste} onDrop={drop}
      onDragOver={event => {
        if (!event.dataTransfer.types.includes('Files') || !event.currentTarget.contains(event.target as Node)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = locked ? 'none' : 'copy';
        if (!locked) setDragging(true);
      }}
      onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false);
      }}
    >
      {children(<div className="stocktake-evidence" role="group" aria-label={`${name}核验照片`} title={capacityNote}>
        {photos.length > 0 && <div className="stocktake-evidence-strip">{photos.map((photo, index) => (
          <button key={photo.id} type="button" className="stocktake-evidence-thumb"
            aria-label={`查看${name}第 ${index + 1} 张核验照片`} onClick={() => setPreview(photo)}>
            <EvidenceImage url={stocktakePhotoUrl(target, photo.id, 'thumbnail')} thumbnail />
            {index === 0 && photos.length > 1 && <span className="stocktake-evidence-count" aria-hidden="true">{photos.length}</span>}
          </button>
        ))}</div>}
        {canUpload && <>
          <input ref={camera} type="file" hidden accept={accept} capture="environment" disabled={locked}
            aria-label={`拍摄${name}核验照片`} onChange={event => {
              const files = Array.from(event.target.files || []); event.target.value = ''; add(files, 'camera');
            }} />
          <input ref={album} type="file" hidden accept={accept} multiple disabled={locked}
            aria-label={`选择${name}核验照片`} onChange={event => {
              const files = Array.from(event.target.files || []); event.target.value = ''; add(files, 'album');
            }} />
          {failedQueue.length > 0 ? <>
            <Button type="button" className="stocktake-evidence-action" size="icon" variant="outline" aria-label="重试上传" title="重试上传" onClick={() => void upload(failedQueue)}><RotateCw /></Button>
            <Button type="button" className="stocktake-evidence-action" size="icon" variant="ghost" aria-label="取消重试" title="取消重试" onClick={() => { setFailedQueue([]); setError(''); }}><X /></Button>
          </> : <>
            <Button type="button" className="stocktake-evidence-action" size="icon" variant="outline" aria-label="拍照" aria-description={capacityNote} title={capacityNote || '拍摄核验照片'} disabled={locked} onClick={() => camera.current?.click()}>
              {uploading ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Camera aria-hidden="true" />}
            </Button>
            <Button type="button" className="stocktake-evidence-action" size="icon" variant="ghost" aria-label="选照片" aria-description={capacityNote} title={capacityNote || '从相册或文件选择照片'} disabled={locked} onClick={() => album.current?.click()}>
              <Images aria-hidden="true" />
            </Button>
          </>}
        </>}
        <span role="status" className="sr-only">{uploading ? '保存照片中' : feedback}</span>
      </div>)}
      {error && <div role="alert" className="stocktake-evidence-error">{error}</div>}
      {preview && <Dialog open onOpenChange={open => { if (!open) setPreview(null); }}>
        <DialogContent className="max-h-[90dvh] overflow-auto sm:max-w-2xl">
          <DialogHeader><DialogTitle>{name} · 核验照片</DialogTitle>
            <DialogDescription>{sourceLabels[preview.source]} · {preview.uploadedBy} · 登记于 {new Date(preview.uploadedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}</DialogDescription>
          </DialogHeader>
          <EvidenceImage url={stocktakePhotoUrl(target, preview.id, 'original')} />
        </DialogContent>
      </Dialog>}
    </article>
  );
}

function EvidenceImage({ url, thumbnail = false }: { url: string; thumbnail?: boolean }) {
  const [failed, setFailed] = useState(false);
  if (failed) return thumbnail ? <ImageOff aria-hidden="true" /> : (
    <div className="stocktake-evidence-status">照片加载失败 <Button variant="outline" onClick={() => setFailed(false)}>重新加载</Button></div>
  );
  return <img src={url} alt={thumbnail ? '' : '带水印的抽盘核验照片'} loading={thumbnail ? 'lazy' : undefined}
    decoding="async" onError={() => setFailed(true)} className={thumbnail ? '' : 'mx-auto max-h-[65dvh] max-w-full object-contain'} />;
}
