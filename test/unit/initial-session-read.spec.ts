import { beginInitialSession, consumeInitialSession } from '../../client/src/access/initial-session';

describe('initial session hand-off', () => {
  const previous = { window:globalThis.window, document:globalThis.document, location:globalThis.location, fetch:globalThis.fetch };
  const get = jest.fn();
  const fallback = jest.fn(async () => ({role:'guest'} as never));
  beforeEach(() => {
    jest.useFakeTimers();
    Object.assign(globalThis, {
      window: Object.assign(new EventTarget(), { setTimeout }),
      document: Object.assign(new EventTarget(), { visibilityState:'visible' }),
      location: new URL('https://fixture.invalid/operations-kb'), fetch: get,
    });
    get.mockResolvedValue(new Response(JSON.stringify({role:'site_member',capabilities:{}}),
      {headers:{'Content-Type':'application/json; charset=utf-8','x-access-session-cookie':'valid'}}));
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    Object.assign(globalThis, previous);
    jest.useRealTimers();
    jest.clearAllMocks();
  });
  it('only consumes the initial no-store request once', async () => {
    beginInitialSession();
    beginInitialSession();
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('/api/access/session',expect.objectContaining({mode:'same-origin',cache:'no-store',redirect:'error'}));
    const first = consumeInitialSession(fallback);
    await expect(first()).resolves.toMatchObject({role:'site_member',sessionCookieStatus:'valid'});
    await expect(first()).resolves.toMatchObject({role:'guest'});
    expect(consumeInitialSession(fallback)).toBe(fallback);
    expect(jest.getTimerCount()).toBe(0);
  });
  it.each(['pagehide','storage','visibilitychange','redirect','old'])('drops the pending read on %s', async type => {
    beginInitialSession();
    if (type==='redirect') location.hash='#elsewhere';
    else if (type==='old') jest.advanceTimersByTime(1501);
    else (type==='visibilitychange' ? document : window).dispatchEvent(new Event(type));
    await expect(consumeInitialSession(fallback)()).resolves.toMatchObject({role:'guest'});
    expect(fallback).toHaveBeenCalledTimes(1);
  });
  it('never preloads a Feishu login callback', () => {
    location.search='?feishu_auth=success';
    beginInitialSession();
    expect(get).not.toHaveBeenCalled();
    expect(consumeInitialSession(fallback)).toBe(fallback);
  });
  it('returns to the existing transport on a failure or non-session response', async () => {
    for (const response of [new Response('denied',{status:403}),new Response('not json')]) {
      get.mockResolvedValueOnce(response);
      beginInitialSession();
      await expect(consumeInitialSession(fallback)()).resolves.toMatchObject({role:'guest'});
    }
    expect(fallback).toHaveBeenCalledTimes(2);
  });
});
