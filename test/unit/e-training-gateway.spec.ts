import express from 'express';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { createTrainingGateway } from '../../server/modules/immersive-sandbox/training-gateway';
import type { TrainingSessionResolver } from '../../server/modules/immersive-sandbox/training-session';

const local = '127.0.0.1';
const host = 'panorama.example.invalid:3001';
const origin = 'https://' + host;
const mount = '/e-training';
const choice = '/choose/' + 'a'.repeat(32) + '/' + 'b'.repeat(22) + '/grant/' + 'c'.repeat(64);
const update = '/release/data/' + 'd'.repeat(64);
const originalRequest = http.request;
const port = (server: Server) => (server.address() as AddressInfo).port;
const body = '{"test":"隔离申请"}';
const writeHeaders = { origin, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)),
  'x-csrf-token': 'fixture', 'x-suda-csrf-token': 'platform' };

describe('E training gateway (isolated loopback)', () => {
  const env = process.env;
  const upstream = http.createServer();
  const app = express();
  const frontend = http.createServer(app);
  const received: IncomingMessage[] = [];
  const resolve = jest.fn<ReturnType<TrainingSessionResolver>, Parameters<TrainingSessionResolver>>();
  const forged = { 'x-training-identity': 'browser', 'x-training-time': 'browser', 'x-training-signature': 'browser' };
  let respond: (req: IncomingMessage, res: ServerResponse) => void;
  const dispatch = (path: string, method = 'GET', headers: Record<string, string> = {}) => {
    const client = originalRequest({ hostname: local, port: port(frontend), path, method, headers: { host, ...headers }, agent: false });
    const reply = once(client, 'response') as Promise<[IncomingMessage]>;
    client.end(method === 'POST' ? body : undefined);
    return reply.then(([response]) => response);
  };
  async function call(route: string, method = 'GET', headers: Record<string, string> = {}) {
    const response = await dispatch(mount + route, method, headers);
    const data: Buffer[] = [];
    for await (const chunk of response) data.push(chunk);
    return { status: response.statusCode, headers: response.headers, bytes: Buffer.concat(data) };
  }

  beforeAll(async () => {
    upstream.on('request', (req, res) => { received.push(req); respond(req, res); });
    app.use(createTrainingGateway(resolve));
    app.use((_req, res) => res.status(401).end());
    for (const server of [upstream, frontend]) {
      server.listen(0, local);
      await once(server, 'listening');
    }
    // Never talk to an actual gateway. Keep the configured endpoint assertion even in isolation.
    jest.spyOn(http, 'request').mockImplementation(((options: http.RequestOptions, cb: (res: IncomingMessage) => void) => {
      expect(options).toMatchObject({ hostname: local, port: 18761 });
      return originalRequest({ ...options, port: port(upstream) }, cb);
    }) as typeof http.request);
  });
  beforeEach(() => {
    process.env = { ...env, NODE_ENV: 'production', PUBLIC_BASE_URL: origin, CLIENT_BASE_PATH: '' };
    received.length = 0;
    resolve.mockReset().mockResolvedValue({ identity: 'server', time: '1234567890', signature: 'signed' });
    respond = (_req, res) => res.end('ok');
  });
  afterAll(async () => {
    process.env = env;
    jest.restoreAllMocks();
    await Promise.all([frontend, upstream].map((server) => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    })));
  });

  it.each(['/access', '/client/login', '/login?to=client', '/oauth/feishu?state=stub&code=a%2Bb',
    '/api/me', choice, choice.replace('/grant/', '/deny/'), '/download/ETraining.exe'])('preserves %s and isolates sessions', async (route) => {
    respond = (_req, res) => {
      res.setHeader('Set-Cookie', ['other=bad; Path=/', 'training_gateway=.fake-1.sig; Domain=invalid; Path=/; Max-Age=60']);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Security-Policy', "default-src 'self'");
      res.end();
    };
    const result = await call(route, 'GET', { cookie: 'platform=other; training_gateway=abc.X-_1; admin=ignored',
      authorization: 'Bearer fixture', 'x-forwarded-host': 'ignored', referer: 'https://invalid.invalid/' });
    expect(result.status).toBe(200);
    expect(received[0].url).toBe(mount + route);
    expect(received[0].headers).toMatchObject({ host, cookie: 'training_gateway=abc.X-_1' });
    for (const key of ['referer', 'authorization', 'x-forwarded-host']) expect(received[0].headers[key]).toBeUndefined();
    expect(result.headers['set-cookie']).toEqual(['training_gateway=.fake-1.sig; Max-Age=60; Path=/e-training/; HttpOnly; SameSite=Lax; Secure']);
    expect(result.headers['access-control-allow-origin']).toBeUndefined();
    expect(result.headers['content-security-policy']).toBe("default-src 'self'");
  });

  it.each(['/api/request', '/api/ticket', '/api/decision', '/api/logout'])('streams only JSON to %s and preserves training CSRF', async route => {
    respond = (req, res) => {
      res.setHeader('Set-Cookie', 'training_gateway=; Max-Age=0; Path=/');
      req.pipe(res);
    };
    const result = await call(route, 'POST', writeHeaders);
    expect(result.bytes.toString()).toBe(body);
    expect(received[0].headers).toMatchObject({ host, origin, 'x-csrf-token': 'fixture' });
    expect(received[0].headers['x-suda-csrf-token']).toBeUndefined();
    expect(result.headers['set-cookie']?.[0]).toContain('Max-Age=0; Path=/e-training/');
  });

  it('keeps unlisted paths out of the proxy, including normalized and encoded lookalikes', async () => {
    for (const path of ['', '/', '/api/users', '/api/me/extra', '/access/', '/%61ccess', '/release/data/../latest.json',
      '/release/data/' + 'A'.repeat(64), '/release/data/short', choice + '/x', '/download/other.exe', '//example.invalid']) {
      expect((await call(path)).status).toBe(404);
    }
    for (const [route, method] of [['/access', 'HEAD'], ['/access', 'POST'], ['/login', 'OPTIONS'], ['/api/ticket', 'GET'],
      [choice, 'POST'], ['/download/ETraining.exe', 'PUT']]) {
      expect((await call(route, method, writeHeaders)).status).toBe(405);
    }
    for (const path of ['/api/other', '/e-training-other/access', '/api/e-training/access']) {
      const response = await dispatch(path);
      expect(response.statusCode).toBe(401);
      response.resume();
    }
    expect(received).toHaveLength(0);
  });
  it('rejects origin substitution, duplicate cookies, unsafe bodies, and a missing public domain', async () => {
    expect((await call('/api/me', 'GET', {host: 'elsewhere.invalid'})).status).toBe(403);
    expect((await call('/api/me', 'GET', {cookie: 'training_gateway=a; training_gateway=b'})).status).toBe(400);
    expect((await call('/api/request', 'POST', {...writeHeaders, origin:'https://elsewhere.invalid'})).status).toBe(403);
    expect((await call('/api/decision', 'POST', {...writeHeaders, 'content-type':'text/plain'})).status).toBe(415);
    expect((await call('/api/request', 'POST', {...writeHeaders, 'content-length':'16385'})).status).toBe(413);
    delete process.env.PUBLIC_BASE_URL;
    expect((await call('/access')).status).toBe(403);
    expect(received).toHaveLength(0);
  });
  it('keeps public and callback redirects within their intended destination', async () => {
    const feishu = 'https://accounts.feishu.cn/open-apis/authen/v1/authorize?state=test';
    for (const [route, location, status] of [['/login', feishu, 302], [choice, feishu, 302],
      ['/oauth/feishu', mount + choice, 302], ['/oauth/feishu', mount + '/client/login', 302],
      ['/login', '//elsewhere.invalid', 502], ['/access', '/api/access', 502], ['/release/latest.json', feishu, 502]] as const) {
      respond = (_req, res) => res.writeHead(302, { location }).end();
      const result = await call(route);
      expect(result.status).toBe(status);
      expect(result.headers.location).toBe(status === 302 ? location : undefined);
    }
  });
  it.each(['', '/ops/site'])('splits only the training OAuth state on the shared callback under %s', async prefix => {
    process.env.CLIENT_BASE_PATH = prefix;
    const callback = prefix + '/api/access/feishu/callback';
    const state = 'etraining_v1.' + 'a'.repeat(41) + '_-';
    for (const pair of ['code=a%2Bb%2Fc%3D', 'error=access_denied']) {
      const res = await dispatch(callback + '?' + pair + '&state=' + state + '&next=https://other.invalid&extra=no');
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe(prefix + '/e-training/oauth/feishu?state=' + state + '&' + pair);
      expect(res.headers['cache-control']).toContain('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['set-cookie']).toBeUndefined();
      res.resume();
    }
    for (const query of ['code=x&state=normal', 'code=x', 'state=' + 'b'.repeat(43) + '&code=y']) {
      const res = await dispatch(callback + '?' + query);
      expect(res.statusCode).toBe(401);
      expect(res.headers.location).toBeUndefined();
      res.resume();
    }
    for (const suffix of ['', 'x&code=y', '&code=', '&error=&code=t', '&code=t&code=s', '&code=a%0D%0Ab',
      '&code=t&state=' + state, '&code=t&state=normal', '&code=t&error=denied', '&error=x&error=y']) {
      const res = await dispatch(callback + '?state=' + state + suffix);
      expect(res.statusCode).toBe(400);
      expect(res.headers.location).toBeUndefined();
      res.resume();
    }
    const wrong = await dispatch(callback + '?state=' + state + '&code=test', 'GET', {host:'wrong.invalid'});
    expect(wrong.statusCode).toBe(403);
    wrong.resume();
    const post = await dispatch(callback + '?state=' + state + '&code=test', 'POST', writeHeaders);
    expect(post.statusCode).toBe(401);
    post.resume();
    expect(received).toHaveLength(0);
  });
  it('streams a direct attachment on /access, binds the actual mount, strips raw cookies and forged headers', async () => {
    process.env.CLIENT_BASE_PATH = '/ops';
    respond = (_req, res) => res.writeHead(206, { 'Content-Range': 'bytes 1-3/4', ETag: '"file"',
      'Content-Disposition': 'attachment; filename="ETraining.exe"', 'Content-Length': 3, ...forged }).end('abc');
    const cookie = '__Host-vnet_access_session=fixture; training_gateway=own; other=ignored';
    const reply = await dispatch('/ops/e-training/access?ignore=1', 'GET', { cookie, ...forged, range: 'bytes=1-', 'if-range': '"file"' });
    expect(resolve).toHaveBeenCalledWith(cookie, 'GET', '/ops/e-training/access');
    expect(received[0].headers).toMatchObject({ cookie: 'training_gateway=own', 'x-training-identity': 'server',
      'x-training-signature': 'signed', 'x-training-time': '1234567890', range: 'bytes=1-', 'if-range': '"file"' });
    expect(reply.statusCode).toBe(206);
    expect(reply.headers).toMatchObject({ 'content-disposition': 'attachment; filename="ETraining.exe"',
      'content-range': 'bytes 1-3/4', 'content-length': '3', etag: '"file"' });
    expect(reply.headers['x-training-identity']).toBeUndefined();
    const chunks = [];
    for await (const chunk of reply) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString()).toBe('abc');
  });
  it.each(['/api/request', '/api/ticket', '/api/decision', '/api/logout'])('signs %s and preserves CSRF', async route => {
    const cookie = 'vnet_access_session=fixture';
    expect((await call(route, 'POST', { ...writeHeaders, cookie, ...forged })).status).toBe(200);
    expect(resolve).toHaveBeenCalledWith(cookie, 'POST', mount + route);
    expect(received[0].headers).toMatchObject({ 'x-training-identity': 'server', 'x-csrf-token': 'fixture' });
    expect(received[0].headers.cookie).toBeUndefined();
  });
  it('keeps independent login and client updates isolated from portal and forged credentials', async () => {
    await call('/access', 'GET', { ...forged, cookie: 'training_gateway=own' });
    await call(update, 'GET', { ...forged, cookie: 'vnet_access_session=fixture; training_gateway=own', authorization: 'Bearer fixture' });
    expect(resolve).not.toHaveBeenCalled();
    for (const req of received) for (const key of Object.keys(forged)) expect(req.headers[key]).toBeUndefined();
    expect(received[0].headers.cookie).toBe('training_gateway=own');
    expect(received[1].headers.cookie).toBeUndefined();
    expect(received[1].headers.authorization).toBe('Bearer fixture');
  });
  it('cannot silently reuse a previous independent login after a rejected or unavailable portal session', async () => {
    const headers = { ...forged, cookie: 'training_gateway=previous; vnet_access_session=expired' };
    resolve.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('private'));
    expect((await call('/access', 'GET', headers)).status).toBe(403);
    const failed = await call('/api/me', 'GET', headers);
    expect(failed.status).toBe(503);
    expect(failed.bytes.length).toBe(0);
    expect(received).toHaveLength(0);
  });
  it('never publishes the internal card endpoint', async () => {
    for (const method of ['GET','HEAD','POST']) {
      const result = await call('/internal/card-action', method, method === 'POST' ? writeHeaders : {});
      expect(result.status).toBe(404);
    }
    expect(received).toHaveLength(0);
  });
  it('uses the configured client mount exactly once', async () => {
    process.env.CLIENT_BASE_PATH = '/ops/site/';
    const response = await dispatch('/ops/site/e-training/client/login');
    expect(response.statusCode).toBe(200);
    response.resume();
    expect(received[0].url).toBe('/ops/site/e-training/client/login');
    expect((await call('/client/login')).status).toBe(401);
  });
  it.each(['/release/latest.json', update, '/download/ETraining.exe'])('preserves HEAD, range and byte identity for %s', async route => {
    const bytes = Buffer.alloc(3 * 1024 * 1024 + 211, 0xac);
    const offset = 123456;
    bytes[offset] = 0;
    respond = (req, res) => {
      const start = req.headers.range ? offset : 0;
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Length', bytes.length - start);
      res.setHeader('ETag', '"fake"');
      if (start) {
        res.statusCode = 206;
        res.setHeader('Content-Range', 'bytes ' + offset + '-' + (bytes.length - 1) + '/' + bytes.length);
      }
      res.end(bytes.subarray(start));
    };
    const auth = {authorization:'Bearer fixture', cookie:'training_gateway=fixture'};
    const head = await call(route, 'HEAD', auth);
    expect(head.bytes.length).toBe(0);
    expect(head.headers['content-length']).toBe(String(bytes.length));
    const full = await call(route, 'GET', auth);
    const range = await call(route, 'GET', {...auth, range:'bytes=' + offset + '-', 'if-range':'"fake"'});
    expect(range.status).toBe(206);
    expect(range.headers['content-range']).toBe('bytes ' + offset + '-' + (bytes.length - 1) + '/' + bytes.length);
    expect(received[2].headers['if-range']).toBe('"fake"');
    expect(full.bytes.equals(bytes)).toBe(true);
    expect(Buffer.concat([full.bytes.subarray(0, offset), range.bytes]).equals(bytes)).toBe(true);
    for (const req of received) {
      expect(req.headers.authorization).toBe(route.startsWith('/release/') ? auth.authorization : undefined);
      expect(req.headers.cookie).toBe(route.startsWith('/release/') ? undefined : auth.cookie);
    }
  });
  it('cancels an incomplete download at the gateway on disconnect', async () => {
    let cancelled!: () => void;
    const closed = new Promise<void>(resolve => { cancelled = resolve; });
    respond = (_req, res) => {
      res.on('close', cancelled);
      res.write(Buffer.alloc(128 * 1024));
    };
    const reply = await dispatch(mount + '/download/ETraining.exe');
    reply.destroy();
    await closed;
  });
  it('does not retry an uncertain POST or expose connection details', async () => {
    respond = (req) => req.socket.destroy();
    const result = await call('/api/request', 'POST', writeHeaders);
    expect(result.status).toBe(502);
    expect(result.bytes.length).toBe(0);
    expect(received).toHaveLength(1);
  });
});
