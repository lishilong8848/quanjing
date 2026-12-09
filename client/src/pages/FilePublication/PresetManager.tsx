import { useRef, useState } from 'react';
import { ListFilter, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  changePublicationPreset, publicationError, publicationResultUncertain, publicationVersionConflict,
  type PublicationPresetChange, type PublicationPresetList, type PublicationSource,
} from './api';
import './preset-manager.css';

type PresetEditor = { revision: string } & (
  | { action: 'add'; label: string; url: string }
  | { action: 'update'; currentUrl: string; label: string; url: string }
  | { action: 'delete'; currentUrl: string; label: string }
);

export default function PresetManager({ revision, sources, onSaved, reload, checkLink }: {
  revision: string;
  sources: PublicationSource[];
  onSaved: (result: PublicationPresetList) => Promise<void>;
  reload: () => Promise<void>;
  checkLink: (url: string) => boolean;
}) {
  const [open, setOpen] = useState(false);
  const [editor, setEditor] = useState<PresetEditor | null>(null);
  const [pending, setPending] = useState(false);
  const [refreshNeeded, setRefreshNeeded] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const busy = useRef(false);
  const locked = pending || refreshNeeded;

  function start(next: PresetEditor | null) {
    setEditor(next);
    setError('');
    setNotice('');
  }

  async function save() {
    if (!editor || busy.current || refreshNeeded) return;
    if (editor.revision !== revision) {
      setRefreshNeeded(true);
      setError('预存台账已更新。请重新加载后再编辑，避免覆盖他人的改动。');
      return;
    }
    let change: PublicationPresetChange;
    if (editor.action === 'delete') {
      change = { revision, action: 'delete', currentUrl: editor.currentUrl };
    } else {
      const label = editor.label.trim();
      const url = editor.url.trim();
      if (!label || !checkLink(url)) {
        setError('请填写台账名称和包含具体数据表的飞书多维表链接。');
        return;
      }
      change = editor.action === 'add' ? { revision, action: 'add', label, url }
        : { revision, action: 'update', currentUrl: editor.currentUrl, label, url };
    }
    busy.current = true;
    setPending(true);
    setError('');
    setNotice('');
    try {
      const result = await changePublicationPreset(change);
      await onSaved(result);
      setEditor(null);
      setNotice(change.action === 'delete' ? '已从共享预存台账移除。'
        : '已保存，有文件发布权限的人员可在下拉框选择。');
    } catch (requestError) {
      const conflict = publicationVersionConflict(requestError);
      const uncertain = publicationResultUncertain(requestError);
      setRefreshNeeded(conflict || uncertain);
      setError(publicationError(requestError, uncertain ? '暂未确认保存结果，请重新加载后核对。'
        : conflict ? '预存台账可能已更新，请重新加载后核对。' : '未能保存，请检查内容后重试。'));
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  async function refresh() {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    try {
      await reload();
      start(null);
      setRefreshNeeded(false);
    } catch (requestError) {
      setError(publicationError(requestError, '重新加载失败，请稍后重试。'));
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={next => {
      if (busy.current) return;
      setOpen(next);
      if (!next) {
        start(null);
        setRefreshNeeded(false);
      }
    }}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm" className="file-publication__preset-trigger">
          <ListFilter aria-hidden="true" />管理预存台账
        </Button>
      </DialogTrigger>
      <DialogContent className="file-publication__preset-dialog" showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>管理预存台账</DialogTitle>
          <DialogDescription>在此保存共享台账。其他有文件发布权限的人员可直接选择，仍可手动粘贴链接。</DialogDescription>
        </DialogHeader>
        <div className="file-publication__preset-toolbar">
          <h3>共享预存台账 <span>{sources.length} 项</span></h3>
          <Button type="button" size="sm" variant="outline" disabled={locked || editor !== null}
            onClick={() => start({ action: 'add', revision, label: '', url: '' })}>
            <Plus aria-hidden="true" />新增预存台账
          </Button>
        </div>
        {sources.length > 0 ? (
          <ul className="file-publication__preset-list" aria-label="共享预存台账">
            {sources.map(source => (
              <li key={source.url} className="file-publication__preset-row">
                <div className="file-publication__preset-entry">
                  <strong>{source.label}</strong>
                  <span>{source.url}</span>
                </div>
                <div className="file-publication__preset-actions">
                  <Button type="button" variant="ghost" size="sm" disabled={locked || editor !== null}
                    aria-label={`编辑 ${source.label}`} onClick={() => start({ action: 'update', revision, currentUrl: source.url, ...source })}>
                    <Pencil aria-hidden="true" />编辑
                  </Button>
                  <Button type="button" variant="ghost" size="sm" disabled={locked || editor !== null}
                    aria-label={`删除 ${source.label}`} onClick={() => start({ action: 'delete', revision, currentUrl: source.url, label: source.label })}>
                    <Trash2 aria-hidden="true" />删除
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        ) : <p className="file-publication__preset-empty">暂无共享预存台账。</p>}
        {editor && (
          <form className="file-publication__preset-form" onSubmit={event => { event.preventDefault(); void save(); }}>
            {editor.action === 'delete' ? (
              <p>从共享预存列表移除「{editor.label}」？此操作不会删除飞书多维表或历史发布记录。</p>
            ) : (
              <>
                <h3>{editor.action === 'add' ? '新增预存台账' : '编辑预存台账'}</h3>
                <label>
                  台账名称
                  <Input autoFocus value={editor.label} onChange={event => setEditor({ ...editor, label: event.currentTarget.value })}
                    placeholder="输入供发布人识别的名称" maxLength={120} required disabled={locked} />
                </label>
                <label>
                  飞书多维表链接
                  <Input type="url" value={editor.url} onChange={event => setEditor({ ...editor, url: event.currentTarget.value })}
                    placeholder="粘贴包含具体数据表的链接" maxLength={1000} required disabled={locked} />
                </label>
              </>
            )}
            {!refreshNeeded && <div className="file-publication__preset-actions">
              <Button type="button" autoFocus={editor.action === 'delete'} variant="outline" size="sm" disabled={pending}
                onClick={() => start(null)}>取消</Button>
              <Button type="submit" variant={editor.action === 'delete' ? 'destructive' : 'default'} size="sm" disabled={pending}>
                {pending && <Loader2 className="animate-spin" aria-hidden="true" />}
                {pending ? '正在处理' : editor.action === 'delete' ? '确认删除' : '保存预存台账'}
              </Button>
            </div>}
          </form>
        )}
        {error && <p role="alert" className="file-publication__preset-error">{error}</p>}
        {refreshNeeded && <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => void refresh()}>
          {pending && <Loader2 className="animate-spin" aria-hidden="true" />}重新加载列表
        </Button>}
        {notice && <p role="status" className="file-publication__preset-notice">{notice}</p>}
      </DialogContent>
    </Dialog>
  );
}
