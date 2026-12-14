import { createHash } from 'node:crypto';
import { FeishuCardActionExecution } from '../../server/common/feishu-card-action-execution';
import { FeishuCardCallbackFeedbackService } from '../../server/common/feishu-card-callback-feedback.service';
import type { CallbackFeedbackJob } from '../../server/common/feishu-card-callback-feedback.store';

jest.mock('../../server/common/hotfix-runtime-activation', () => ({ cancelHotfixInitialization: async () => undefined }));

it('coalesces equivalent form order even when distinct field names collate equally', async () => {
  const execution = new FeishuCardActionExecution<number>(jest.fn());
  const execute = jest.fn(async () => 1);
  const submit = (form: Record<string, string>) => execution.run({ actor: 'test', form }, execute);
  const first = submit({ '\u00e9': 'one', 'e\u0301': 'two' });
  const replay = submit({ 'e\u0301': 'two', '\u00e9': 'one' });
  const changed = submit({ '\u00e9': 'one', 'e\u0301': 'three' });
  await Promise.all([first, replay, changed]);
  expect(execute).toHaveBeenCalledTimes(2);
});

describe('read-only late-failure hints during a slow delivery', () => {
  const appId = 'cli_local_fixture';
  const openId = 'ou_local_fixture';
  const identityHash = createHash('sha256').update(appId + '\0' + openId).digest('hex');
  const env = process.env;
  beforeEach(() => {
    jest.useFakeTimers();
    process.env = { NODE_ENV: 'production', FEISHU_APP_ID: appId, FEISHU_CARD_ACTION_CONSUMER_PROFILE: 'production' };
  });
  afterEach(() => { jest.clearAllTimers(); jest.useRealTimers(); process.env = env; });

  function fixture() {
    let release!: () => void;
    const firstDelivery = new Promise<void>(resolve => { release = resolve; });
    const state = { jobs: {} as Record<string, CallbackFeedbackJob> };
    const read = jest.fn(() => structuredClone(state));
    const post = jest.fn(async () => {
      await firstDelivery;
      return { status: 200, data: { code: 0, data: { message_id: 'om_test_hint' } } };
    });
    const service = new FeishuCardCallbackFeedbackService({ axiosRef: { post } } as never, {
      snapshot: () => ({ accounts: [{ kind: 'feishu', appId, identityHash, name: 'fixture' }] }),
      isCurrentReadonlyCardRecipient: () => true,
    } as never);
    Object.assign(service, {
      stopped: false,
      token: { appId, value: 'local_only', expiresAt: Date.now() + 60_000 },
      store: { read, update: (change: (value: typeof state) => void) => change(state),
        withDeliveryLock: (_id: string, work: () => Promise<void>) => work() },
    });
    const enqueue = (id: string) => service.enqueueLateFailure({
      operator: { open_id: openId }, context: { open_message_id: 'om_test_' + id },
      action: { value: { action: 'approve' } },
    }, 'purchase', new Error('local only'));
    return { service, enqueue, release, post, read };
  }

  it('drains newly committed hints promptly, without concurrent dispatch or repeated polling', async () => {
    const { enqueue, release, post, read } = fixture();
    await enqueue('first');
    await jest.advanceTimersByTimeAsync(1);
    expect(post).toHaveBeenCalledTimes(1);
    await enqueue('second');
    await enqueue('second');
    await enqueue('third');
    await jest.advanceTimersByTimeAsync(260);
    expect(post).toHaveBeenCalledTimes(1);
    release();
    await jest.advanceTimersByTimeAsync(10);
    expect(post).toHaveBeenCalledTimes(3);
    const reads = read.mock.calls.length;
    await jest.advanceTimersByTimeAsync(29_000);
    expect(read).toHaveBeenCalledTimes(reads);
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('does not start deferred hints after shutdown', async () => {
    const { service, enqueue, release, post } = fixture();
    await enqueue('first');
    await jest.advanceTimersByTimeAsync(1);
    await enqueue('second');
    const closing = service.onModuleDestroy();
    release();
    await closing;
    await jest.advanceTimersByTimeAsync(20);
    expect(post).toHaveBeenCalledTimes(1);
  });
});
