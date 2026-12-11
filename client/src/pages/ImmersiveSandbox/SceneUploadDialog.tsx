import { Upload } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { IMMERSIVE_SCENE_MAX_BYTES, IMMERSIVE_SCENE_MAX_MB, type ImmersiveSandboxScene } from '@shared/immersive-sandbox';
import { ImmersiveSandboxRequestError, uploadImmersiveSandboxScene } from '@/api/immersive-sandbox';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

const titleLimit = 100;
const titleFromFile = (file: File) => file.name.replace(/\.html?$/i, '').trim().slice(0, titleLimit);
const isHtmlFile = (file: File) => /\.html?$/i.test(file.name) && file.size > 0 && file.size <= IMMERSIVE_SCENE_MAX_BYTES;

export function SceneUploadDialog({
  onAdded,
  onRecheck,
  disciplines = [],
}: {
  onAdded: (scene: ImmersiveSandboxScene) => void;
  onRecheck: () => void;
  disciplines?: readonly string[];
}) {
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [sending, setSending] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const active = useRef<AbortController | null>(null);

  useEffect(() => () => active.current?.abort(), []);

  function discard() {
    setOpen(false);
    setFile(null);
    setTitle('');
    setCategory('');
    setDescription('');
    setError('');
    setUncertain(false);
  }

  function chooseFile(next: File | undefined) {
    if (!next || !isHtmlFile(next)) {
      setFile(null);
      setError(next ? `请选择不超过 ${IMMERSIVE_SCENE_MAX_MB} MB 的非空 .html 或 .htm 文件。` : '');
      return;
    }
    if (!title.trim() || (file && title === titleFromFile(file))) setTitle(titleFromFile(next));
    setFile(next);
    setError('');
  }

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || !title.trim() || active.current || uncertain) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    setSending(false);
    setError('');
    try {
      const scene = await uploadImmersiveSandboxScene({
        file, title: title.trim(), category: category.trim(), description: description.trim(),
      }, controller.signal, () => setSending(true));
      if (!controller.signal.aborted) {
        onAdded(scene);
        discard();
      }
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof ImmersiveSandboxRequestError && failure.status >= 400 && failure.status < 500 && failure.status !== 408) {
        if (failure.status === 401 || failure.status === 403) setUncertain(true);
        setError(failure.message);
      } else {
        setUncertain(true);
        setError('未能确认是否上传成功。请先刷新场景目录核对，不要重复上传。');
      }
    } finally {
      if (active.current === controller) active.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={next => {
      if (active.current) return;
      if (next) setOpen(true);
      else {
        discard();
        if (uncertain) onRecheck();
      }
    }}>
      <DialogTrigger asChild>
        <Button type="button" variant="secondary" className="w-full sm:w-auto">
          <Upload aria-hidden="true" className="size-4" /> 添加仿真
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto" showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>添加仿真</DialogTitle>
          <DialogDescription>
            上传一个 UTF-8 编码的自包含 .html 或 .htm 网页，最大 {IMMERSIVE_SCENE_MAX_MB} MB。脚本、样式、模型和图片应内嵌，不支持外部资源或压缩包。平台会准备压缩播放文件后再发布。
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={upload} className="space-y-4" aria-busy={pending}>
          <div className="space-y-1.5">
            <label htmlFor="sandbox-upload-file" className="text-sm font-medium">仿真网页</label>
            <Input id="sandbox-upload-file" type="file" accept=".html,.htm,text/html" required disabled={pending || uncertain}
              onChange={event => {
                const selected = event.currentTarget.files?.[0];
                chooseFile(selected);
                if (selected && !isHtmlFile(selected)) {
                  event.currentTarget.value = '';
                }
              }} />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="sandbox-upload-title" className="text-sm font-medium">场景名称</label>
            <Input id="sandbox-upload-title" value={title} maxLength={titleLimit} required disabled={pending || uncertain}
              onChange={event => setTitle(event.currentTarget.value)} placeholder="默认使用文件名，可修改" />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="sandbox-upload-category" className="text-sm font-medium">专业（选填）</label>
            <Input id="sandbox-upload-category" list="sandbox-upload-disciplines" value={category} maxLength={40} disabled={pending || uncertain}
              onChange={event => setCategory(event.currentTarget.value)} placeholder="选择或输入专业，如：电气" />
            <datalist id="sandbox-upload-disciplines">
              {disciplines.map(label => <option key={label} value={label} />)}
            </datalist>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="sandbox-upload-description" className="text-sm font-medium">简介（选填）</label>
            <Textarea id="sandbox-upload-description" value={description} maxLength={240} disabled={pending || uncertain}
              onChange={event => setDescription(event.currentTarget.value)} placeholder="简单说明这个场景能练习什么" />
          </div>
          {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={() => {
              discard();
              if (uncertain) onRecheck();
            }}>
              {uncertain ? '关闭并刷新目录' : '取消'}
            </Button>
            {!uncertain && <Button type="submit" disabled={!file || !title.trim() || pending}>
              {pending ? sending ? '正在上传、校验并准备播放文件…' : '正在准备文件…' : '上传并添加'}
            </Button>}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
