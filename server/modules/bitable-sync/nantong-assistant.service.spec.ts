import { HttpService } from '@nestjs/axios';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request } from 'express';
import type { AccessPrincipal } from '../../../shared/access-control.interface';
import type { UnifiedAccessService } from '../../common/access/unified-access.service';
import { effectivePagePaths } from '../../../shared/page-access';
import { NantongAssistantService } from './nantong-assistant.service';
import * as businessReader from './nantong-assistant-business-reader';

const request = {
  messages: [{ role: 'user' as const, content: 'A楼有多少告警？' }],
  context: {
    scope: 'today' as const,
    start: '2026-09-22',
    end: '2026-09-28',
    total: 10,
    pending: 2,
    tagAnomalies: 1,
    buildings: [{ name: 'A楼', total: 4, anomalies: 1 }],
    review: { state: 'ready', reviewed: 10, total: 10 },
  },
};
const generic = { ...request, messages: [{ role: 'user' as const, content: '什么是交流电？' }] };
function signed(principal: AccessPrincipal = { role:'admin', accountId:'test-admin', purchaseBuilding:null }) {
  const identity = { principal, principalFingerprint:'test-session', expiresAt:Date.now()+60_000 };
  return {
    req: { headers:{cookie:'vnet_access_session=test-cookie'}, accessPrincipal:principal, accessPrincipalFingerprint:'test-session' } as unknown as Request,
    access: {
      cookieName:'vnet_access_session', isAccessControlEnabled:()=>true,
      getUnrestrictedPrincipalFingerprint:()=> 'unrestricted',
      readSessionIdentity:(token:string)=>token === 'test-cookie' ? identity : { principal:{role:'guest', purchaseBuilding:null} },
      pagePermissions:()=> ({paths:effectivePagePaths(principal.role), configured:false}),
    } as unknown as UnifiedAccessService,
  };
}

describe('NantongAssistantService', () => {
  const originalDirectory = process.cwd();
  let fixtureDirectory: string;
  const previousKey = process.env.TODAY_OPERATIONS_ALARM_AI_API_KEY;
  const previousUrl = process.env.TODAY_OPERATIONS_ALARM_AI_BASE_URL;
  const previousModel = process.env.TODAY_OPERATIONS_ALARM_AI_MODEL;
  const post = jest.fn();
  const service = new NantongAssistantService({ axiosRef: { post } } as unknown as HttpService);

  beforeAll(() => {
    fixtureDirectory = mkdtempSync(join(tmpdir(), 'nantong-assistant-suite-'));
    process.chdir(fixtureDirectory);
  });

  beforeEach(() => {
    process.env.TODAY_OPERATIONS_ALARM_AI_API_KEY = 'test-only-placeholder';
    process.env.TODAY_OPERATIONS_ALARM_AI_BASE_URL = 'https://example.test/v1/chat/completions';
    process.env.TODAY_OPERATIONS_ALARM_AI_MODEL = 'test-model';
    post.mockReset();
    post.mockResolvedValue({ data: { choices: [{ message: { content: 'A楼有 4 条告警。' } }] } });
  });

  afterAll(() => {
    process.chdir(originalDirectory);
    rmSync(fixtureDirectory, { recursive: true, force: true });
    if (previousKey === undefined) delete process.env.TODAY_OPERATIONS_ALARM_AI_API_KEY;
    else process.env.TODAY_OPERATIONS_ALARM_AI_API_KEY = previousKey;
    if (previousUrl === undefined) delete process.env.TODAY_OPERATIONS_ALARM_AI_BASE_URL;
    else process.env.TODAY_OPERATIONS_ALARM_AI_BASE_URL = previousUrl;
    if (previousModel === undefined) delete process.env.TODAY_OPERATIONS_ALARM_AI_MODEL;
    else process.env.TODAY_OPERATIONS_ALARM_AI_MODEL = previousModel;
  });

  it('uses server configuration for generic questions without trusting browser metrics', async () => {
    await expect(service.chat(request, 'guest-data', 'guest')).resolves.toEqual({ answer: '请登录后按当前账号权限查询业务数据。' });
    expect(post).not.toHaveBeenCalled();
    await expect(service.chat(generic, 'user-one', 'guest')).resolves.toEqual({ answer: 'A楼有 4 条告警。' });
    expect(post).toHaveBeenCalledWith(
      'https://example.test/v1/chat/completions',
      expect.objectContaining({
        model: 'test-model',
        messages: expect.arrayContaining([
          expect.objectContaining({ role: 'system', content: expect.stringContaining('通用知识') }),
          expect.objectContaining({ role: 'user', content: '什么是交流电？' }),
        ]),
      }),
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer test-only-placeholder' }) }),
    );
    expect(JSON.stringify(post.mock.calls[0][1])).not.toContain('"total":10');
  });

  it('uses a different policy after login without accepting a role from the request body', async () => {
    await expect(service.chat(request, 'admin-one', 'admin')).resolves.toEqual({answer:'请登录后按当前账号权限查询业务数据。'});
    expect(post).not.toHaveBeenCalled();
  });

  it('uses the assistant profile as a unit and never borrows a credential for a partial profile', async () => {
    const original = process.env;
    process.env = { ...original, NANTONG_ASSISTANT_AI_BASE_URL: 'https://assistant.example/v1',
      NANTONG_ASSISTANT_AI_MODEL: 'assistant-fixture', NANTONG_ASSISTANT_AI_API_KEY: 'assistant-test-only' };
    try {
      await service.chat(generic, 'assistant-profile', 'guest');
      expect(post).toHaveBeenCalledWith('https://assistant.example/v1/chat/completions',
        expect.objectContaining({ model: 'assistant-fixture' }),
        expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer assistant-test-only' }), maxRedirects: 0 }));
      post.mockClear();
      delete process.env.NANTONG_ASSISTANT_AI_API_KEY;
      await expect(service.chat(generic, 'partial-profile', 'guest')).rejects.toThrow('AI 尚未启用');
      expect(post).not.toHaveBeenCalled();
    } finally {
      process.env = original;
    }
  });

  it('rejects invalid client data before calling the provider', async () => {
    await expect(service.chat({ messages: [{ role: 'assistant', content: 'hello' }] }, 'user-two', 'guest')).rejects.toThrow('请先输入问题');
    await expect(service.chat({ ...request, context: { ...request.context, total: -1 } }, 'user-two', 'guest')).rejects.toThrow('页面数据无效');
    await expect(service.chat({ ...request, context: { ...request.context, scope: 'private' as 'today' } }, 'user-two', 'guest')).rejects.toThrow('页面数据无效');
    await expect(service.chat({ ...generic, periodHint:{scope:'monthly',start:'2026-11-31',end:'2026-12-01'} },
      'user-two', 'guest')).rejects.toThrow('页面时间范围无效');
    expect(post).not.toHaveBeenCalled();
  });

  it('loads the deployed private profile and fails closed when the profile is malformed', async () => {
    const root = process.cwd();
    const isolated = mkdtempSync(join(tmpdir(), 'nantong-assistant-'));
    try {
      process.chdir(isolated);
      mkdirSync('.runtime');
      const profile = '.runtime/nantong-assistant-model.json';
      writeFileSync(profile, JSON.stringify({ apiKey: 'fixture-only', model: 'private-fixture',
        baseUrl: 'https://private.example/v1/chat/completions' }));
      await service.chat(generic, 'private-profile', 'guest');
      expect(post).toHaveBeenCalledWith('https://private.example/v1/chat/completions',
        expect.objectContaining({ model: 'private-fixture' }), expect.any(Object));
      post.mockClear();
      writeFileSync(profile, '{');
      await expect(service.chat(generic, 'invalid-profile', 'guest')).rejects.toThrow('AI 尚未启用');
      expect(post).not.toHaveBeenCalled();
    } finally {
      process.chdir(root);
      rmSync(isolated, { recursive: true, force: true });
    }
  });

  it('returns an actionable error when the provider fails', async () => {
    post.mockRejectedValueOnce(new Error('provider failure'));
    await expect(service.chat(generic, 'user-three', 'guest')).rejects.toThrow('小帮手暂时无法回答，请重试');
  });

  it('renders business sources locally and never forwards a prior business reply to the chat provider', async () => {
    const read = jest.spyOn(businessReader, 'readAssistantBusinessSource').mockResolvedValue({
      text: '隔离台账内容，余量 9 箱', source: { id: 'inventory-ledger', title: '库存台账', pagePath: '/inventory-management', status: 'ok', readAt: '2026-12-02T12:00:00Z' },
    });
    try {
      const {req,access} = signed({role:'inventory_admin', accountId:'inventory-H', purchaseBuilding:'H楼'});
      const first = await service.chat({ messages: [{ role: 'user', content: 'H楼 C4019 库存台账' }] }, 'business-one', 'inventory_admin', req, access);
      expect(first.answer).toContain('余量 9 箱');
      expect(read).toHaveBeenCalledTimes(1);
      expect(post).not.toHaveBeenCalled();
      await service.chat({ messages: [
        { role: 'user', content: 'H楼 C4019 库存' }, { role: 'assistant', content: first.answer }, { role: 'user', content: '什么是交流电？' },
      ] }, 'business-one', 'inventory_admin', req, access);
      expect(post).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(post.mock.calls[0][1])).not.toContain('隔离台账内容');
      expect(JSON.stringify(post.mock.calls[0][1])).not.toContain('C4019');
    } finally { read.mockRestore(); }
  });

  it('requires the same current signed-in identity before enabling business reads for a role-less session', async () => {
    const principal: AccessPrincipal = {
      role:'guest', accountId:'local-custom-assistant', purchaseBuilding:null, authorizationVersion:1,
      effectiveAuthorization:{
        mode:'independent',
        baseline:{nativeRole:null, pages:[], rules:[{
          id:'inventory-a', module:'inventory', effect:'allow', actions:['read'], buildings:['A楼'], specialties:null,
        }]},
        overrides:{allowPages:[], denyPages:[], rules:[]},
      },
    };
    const session = { principal, principalFingerprint:'custom-session', expiresAt:Date.now()+60_000 };
    const access = {
      cookieName:'vnet_access_session', isAccessControlEnabled:()=>true,
      getUnrestrictedPrincipalFingerprint:()=> 'unrestricted',
      pagePermissions:()=>({paths:[],configured:false}),
      readSessionIdentity:(token:string)=>token === 'verified-cookie'
        ? session : { principal:{role:'guest', purchaseBuilding:null}, principalFingerprint:null, expiresAt:null },
    } as unknown as UnifiedAccessService;
    const original = {
      headers:{cookie:'vnet_access_session=verified-cookie'}, accessPrincipal:principal,
      accessPrincipalFingerprint:'custom-session',
    };
    const ask = (target: object) => service.chat({
      ...{role:'admin'}, messages:[{role:'user', content:'A楼 C4019 库存'}],
    }, 'business-custom', 'guest', target as Request, access);
    const read = jest.spyOn(businessReader, 'readAssistantBusinessSource').mockResolvedValue({
      text:'夹具余量 9 箱', source:{id:'inventory-ledger',title:'库存台账',pagePath:'/inventory-management',status:'ok',readAt:'2026-12-02T12:00:00Z'},
    });
    try {
      for (const invalid of [
        {...original, headers:{}},
        {...original, headers:{cookie:'vnet_access_session=wrong'}},
        {...original, accessPrincipalFingerprint:'unrestricted'},
        {...original, accessPrincipal:{...principal, authorizationVersion:2}},
      ]) {
        await expect(ask(invalid)).resolves.toEqual({answer:'请登录后按当前账号权限查询业务数据。'});
      }
      expect(read).not.toHaveBeenCalled();
      await expect(ask(original)).resolves.toMatchObject({answer:expect.stringContaining('夹具余量 9 箱')});
      expect(read).toHaveBeenCalledWith(expect.objectContaining({id:'inventory-ledger'}), expect.any(Object), original, access);
      expect(post).not.toHaveBeenCalled();
    } finally { read.mockRestore(); }
  });

  it('limits the directory and routing to the account and never asks the provider to resolve business queries', async () => {
    const read = jest.spyOn(businessReader, 'readAssistantBusinessSource').mockResolvedValue({
      text: '本次未能核实', source: { id: 'inventory-ledger', title: '台账', pagePath: '/inventory-management', status: 'partial', readAt: '2026-12-02T12:00:00Z' },
    });
    try {
      const {req,access} = signed({role:'inventory_admin', accountId:'inventory-H', purchaseBuilding:'H楼'});
      const ask = (content:string,previousSourceIds?:string[]) => service.chat({messages:[{role:'user',content}],previousSourceIds},'inventory-directory','admin',req,access);
      const directory = await ask('小帮手可以查什么');
      expect(directory.answer).toContain('库存');
      expect(directory.answer).not.toContain('人员画像');
      expect(directory.answer).not.toContain('采购管理');
      const restricted = await ask('采购单 CG261120-601',['purchase-orders']);
      expect(restricted.answer).toContain('当前账号没有');
      expect(restricted.sources).toBeUndefined();
      const unknown = await ask('帮我查蓝色瓶子');
      expect(unknown.answer).toContain('写明');
      expect(read).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    } finally { read.mockRestore(); }
  });

  it('does not turn a restricted inventory overview into a different, accessible ledger query', async () => {
    const { req, access } = signed();
    const grants = jest.spyOn(businessReader, 'assistantSourceAuthorizer')
      .mockReturnValue(source => source.id === 'inventory-ledger');
    const read = jest.spyOn(businessReader, 'readAssistantBusinessSource')
      .mockRejectedValue(new Error('unexpected read'));
    try {
      const answer = await service.chat({ messages: [{role: 'user', content: '查库存总览'}] },
        'restricted-overview', 'admin', req, access);
      expect(answer.answer).toContain('当前账号没有');
      expect(answer.sources).toBeUndefined();
      expect(read).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    } finally {
      grants.mockRestore();
      read.mockRestore();
    }
  });

  it('keeps the selected historical alarm period when the logged-in user asks about the monthly panel', async () => {
    const read = jest.spyOn(businessReader, 'readAssistantBusinessSource').mockResolvedValue({
      text:'无匹配记录', source:{ id:'monthly-alarm-details', title:'告警明细', pagePath:'/monthly-operations', status:'ok', readAt:'2026-12-02T12:00:00Z' },
    });
    try {
      const { req, access } = signed();
      await service.chat({ messages:request.messages,
        periodHint:{scope:'monthly',start:request.context.start,end:request.context.end}, pagePath:'/monthly-operations' },
        'business-monthly', 'admin', req, access);
      expect(read.mock.calls[0][0].id).toBe('monthly-alarm-details');
      expect(read.mock.calls[0][1]).toMatchObject({ start:request.context.start, end:request.context.end, building:'A楼' });
      expect(post).not.toHaveBeenCalled();
    } finally { read.mockRestore(); }
  });

  it('resolves local comparisons and purchase traces through guarded business reads without a provider', async () => {
    const {req,access} = signed();
    const ask = (content:string) => service.chat({ messages:[{role:'user',content}] }, 'analysis-route', 'admin', req, access);
    const read = jest.spyOn(businessReader,'readAuthorizedAssistantData').mockImplementation(async (id, q) => {
      const authorized = {actual:new Map([['month',q.month || '2026-12']]),detail:false};
      if (id === 'cross-inspection') return {...authorized,data:{issues:[
        {id:'recOne',building:'A楼',month:'2026年11月',status:'closed'},
        {id:'recTwo',building:'A楼',month:'2026年12月',status:'verification'},
      ]}};
      if (id === 'purchase-orders') return {...authorized,data:{requests:[{
        requestCode:'CG261120-601',building:'A楼',title:'测试物料',statusLabel:'待下单',quantity:2,unit:'个',
      }]}};
      return null;
    });
    try {
      const comparison = await ask('2026年12月A楼互查销项率环比');
      expect(comparison.answer).toContain('-100个百分点');
      expect(read.mock.calls.map(([id])=>id)).toEqual(['cross-inspection']);
      const trace = await ask('追踪采购单 CG261120-601 的下单、签收和入库');
      expect(trace.answer).toContain('采购追踪');
      expect(trace.answer).toContain('测试物料');
      expect(trace.answer).not.toMatch(/recOne|recTwo/);
      expect(post).not.toHaveBeenCalled();
    } finally { read.mockRestore(); }
  });

  it('does not fall back to a daily alarm or a provider when monthly access is missing', async () => {
    const {req,access} = signed();
    const grants = jest.spyOn(businessReader,'assistantSourceAuthorizer').mockReturnValue(s => s.id === 'daily-alarms');
    const read = jest.spyOn(businessReader,'readAssistantBusinessSource').mockRejectedValue(new Error('unexpected'));
    try {
      const result = await service.chat({messages:request.messages, pagePath:'/monthly-operations',
        periodHint:{scope:'monthly',start:request.context.start,end:request.context.end}},'no-month','admin',req,access);
      expect(result.answer).toContain('当前账号没有');
      expect(read).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    } finally { grants.mockRestore(); read.mockRestore(); }
  });

  it('discards an aggregate if permissions change while the source is loading', async () => {
    const {req,access} = signed();
    const read = jest.spyOn(businessReader,'readAuthorizedAssistantData').mockImplementation(async () => {
      req.headers.cookie = '';
      return { actual:new Map([['month','2026-12']]),detail:false,
        data:{issues:[{id:'recHidden',building:'A楼',month:'2026年12月',status:'closed'}]} };
    });
    try {
      const response = await service.chat({messages:[{role:'user',content:'2026年12月互查销项率环比'}]},
        'revoked-analysis','admin',req,access);
      expect(read).toHaveBeenCalled();
      expect(response.answer).toContain('当前账号没有');
      expect(response.sources).toBeUndefined();
      expect(post).not.toHaveBeenCalled();
    } finally { read.mockRestore(); }
  });

  it('distinguishes provider timeout from other failures', async () => {
    post.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }));
    await expect(service.chat(generic, 'user-timeout', 'guest')).rejects.toThrow('模型响应超时，请重试');
  });

  it('limits repeated questions by the same principal', async () => {
    for (let index = 0; index < 8; index += 1) await service.chat(generic, 'user-four', 'guest');
    await expect(service.chat(generic, 'user-four', 'guest')).rejects.toThrow('提问过于频繁');
    expect(post).toHaveBeenCalledTimes(8);
  });
});
