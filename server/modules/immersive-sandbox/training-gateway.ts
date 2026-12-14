import { request as httpRequest, type OutgoingHttpHeaders } from 'node:http';
import { pipeline } from 'node:stream';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { TrainingSessionResolver } from './training-session';

const session = 'training_gateway';
const pages = new Set(['/access', '/client/login', '/login', '/oauth/feishu', '/api/me']);
const actions = new Set(['/api/request', '/api/ticket', '/api/decision', '/api/logout']);
const decision = /^\/choose\/[a-f0-9]{32}\/[a-f0-9]{22}\/(?:grant|deny)\/[a-f0-9]{64}$/;
const release = /^\/release\/(?:latest\.json|data\/[a-f0-9]{64})$/;
const fileHeaders = ['range', 'if-range', 'if-none-match', 'if-modified-since'] as const;
const responseHeaders = [
  'content-type', 'content-length', 'content-disposition', 'content-range', 'accept-ranges',
  'last-modified', 'etag', 'content-security-policy', 'x-frame-options', 'retry-after',
] as const;

function trainingMount(): string {
  const prefix = (process.env.CLIENT_BASE_PATH || '').trim().replace(/^\/+|\/+$/g, '');
  return (prefix ? '/' + prefix : '') + '/e-training';
}

// Only configured origins may appear in a production download link. Never trust forwarding headers.
export function trainingBase(req: Request): URL | undefined {
  const host = req.headers.host?.toLowerCase();
  const local = process.env.NODE_ENV !== 'production' && /^127\.0\.0\.1(?::\d+)?$/.test(host || '');
  const configured = process.env.PUBLIC_BASE_URL?.trim().replace(/\/$/, '') || (local ? 'http://' + host : '');
  const mount = trainingMount();
  if (!host || !/^(?:\/[a-zA-Z0-9_-]+)*\/e-training$/.test(mount) || !URL.canParse(configured)) return;
  const url = new URL(configured);
  if (url.origin !== configured || url.host !== host || url.port === '0') return;
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return;
  if (!local && /^(?:localhost|127\..+|\[::1\])$/i.test(url.hostname)) return;
  url.pathname = mount;
  return url;
}

function allowedRedirect(value: string, base: URL, route: string): boolean {
  if (!URL.canParse(value, base)) return false;
  const url = new URL(value, base);
  if (url.username || url.password || url.hash) return false;
  if (url.origin === 'https://accounts.feishu.cn') {
    return (route === '/login' || decision.test(route)) && url.pathname === '/open-apis/authen/v1/authorize';
  }
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname + '/')) return false;
  const path = url.pathname.slice(base.pathname.length);
  return path === '/access' || path === '/client/login' || decision.test(path);
}

function scopedSession(cookies: string[], base: URL): string | undefined {
  const matches = cookies.filter((cookie) => cookie.startsWith(session + '='));
  if (matches.length !== 1) return;
  const [pair, ...attributes] = matches[0].split(/;\s*/);
  if (!/^training_gateway=[A-Za-z0-9._-]*$/.test(pair)) return;
  const lifetime = attributes.filter((part) => /^(?:Max-Age=-?\d+|Expires=[A-Za-z0-9, :\-]+)$/i.test(part));
  return [pair, ...lifetime, 'Path=' + base.pathname + '/', 'HttpOnly', 'SameSite=Lax',
    ...(base.protocol === 'https:' ? ['Secure'] : [])].join('; ');
}

function stop(res: Response, status: number) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return res.destroy();
  res.status(status).end();
}

// Mount after the activation gate but before body parsers, request logging and the SPA fallback.
// The gateway validates its own OAuth state, CSRF token, approvals and download entitlements.
export function createTrainingGateway(resolve?: TrainingSessionResolver): RequestHandler {
  return function trainingGateway(req, res, next) {
    void forward(req, res, next, resolve).catch(() => stop(res, 503));
  };
}

// Standalone, anonymous gateway for the isolated training client.
export const trainingGateway = createTrainingGateway();

async function forward(req: Request, res: Response, next: NextFunction, resolve?: TrainingSessionResolver) {
  const mount = trainingMount();
  const path = req.url.split('?', 1)[0];
  // The two applications share the registered redirect URI, not the session or the code exchange.
  if (req.method === 'GET' && path === mount.slice(0, -'/e-training'.length) + '/api/access/feishu/callback') {
    const params = new URLSearchParams(req.url.slice(path.length));
    const states = params.getAll('state');
    if (!states.some(state => state.startsWith('etraining_v1.'))) return next();
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (!trainingBase(req)) return stop(res, 403);
    const codes = params.getAll('code'), errors = params.getAll('error');
    if (states.length !== 1 || !/^etraining_v1\.[A-Za-z0-9_-]{43}$/.test(states[0]) ||
        codes.length + errors.length !== 1 ||
        (codes.length ? !/^[A-Za-z0-9._~+\/-]{1,1024}={0,2}$/.test(codes[0]) : !/^[A-Za-z0-9._-]{1,128}$/.test(errors[0]))) {
      return stop(res, 400);
    }
    const forwarded = new URLSearchParams({ state: states[0] });
    if (codes.length) forwarded.set('code', codes[0]);
    else forwarded.set('error', errors[0]);
    res.setHeader('Location', mount + '/oauth/feishu?' + forwarded.toString());
    res.status(302).end();
    return;
  }
  if (path !== mount && !path.startsWith(mount + '/')) return next();
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const route = path.slice(mount.length);
  const update = release.test(route);
  const file = update || route === '/download/ETraining.exe';
  const post = actions.has(route);
  if (!post && !file && !pages.has(route) && !decision.test(route)) return stop(res, 404);
  if (post ? req.method !== 'POST' : req.method !== 'GET' && !(file && req.method === 'HEAD')) return stop(res, 405);

  const base = trainingBase(req);
  if (!base) return stop(res, 403);
  const { origin } = req.headers;
  if ((post || origin !== undefined) && origin !== base.origin) return stop(res, 403);
  const headers: OutgoingHttpHeaders = { host: base.host, ...(origin ? { origin } : {}) };
  if (post) {
    const length = req.headers['content-length'];
    if (!length || !/^\d+$/.test(length)) return stop(res, 411);
    if (Number(length) > 16384) return stop(res, 413);
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '')) return stop(res, 415);
    headers['content-type'] = 'application/json';
    headers['content-length'] = length;
    if (req.headers['x-csrf-token']) headers['x-csrf-token'] = req.headers['x-csrf-token'];
  } else if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0)) {
    return stop(res, 400);
  }
  // A signed-in, authorized visitor receives the installer directly on GET /access.
  const stream = file || route === '/access';
  if (stream) {
    for (const name of fileHeaders) {
      const value = req.headers[name];
      if (typeof value === 'string') headers[name] = value;
    }
  }
  if (update) {
    const token = req.headers.authorization;
    if (token && /^Bearer [A-Za-z0-9._~+\/-]+=*$/.test(token)) headers.authorization = token;
  } else {
    const cookies = (req.headers.cookie || '').split(';').map((part) => part.trim())
      .filter((part) => /^training_gateway(?:\s*=|$)/.test(part));
    if (cookies.length > 1 || (cookies.length && !/^training_gateway=[A-Za-z0-9._-]+$/.test(cookies[0]))) return stop(res, 400);
    if (cookies.length) headers.cookie = cookies[0];
    const raw = req.headers.cookie || '';
    if (/(?:^|;)\s*(?:__Host-)?vnet_access_session\s*(?:=|;|$)/.test(raw)) {
      const signed = await resolve?.(raw, req.method, path);
      if (req.aborted || res.destroyed) return;
      if (!signed) {
        res.status(403).type('text/plain').end('无法确认当前全景账号的下载身份，请返回全景核对登录状态和飞书账号绑定。');
        return;
      }
      headers['X-Training-Identity'] = signed.identity;
      headers['X-Training-Time'] = signed.time;
      headers['X-Training-Signature'] = signed.signature;
    }
  }

  const upstream = httpRequest({
    hostname: '127.0.0.1', port: 18761, agent: false, method: req.method, path: req.url, headers,
  }, (reply) => {
    const location = reply.headers.location;
    if (location && !allowedRedirect(location, base, route)) {
      reply.destroy();
      return stop(res, 502);
    }
    res.statusCode = reply.statusCode || 502;
    for (const name of responseHeaders) {
      const value = reply.headers[name];
      if (value !== undefined) res.setHeader(name, value);
    }
    if (location) res.setHeader('Location', location);
    const cookie = !update && scopedSession(reply.headers['set-cookie'] ?? [], base);
    if (cookie) res.setHeader('Set-Cookie', cookie);
    pipeline(reply, res, () => upstream.destroy());
  });
  upstream.on('error', () => stop(res, 502));
  upstream.setTimeout(stream ? 120_000 : 30_000, () => {
    stop(res, 504);
    upstream.destroy();
  });
  req.once('aborted', () => upstream.destroy());
  req.once('error', () => upstream.destroy());
  res.once('close', () => upstream.destroy());
  if (post) req.pipe(upstream);
  else upstream.end();
}
