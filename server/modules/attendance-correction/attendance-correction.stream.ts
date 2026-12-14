import { Logger } from '@nestjs/common';
import { DingTalkApiBudgetError } from '../duty-schedule/dingtalk-api-budget';
import type { DingTalkCorrectionGateway } from './dingtalk-correction.gateway';

export interface CorrectionEvent {
  id: string; instance: string; processCode: string; corpId: string; fingerprint: string;
  born: number; change: string; taskId?: string;
}
export interface AttendancePunch {
  userId:string; at:number; born?:number; eventId?:string; replay?:boolean;
  direction?:'OnDuty'|'OffDuty'; base?:number;
}
type PunchSink = (org: string, fingerprint: string, entries: AttendancePunch[]) => void;
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const key = /^[\w.:-]{1,180}$/;

// Only the authenticated app socket supplies hints. An event never grants a decision.
export function correctionFrame(raw: string, fingerprint: string, accept: (e: CorrectionEvent) => void, punches?: PunchSink) {
  if (raw.length > 512 * 1024) return;
  const frame = JSON.parse(raw);
  const h = frame?.headers;
  if (!h || !text(h.messageId)) return;
  if (frame.type === 'SYSTEM' && (h.topic === 'ping' || h.topic === 'disconnect'))
    return { close: h.topic === 'disconnect', reply: {code:200,headers:h,message:'OK',data:frame.data} };
  if (frame.type !== 'EVENT') return;
  let status = 'SUCCESS';
  if (h.eventType === 'attendance_check_record') {
    try {
      const data = typeof frame.data === 'string' ? JSON.parse(frame.data) : frame.data;
      const org = text(h.eventCorpId) || text(data.CorpId) || text(data.corpId);
      if (!punches || !org || !Array.isArray(data.dataList)) throw Error('Invalid attendance envelope');
      if ((!data.EventType || data.EventType === h.eventType) &&
          (!data.CorpId || data.CorpId === org) && (!data.corpId || data.corpId === org)) {
        const entries:AttendancePunch[] = [];
        for (const row of data.dataList) {
          if (!row || (row.corpId && row.corpId !== org) || (row.CorpId && row.CorpId !== org)) continue;
          const replay = row.checkByUser === false || row.checkByUser === 'false';
          if (!replay && row.checkByUser !== true && row.checkByUser !== 'true') continue;
          const userId = text(row.userId);
          if (key.test(userId) && /^\d{13}$/.test(String(row.checkTime))) entries.push({
            userId, at:Number(row.checkTime), replay, eventId:text(h.eventId)||text(h.messageId),
            born:Number.isSafeInteger(Number(h.eventBornTime)) ? Number(h.eventBornTime) : undefined,
            ...(!replay && !row.invalidRecordMsg && (!row.sourceType||row.sourceType==='USER') &&
                ['OnDuty','OffDuty'].includes(row.checkType) && /^\d{13}$/.test(String(row.baseCheckTime))
              ? {direction:row.checkType,base:Number(row.baseCheckTime)} : {}),
          });
        }
        if (entries.length) punches(org, fingerprint, entries);
      }
    } catch { status = 'LATER'; }
  } else if (['bpms_task_change','bpms_instance_change'].includes(h.eventType)) {
    try {
      const data = typeof frame.data === 'string' ? JSON.parse(frame.data) : frame.data;
      const id = text(h.eventId) || text(h.messageId);
      const instance = text(data.processInstanceId);
      const corpId = text(h.eventCorpId) || text(data.corpId) || text(data.CorpId);
      const processCode = text(data.processCode);
      const change = text(data.type).toLowerCase();
      const born = Number(h.eventBornTime || data.createTime);
      if (key.test(instance) && id.length <= 256 && key.test(processCode) && corpId &&
          (!data.corpId || data.corpId === corpId) && (!data.CorpId || data.CorpId === corpId) &&
          (!data.EventType || data.EventType === h.eventType) && Number.isSafeInteger(born) && born > 0)
        accept({ id, instance, corpId, processCode, fingerprint, born, change,
          taskId: data.taskId == null ? undefined : String(data.taskId) });
    } catch { status = 'LATER'; }
  }
  return { close: false, reply: {code:200,headers:{contentType:'application/json',messageId:h.messageId},
    message:'OK',data:JSON.stringify({status})} };
}

export class CorrectionStream {
  private readonly log = new Logger(CorrectionStream.name);
  private timer?: NodeJS.Timeout;
  private socket?: WebSocket;
  private stopped = false;
  private failures = 0;
  constructor(private readonly ding: DingTalkCorrectionGateway, private readonly accept: (event: CorrectionEvent) => void,
    private readonly punches?: PunchSink, private readonly link?: (online:boolean)=>void) {}
  private notify(online:boolean){
    try { this.link?.(online); } catch { this.log.warn('考勤事件连接状态未保存'); }
  }
  start() { void this.connect(); }
  stop() {
    this.stopped = true;
    if (this.socket) this.notify(false);
    clearTimeout(this.timer);
    this.socket?.close();
  }
  private async connect() {
    if (this.stopped) return;
    try {
      const {url,fingerprint} = await this.ding.openCorrectionStream();
      if (this.stopped) return;
      const socket = this.socket = new WebSocket(url);
      const watch = (ms: number) => {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => socket.close(), ms);
        this.timer.unref();
      };
      watch(20000);
      // WebSocket protocol pings do not appear as message events. Idle shifts
      // should not burn the shared background budget on frequent reconnects.
      const idle = 2 * 60 * 60 * 1000;
      let openedAt = 0;
      socket.onopen = () => {
        if (this.stopped || this.socket !== socket) return;
        openedAt = Date.now();
        this.notify(true);
        watch(idle);
        // The standalone production Nest logger filters out info logs.
        console.info('[CorrectionStream] connected pid=' + process.pid);
      };
      socket.onmessage = message => {
        if (this.stopped || socket !== this.socket || typeof message.data !== 'string') return;
        watch(idle);
        try {
          const result = correctionFrame(message.data, fingerprint, this.accept, this.punches);
          if (!result) return;
          socket.send(JSON.stringify(result.reply));
          if (result.close) socket.close();
        } catch { this.log.warn('钉钉事件未确认，等待重投'); }
      };
      socket.onerror = () => socket.close();
      socket.onclose = () => {
        if (this.socket !== socket) return;
        this.socket = undefined;
        if(!this.stopped) this.notify(false);
        clearTimeout(this.timer);
        if (openedAt && Date.now() - openedAt >= 5 * 60_000) this.failures = 0;
        this.retry();
      };
    } catch (error) {
      this.retry(error instanceof DingTalkApiBudgetError ? error.retryAfterMs : undefined);
    }
  }
  private retry(delay = 0) {
    if (this.stopped) return;
    this.log.warn('钉钉补卡事件连接不可用，将限频重连');
    const timeout = Math.max(Math.min(3600000, 30000 * 2 ** Math.min(7, this.failures++)), delay);
    this.timer = setTimeout(() => void this.connect(), Math.min(timeout, 2_000_000_000));
    this.timer.unref();
  }
}
