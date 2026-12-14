import { createHmac } from 'node:crypto';
import { request } from 'node:http';
import type { AccessConfigurationService } from '../../common/access/access-configuration.service';
import { assertFeishuBusinessIdentity } from '../../common/access/feishu-business-identity';
import { getEffectiveFeishuAppCredentials, getFeishuCardActionConsumerProfile, readEnv } from '../../common/config/external-services.config';
import type { FeishuCardActionResponse } from '../overtime-workflow/overtime-workflow.card-action.consumer';
import { isLiveFeishuCardDelivery } from '../purchase-inventory/purchase-lifecycle-receipt-ws-ingress';

type Reply = FeishuCardActionResponse;
const invalid: Reply = { toast: { type: 'error', content: '下载申请信息无效，请使用原审批卡片' } };
const forbidden: Reply = { toast: { type: 'error', content: '当前身份或原卡片不符，无法处理这笔下载申请' } };
const unavailable: Reply = { toast: { type: 'error', content: '训练授权服务暂不可用，请稍后再试' } };
const uncertain: Reply = { toast: { type: 'warning', content: '下载申请结果尚未确认，请稍后查看原卡片' } };
export const trainingPending: Reply = { toast: { type: 'info', content: '正在核对下载申请，请稍后查看原卡片' } };
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export function isTrainingCard(payload: unknown): boolean {
  return object(payload) && object(payload.action) && object(payload.action.value) &&
    payload.action.value.kind === 'e_training_download';
}

export function trainingCardEnabled(): boolean {
  const profile = getFeishuCardActionConsumerProfile();
  return process.env.NODE_ENV === 'production' &&
    (profile === 'production' || (!profile && /^(1|true|yes|on)$/i.test(readEnv('FEISHU_CARD_ACTION_CONSUMER_ENABLED')))) &&
    readEnv('PUBLIC_BASE_URL').replace(/\/$/, '') === 'https://www.sm.sjhl.online:3001';
}

export async function handleTrainingCard(payload: unknown, access?: AccessConfigurationService): Promise<Reply> {
  if (!trainingCardEnabled() || !access) return unavailable;
  const { appId, appSecret } = getEffectiveFeishuAppCredentials();
  if (!appSecret || !appId || !object(payload) || !isLiveFeishuCardDelivery(payload, appId) ||
      payload.event_type !== 'card.action.trigger' || payload.app_id !== appId || payload.event !== undefined) return forbidden;
  const { action, operator, context } = payload;
  if (!object(action) || action.tag !== 'button' || !object(action.value) || action.form_value !== undefined ||
      !object(operator) || !object(context)) return invalid;
  const { rid, admin, choice, sig, kind } = action.value;
  const actor = operator.open_id, message = context.open_message_id;
  if (kind !== 'e_training_download' || Object.keys(action.value).length !== 5 ||
      typeof rid !== 'string' || !/^[0-9a-f]{32}$/.test(rid) ||
      typeof admin !== 'string' || !/^[0-9a-f]{22}$/.test(admin) ||
      typeof sig !== 'string' || !/^[0-9a-f]{64}$/.test(sig) ||
      (choice !== 'grant' && choice !== 'deny') ||
      typeof actor !== 'string' || !/^ou_[A-Za-z0-9_-]{1,124}$/.test(actor) ||
      typeof message !== 'string' || !/^om_[A-Za-z0-9_-]{1,252}$/.test(message)) return invalid;
  try {
    assertFeishuBusinessIdentity(access, actor);
    const principal = access.feishuPrincipal(actor, appId);
    if (principal?.role !== 'admin' || principal.impersonation) return forbidden;
  } catch {
    return forbidden;
  }
  const body = Buffer.from(JSON.stringify({ rid, admin, choice, sig, operator: actor, message }));
  const time = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', appSecret).update('etraining-card-v1\n' + time + '\n').update(body).digest('hex');
  // The gateway owns the atomic decision and updates the original cards. Never retry a lost response here.
  return new Promise<Reply>((resolve) => {
    const req = request({
      hostname: '127.0.0.1', port: 18761, path: '/e-training/internal/card-action', method: 'POST',
      agent: false, signal: AbortSignal.timeout(12_000),
      headers: { 'Content-Type': 'application/json', 'Content-Length': body.length,
        'X-Training-Time': time, 'X-Training-Signature': signature },
    }, (response) => {
      response.on('error', () => resolve(uncertain));
      if (response.statusCode !== 200) {
        response.resume();
        if (response.statusCode === 409) return resolve({ toast: { type: 'info', content: '申请已处理或失效，请查看原卡片' } });
        return resolve(response.statusCode === 403 ? forbidden : response.statusCode === 503 ? unavailable : uncertain);
      }
      let result = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        if (result.length + chunk.length > 1024) { resolve(uncertain); response.destroy(); return; }
        result += chunk;
      });
      response.on('end', () => {
        try {
          const status = JSON.parse(result)?.status;
          if (choice === 'grant' && status === 'granted') return resolve({ toast: { type: 'info', content: '已授权下载' } });
          if (choice === 'deny' && status === 'denied') return resolve({ toast: { type: 'info', content: '已取消本次下载申请' } });
        } catch { /* No confirmed terminal status. */ }
        resolve(uncertain);
      });
    });
    req.on('error', () => resolve(uncertain));
    req.end(body);
  }).catch(() => uncertain);
}
