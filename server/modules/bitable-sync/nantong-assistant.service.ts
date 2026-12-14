import { HttpService } from '@nestjs/axios';
import {
  BadRequestException,
  GatewayTimeoutException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import type {
  NantongAssistantChatRequest,
  NantongAssistantChatResponse,
  NantongAssistantContext,
  NantongAssistantMessage,
} from '../../../shared/nantong-assistant.interface';
import type { AccessRole } from '../../../shared/access-control.interface';
import type { Request } from 'express';
import type { UnifiedAccessService } from '../../common/access/unified-access.service';
import { NANTONG_ASSISTANT_BUSINESS_SOURCES } from '../../../shared/nantong-assistant-business-sources';
import { analyzeAssistantData } from './nantong-assistant-analysis';
import { traceAssistantPurchase } from './nantong-assistant-purchase-trace';
import type { NantongAssistantBusinessQuery } from '../../../shared/nantong-assistant.interface';
import { readAuthorizedAssistantData, assistantSourceAuthorizer, hasVerifiedAssistantIdentity, readAssistantBusinessSource, type AssistantBusinessReadResult } from './nantong-assistant-business-reader';
import { planAssistantBusinessQuery } from './nantong-assistant-query';
import { businessModuleDefinition } from '../../../shared/business-permissions';
import { readChatModelConfig } from '../../common/config/chat-model.config';

const MAX_MESSAGES = 12;
const MAX_MESSAGE_LENGTH = 2000;
const MAX_TOTAL_LENGTH = 8000;
const REQUESTS_PER_MINUTE = 8;
const SYSTEM_PROMPT = '你是全景小帮手的通用知识助手，用简洁中文解释概念。没有业务数据或访问能力，不要推断企业人员、现场状态或内部记录。';
const signIn = '请登录后按当前账号权限查询业务数据。';
const notAccessible = '当前账号没有可用于这次查询的数据源。请核对业务名称，或到对应业务页面核对权限。';

function validCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function normalizeContext(value: unknown): NantongAssistantContext | null {
  if (value === undefined) return null;
  if (!value || typeof value !== 'object') throw new BadRequestException('页面数据无效');
  const context = value as NantongAssistantContext;
  if (
    !['today', 'monthly'].includes(context.scope) ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(context.start) ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(context.end) ||
    ![context.total, context.pending, context.tagAnomalies].every(validCount) ||
    !Array.isArray(context.buildings) || context.buildings.length > 8 ||
    !context.buildings.every((row) =>
      row && /^[A-H]楼$/u.test(row.name) && validCount(row.total) && validCount(row.anomalies)) ||
    !context.review || !['unconfigured', 'processing', 'ready', 'error'].includes(context.review.state) ||
    !validCount(context.review.reviewed) || !validCount(context.review.total)
  ) throw new BadRequestException('页面数据无效');
  return {
    scope: context.scope,
    start: context.start,
    end: context.end,
    total: context.total,
    pending: context.pending,
    tagAnomalies: context.tagAnomalies,
    buildings: context.buildings.map(({ name, total, anomalies }) => ({ name, total, anomalies })),
    review: {
      state: context.review.state,
      reviewed: context.review.reviewed,
      total: context.review.total,
    },
  };
}

function normalizePeriodHint(value: unknown): NantongAssistantChatRequest['periodHint'] {
  if (value === undefined) return;
  const hint = value as NantongAssistantChatRequest['periodHint'];
  const isDate = (input: unknown): input is string => {
    if (typeof input !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(input)) return false;
    const time = Date.parse(input);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === input;
  };
  if (!hint || !['today','monthly'].includes(hint.scope) || !isDate(hint.start) || !isDate(hint.end) || hint.start > hint.end) {
    throw new BadRequestException('页面时间范围无效');
  }
  return { scope:hint.scope, start:hint.start, end:hint.end };
}

function normalizeMessages(value: unknown): NantongAssistantMessage[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_MESSAGES) {
    throw new BadRequestException('对话轮数超出限制');
  }
  let length = 0;
  const messages = value.map((row) => {
    if (!row || typeof row !== 'object' ||
      !['user', 'assistant'].includes(row.role) ||
      typeof row.content !== 'string') {
      throw new BadRequestException('对话内容无效');
    }
    const content = row.content.trim();
    length += content.length;
    if (!content || content.length > MAX_MESSAGE_LENGTH || length > MAX_TOTAL_LENGTH) {
      throw new BadRequestException('对话内容过长');
    }
    return { role: row.role as NantongAssistantMessage['role'], content };
  });
  if (messages.at(-1)?.role !== 'user') throw new BadRequestException('请先输入问题');
  return messages;
}

@Injectable()
export class NantongAssistantService {
  private readonly requests = new Map<string, number[]>();

  constructor(@Inject(HttpService) private readonly http: HttpService) {}

  async chat(
    body: NantongAssistantChatRequest,
    principal: string,
    _role: AccessRole,
    request?: Request,
    access?: UnifiedAccessService,
  ): Promise<NantongAssistantChatResponse> {
    const messages = normalizeMessages(body?.messages);
    const legacy = normalizeContext(body?.context);
    const periodHint = normalizePeriodHint(body?.periodHint ?? (legacy && { scope:legacy.scope, start:legacy.start, end:legacy.end }) ?? undefined);
    const authenticated = !!(request && access && hasVerifiedAssistantIdentity(request, access));
    const now = Date.now();
    if (this.requests.size > 1000) {
      for (const [key, times] of this.requests) {
        if (times.every((time) => now - time >= 60_000)) this.requests.delete(key);
      }
    }
    const recent = (this.requests.get(principal) || []).filter((time) => now - time < 60_000);
    if (recent.length >= REQUESTS_PER_MINUTE) {
      throw new HttpException('提问过于频繁，请稍后再试', HttpStatus.TOO_MANY_REQUESTS);
    }
    recent.push(now);
    this.requests.set(principal, recent);
    const catalog = request && access
      ? NANTONG_ASSISTANT_BUSINESS_SOURCES.filter(assistantSourceAuthorizer(request, access)) : [];
    const previousIds = Array.isArray(body.previousSourceIds)
      ? body.previousSourceIds.slice(0, 20).filter((id): id is string => typeof id === 'string' && id.length <= 80) : [];
    const page = typeof body.pagePath === 'string' ? body.pagePath.slice(0, 240) : undefined;
    const question = messages[messages.length - 1].content;
    const clock = new Date(now);
    const routingPlan = planAssistantBusinessQuery(messages, NANTONG_ASSISTANT_BUSINESS_SOURCES, previousIds, page, clock);
    let plan = planAssistantBusinessQuery(messages, catalog, previousIds, page, clock);
    // Losing access to a specific source must not reroute a question to a looser keyword match.
    if (plan.kind === 'read' && !plan.coverage && routingPlan.kind === 'read' && !routingPlan.coverage &&
        plan.sources.some(source => !routingPlan.sources.includes(source))) {
      return { answer: authenticated ? notAccessible : signIn };
    }
    // The monthly alarm panel can show a historical range. A question about its
    // visible alarms must not silently switch to today's default alarm source.
    if (plan.kind === 'read' && periodHint?.scope === 'monthly' && page === '/monthly-operations' &&
        plan.sources.every(s => ['daily-alarms','monthly-alarm-details','monthly-alarms'].includes(s.id)) &&
        !plan.query.date && !plan.query.month && !plan.query.year && !plan.query.start) {
      const monthly = catalog.find(s => s.id === 'monthly-alarm-details');
      if (!monthly) return { answer: authenticated ? notAccessible : signIn };
      plan = { ...plan, sources: [monthly], query: { ...plan.query, start: periodHint.start, end: periodHint.end } };
    }
    if (plan.kind === 'directory') {
      if (!authenticated) return { answer: signIn };
      const modules = [...new Set(catalog.filter(s => s.read).map(s => businessModuleDefinition(s.module).label))];
      if (!modules.length) return { answer: notAccessible };
      return { answer: '可以按业务名称、楼栋、时间或单号查询，例如“查 H 楼 C4019 的库存”或“查 D 楼上月培训完成率”。每次读取都按当前账号权限核验。\n\n已接入的业务\n' +
        modules.join('、') + '。\n\n' + modules.map(name => name + '　' + catalog
          .filter(s => businessModuleDefinition(s.module).label === name).map(s => s.title).join('、')).join('\n') +
        (catalog.some(s => s.id === 'cross-inspection') ? '\n可以问“对比 A、B 楼上月和本月的互查销项率”，或“查本月演练类互查的待验收问题”。' : '') +
        (catalog.some(s => s.id === 'purchase-orders') ? '\n输入“追溯采购单”加完整单号，可逐步核对有权查看的入库和库存。' : '') };
    }
    if (plan.kind === 'clarify') return { answer: plan.text };
    if (authenticated && routingPlan.kind === 'read' && routingPlan.sources.length === 1 && !routingPlan.sources[0].read) {
      return { answer: routingPlan.sources[0].reason || notAccessible };
    }
    if (plan.kind !== 'read' && routingPlan.kind === 'read') return { answer: authenticated ? notAccessible : signIn };
    if (plan.kind === 'unmatched') return { answer: authenticated ?
      '请写明要查的业务、物品或单号，例如“查 H 楼 C4019 的库存”或“查 D 楼上月培训情况”。' : signIn };
    if (plan.kind === 'read') {
      if (authenticated && request && access) {
        const { sources, query } = plan;
        if (query.purchaseTrace || query.analysis) {
          const read = (id:string, q:NantongAssistantBusinessQuery) => readAuthorizedAssistantData(id, q, request, access);
          const result = query.purchaseTrace ? await traceAssistantPurchase(query, read) :
            await analyzeAssistantData(sources[0], query, read);
          return hasVerifiedAssistantIdentity(request, access) ? result : { answer:notAccessible };
        }
        const results: AssistantBusinessReadResult[] = [];
        // Bound concurrent business reads, including searches across modules. Each route re-authenticates the caller.
        for (let i = 0; i < sources.length; i += 3) {
          const batch = await Promise.all(sources.slice(i, i + 3).map(async source => {
            try { return await readAssistantBusinessSource(source, query, request, access); }
            catch { return {
              text: '暂时无法读取，请稍后重试。',
              source: { id: source.id, title: source.title, pagePath: source.pagePath, status: 'unavailable' as const, readAt: new Date().toISOString() },
            }; }
          }));
          if (!hasVerifiedAssistantIdentity(request, access)) return { answer:notAccessible };
          results.push(...batch);
        }
        return {
          answer: [plan.coverage, ...results.map(r => r.source.title + '\n' + r.text)].filter(Boolean).join('\n\n'),
          sources: results.map(r => r.source),
        };
      }
      return { answer: signIn };
    }
    // Business data, prior replies, browser metrics and the source catalog never enter the model prompt.
    if (!/^(?:什么是|如何理解|解释一下|介绍一下)[\p{L}\p{N} &-]{2,40}[?？。]?$/u.test(question)) {
      return { answer: authenticated ? '请输入业务名称、时间、楼栋或单号，也可以问“可以查什么”。' : signIn };
    }
    const config = readChatModelConfig('assistant');
    if (!config) throw new ServiceUnavailableException('AI 尚未启用');
    try {
      const response = await this.http.axiosRef.post(
        config.endpoint,
        {
          model: config.model,
          temperature: 0.2,
          max_tokens: 1200,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: question },
          ],
        },
        {
          headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
          timeout: 90_000,
          maxRedirects: 0,
        },
      );
      const answer = response.data?.choices?.[0]?.message?.content;
      if (typeof answer !== 'string' || !answer.trim()) throw new Error('empty answer');
      return { answer: answer.trim().slice(0, 8000) };
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error &&
        ['ECONNABORTED', 'ETIMEDOUT'].includes(String(error.code))) {
        throw new GatewayTimeoutException('模型响应超时，请重试');
      }
      throw new ServiceUnavailableException('小帮手暂时无法回答，请重试');
    }
  }

}
