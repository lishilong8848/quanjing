import { getImmersiveSandboxCatalog, removeImmersiveSandboxScene } from '../../client/src/api/immersive-sandbox';
import { dispatchAccessInvalidated } from '../../client/src/access/access-events';
import { IMMERSIVE_SANDBOX_API, UPS_BYPASS_SCENE_ID } from '../../shared/immersive-sandbox';

jest.mock('../../client/src/access/access-events', () => ({ dispatchAccessInvalidated: jest.fn() }));

describe('实境沙盘场景删除请求', () => {
  const sceneId = 'ec583c2a-763e-4d78-8fbc-d2c6b81eacff';
  const csrfToken = 'a'.repeat(43);
  let fetchMock: jest.SpyInstance;
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const signal = () => new AbortController().signal;

  beforeEach(() => {
    jest.clearAllMocks();
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout, csrfToken } });
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchMock.mockRestore();
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  it.each([sceneId, UPS_BYPASS_SCENE_ID])('对 %s 仅发送同源带令牌的删除请求', async id => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(removeImmersiveSandboxScene(id, signal())).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(`${IMMERSIVE_SANDBOX_API}/${id}$`), expect.objectContaining({
      method: 'DELETE', credentials: 'same-origin', redirect: 'error', cache: 'no-store', headers: { 'X-Suda-Csrf-Token': csrfToken },
    }));
    expect(fetchMock.mock.calls[0][1]).not.toHaveProperty('body');
  });

  it('不把成功页、权限错误或非法编号当成已删除', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>登录</html>', { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: '请使用管理员账号' }), { status: 403, headers: { 'content-type': 'application/json' } }));
    await expect(removeImmersiveSandboxScene('../unrelated', signal())).rejects.toThrow('编号无效');
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(removeImmersiveSandboxScene(sceneId, signal())).rejects.toThrow('删除结果未确认');
    await expect(removeImmersiveSandboxScene(sceneId, signal())).rejects.toMatchObject({ status: 403, message: '请使用管理员账号' });
    expect(dispatchAccessInvalidated).toHaveBeenCalledTimes(1);
  });

  it('接受旧版目录和新版内置撤下标记，拒绝不确定类型', async () => {
    const base = { scenes: [{ id: sceneId, title: '测试场景', category: '', description: '' }], canUpload: true };
    fetchMock.mockImplementationOnce(async () => Response.json(base))
      .mockImplementationOnce(async () => Response.json({ ...base, builtInRemoved: true }))
      .mockImplementationOnce(async () => Response.json({ ...base, builtInRemoved: 'false' }));
    await expect(getImmersiveSandboxCatalog(signal())).resolves.toEqual(base);
    await expect(getImmersiveSandboxCatalog(signal())).resolves.toMatchObject({ builtInRemoved: true });
    await expect(getImmersiveSandboxCatalog(signal())).rejects.toThrow('目录响应无效');
  });
});
