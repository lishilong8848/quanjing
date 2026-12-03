import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { NantongAssistantSources } from '../../client/src/components/NantongAssistantSources';
import type { NantongAssistantSourceResult } from '../../shared/nantong-assistant.interface';
import { NANTONG_ASSISTANT_BUSINESS_SOURCES } from '../../shared/nantong-assistant-business-sources';

const source: NantongAssistantSourceResult = {
  id: 'ledger', title: '库存台账', pagePath: '/inventory-management', status: 'ok',
  readAt: '2026-12-01T20:06:07.000Z',
};

function render(rows: NantongAssistantSourceResult[], allowed = true) {
  return renderToStaticMarkup(<MemoryRouter basename="/test" initialEntries={['/test/monthly-schedule']}>
    <NantongAssistantSources sources={rows} canOpenSource={() => allowed} />
  </MemoryRouter>);
}

describe('全景小帮手的回答来源', () => {
  it('links every registered business source to its owning page under the app base path', () => {
    for (const { pagePath } of NANTONG_ASSISTANT_BUSINESS_SOURCES) {
      expect(render([{ ...source, pagePath }])).toContain(`href="/test${pagePath}"`);
    }
  });
  it('links to a registered page within the application and reports the server read time in Beijing time', () => {
    const html = render([source]);
    expect(html).toContain('href="/test/inventory-management"');
    expect(html).toContain('2026/12/02 04:06:07');
    expect(html).toContain('已读取');
    expect(html).not.toContain('有数据未读');
  });

  it('distinguishes partial, unavailable and denied sources with their own notes and safely renders text', () => {
    const html = render([
      { ...source, status: 'partial', note: '仅覆盖 A 楼' },
      { ...source, id: 'procurement', title: '采购', status: 'unavailable', readAt: '', note: '数据源暂不可用' },
      { ...source, id: 'schedule', title: '<b>排班</b>', status: 'denied', pagePath: '/monthly-schedule' },
    ]);
    for (const text of ['部分数据', '仅覆盖 A 楼', '数据源暂不可用', '无查看权限', '有数据未读', '&lt;b&gt;排班&lt;/b&gt;']) expect(html).toContain(text);
    expect(html).not.toContain('href="/test/monthly-schedule"');
    expect(html).not.toContain('Invalid Date');
  });

  it.each(['https://example.com', '//example.com', '/%2fexample.com', 'javascript:alert(1)', '/api/inventory-management/items', '/inventory-management?next=//example.com', '/system-configuration'])(
    'leaves unrecognized or non-page source %s as plain text', pagePath => {
      expect(render([{ ...source, pagePath }])).not.toContain('href=');
    },
  );
  it('omits links outside the current authorization and omits empty source panels', () => {
    expect(render([source], false)).not.toContain('href=');
    expect(render([])).toBe('');
  });
});
