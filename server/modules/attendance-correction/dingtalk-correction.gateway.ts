import { HttpService } from '@nestjs/axios';
import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DingTalkApiBudgetError, reserveDingTalkApiCalls } from '../duty-schedule/dingtalk-api-budget';

const API = 'https://api.dingtalk.com';
const OAPI = 'https://oapi.dingtalk.com';
const TOKEN_URL = API + '/v1.0/oauth2/accessToken';
const WORKFLOW = '/v1.0/workflow';
const INSTANCES = WORKFLOW + '/processInstances';
// These validation failures rule out creation only on the native OA start endpoint.
const OA_CREATE_REJECTIONS = new Set([
  'processSetupNoPermission', 'processCodeError', 'processInstanceInvalidParameter',
  'formConverterError', 'illegalComponent', 'targetSelectApproverScopeError', 'targetSelectApproverMissing',
]);
const CENTRE = WORKFLOW + '/processCentres';
const REQUEST_TIMEOUT = 3_000;
const PAGE_SIZE = 20;
const MAX_PAGES = 10;
const MEMBERSHIP_TTL = 10 * 60_000;
const MAX_MEMBERSHIP = 1024;
const PUNCH_POINT_TTL = 2 * 60_000;
const MAX_POINT_CACHE = 256;
const DAY = 86_400_000;
const UTC_PLUS_EIGHT = 8 * 60 * 60_000;

type Json = Record<string, unknown>;
type Credentials = { appKey: string; appSecret: string };
type Audience = 'workflow' | 'attendance';
type Decision = 'agree' | 'refuse';
type Budget = 'supplementInteractive' | 'supplementBackground' | 'supplementDiscovery';
type DingTalkReadOptions = { background?: boolean; discovery?: boolean };

export type DingTalkNativeApprovalProof = {
  instanceId: string;
  processCode: string;
  credentialFingerprint: string;
};

export type DingTalkCorrectionPunchPoint = {
  workDate: string;
  punchId: string;
  punchCheckTime: string;
  checkType: 'OnDuty' | 'OffDuty';
  checkStatus: string;
  eligibleForCorrection: boolean;
};

export type DingTalkNativeApproval = {
  instanceId: string;
  // Server-only evidence for a detail that may omit processCode. Never accepts form input.
  proof?: DingTalkNativeApprovalProof;
  originatorUserId: string;
  processCode: string;
  status: string;
  result: string;
  title: string;
  createTime: string;
  detailUrl: string;
  /** Count the native photo components; absent when DingTalk did not return a readable photo field. */
  nativeEvidenceCount?: number;
  tasks: Array<{
    taskId: string;
    userId: string;
    status: string;
    result: string;
  }>;
  formValues: Array<{
    id: string;
    name: string;
    value: string;
    extValue: string;
  }>;
};

export type DingTalkApprovedCorrection = {
  userId: string;
  approveId: string;
  punchId: string;
  workDate: string;
  punchCheckTime: string;
  userCheckTime: string;
};

export class DingTalkCorrectionGatewayError extends Error {
  constructor(
    readonly outcome: 'not-written' | 'unknown',
    message: string,
    readonly verificationBudget?: DingTalkApiBudgetError,
  ) {
    super(message);
    this.name = 'DingTalkCorrectionGatewayError';
  }
}

export class NativeApprovalListOverflow extends DingTalkCorrectionGatewayError {
  constructor() {
    super('not-written', '钉钉补卡审批超过单次查询上限，请缩小时间范围');
    this.name = 'NativeApprovalListOverflow';
  }
}

@Injectable()
export class DingTalkCorrectionGateway {
  private readonly tokens = new Map<
    string,
    { value: string; expires: number }
  >();
  private readonly tokenRequests = new Map<string, Promise<string>>();
  private readonly membership = new Map<
    string,
    { processCode: string; expires: number }
  >();
  private readonly pointCache = new Map<
    string,
    { value: DingTalkCorrectionPunchPoint[]; expires: number }
  >();
  private readonly pointRequests = new Map<
    string,
    Promise<DingTalkCorrectionPunchPoint[]>
  >();

  constructor(private readonly httpService: HttpService) {}

  async listPunchPoints(
    userId: string,
    workDate: string,
    options: DingTalkReadOptions & { fresh?: boolean } = {},
  ): Promise<DingTalkCorrectionPunchPoint[]> {
    required(userId, '补卡人钉钉账号');
    if (!dayEpoch(workDate)) throw notWritten('考勤工作日无效');
    const key = JSON.stringify([
      credentialFingerprint(credentials('attendance')),
      userId,
      workDate,
    ]);
    const pending = this.pointRequests.get(key);
    if (pending) return copyPoints(await pending);
    const cached = this.pointCache.get(key);
    if (!options.fresh && cached && cached.expires > Date.now())
      return copyPoints(cached.value);
    const load = this.loadPunchPoints(userId, workDate, budgetFor(options));
    this.pointRequests.set(key, load);
    try {
      const value = await load;
      // A write may have invalidated the pending read while it was travelling.
      if (this.pointRequests.get(key) === load) {
        this.pointCache.delete(key);
        this.pointCache.set(key, {
          value,
          expires: Date.now() + PUNCH_POINT_TTL,
        });
        if (this.pointCache.size > MAX_POINT_CACHE) {
          const first = this.pointCache.keys().next().value;
          if (first) this.pointCache.delete(first);
        }
      }
      return copyPoints(value);
    } finally {
      if (this.pointRequests.get(key) === load) this.pointRequests.delete(key);
    }
  }

  private async loadPunchPoints(
    userId: string,
    workDate: string,
    budget: Budget,
  ): Promise<DingTalkCorrectionPunchPoint[]> {
    const rows = await this.scheduleRows(userId, workDate, budget);
    const points = new Map<string, DingTalkCorrectionPunchPoint>();
    for (const row of rows) {
      const punchId = numericId(row.id);
      const punchCheckTime =
        localDateTime(row.plan_check_time) || localDateTime(row.real_plan_time);
      const checkType = row.check_type;
      if (
        !punchId ||
        !punchCheckTime ||
        (checkType !== 'OnDuty' && checkType !== 'OffDuty') ||
        row.is_rest === 'Y'
      )
        continue;
      const checkStatus = str(row.check_status);
      const approveId = str(row.approve_id);
      const eligibleForCorrection =
        ['TIMEOUT', 'NOTSIGNED'].includes(upper(checkStatus)) &&
        (!approveId || approveId === '0') &&
        !str(row.approve_tag_name) &&
        epoch(punchCheckTime) <= Date.now();
      if (points.has(punchId))
        throw notWritten('钉钉返回重复的排班卡点，无法核对');
      points.set(punchId, {
        workDate,
        punchId,
        punchCheckTime,
        checkType,
        checkStatus,
        eligibleForCorrection,
      });
    }
    return [...points.values()];
  }

  async listNativeApprovalIds(
    processCode: string,
    startTimeMs: number,
    endTimeMs: number,
    originatorUserId?: string,
    options: DingTalkReadOptions = { background: true, discovery: true },
  ): Promise<string[]> {
    required(processCode, '补卡审批模板');
    const credentialKey = credentialFingerprint(credentials('workflow'));
    if (
      !Number.isSafeInteger(startTimeMs) ||
      !Number.isSafeInteger(endTimeMs) ||
      startTimeMs <= 0 ||
      endTimeMs < startTimeMs ||
      endTimeMs - startTimeMs > 120 * DAY
    ) {
      throw notWritten('钉钉补卡查询日期范围无效');
    }
    const ids = new Set<string>();
    const cursors = new Set<number>();
    let nextToken = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      cursors.add(nextToken);
      const data = await this.workflow(
        'POST',
        WORKFLOW + '/processes/instanceIds/query',
        {
          processCode,
          startTime: startTimeMs,
          endTime: endTimeMs,
          nextToken,
          maxResults: PAGE_SIZE,
          ...(originatorUserId ? { userIds: [originatorUserId] } : {}),
        },
        false,
        undefined,
        budgetFor(options),
        credentialKey,
      );
      const result = obj(data.result);
      const pageItems = array(result.list, '钉钉补卡审批列表');
      if (pageItems.length > PAGE_SIZE)
        throw notWritten('钉钉补卡审批分页条数异常');
      for (const value of pageItems) {
        const id = str(value);
        if (!id) throw notWritten('钉钉补卡审批列表存在无效单号');
        ids.add(id);
      }
      const cursor = str(result.nextToken);
      if (
        (cursor === '0' ||
          cursor === '-1' ||
          (!cursor && pageItems.length < PAGE_SIZE)) &&
        result.hasMore !== true
      ) {
        for (const id of ids)
          this.rememberMembership(credentialKey, id, processCode);
        return [...ids];
      }
      nextToken = Number(cursor);
      if (
        !Number.isSafeInteger(nextToken) ||
        nextToken <= 0 ||
        cursors.has(nextToken)
      ) {
        throw notWritten('钉钉补卡审批分页异常，无法确认列表完整');
      }
    }
    throw new NativeApprovalListOverflow();
  }

  nativeApprovalListFingerprint(processCode: string, listedIds?: readonly string[]): string | undefined {
    const key = credentialFingerprint(credentials('workflow'));
    if (listedIds?.some(id => {
      const member = this.membership.get(key + ':' + id);
      return member?.processCode !== processCode || member.expires < Date.now();
    })) return undefined;
    return key;
  }

  async openCorrectionStream() {
    const cred = credentials('workflow');
    const fingerprint = credentialFingerprint(cred);
    const reply = await this.request({
      method: 'POST', url: API + '/v1.0/gateway/connections/open',
      headers: { Accept: 'application/json' },
      data: { clientId: cred.appKey, clientSecret: cred.appSecret, ua: 'nantong-correction/1.0',
        subscriptions: [{ type: 'EVENT', topic: '*' }] },
    }, false, undefined, 'supplementBackground');
    const endpoint = new URL(required(str(reply.endpoint), '钉钉事件地址'));
    if (endpoint.protocol !== 'wss:' || !endpoint.hostname.endsWith('.dingtalk.com') ||
        endpoint.username || endpoint.password || endpoint.port || endpoint.hash) throw notWritten('钉钉事件地址无效');
    endpoint.searchParams.set('ticket', required(str(reply.ticket), '钉钉事件凭证'));
    return { url: endpoint.href, fingerprint };
  }

  /** A dedicated ordinary OA form, never the attendance-owned repair template. */
  async startCorrectionApproval(input: {
    processCode: string; originator: string; approvers: string[]; fields: Record<string,string>;
    fingerprint: string; canDispatch: () => boolean;
  }): Promise<string> {
    const approvers = [...new Set(input.approvers)];
    if (!approvers.length || approvers.some(id => !id)) throw notWritten('未配置钉钉审批人');
    const response = await this.workflow('POST', INSTANCES, {
      processCode: required(input.processCode, '独立补卡审批模板'),
      originatorUserId: required(input.originator, '申请人'),
      approvers: [{actionType: approvers.length > 1 ? 'OR' : 'NONE', userIds: approvers}],
      formComponentValues: Object.entries(input.fields).map(([name,value]) => ({name,value})),
    }, true, undefined, 'supplementInteractive', input.fingerprint, input.canDispatch);
    const id = str(response.instanceId || obj(response.result).instanceId);
    if (!/^[a-zA-Z0-9._:-]{1,180}$/.test(id)) throw unknown('钉钉补卡审批发起结果待核对');
    return id;
  }

  async getNativeApproval(
    instanceId: string,
    options: DingTalkReadOptions & {
      proof?: DingTalkNativeApprovalProof;
      expectedProcessCode?: string;
    } = {},
  ): Promise<DingTalkNativeApproval> {
    required(instanceId, '钉钉审批单号');
    const credentialKey = credentialFingerprint(credentials('workflow'));
    const response = await this.workflow(
      'GET',
      INSTANCES,
      undefined,
      false,
      { processInstanceId: instanceId },
      budgetFor(options),
      credentialKey,
    );
    const item = obj(response.result);
    const originatorUserId = str(item.originatorUserId);
    const status = upper(item.status);
    if (
      !originatorUserId ||
      !status ||
      (item.processInstanceId != null &&
        str(item.processInstanceId) !== instanceId)
    ) {
      throw notWritten('钉钉审批详情缺少可核验的来源或状态');
    }
    const membership = this.membership.get(credentialKey + ':' + instanceId);
    const activeMembership =
      membership && membership.expires >= Date.now() ? membership : undefined;
    const savedProof = options.proof;
    const savedCode =
      savedProof?.instanceId === instanceId &&
      savedProof.credentialFingerprint === credentialKey
        ? str(savedProof.processCode)
        : '';
    const candidates = new Set(
      [str(item.processCode), activeMembership?.processCode, savedCode].filter(
        Boolean,
      ),
    );
    const [candidate = ''] = candidates;
    const processCode =
      candidates.size !== 1 ||
      (activeMembership && !activeMembership.processCode) ||
      (options.expectedProcessCode && options.expectedProcessCode !== candidate)
        ? ''
        : candidate;
    const evidenceCount = nativePhotoCount(item.formComponentValues);
    return {
      instanceId,
      ...(processCode
        ? {
            proof: {
              instanceId,
              processCode,
              credentialFingerprint: credentialKey,
            },
          }
        : {}),
      originatorUserId,
      processCode,
      status,
      result: decisionValue(item.result),
      title: str(item.title),
      createTime: localDateTime(item.createTime),
      detailUrl: nativeDetailUrl(item.url),
      ...(evidenceCount !== undefined && { nativeEvidenceCount: evidenceCount }),
      tasks: Array.isArray(item.tasks)
        ? item.tasks
            .map((raw) => {
              const task = obj(raw);
              return {
                taskId: numericId(task.taskId ?? task.taskid),
                userId: str(task.userId ?? task.userid),
                status: upper(task.taskStatus ?? task.status),
                result: decisionValue(task.taskResult ?? task.result),
              };
            })
            .filter((task) => task.taskId && task.userId)
        : [],
      formValues: Array.isArray(item.formComponentValues)
        ? item.formComponentValues.map((raw) => {
            const form = obj(raw);
            return {
              id: str(form.id),
              name: str(form.name),
              value: str(form.value),
              extValue: str(form.extValue),
            };
          })
        : [],
    };
  }

  async executeNativeTask(input: {
    instanceId: string;
    taskId: string;
    actionerUserId: string;
    originatorUserId?: string;
    processCode: string;
    decision: Decision;
    remark?: string;
    proof?: DingTalkNativeApprovalProof;
    canDispatch?: () => boolean;
    matchesForm?: (current: DingTalkNativeApproval) => boolean;
  }): Promise<DingTalkNativeApproval> {
    const taskId = numericId(input.taskId);
    required(input.processCode, '钉钉补卡模板');
    if (
      !taskId ||
      !input.actionerUserId ||
      !['agree', 'refuse'].includes(input.decision)
    ) {
      throw notWritten('钉钉审批操作参数无效');
    }
    if (input.proof && (
      input.proof.instanceId !== input.instanceId ||
      input.proof.processCode !== input.processCode ||
      input.proof.credentialFingerprint !== credentialFingerprint(credentials('workflow'))
    )) throw notWritten('钉钉应用或原单来源已变更，请先重新核对原单');
    const sameTask = (record: DingTalkNativeApproval) => {
      if (record.instanceId !== input.instanceId || record.processCode !== input.processCode ||
        (input.originatorUserId !== undefined && record.originatorUserId !== input.originatorUserId) ||
        (input.proof && record.proof?.credentialFingerprint !== input.proof.credentialFingerprint)) return;
      const matches = record.tasks.filter(task => task.taskId === taskId);
      if (matches.length === 1 && matches[0].userId === input.actionerUserId) return matches[0];
    };
    const before = await this.getNativeApproval(input.instanceId, {
      proof: input.proof,
      expectedProcessCode: input.processCode,
    });
    const selected = sameTask(before);
    if (input.matchesForm && !input.matchesForm(before)) {
      throw notWritten('钉钉原单内容已变化，请刷新后重新核对');
    }
    if (selected?.status === 'COMPLETED' && selected.result === input.decision)
      return before;
    if (before.status !== 'RUNNING' || selected?.status !== 'RUNNING' ||
      (selected.result && selected.result !== 'none')) {
      throw notWritten('钉钉当前无此本人待办，请刷新或打开钉钉原单核对');
    }
    try {
      const data = await this.workflow(
        'POST',
        INSTANCES + '/execute',
        {
          processInstanceId: input.instanceId,
          taskId: Number(taskId),
          actionerUserId: input.actionerUserId,
          result: input.decision,
          remark: input.remark,
        },
        true,
        undefined,
        'supplementInteractive',
        before.proof?.credentialFingerprint,
        input.canDispatch,
      );
      if (data.result !== true) throw unknown('钉钉未返回明确的审批回执');
    } catch (error) {
      if (
        !(error instanceof DingTalkCorrectionGatewayError) ||
        error.outcome === 'not-written'
      )
        throw error;
    }
    let after: DingTalkNativeApproval;
    try {
      after = await this.getNativeApproval(input.instanceId, {
        proof: before.proof,
        expectedProcessCode: input.processCode,
      });
    } catch (error) {
      throw new DingTalkCorrectionGatewayError('unknown', '审批已尝试提交，暂无法向钉钉核验，请勿重复提交',
        error instanceof DingTalkApiBudgetError ? error : undefined);
    }
    const updated = sameTask(after);
    if (updated?.status === 'COMPLETED' && updated.result === input.decision)
      return after;
    throw unknown('审批已尝试提交，钉钉暂未返回该待办的审批结果，请勿重复提交');
  }

  async createFlowInstance(input: {
    processCode: string;
    originatorUserId: string;
    url: string;
    title?: string;
    formValues: Array<{ name: string; value: string; id?: string }>;
  }): Promise<string> {
    const data = await this.workflow(
      'POST',
      CENTRE + '/instances',
      {
        processCode: required(input.processCode, '全景补卡流程中心模板'),
        originatorUserId: required(
          input.originatorUserId,
          '补卡申请人钉钉账号',
        ),
        url: httpsUrl(input.url),
        title: input.title || '全景补卡申请',
        formComponentValueList: input.formValues,
      },
      true,
    );
    const id = str(obj(data.result).processInstanceId);
    if (!id) throw unknown('创建钉钉审批实例未返回单号，请核对后再处理');
    return id;
  }

  async createFlowTask(input: {
    instanceId: string;
    activityId: string;
    userId: string;
    url: string;
    customData?: string;
  }): Promise<string> {
    const data = await this.workflow(
      'POST',
      CENTRE + '/tasks',
      {
        processInstanceId: required(input.instanceId, '钉钉流程中心单号'),
        activityId: required(input.activityId, '补卡节点编号'),
        tasks: [
          {
            userId: required(input.userId, '补卡审批人钉钉账号'),
            url: httpsUrl(input.url),
            customData: input.customData,
          },
        ],
      },
      true,
    );
    const matches = Array.isArray(data.result)
      ? data.result.map(obj).filter((task) => task.userId === input.userId)
      : [];
    const taskId = matches.length === 1 ? numericId(matches[0].taskId) : '';
    if (!taskId)
      throw unknown('钉钉没有返回对应审批人的待办编号，请核对后再处理');
    return taskId;
  }

  async completeFlowTask(input: {
    instanceId: string;
    taskId: string;
    decision: Decision | 'cancel';
  }): Promise<void> {
    const taskId = numericId(input.taskId);
    if (!taskId) throw notWritten('钉钉流程中心待办编号无效');
    const data = await this.workflow(
      'PUT',
      CENTRE + '/tasks',
      {
        processInstanceId: required(input.instanceId, '钉钉流程中心单号'),
        tasks: [
          {
            taskId: Number(taskId),
            ...flowCompletion(input.decision, 'CANCELED'),
          },
        ],
      },
      true,
    );
    if (data.success !== true) throw unknown('钉钉待办状态未返回明确回执');
  }

  async completeFlowInstance(input: {
    instanceId: string;
    decision: Decision | 'cancel';
  }): Promise<void> {
    const data = await this.workflow(
      'PUT',
      CENTRE + '/instances',
      {
        processInstanceId: required(input.instanceId, '钉钉流程中心单号'),
        ...flowCompletion(input.decision, 'TERMINATED'),
      },
      true,
    );
    if (data.success !== true) throw unknown('钉钉审批状态未返回明确回执');
  }

  async writeApprovedCorrection(
    input: DingTalkApprovedCorrection & { url: string },
    canDispatch?: () => boolean,
  ): Promise<void> {
    const punchId = numericId(input.punchId);
    if (!punchId) throw notWritten('钉钉补卡卡点无效');
    correctionReadWindow(input);
    const data = {
      userid: required(input.userId, '补卡人钉钉账号'),
      approve_id: required(input.approveId, '全景补卡业务编号'),
      punch_id: Number(punchId),
      work_date: input.workDate,
      punch_check_time: localDateTime(input.punchCheckTime),
      user_check_time: localDateTime(input.userCheckTime),
      jump_url: httpsUrl(input.url),
      tag_name: '补卡',
    };
    this.invalidatePunchPoints(input.userId, input.workDate);
    try {
      await this.attendance('/topapi/attendance/approve/check', data, true, 'supplementInteractive', canDispatch);
    } finally {
      this.invalidatePunchPoints(input.userId, input.workDate);
    }
  }

  async verifyApprovedCorrection(
    input: DingTalkApprovedCorrection,
    options: DingTalkReadOptions = {},
  ): Promise<'applied' | 'not-observed'> {
    const punchId = numericId(input.punchId);
    if (!punchId || !input.approveId) throw notWritten('补卡回读参数不完整');
    const { from, to, punchCheckTime, userCheckTime } =
      correctionReadWindow(input);
    const result = await this.attendance(
      '/attendance/listRecord',
      {
        userIds: [required(input.userId, '补卡人钉钉账号')],
        checkDateFrom: localDateTime(from),
        checkDateTo: localDateTime(to),
        isI18n: false,
      },
      false,
      budgetFor(options),
    );
    const rows = array(
      result.recordresult ?? obj(result.result).recordresult,
      '钉钉补卡考勤回读',
    );
    return rows
      .map(obj)
      .some(
        (row) =>
          str(row.userId) === input.userId &&
          str(row.approveId) === input.approveId &&
          numericId(row.planId) === punchId &&
          upper(row.sourceType) === 'APPROVE' &&
          localDateTime(row.workDate).slice(0, 10) === input.workDate &&
          secondEpoch(row.planCheckTime) === punchCheckTime &&
          secondEpoch(row.userCheckTime) === userCheckTime,
      )
      ? 'applied'
      : 'not-observed';
  }

  async cancelApprovedCorrection(input: {
    userId: string;
    approveId: string;
  }): Promise<void> {
    const data = {
      userid: required(input.userId, '补卡人钉钉账号'),
      approve_id: required(input.approveId, '全景补卡业务编号'),
    };
    this.invalidatePunchPoints(input.userId);
    try {
      await this.attendance('/topapi/attendance/approve/cancel', data, true);
    } finally {
      this.invalidatePunchPoints(input.userId);
    }
  }

  private invalidatePunchPoints(userId: string, workDate?: string): void {
    for (const key of new Set([
      ...this.pointCache.keys(),
      ...this.pointRequests.keys(),
    ])) {
      const [, owner, date] = JSON.parse(key) as [string, string, string];
      if (owner !== userId || (workDate && workDate !== date)) continue;
      this.pointCache.delete(key);
      this.pointRequests.delete(key);
    }
  }

  private async scheduleRows(
    userId: string,
    workDate: string,
    budget: Budget,
  ): Promise<Json[]> {
    const dateTime = dayEpoch(workDate);
    const data = await this.attendance(
      '/topapi/attendance/schedule/listbyday',
      {
        op_user_id: userId,
        user_id: userId,
        date_time: dateTime,
      },
      false,
      budget,
    );
    const rows = array(data.result, '钉钉排班');
    return rows
      .map(obj)
      .filter(
        (row) =>
          str(row.user_id) === userId &&
          localDateTime(row.work_date).slice(0, 10) === workDate,
      );
  }

  private rememberMembership(
    key: string,
    id: string,
    processCode: string,
  ): void {
    const mapKey = key + ':' + id;
    const previous = this.membership.get(mapKey);
    if (
      previous &&
      previous.expires >= Date.now() &&
      previous.processCode !== processCode
    )
      processCode = '';
    this.membership.delete(mapKey);
    this.membership.set(mapKey, {
      processCode,
      expires: Date.now() + MEMBERSHIP_TTL,
    });
    if (this.membership.size > MAX_MEMBERSHIP) {
      const first = this.membership.keys().next().value;
      if (first) this.membership.delete(first);
    }
  }

  private async workflow(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body: Json | undefined,
    mutating: boolean,
    params?: Json,
    budget: Budget = 'supplementInteractive',
    expectedCredential?: string,
    canDispatch?: () => boolean,
  ): Promise<Json> {
    const dispatchAllowed = mutating && (expectedCredential || canDispatch)
      ? () => (!expectedCredential || credentialFingerprint(credentials('workflow')) === expectedCredential) &&
        (!canDispatch || canDispatch())
      : undefined;
    assertDispatchAllowed(dispatchAllowed);
    const token = await this.getToken('workflow', expectedCredential);
    const data = await this.request(
      {
        method,
        url: API + path,
        data: body,
        params,
        headers: { 'x-acs-dingtalk-access-token': token },
      },
      mutating,
      token,
      budget,
      dispatchAllowed,
    );
    const code = str(data.code);
    if (
      data.success === false ||
      (code && code !== '0' && data.success !== true)
    ) {
      throw rejected(mutating, data.code);
    }
    return data;
  }

  private async attendance(
    path: string,
    data: Json,
    mutating: boolean,
    budget: Budget = 'supplementInteractive',
    canDispatch?: () => boolean,
  ): Promise<Json> {
    const token = await this.getToken('attendance');
    const result = await this.request(
      {
        method: 'POST',
        url: OAPI + path,
        params: { access_token: token },
        data,
      },
      mutating,
      token,
      budget,
      canDispatch,
    );
    if (['40014', '42001'].includes(str(result.errcode))) {
      this.invalidateToken(token);
      throw notWritten('钉钉应用访问凭证失效，请重新操作');
    }
    if (
      (result.errcode !== 0 && result.errcode !== '0') ||
      result.success === false
    ) {
      throw rejected(mutating, result.errcode);
    }
    return result;
  }

  private invalidateToken(token: string): void {
    for (const [key, cached] of this.tokens) {
      if (cached.value === token) this.tokens.delete(key);
    }
  }

  private async getToken(
    audience: Audience,
    expectedCredential?: string,
  ): Promise<string> {
    const cred = credentials(audience);
    const key = credentialFingerprint(cred);
    if (expectedCredential && key !== expectedCredential) {
      throw notWritten('钉钉应用身份已变更，请先重新核对原单');
    }
    const cached = this.tokens.get(key);
    if (cached && cached.expires > Date.now()) return cached.value;
    const pending = this.tokenRequests.get(key);
    if (pending) return pending;
    const refreshed = this.refreshToken(key, cred);
    this.tokenRequests.set(key, refreshed);
    try {
      return await refreshed;
    } finally {
      this.tokenRequests.delete(key);
    }
  }

  private async refreshToken(key: string, cred: Credentials): Promise<string> {
    const data = await this.request(
      { method: 'POST', url: TOKEN_URL, data: cred },
      false,
    );
    const value = str(data.accessToken);
    const seconds = Number(data.expireIn);
    if (!value || !Number.isFinite(seconds) || seconds <= 0)
      throw notWritten('无法获取钉钉应用访问凭证');
    if (this.tokens.size >= 4) this.tokens.clear();
    this.tokens.set(key, {
      value,
      expires: Date.now() + Math.max(0, seconds - 60) * 1000,
    });
    return value;
  }

  private async request(
    config: {
      method: 'GET' | 'POST' | 'PUT';
      url: string;
      data?: Json;
      params?: Json;
      headers?: Record<string, string>;
    },
    mutating: boolean,
    token?: string,
    budget: Budget = 'supplementInteractive',
    canDispatch?: () => boolean,
  ): Promise<Json> {
    assertDispatchAllowed(canDispatch);
    // Tokens are shared between audiences. Charge only actual refreshes to the common cap.
    await reserveDingTalkApiCalls(config.url === TOKEN_URL ? 'legacyOther' : budget);
    assertDispatchAllowed(canDispatch);
    try {
      const response = await this.httpService.axiosRef.request({
        ...config,
        timeout: REQUEST_TIMEOUT,
        maxRedirects: 0,
      });
      return obj(response.data);
    } catch (error) {
      const response = obj(obj(error).response);
      const code = obj(response.data).code;
      if (response.status === 401 && token) this.invalidateToken(token);
      if (
        ['401', '403', '404'].includes(str(response.status)) ||
        (response.status === 400 && (isDefiniteWriteError(code) ||
          (config.method === 'POST' && config.url === API + INSTANCES && OA_CREATE_REJECTIONS.has(str(code)))))
      ) {
        throw notWritten('钉钉拒绝该请求，请核对账号、模板或应用权限');
      }
      throw mutating
        ? unknown('钉钉请求未收到明确回执，请先核对，不要重复提交')
        : notWritten('钉钉数据暂时无法读取，请稍后再试');
    }
  }
}

function copyPoints(
  points: DingTalkCorrectionPunchPoint[],
): DingTalkCorrectionPunchPoint[] {
  return points.map((point) => ({ ...point }));
}

function budgetFor(options: DingTalkReadOptions): Budget {
  if (options.discovery) return 'supplementDiscovery';
  return options.background ? 'supplementBackground' : 'supplementInteractive';
}

function credentials(audience: Audience): Credentials {
  const read = (k: string) => (process.env[k] || '').trim();
  const workflow = {
    appKey: read('DINGTALK_CORRECTION_WORKFLOW_CLIENT_ID'),
    appSecret: read('DINGTALK_CORRECTION_WORKFLOW_CLIENT_SECRET'),
  };
  const attendance = {
    appKey: read('DINGTALK_ATTENDANCE_CLIENT_ID'),
    appSecret: read('DINGTALK_ATTENDANCE_CLIENT_SECRET'),
  };
  const legacy = {
    appKey: read('DINGTALK_ATTENDANCE_APP_KEY'),
    appSecret: read('DINGTALK_ATTENDANCE_APP_SECRET'),
  };
  const selected =
    audience === 'workflow' && (workflow.appKey || workflow.appSecret)
      ? workflow
      : attendance.appKey || attendance.appSecret
        ? attendance
        : legacy;
  if (!selected.appKey || !selected.appSecret)
    throw notWritten('该钉钉应用身份尚未成对配置');
  return selected;
}

function credentialFingerprint(cred: Credentials): string {
  return createHash('sha256')
    .update(cred.appKey + '\0' + cred.appSecret)
    .digest('hex');
}

function obj(value: unknown): Json {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Json)
    : {};
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw notWritten(label + '返回格式无效');
  return value;
}

function str(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';
}

function nativePhotoCount(raw: unknown): number | undefined {
  if (!Array.isArray(raw)) return undefined;
  const fields = raw.map(obj).filter(field => field.componentType === 'DDPhotoField');
  if (!fields.length) return undefined;
  const photos = new Set<string>();
  for (const field of fields) {
    let value = field.value;
    if (typeof value === 'string') {
      if (!value.trim()) continue;
      try { value = JSON.parse(value); } catch { return undefined; }
    }
    if (!Array.isArray(value)) return undefined;
    for (const photo of value) {
      if (typeof photo !== 'string' || !photo.trim()) return undefined;
      photos.add(photo.trim());
    }
  }
  return photos.size;
}

function upper(value: unknown): string {
  return str(value).toUpperCase();
}

function numericId(value: unknown): string {
  const id = str(value);
  return /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)) ? id : '';
}

function decisionValue(value: unknown): string {
  return str(value).toLowerCase();
}

function required(value: string, label: string): string {
  if (typeof value !== 'string' || !value || value !== value.trim())
    throw notWritten(label + '缺失或无效');
  return value;
}

function epoch(value: unknown): number {
  if (/^\d{13}$/.test(str(value))) {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : 0;
  }
  const text = str(value);
  const isLocal =
    /^\d{4}-\d\d-\d\d(?:[ T]\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?)?$/.test(text);
  const isZoned =
    /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(
      text,
    );
  if (!isLocal && !isZoned) return 0;
  const localText =
    text.length === 10 ? text + 'T00:00:00' : text.replace(' ', 'T');
  const result = Date.parse(isLocal ? localText + '+08:00' : text);
  if (!Number.isFinite(result) || result <= 0) return 0;
  if (
    isLocal &&
    new Date(result + UTC_PLUS_EIGHT)
      .toISOString()
      .slice(0, localText.length) !== localText
  )
    return 0;
  return result;
}

function dayEpoch(value: string): number {
  return /^\d{4}-\d\d-\d\d$/.test(value) ? epoch(value) : 0;
}

function secondEpoch(value: unknown): number {
  return Math.floor(epoch(value) / 1000) * 1000;
}

function localDateTime(value: unknown): string {
  const t = epoch(value);
  return t
    ? new Date(t + UTC_PLUS_EIGHT).toISOString().slice(0, 19).replace('T', ' ')
    : '';
}

function localMidnight(value: number): number {
  return Math.floor((value + UTC_PLUS_EIGHT) / DAY) * DAY - UTC_PLUS_EIGHT;
}

function correctionReadWindow(input: DingTalkApprovedCorrection) {
  const day = dayEpoch(input.workDate);
  const punchCheckTime = secondEpoch(input.punchCheckTime);
  const userCheckTime = secondEpoch(input.userCheckTime);
  if (!day || !punchCheckTime || !userCheckTime)
    throw notWritten('钉钉补卡班次时间无效');
  const days = [
    day,
    localMidnight(punchCheckTime),
    localMidnight(userCheckTime),
  ];
  const from = Math.min(...days);
  const to = Math.max(...days) + DAY - 1000;
  if (to - from >= 3 * DAY) throw notWritten('补卡时间超出可核对的班次范围');
  return { from, to, punchCheckTime, userCheckTime };
}

function httpsUrl(value: string): string {
  const url = safeUrl(value);
  if (!url) throw notWritten('钉钉审批跳转地址必须是 HTTPS');
  return url.href;
}

function safeUrl(value: unknown): URL | undefined {
  try {
    const url = new URL(str(value));
    if (url.protocol === 'https:' && !url.username && !url.password) return url;
  } catch {
    /* invalid link */
  }
}

function nativeDetailUrl(value: unknown): string {
  const url = safeUrl(value);
  return url && /(^|\.)dingtalk\.com$/i.test(url.hostname) && !url.port
    ? url.href
    : '';
}

function flowCompletion(
  decision: Decision | 'cancel',
  canceled: 'CANCELED' | 'TERMINATED',
): Json {
  if (decision === 'cancel') return { status: canceled };
  if (decision === 'agree' || decision === 'refuse')
    return { status: 'COMPLETED', result: decision.toUpperCase() };
  throw notWritten('钉钉审批流转状态不受支持');
}

function isDefiniteWriteError(code: unknown): boolean {
  return /^(needAuth|invalidParameter|invalidAgentId|invalidInstance(?:Id|ExecuteActionerUserId|ExecuteTaskId|ExecuteResult)|aflowProcessNotExist|formContent\.error|integrated\.permission\.error|integrated\.state\.invalid|AccessDenied)$/i.test(
    str(code),
  );
}

function rejected(
  mutating: boolean,
  code: unknown,
): DingTalkCorrectionGatewayError {
  return mutating && !isDefiniteWriteError(code)
    ? unknown('钉钉返回的状态不能确认是否落账，请先核对')
    : notWritten('钉钉接口未能受理，请核对应用权限或数据状态');
}

function notWritten(message: string): DingTalkCorrectionGatewayError {
  return new DingTalkCorrectionGatewayError('not-written', message);
}

function assertDispatchAllowed(canDispatch?: () => boolean) {
  if (canDispatch && !canDispatch()) {
    throw notWritten('钉钉应用范围或审批开关发生变更，请先重新核对原单');
  }
}

function unknown(message: string): DingTalkCorrectionGatewayError {
  return new DingTalkCorrectionGatewayError('unknown', message);
}
