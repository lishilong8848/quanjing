import { Link } from 'react-router-dom';
import type { NantongAssistantSourceResult } from '@shared/nantong-assistant.interface';
import { PAGE_ACCESS_CATALOG } from '@shared/page-access';

const pagePaths = new Set<string>([
  ...PAGE_ACCESS_CATALOG.map(page => page.path).filter(path => /^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(path)),
  '/campus-training-dashboard', '/campus-certificate-dashboard', '/contract-management/frameworks',
]);

const statusLabels = { ok: '已读取', partial: '部分数据', denied: '无查看权限', unavailable: '未能读取' };
const readTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function NantongAssistantSources({ sources, canOpenSource }: {
  sources: readonly NantongAssistantSourceResult[];
  canOpenSource: (path: string) => boolean;
}) {
  if (!sources.length) return null;
  const incomplete = sources.some(source => source.status !== 'ok');
  return <details className="nantong-assistant-sources" open={sources.length <= 2}>
    <summary>数据来源（{sources.length}）{incomplete && ' · 有数据未读'}</summary>
    <ul>
      {sources.map((source, index) => {
        const timestamp = Date.parse(source.readAt);
        const linked = source.status !== 'denied' && pagePaths.has(source.pagePath) && canOpenSource(source.pagePath);
        return <li key={`${source.id}:${index}`}>
          <div className="nantong-assistant-source-heading">
            {linked ? <Link to={source.pagePath}>{source.title}</Link> : <span>{source.title}</span>}
            <span data-status={source.status}>{statusLabels[source.status]}</span>
          </div>
          {Number.isFinite(timestamp) && <time dateTime={source.readAt}>查询时间 {readTime.format(timestamp)}（北京时间）</time>}
          {source.note && <p>{source.note}</p>}
        </li>;
      })}
    </ul>
  </details>;
}
