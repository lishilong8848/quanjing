import { HttpService } from '@nestjs/axios';
import { ForbiddenException, RequestMethod } from '@nestjs/common';
import { HEADERS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import { ALI_DRILL_REVIEW_API, ALI_DRILL_REVIEW_PAGE } from '../../../shared/ali-drill-review.interface';
import * as bitable from '../../common/feishu/bitable-direct-read';
import { AliDrillReviewController } from './ali-drill-review.module';
import { AliDrillReviewService } from './ali-drill-review.service';

const admin: AccessPrincipal = { role: 'admin', purchaseBuilding: null, accountId: 'fixture-admin' };
const guest: AccessPrincipal = { role: 'guest', purchaseBuilding: null };
const siteMember: AccessPrincipal = { role: 'site_member', purchaseBuilding: 'B楼', accountId: 'fixture-member' };
const engineer: AccessPrincipal = { role: 'professional_engineer', purchaseBuilding: null, buildings: ['B楼'], specialties: ['暖通'] };
const independent: AccessPrincipal = {
  ...guest, accountId: 'fixture-managed-member', authorizationVersion: 1,
  effectiveAuthorization: { mode: 'independent', baseline: { nativeRole: null, pages: [], rules: [] },
    overrides: { allowPages: [], denyPages: [], rules: [] } },
};
const source = 'https://fixture.feishu.cn/wiki/testDrillSource?table=tblFixture&view=vewFixture';
const key = 'ALI_DRILL_REVIEW_SOURCE_URL';
const saved = process.env[key];

function record(record_id: string, building: string | string[], specialty: string | string[]) {
  return { record_id, fields: {
    '演练机楼': building, '专业': specialty, '风险等级': '高',
    '风险&问题内容描述（阿里侧）': `${record_id} 模拟问题`, '人员提取': '试验员甲',
    '总结回溯': { link: 'https://fixture.feishu.cn/docx/reviewFixture' }, 'EOP附件': { link_record_ids: ['recEop'] },
  } };
}

beforeEach(() => { process.env[key] = source; });
afterEach(() => {
  if (saved === undefined) delete process.env[key]; else process.env[key] = saved;
  jest.restoreAllMocks();
});

it('defines one GET, with a private no-store response', () => {
  expect(Reflect.getMetadata(PATH_METADATA, AliDrillReviewController)).toBe(ALI_DRILL_REVIEW_API.slice(1));
  expect(Reflect.getMetadata(METHOD_METADATA, AliDrillReviewController.prototype.read)).toBe(RequestMethod.GET);
  expect(Reflect.getMetadata(HEADERS_METADATA, AliDrillReviewController.prototype.read)).toContainEqual({ name: 'Cache-Control', value: 'private, no-store' });
});

it('blocks unauthenticated and denied accounts before Feishu, and minimizes a shared snapshot per viewer', async () => {
  const resolve = jest.spyOn(bitable, 'resolveBitableAppToken').mockResolvedValue('test-app-token');
  const fetch = jest.spyOn(bitable, 'fetchBitableRecords').mockResolvedValue([
    record('recOne', 'B栋', '暖通'), record('recTwo', 'B楼', '电气'), record('recThree', 'D楼', '暖通'),
    record('recUnassigned', '', '暖通'), record('recMulti', ['B楼', 'D楼'], '暖通'),
    record('recMixed', 'B楼', ['暖通', '未知专业']),
  ]);
  const service = new AliDrillReviewService(new HttpService());
  const denied = structuredClone(independent);
  denied.effectiveAuthorization!.overrides.denyPages = [ALI_DRILL_REVIEW_PAGE];
  for (const principal of [undefined, guest, denied, { ...admin, requiresPasswordChange: true }]) {
    await expect(service.read(principal, false)).rejects.toMatchObject({ status: 403 });
  }
  await expect(service.read(siteMember, true)).rejects.toMatchObject({ status: 403 });
  expect(resolve).not.toHaveBeenCalled();

  const [all, building, professional, ordinary] = await Promise.all([
    service.read(admin, false), service.read(siteMember, false), service.read(engineer, false), service.read(independent, false),
  ]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({ viewId: 'vewFixture', allowStale: false });
  const ids = (result: typeof all) => result.issues.map(issue => issue.recordId).sort();
  expect(all.issues).toHaveLength(6);
  expect(all.canRefresh).toBe(true);
  expect(ids(building)).toEqual(['recMixed', 'recOne', 'recTwo']);
  expect(building.canRefresh).toBe(false);
  expect(ids(professional)).toEqual(['recOne']);
  expect(ordinary.issues).toHaveLength(6);
  expect(all.issues[0]).toMatchObject({ sourceUrl: expect.stringMatching(/^https:\/\/fixture\.feishu\.cn\//), hasEopLink: true });
  for (const issue of [...building.issues, ...professional.issues, ...ordinary.issues]) {
    expect(issue).toMatchObject({ sourceUrl: '', reviewUrl: '', hasEopLink: false });
  }
  const riskScoped = structuredClone(independent);
  riskScoped.effectiveAuthorization!.overrides.rules = [{ id: 'fixture-allow', module: 'risk', actions: ['read'], effect: 'allow', buildings: ['B楼'], specialties: ['暖通'] }];
  expect(ids(await service.read(riskScoped, false))).toEqual(['recOne']);
  riskScoped.effectiveAuthorization!.overrides.rules[0].effect = 'deny';
  expect(ids(await service.read(riskScoped, false))).toEqual(['recThree', 'recTwo']);
});

it('throttles force refresh, preserves same-source stale readback and never leaks it to a new source', async () => {
  const time = Date.UTC(2026, 11, 3, 4);
  const now = jest.spyOn(Date, 'now').mockReturnValue(time);
  jest.spyOn(bitable, 'resolveBitableAppToken').mockResolvedValue('test-app-token');
  const fetch = jest.spyOn(bitable, 'fetchBitableRecords').mockResolvedValueOnce([record('recOne', 'B楼', '暖通')])
    .mockRejectedValue(Object.assign(new Error('upstream unavailable'), { status: 503 }));
  const service = new AliDrillReviewService(new HttpService());
  const first = await service.read(admin, false);
  await expect(service.read(admin, true)).resolves.toEqual(first);
  expect(fetch).toHaveBeenCalledTimes(1);
  now.mockReturnValue(time + 30_001);
  await expect(service.read(admin, true)).resolves.toEqual({ ...first, stale: true });
  await expect(service.read(admin, true)).resolves.toEqual({ ...first, stale: true });
  expect(fetch).toHaveBeenCalledTimes(2);
  process.env[key] = source.replace('tblFixture', 'tblOther');
  await expect(service.read(admin, false)).rejects.toMatchObject({ status: 503 });
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('discards a prior successful snapshot when Feishu refuses access', async () => {
  const time = Date.UTC(2026, 11, 3, 4);
  const now = jest.spyOn(Date, 'now').mockReturnValue(time);
  jest.spyOn(bitable, 'resolveBitableAppToken').mockResolvedValue('test-app-token');
  const fetch = jest.spyOn(bitable, 'fetchBitableRecords').mockResolvedValueOnce([record('recOne', 'B楼', '暖通')])
    .mockRejectedValue(new ForbiddenException('fixture source permission revoked'));
  const service = new AliDrillReviewService(new HttpService());
  expect((await service.read(admin, false)).issues).toHaveLength(1);
  now.mockReturnValue(time + 30_001);
  await expect(service.read(admin, true)).rejects.toMatchObject({ status: 503 });
  await expect(service.read(siteMember, false)).rejects.toMatchObject({ status: 503 });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('rejects untrusted and absent sources without making a Feishu request', async () => {
  const resolve = jest.spyOn(bitable, 'resolveBitableAppToken').mockResolvedValue('test-app-token');
  const service = new AliDrillReviewService(new HttpService());
  for (const value of ['', 'https://elsewhere.invalid/wiki/records?table=tblF']) {
    process.env[key] = value;
    await expect(service.read(admin, false)).rejects.toMatchObject({ status: 503 });
  }
  expect(resolve).not.toHaveBeenCalled();
});
