import type { INestApplication } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { getAccessibleSwitcherPages } from '../../client/src/navigation/page-switcher';
import { ALI_DRILL_REVIEW_API, ALI_DRILL_REVIEW_PAGE } from '../../shared/ali-drill-review.interface';
import { PAGE_ACCESS_ROLES } from '../../shared/page-access';
import type { AccessPrincipal } from '../../shared/access-control.interface';
import { FeishuAccessService } from '../../server/common/access/feishu-access.service';
import { UnifiedAccessController } from '../../server/common/access/unified-access.controller';
import { UnifiedAccessGuard } from '../../server/common/access/unified-access.guard';
import { UnifiedAccessService } from '../../server/common/access/unified-access.service';
import { AliDrillReviewController } from '../../server/modules/ali-drill-review/ali-drill-review.module';
import { AliDrillReviewService } from '../../server/modules/ali-drill-review/ali-drill-review.service';

const routes = getAccessibleSwitcherPages;
const guest: AccessPrincipal = { role: 'guest', purchaseBuilding: null };
const member: AccessPrincipal = { role: 'site_member', purchaseBuilding: null, accountId: 'local-test-member', authorizationVersion: 1 };
const independent: AccessPrincipal = {
  ...guest, accountId: 'local-test-independent', authorizationVersion: 1,
  effectiveAuthorization: { mode: 'independent', baseline: { nativeRole: null, pages: [], rules: [] },
    overrides: { allowPages: [], denyPages: [], rules: [] } },
};
const actors: Record<string, AccessPrincipal> = {
  ...Object.fromEntries(PAGE_ACCESS_ROLES.filter(role => role !== 'guest').map(role => [role, { ...member, role }])),
  independent,
  visitor: { ...guest, accountId: 'local-test-visitor', authorizationVersion: 1 },
  denied: { ...independent, effectiveAuthorization: { ...independent.effectiveAuthorization!,
    overrides: { allowPages: [], denyPages: [ALI_DRILL_REVIEW_PAGE], rules: [] } } },
  firstLogin: { ...member, requiresPasswordChange: true },
  impersonating: { ...member, impersonation: { actorAccountId: 'local-admin', actorName: '管理', targetName: '练习', expiresAt: Date.now()+60_000 } },
};

describe('drill review ingress and navigation', () => {
  let app: INestApplication;
  let base: string;
  let enabled = true;
  const read = jest.fn(async () => ({ issues: [], canRefresh: false, stale: false, syncedAt: '2026-12-10T08:00:00Z' }));
  function identity(token?: string) {
    const principal = token ? actors[token] : undefined;
    return { principal: principal || guest, principalFingerprint: principal ? 'signed:' + token : null,
      expiresAt: principal ? Date.now() + 15 * 60_000 : null };
  }
  const access = {
    cookieName: 'drill_fixture',
    isAccessControlEnabled: () => enabled,
    getUnrestrictedPrincipalFingerprint: () => 'unrestricted-fixture',
    readSessionIdentity: identity,
    renew: (token: string) => actors[token] ? identity(token) : null,
    impersonationReturnContext: () => undefined,
    pagePermissions: () => ({ paths: [ALI_DRILL_REVIEW_PAGE], revision: 1, configured: true }),
  };
  const request = (path: string, token?: string, method = 'GET') =>
    fetch(base + path, { method, headers: token ? { Cookie: access.cookieName + '=' + token } : {} });
  beforeAll(async () => {
    const fixture = await Test.createTestingModule({
      controllers: [AliDrillReviewController, UnifiedAccessController],
      providers: [
        { provide: AliDrillReviewService, useValue: { read } },
        { provide: UnifiedAccessService, useValue: access },
        { provide: FeishuAccessService, useValue: {} },
        { provide: APP_GUARD, useFactory: (reflector: Reflector) => new UnifiedAccessGuard(reflector, access as never), inject: [Reflector] },
      ],
    }).compile();
    app = fixture.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });
  afterAll(async () => { await app?.close(); });

  it.each([...PAGE_ACCESS_ROLES.filter(role => role !== 'guest'), 'independent'])('admits signed-in %s without manual role configuration', async token => {
    const response = await request(ALI_DRILL_REVIEW_API, token);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const session = await (await request('/api/access/session', token)).json();
    expect(session.pagePaths).toContain(ALI_DRILL_REVIEW_PAGE);
    expect(routes(actors[token].role,session.pagePaths,true).find(page=>page.path===ALI_DRILL_REVIEW_PAGE)?.domainKey).toBe('safety');
  });

  it.each([undefined, 'visitor', 'denied', 'firstLogin', 'impersonating'])('does not expose the read route or navigation to %s', async token => {
    const before = read.mock.calls.length;
    expect((await request(ALI_DRILL_REVIEW_API,token)).status).toBe(403);
    expect(read).toHaveBeenCalledTimes(before);
    const session = await (await request('/api/access/session', token)).json();
    expect(session.pagePaths).not.toContain(ALI_DRILL_REVIEW_PAGE);
    expect(routes(session.role, session.pagePaths, !!token).some(page=>page.path===ALI_DRILL_REVIEW_PAGE)).toBe(false);
  });

  it('does not turn access-disabled mode or the route namespace into a public endpoint', async () => {
    expect((await request(ALI_DRILL_REVIEW_API, 'site_member', 'POST')).status).toBeGreaterThanOrEqual(400);
    expect((await request(ALI_DRILL_REVIEW_API + '/arbitrary', 'site_member')).status).toBeGreaterThanOrEqual(400);
    enabled=false;
    try {
      expect((await request(ALI_DRILL_REVIEW_API, 'site_member')).status).toBe(403);
      expect((await (await request('/api/access/session')).json()).pagePaths).not.toContain(ALI_DRILL_REVIEW_PAGE);
    } finally { enabled=true; }
  });
});
