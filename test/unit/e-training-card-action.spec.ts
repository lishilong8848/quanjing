import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import http, { type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as Lark from '@larksuiteoapi/node-sdk';
import { FeishuCardActionRouter } from '../../server/modules/purchase-inventory/feishu-card-action.router';
import { createLifecycleReceiptWsIngress } from '../../server/modules/purchase-inventory/purchase-lifecycle-receipt-ws-ingress';
import { registerCardCopyObserver } from '../../server/common/feishu-card-copy/transport';
import { currentHotfixActivation } from '../../server/common/hotfix-runtime-activation';
import type { FeishuCardActionResponse } from '../../server/modules/overtime-workflow/overtime-workflow.card-action.consumer';

const appId = 'cli_training_fixture';
const appSecret = 'isolated-training-fixture';
const actor = 'ou_test_actor';
const message = 'om_training_fixture';
const action = (choice = 'grant') => ({
  app_id: appId, event_type: 'card.action.trigger', event_id: 'event_fixture',
  operator: { open_id: actor }, context: { open_message_id: message },
  action: { tag: 'button', value: { kind: 'e_training_download', rid: 'a'.repeat(32), admin: 'b'.repeat(22), choice, sig: 'c'.repeat(64) } },
});

describe('authenticated E training callbacks', () => {
  const env = process.env;
  const direct = http.request;
  const lateFailure = jest.fn();
  const access = { canUseFeishuBusinessIdentity: jest.fn(), feishuPrincipal: jest.fn() };
  const disabled = { isEnabled: () => false } as never;
  const router = new FeishuCardActionRouter(disabled, disabled, disabled, disabled, disabled, disabled, disabled,
    undefined, access as never, undefined, { enqueueLateFailure: lateFailure } as never);
  let deliver: (payload: unknown) => Promise<FeishuCardActionResponse>;
  let dispatcher: Lark.EventDispatcher;
  const received: Array<{ data: Record<string, string>; signed: boolean }> = [];
  let respond: (response: ServerResponse, data: Record<string, string>) => void;
  const gateway = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const time = String(req.headers['x-training-time']);
    const signed = req.url === '/e-training/internal/card-action' && req.method === 'POST' &&
      !req.headers.origin && !req.headers.authorization && !req.headers.cookie &&
      req.headers['content-type'] === 'application/json' && req.headers['content-length'] === String(body.length) &&
      Math.abs(Number(time) - Date.now() / 1000) < 60 &&
      createHmac('sha256', appSecret).update('etraining-card-v1\n' + time + '\n').update(body).digest('hex') === req.headers['x-training-signature'];
    const data = JSON.parse(body.toString());
    received.push({ data, signed });
    respond(res, data);
  });
  const ingress = createLifecycleReceiptWsIngress({
    readCredentials: () => ({appId, appSecret}),
    onCard: payload => router.handle(payload), onMessage: async () => {}, onFailure: () => {},
    sdkForTests: {
      createDispatcher(card) {
        deliver = card as typeof deliver;
        dispatcher = new Lark.EventDispatcher({loggerLevel:Lark.LoggerLevel.error}).register({'card.action.trigger':card} as never);
        return dispatcher;
      },
      createClient: ({onReady}) => ({
        start: async () => onReady(), close() {}, getConnectionStatus: () => ({state:'connected'}),
      }),
    },
  });
  beforeAll(async () => {
    gateway.listen(0, '127.0.0.1');
    await once(gateway, 'listening');
    const port = (gateway.address() as AddressInfo).port;
    jest.spyOn(http, 'request').mockImplementation(((opts: http.RequestOptions, cb: (r: http.IncomingMessage) => void) => {
      if (opts.hostname !== '127.0.0.1' || opts.port !== 18761 || opts.agent !== false) throw Error('Unexpected endpoint');
      return direct({ ...opts, port }, cb);
    }) as typeof http.request);
    jest.spyOn(currentHotfixActivation(), 'isAcceptingNewWork').mockReturnValue(true);
    await ingress.start();
  });
  beforeEach(() => {
    process.env = { ...env, NODE_ENV:'production', PUBLIC_BASE_URL:'https://www.sm.sjhl.online:3001',
      FEISHU_CARD_ACTION_CONSUMER_PROFILE:'production', FEISHU_APP_ID:appId, FEISHU_APP_SECRET:appSecret };
    access.canUseFeishuBusinessIdentity.mockReturnValue(true);
    access.feishuPrincipal.mockReturnValue({role:'admin'});
    received.length = 0;
    respond = (res, data) => res.writeHead(200, {'Content-Type':'application/json'})
      .end(JSON.stringify({status:data.choice === 'grant' ? 'granted' : 'denied'}));
  });
  afterEach(() => { process.env = env; });
  afterAll(async () => {
    ingress.close();
    jest.restoreAllMocks();
    gateway.closeAllConnections();
    await new Promise<void>(resolve => gateway.close(() => resolve()));
  });
  it.each(['grant', 'deny'])('routes %s through the real SDK dispatcher with the exact signed body', async choice => {
    const { app_id, event_type, event_id, ...event } = action(choice);
    expect(router.isAnyEnabled()).toBe(true);
    const reply = await dispatcher.invoke({schema:'2.0',header:{app_id,event_type,event_id},event}, {needCheck:false});
    expect(reply).toEqual({toast:{type:'info',content:choice === 'grant' ? '已授权下载' : '已取消本次下载申请'}});
    expect(received).toEqual([{signed:true, data:{rid:'a'.repeat(32), admin:'b'.repeat(22), choice,
      sig:'c'.repeat(64), operator:actor, message}}]);
  });
  it('rejects direct calls, expired delivery proofs and untrusted identities before dispatch', async () => {
    const raw = action();
    expect((await router.handle(raw)).toast.type).toBe('error');
    await deliver(raw);
    expect((await router.handle(raw)).toast.type).toBe('error');
    for (const change of [{app_id:'cli_wrong'}, {event_type:'not_a_card'}, {operator:{}}, {context:{}},
      {operator:{open_id:'invalid'}}, {context:{open_message_id:'invalid'}}, {event:{context:{open_message_id:'om_other'}}}]) {
      expect((await deliver({...raw,...change})).toast.type).toBe('error');
    }
    for (const fields of [{rid:'a'}, {admin:'wrong'}, {choice:'approve'}, {sig:'x'.repeat(64)},
      {operator:'ou_other'}, {message:'om_other'}]) {
      expect((await deliver({...raw,action:{...raw.action,value:{...raw.action.value,...fields}}})).toast.type).toBe('error');
    }
    expect(received).toHaveLength(1);
  });
  it('denies readonly copies, suspended or non-admin accounts, maintenance and non-production profiles', async () => {
    const off = registerCardCopyObserver({
      isCopyMessage:id=>id===message, reserveUpdate:async()=>null, updated:async()=>{}, delivered:async()=>{}, diagnostic:()=>{},
    });
    try { expect((await deliver(action())).toast.content).toContain('只读'); } finally { off(); }
    access.canUseFeishuBusinessIdentity.mockReturnValueOnce(false);
    expect((await deliver(action())).toast.type).toBe('error');
    for (const principal of [null,{role:'site_member'},{role:'admin',impersonation:{}}]) {
      access.feishuPrincipal.mockReturnValueOnce(principal);
      expect((await deliver(action())).toast.type).toBe('error');
    }
    jest.mocked(currentHotfixActivation().isAcceptingNewWork).mockReturnValueOnce(false);
    expect((await deliver(action())).toast.type).toBe('error');
    for (const profile of ['disabled','local-test']) {
      process.env.FEISHU_CARD_ACTION_CONSUMER_PROFILE=profile;
      expect((await deliver(action())).toast.type).toBe('error');
    }
    expect(received).toHaveLength(0);
  });
  it.each([[403,'身份'],[409,'已处理或失效'],[503,'暂不可用'],[500,'尚未确认'],[302,'尚未确认'],[200,'尚未确认']] as const)(
    'classifies HTTP %s without leaking gateway data or retrying', async (status, expected) => {
      respond = res => res.writeHead(status, {Location:'https://invalid.invalid/'}).end('not-a-valid-receipt');
      const result = await deliver(action());
      expect(result.toast.content).toContain(expected);
      expect(JSON.stringify(result)).not.toContain('not-a-valid-receipt');
      expect(received).toHaveLength(1);
    });
  it('shares identical in-flight deliveries, but lets the gateway atomically arbitrate two administrators', async () => {
    let decisions = 0;
    respond = (res, data) => {
      if (decisions++) return res.writeHead(409).end();
      setTimeout(() => res.end(JSON.stringify({status:data.choice === 'grant'?'granted':'denied'})), 30);
    };
    const second = action('deny');
    second.operator.open_id = 'ou_other';
    second.context.open_message_id = 'om_other';
    second.action.value.admin = 'f'.repeat(22);
    const [one, retry, other] = await Promise.all([deliver(action()), deliver({...action(),event_id:'retry'}), deliver(second)]);
    expect(one).toEqual(retry);
    expect([one,other].filter(r=>r.toast.content.includes('已处理或失效'))).toHaveLength(1);
    expect(received).toHaveLength(2);
  });
  it('acknowledges a slow decision without claiming success, replaying or sending another card', async () => {
    let finish!: () => void;
    respond = res => { finish = () => res.writeHead(503).end(); };
    const start = performance.now();
    const [first, duplicate] = await Promise.all([deliver(action()), deliver({...action(), event_id:'duplicate'})]);
    const elapsed = performance.now() - start;
    expect(first.toast.content).toContain('正在核对');
    expect(duplicate).toEqual(first);
    expect(elapsed).toBeLessThan(1100);
    const retry = deliver(action());
    finish();
    expect((await retry).toast.content).toContain('暂不可用');
    expect(received).toHaveLength(1);
    expect(lateFailure).not.toHaveBeenCalled();
  });
  it('does not treat a lost or contradictory receipt as approval', async () => {
    respond = res => res.end('{"status":"denied"}');
    expect((await deliver(action())).toast.content).toContain('尚未确认');
    respond = res => res.destroy();
    expect((await deliver(action())).toast.content).toContain('尚未确认');
    expect(received).toHaveLength(2);
  });
});
