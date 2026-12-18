import type { HttpService } from '@nestjs/axios';
import { DingTalkCorrectionGateway } from '../../server/modules/attendance-correction/dingtalk-correction.gateway';
import {
  DingTalkApiBudgetError,
  reserveDingTalkApiCalls,
} from '../../server/modules/duty-schedule/dingtalk-api-budget';

jest.mock('../../server/modules/duty-schedule/dingtalk-api-budget', () => ({
  ...jest.requireActual(
    '../../server/modules/duty-schedule/dingtalk-api-budget',
  ),
  reserveDingTalkApiCalls: jest.fn(),
}));
const reserve = jest.mocked(reserveDingTalkApiCalls);

type Request = {
  url: string;
  method: string;
  data?: unknown;
  params?: unknown;
  headers?: unknown;
  timeout?: number;
  maxRedirects?: number;
};
const originalEnv = process.env;
const date = '2026-11-30';
const postTime = '2026-12-01 09:03:00';
const checkTime = '2026-12-01 09:00:00';
const proof = {
  userId: 'worker',
  approveId: 'panorama-correction-123',
  punchId: '4101',
  workDate: date,
  punchCheckTime: checkTime,
  userCheckTime: postTime,
};
const nativeAction = {
  instanceId: 'native-1',
  processCode: 'PROC-CORRECTION',
  taskId: '201',
  actionerUserId: 'supervisor',
  decision: 'agree' as const,
};
const nativeResponse = (result: Record<string, unknown> = {}) => ({
  success: true,
  result: {
    originatorUserId: 'worker',
    processCode: 'PROC-CORRECTION',
    status: 'RUNNING',
    title: '补卡申请',
    url: 'https://aflow.dingtalk.com/dingtalk/mobile/homepage.htm?id=native-1',
    tasks: [{ taskId: 201, userId: 'supervisor', taskStatus: 'RUNNING' }],
    ...result,
  },
});

const mockGateway = (business: (req: Request) => unknown) => {
  const request = jest.fn(async (req: Request) => ({
    data: req.url.endsWith('/oauth2/accessToken')
      ? { accessToken: 'pretend-token', expireIn: 7200 }
      : await business(req),
  }));
  return {
    request,
    gateway: new DingTalkCorrectionGateway({
      axiosRef: { request },
    } as unknown as HttpService),
  };
};

beforeEach(() => {
  reserve.mockReset().mockResolvedValue(undefined);
  process.env = {
    ...originalEnv,
    DINGTALK_ATTENDANCE_CLIENT_ID: 'attendance-fixture',
    DINGTALK_ATTENDANCE_CLIENT_SECRET: 'attendance-fixture-secret',
    DINGTALK_CORRECTION_WORKFLOW_CLIENT_ID: 'workflow-fixture',
    DINGTALK_CORRECTION_WORKFLOW_CLIENT_SECRET: 'workflow-fixture-secret',
  };
  jest.useFakeTimers().setSystemTime(new Date('2026-12-01T13:00:00+08:00'));
});

afterEach(() => {
  process.env = originalEnv;
  jest.useRealTimers();
});

it.each([
  [['https://photo.invalid/one'], 1],
  [JSON.stringify(['https://photo.invalid/one', 'https://photo.invalid/two']), 2],
  [[], 0],
  ['', 0],
  ['invalid photo value', undefined],
])('counts only native photo components returned by the original approval', async (value, expected) => {
  const { gateway } = mockGateway(() => nativeResponse({
    formComponentValues: [
      { componentType: 'TextareaField', name: '补卡理由', value: '["https://photo.invalid/unrelated"]' },
      { componentType: 'DDPhotoField', name: '补卡举证（带时间水印的含本人的交接班等图片）', value },
    ],
  }));
  expect((await gateway.getNativeApproval('native-1')).nativeEvidenceCount).toBe(expected);
});

it('leaves the original photo count unknown when DingTalk does not return the photo component', async () => {
  const { gateway } = mockGateway(() => nativeResponse({
    formComponentValues: [{ name: '补卡理由', value: '忘打卡' }],
  }));
  expect((await gateway.getNativeApproval('native-1')).nativeEvidenceCount).toBeUndefined();
});

it('charges one stream connection and one native OA submission with the selected authorized actors', async () => {
  const { gateway, request } = mockGateway(req=>req.url.endsWith('/connections/open') ?
    {endpoint:'wss://wss-open-connection.dingtalk.com/connect',ticket:'fixture'} : {instanceId:'oa_01'});
  const link = await gateway.openCorrectionStream();
  expect(new URL(link.url).searchParams.get('ticket')).toBe('fixture');
  const input = {processCode:'PROC-fixture',originator:'worker',approvers:['A','B','A'],fields:{'全景补卡单号':'local-fixture'},
    canDispatch:()=>true,fingerprint:link.fingerprint};
  expect(await gateway.startCorrectionApproval(input)).toBe('oa_01');
  expect(request.mock.calls.at(-1)?.[0]).toMatchObject({
    method:'POST',url:'https://api.dingtalk.com/v1.0/workflow/processInstances',
    data:{processCode:'PROC-fixture',originatorUserId:'worker',approvers:[{actionType:'OR',userIds:['A','B']}],
      formComponentValues:[{name:'全景补卡单号',value:'local-fixture'}]},
  });
  expect(reserve.mock.calls).toEqual([['supplementBackground'],['legacyOther'],['supplementInteractive']]);
  await expect(gateway.startCorrectionApproval({...input,canDispatch:()=>false})).rejects.toThrow();
  expect(reserve).toHaveBeenCalledTimes(3);
});
it.each([
  'processSetupNoPermission', 'processCodeError', 'processInstanceInvalidParameter',
  'formConverterError', 'illegalComponent', 'targetSelectApproverScopeError', 'targetSelectApproverMissing',
])('treats HTTP 400 %s as definitely refused only for OA creation', async code => {
  const { gateway, request } = mockGateway(() => {
    throw { response: { status: 400, data: { code } } };
  });
  const processCode = 'PROC-fixture';
  await expect(gateway.startCorrectionApproval({
    processCode, originator:'worker', approvers:['A'], fields:{ '全景补卡单号':'fixture' },
    canDispatch:()=>true, fingerprint:gateway.nativeApprovalListFingerprint(processCode)!,
  })).rejects.toMatchObject({ outcome: 'not-written' });
  expect(request.mock.calls.filter(([req]) => req.url.endsWith('/processInstances'))).toHaveLength(1);
  await expect(gateway.cancelApprovedCorrection({ userId:'worker', approveId:proof.approveId }))
    .rejects.toMatchObject({ outcome: 'unknown' });
});
it.each([
  [400, 'serverInternalError'], [502, 'processCodeError'], [429, 'processSetupNoPermission'],
] as const)('retains an uncertain verdict for native creation %i %s', async (status, code) => {
  const { gateway, request } = mockGateway(() => {
    throw { response: { status, data: { code } } };
  });
  const processCode = 'PROC-fixture';
  await expect(gateway.startCorrectionApproval({
    processCode, originator:'worker', approvers:['A'], fields:{ '全景补卡单号':'fixture' },
    canDispatch:()=>true, fingerprint:gateway.nativeApprovalListFingerprint(processCode)!,
  })).rejects.toMatchObject({ outcome: 'unknown' });
  expect(request.mock.calls.filter(([req]) => req.url.endsWith('/processInstances'))).toHaveLength(1);
});
it('does not dispatch an OA action or open a socket after refusal or invalid endpoints',async()=>{
  const { gateway, request } = mockGateway(()=>({endpoint:'wss://dingtalk.com.evil.test',ticket:'fixture'}));
  reserve.mockRejectedValueOnce(new DingTalkApiBudgetError('test','monthly'));
  await expect(gateway.openCorrectionStream()).rejects.toBeInstanceOf(DingTalkApiBudgetError);
  expect(request).not.toHaveBeenCalled();
  await expect(gateway.openCorrectionStream()).rejects.toThrow('地址无效');
});

it('requests only the employee and shift work day, and keeps overnight results paired correctly', async () => {
  const row = {
    user_id: 'worker',
    work_date: '2026-11-30 00:00:00',
    id: 4101,
    check_type: 'OffDuty',
    check_status: 'Timeout',
    is_rest: 'N',
    approve_id: 0,
    plan_check_time: checkTime,
    check_date_time: postTime,
    features: '{"punchId":777}',
  };
  const { gateway, request } = mockGateway(() => ({
    errcode: 0,
    result: [
      row,
      { ...row, user_id: 'someone-else', id: 4102 },
      { ...row, work_date: '2026-12-01 00:00:00', id: 4103 },
      { ...row, id: 4104, is_rest: 'Y' },
      { ...row, id: 4105, approve_id: 'already-approved' },
      { ...row, id: 4106, plan_check_time: '2026-12-01 18:00:00' },
      { ...row, id: 4107, check_status: 'Normal' },
    ],
  }));
  const points = await gateway.listPunchPoints('worker', date);
  expect(
    points.map((point) => [point.punchId, point.eligibleForCorrection]),
  ).toEqual([
    ['4101', true],
    ['4105', false],
    ['4106', false],
    ['4107', false],
  ]);
  expect(points[0]).toMatchObject({
    workDate: date,
    punchCheckTime: checkTime,
    checkType: 'OffDuty',
  });
  expect(request.mock.calls[0][0]).toMatchObject({
    data: { appKey: 'attendance-fixture' },
  });
  expect(request.mock.calls[1][0]).toMatchObject({
    url: 'https://oapi.dingtalk.com/topapi/attendance/schedule/listbyday',
    data: {
      user_id: 'worker',
      op_user_id: 'worker',
      date_time: Date.parse('2026-11-30T00:00:00+08:00'),
    },
    timeout: 3000,
    maxRedirects: 0,
  });
  await expect(
    gateway.listPunchPoints('worker', '2026-11-31'),
  ).rejects.toMatchObject({ outcome: 'not-written' });
  expect(request).toHaveBeenCalledTimes(2);
});

it('paginates native ids in a template and only uses the proven membership for native details without a code', async () => {
  const { gateway, request } = mockGateway((req) => {
    if (req.url.endsWith('/instanceIds/query')) {
      const data = req.data as { nextToken: number };
      return {
        success: true,
        result:
          data.nextToken === 0
            ? { list: ['native-1'], nextToken: '10' }
            : { list: ['native-1', 'native-2'], nextToken: '0' },
      };
    }
    return nativeResponse({
      processCode: undefined,
      url: 'https://evil.example/?https://aflow.dingtalk.com',
    });
  });
  const start = 1795300000000;
  const end = 1795400000000;
  await expect(
    gateway.listNativeApprovalIds('PROC-CORRECTION', start, end, 'worker'),
  ).resolves.toEqual(['native-1', 'native-2']);
  expect(request.mock.calls[1][0]).toMatchObject({
    data: {
      processCode: 'PROC-CORRECTION',
      userIds: ['worker'],
      startTime: start,
      endTime: end,
      nextToken: 0,
      maxResults: 20,
    },
  });
  expect(request.mock.calls[2][0]).toMatchObject({ data: { nextToken: 10 } });
  await expect(gateway.getNativeApproval('native-2')).resolves.toMatchObject({
    processCode: 'PROC-CORRECTION',
    detailUrl: '',
  });
  await expect(gateway.getNativeApproval('unseen')).resolves.toMatchObject({
    processCode: '',
  });
});

it('fails closed on a repeated cursor instead of remembering partial scope', async () => {
  const { gateway } = mockGateway((req) =>
    req.method === 'POST'
      ? { success: true, result: { list: ['native-1'], nextToken: '10' } }
      : nativeResponse({ processCode: undefined }),
  );
  await expect(
    gateway.listNativeApprovalIds(
      'PROC-CORRECTION',
      1795300000000,
      1795400000000,
    ),
  ).rejects.toMatchObject({ outcome: 'not-written' });
  await expect(gateway.getNativeApproval('native-1')).resolves.toMatchObject({
    processCode: '',
  });
});

it('does not execute a cross-user or cross-template action even if the remote instance exists', async () => {
  const { gateway, request } = mockGateway(() => nativeResponse());
  await expect(
    gateway.executeNativeTask({
      ...nativeAction,
      actionerUserId: 'another-supervisor',
    }),
  ).rejects.toMatchObject({ outcome: 'not-written' });
  await expect(
    gateway.executeNativeTask({ ...nativeAction, processCode: 'PROC-OTHER' }),
  ).rejects.toMatchObject({ outcome: 'not-written' });
  expect(
    request.mock.calls.filter(([req]) => req.url.endsWith('/execute')),
  ).toHaveLength(0);
});

it('does not approve a form that changed after the card was sent', async () => {
  const { gateway, request } = mockGateway(() => nativeResponse());
  await expect(gateway.executeNativeTask({ ...nativeAction, matchesForm: () => false }))
    .rejects.toMatchObject({ outcome: 'not-written' });
  expect(request.mock.calls.some(([req]) => req.url.endsWith('/execute'))).toBe(false);
});

it('reconciles a lost HTTP receipt by re-reading the original task and never replays it', async () => {
  let sent = false;
  const { gateway, request } = mockGateway((req) => {
    if (req.url.endsWith('/execute')) {
      sent = true;
      throw Object.assign(
        new Error('contains arbitrary private transport diagnostic'),
        { code: 'ECONNABORTED' },
      );
    }
    return sent
      ? nativeResponse({
          tasks: [
            {
              taskId: 201,
              userId: 'supervisor',
              taskStatus: 'COMPLETED',
              taskResult: 'AGREE',
            },
            { taskId: 202, userId: 'next-supervisor', taskStatus: 'RUNNING' },
          ],
        })
      : nativeResponse();
  });
  await expect(gateway.executeNativeTask(nativeAction)).resolves.toMatchObject({
    status: 'RUNNING',
    result: '',
  });
  await expect(gateway.executeNativeTask(nativeAction)).resolves.toMatchObject({
    status: 'RUNNING',
  });
  const write = request.mock.calls.filter(([req]) =>
    req.url.endsWith('/execute'),
  );
  expect(write).toHaveLength(1);
  expect(write[0][0]).toMatchObject({
    data: {
      processInstanceId: 'native-1',
      actionerUserId: 'supervisor',
      taskId: 201,
      result: 'agree',
    },
  });
});

it('does not call an unchanged native task complete or report an external timeout as definitely unwritten', async () => {
  const { gateway, request } = mockGateway((req) =>
    req.url.endsWith('/execute')
      ? { result: true, success: true }
      : nativeResponse(),
  );
  await expect(gateway.executeNativeTask(nativeAction)).rejects.toMatchObject({
    outcome: 'unknown',
    message: expect.stringContaining('暂未返回该待办'),
  });
  expect(
    request.mock.calls.filter(([req]) => req.url.endsWith('/execute')),
  ).toHaveLength(1);
});

it('uses the workflow identity only for flow centre writes and mirrors known task/instance ids', async () => {
  const { gateway, request } = mockGateway((req) => {
    if (req.method === 'PUT') return { success: true };
    return req.url.endsWith('/instances')
      ? { result: { processInstanceId: 'flow-centre-1' } }
      : { success: true, result: [{ taskId: 2201, userId: 'supervisor' }] };
  });
  const url = 'https://panorama.example/attendance-correction?id=1';
  const formValues = [{ name: '补卡说明', value: '隔离测试' }];
  const flowId = await gateway.createFlowInstance({
    processCode: 'PROC-PANORAMA',
    originatorUserId: 'worker',
    url,
    formValues,
  });
  const taskId = await gateway.createFlowTask({
    instanceId: flowId,
    userId: 'supervisor',
    activityId: 'supervisor-1',
    url,
  });
  await gateway.completeFlowTask({
    instanceId: flowId,
    taskId,
    decision: 'agree',
  });
  await gateway.completeFlowInstance({
    instanceId: flowId,
    decision: 'cancel',
  });
  expect(request.mock.calls.map(([req]) => req)).toMatchObject([
    { data: { appKey: 'workflow-fixture' } },
    {
      method: 'POST',
      data: {
        processCode: 'PROC-PANORAMA',
        formComponentValueList: formValues,
        url,
      },
    },
    {
      method: 'POST',
      data: {
        activityId: 'supervisor-1',
        processInstanceId: 'flow-centre-1',
        tasks: [{ userId: 'supervisor', url }],
      },
    },
    {
      method: 'PUT',
      data: {
        processInstanceId: 'flow-centre-1',
        tasks: [{ taskId: 2201, status: 'COMPLETED', result: 'AGREE' }],
      },
    },
    {
      method: 'PUT',
      data: { processInstanceId: 'flow-centre-1', status: 'TERMINATED' },
    },
  ]);
});

it('preserves exact cross-night write values and confirms only the correlated approved attendance record', async () => {
  const readback = {
    userId: 'worker',
    approveId: proof.approveId,
    planId: 4101,
    sourceType: 'APPROVE',
    workDate: Date.parse('2026-11-30T00:00:00+08:00'),
    planCheckTime: Date.parse('2026-12-01T09:00:00+08:00'),
    userCheckTime: Date.parse('2026-12-01T09:03:00+08:00'),
  };
  let found = false;
  const { gateway, request } = mockGateway((req) =>
    req.url.endsWith('/listRecord')
      ? {
          errcode: 0,
          recordresult: [
            { ...readback, approveId: 'another-approval' },
            { ...readback, sourceType: 'USER' },
            { ...readback, ...(found ? {} : { planId: 4102 }) },
          ],
        }
      : { errcode: 0 },
  );
  await gateway.writeApprovedCorrection({
    ...proof,
    url: 'https://panorama.example/attendance-correction?id=1',
  });
  await expect(gateway.verifyApprovedCorrection(proof)).resolves.toBe(
    'not-observed',
  );
  found = true;
  await expect(gateway.verifyApprovedCorrection(proof)).resolves.toBe(
    'applied',
  );
  await gateway.cancelApprovedCorrection({
    userId: 'worker',
    approveId: proof.approveId,
  });
  expect(request.mock.calls[1][0]).toMatchObject({
    url: 'https://oapi.dingtalk.com/topapi/attendance/approve/check',
    data: {
      userid: 'worker',
      approve_id: proof.approveId,
      punch_id: 4101,
      work_date: date,
      punch_check_time: checkTime,
      user_check_time: postTime,
    },
  });
  expect(request.mock.calls[2][0]).toMatchObject({
    data: {
      userIds: ['worker'],
      checkDateFrom: '2026-11-30 00:00:00',
      checkDateTo: '2026-12-01 23:59:59',
    },
  });
  expect(request.mock.calls[4][0]).toMatchObject({
    url: 'https://oapi.dingtalk.com/topapi/attendance/approve/cancel',
    data: { userid: 'worker', approve_id: proof.approveId },
  });
});

it('holds ambiguous attendance writes and rejects unsafe destination links before posting', async () => {
  const { gateway, request } = mockGateway(() => ({}));
  await expect(
    gateway.writeApprovedCorrection({ ...proof, url: 'javascript:void(0)' }),
  ).rejects.toMatchObject({ outcome: 'not-written' });
  expect(request).not.toHaveBeenCalled();
  await expect(
    gateway.writeApprovedCorrection({
      ...proof,
      url: 'https://panorama.example/',
    }),
  ).rejects.toMatchObject({ outcome: 'unknown' });
  expect(
    request.mock.calls.filter(([req]) => req.url.endsWith('/approve/check')),
  ).toHaveLength(1);
});

it('shares the fallback attendance token but refuses mixed or incomplete identity pairs', async () => {
  delete process.env.DINGTALK_CORRECTION_WORKFLOW_CLIENT_SECRET;
  const { gateway, request } = mockGateway((req) =>
    req.url.endsWith('/listbyday')
      ? { errcode: 0, result: [] }
      : nativeResponse(),
  );
  await expect(gateway.getNativeApproval('native-1')).rejects.toMatchObject({
    outcome: 'not-written',
  });
  expect(request).not.toHaveBeenCalled();
  delete process.env.DINGTALK_CORRECTION_WORKFLOW_CLIENT_ID;
  await Promise.all([
    gateway.listPunchPoints('worker', date),
    gateway.getNativeApproval('native-1'),
  ]);
  expect(
    request.mock.calls.filter(([req]) => req.url.endsWith('/accessToken')),
  ).toHaveLength(1);
});

it('does not replay an action after an authentication rejection and refreshes the token on a new read', async () => {
  const { gateway, request } = mockGateway((req) => {
    if (req.url.endsWith('/execute')) throw { response: { status: 401 } };
    return nativeResponse();
  });
  await expect(gateway.executeNativeTask(nativeAction)).rejects.toMatchObject({
    outcome: 'not-written',
  });
  await expect(gateway.getNativeApproval('native-1')).resolves.toMatchObject({
    status: 'RUNNING',
  });
  expect(
    request.mock.calls.filter(([req]) => req.url.endsWith('/execute')),
  ).toHaveLength(1);
  expect(
    request.mock.calls.filter(([req]) => req.url.endsWith('/accessToken')),
  ).toHaveLength(2);
});

it('does not turn second timestamps into dates in 1970 or drop valid seconds during readback', async () => {
  const { gateway, request } = mockGateway(() => ({
    errcode: 0,
    recordresult: [
      {
        userId: 'worker',
        approveId: proof.approveId,
        planId: 4101,
        sourceType: 'APPROVE',
        workDate: Date.parse('2026-11-30T00:00:00+08:00'),
        planCheckTime: Date.parse('2026-12-01T09:00:00.753+08:00'),
        userCheckTime: Date.parse('2026-12-01T09:03:00.337+08:00'),
      },
    ],
  }));
  await expect(
    gateway.verifyApprovedCorrection({ ...proof, userCheckTime: '1796086980' }),
  ).rejects.toMatchObject({ outcome: 'not-written' });
  expect(request).not.toHaveBeenCalled();
  await expect(gateway.verifyApprovedCorrection(proof)).resolves.toBe(
    'applied',
  );
});

it('does not trust a native instance reported under two different templates', async () => {
  const { gateway } = mockGateway((req) =>
    req.method === 'POST'
      ? { success: true, result: { list: ['native-1'] } }
      : nativeResponse(),
  );
  await gateway.listNativeApprovalIds(
    'PROC-CORRECTION',
    1795300000000,
    1795400000000,
  );
  await gateway.listNativeApprovalIds(
    'PROC-OTHER',
    1795300000000,
    1795400000000,
  );
  await expect(gateway.getNativeApproval('native-1')).resolves.toMatchObject({
    processCode: '',
  });
  await expect(gateway.executeNativeTask(nativeAction)).rejects.toMatchObject({
    outcome: 'not-written',
  });
});

it('deduplicates user lookups, bypasses cached card points for fresh checks, and expires the cache after two minutes', async () => {
  let resultStatus = 'Timeout';
  const { gateway, request } = mockGateway(() => ({
    errcode: 0,
    result: [
      {
        user_id: 'worker',
        work_date: date,
        plan_check_time: checkTime,
        id: 4101,
        check_type: 'OffDuty',
        check_status: resultStatus,
      },
    ],
  }));
  const [a, b] = await Promise.all([
    gateway.listPunchPoints('worker', date),
    gateway.listPunchPoints('worker', date),
  ]);
  expect(a[0].eligibleForCorrection).toBe(true);
  expect(b[0].eligibleForCorrection).toBe(true);
  a[0].eligibleForCorrection = false;
  await expect(gateway.listPunchPoints('worker', date)).resolves.toMatchObject([
    { eligibleForCorrection: true },
  ]);
  expect(request).toHaveBeenCalledTimes(2); // token and one schedule read
  resultStatus = 'Normal';
  await expect(
    gateway.listPunchPoints('worker', date, { fresh: true }),
  ).resolves.toMatchObject([{ eligibleForCorrection: false }]);
  expect(request).toHaveBeenCalledTimes(3);
  jest.advanceTimersByTime(120_001);
  await gateway.listPunchPoints('worker', date);
  expect(request).toHaveBeenCalledTimes(4);
  expect(reserve).toHaveBeenCalledTimes(4);
});

it('does not reuse a card-point result across credential change, write, or cancelled mutation', async () => {
  let reads = 0;
  const { gateway, request } = mockGateway((req) => {
    if (req.url.endsWith('/listbyday')) {
      reads++;
      return { errcode: 0, result: [] };
    }
    if (req.url.endsWith('/approve/cancel')) throw new Error('timeout');
    return { errcode: 0 };
  });
  await gateway.listPunchPoints('worker', date);
  process.env.DINGTALK_ATTENDANCE_CLIENT_SECRET = 'rotated-fixture';
  await gateway.listPunchPoints('worker', date);
  await gateway.writeApprovedCorrection({
    ...proof,
    url: 'https://panorama.example/',
  });
  await gateway.listPunchPoints('worker', date);
  await expect(
    gateway.cancelApprovedCorrection({
      userId: 'worker',
      approveId: proof.approveId,
    }),
  ).rejects.toMatchObject({ outcome: 'unknown' });
  await gateway.listPunchPoints('worker', date);
  expect(reads).toBe(4);
  expect(reserve).toHaveBeenCalledTimes(request.mock.calls.length);
});

it('lets a later schedule lookup retry a failed read without caching the failure', async () => {
  let reads = 0;
  const { gateway } = mockGateway(() => {
    reads++;
    if (reads === 1) throw new Error('fixture outage');
    return { errcode: 0, result: [] };
  });
  await expect(gateway.listPunchPoints('worker', date)).rejects.toMatchObject({
    outcome: 'not-written',
  });
  await expect(gateway.listPunchPoints('worker', date)).resolves.toEqual([]);
  expect(reads).toBe(2);
});

it('meters token refresh, discovery list and detail, live event and interactive reads separately', async () => {
  const { gateway, request } = mockGateway((req) =>
    req.url.endsWith('/instanceIds/query')
      ? { success: true, result: { list: ['native-1'] } }
      : nativeResponse(),
  );
  await gateway.listNativeApprovalIds(
    'PROC-CORRECTION',
    1795300000000,
    1795400000000,
  );
  await gateway.getNativeApproval('native-1', { background: true, discovery: true });
  await gateway.getNativeApproval('native-1', { background: true });
  await gateway.getNativeApproval('native-1');
  expect(request).toHaveBeenCalledTimes(5);
  expect(request.mock.calls.every(([req]) => req.maxRedirects === 0)).toBe(true);
  expect(reserve.mock.calls.map(([bucket]) => bucket)).toEqual([
    'legacyOther',
    'supplementDiscovery',
    'supplementDiscovery',
    'supplementBackground',
    'supplementInteractive',
  ]);
});

it('blocks the token request at the shared cap, then coalesces concurrent workflow refreshes', async () => {
  const { gateway, request } = mockGateway(() => nativeResponse());
  reserve.mockRejectedValueOnce(new DingTalkApiBudgetError('cap','monthly'));
  await expect(gateway.getNativeApproval('native-1')).rejects.toMatchObject({ code:'monthly' });
  expect(request).not.toHaveBeenCalled();
  await Promise.all([gateway.getNativeApproval('native-1'), gateway.getNativeApproval('native-2')]);
  expect(request.mock.calls.filter(([req]) => req.url.endsWith('/accessToken'))).toHaveLength(1);
  expect(reserve.mock.calls.map(([bucket])=>bucket)).toEqual([
    'legacyOther', 'legacyOther', 'supplementInteractive', 'supplementInteractive',
  ]);
});

it('uses saved exact membership proof after restart without storing task state or rescanning the list', async () => {
  const seeded = mockGateway((req) =>
    req.url.endsWith('/instanceIds/query')
      ? { success: true, result: { list: ['native-1'] } }
      : nativeResponse({ processCode: undefined }),
  );
  await seeded.gateway.listNativeApprovalIds(
    'PROC-CORRECTION',
    1795300000000,
    1795400000000,
  );
  const persisted = (await seeded.gateway.getNativeApproval('native-1')).proof;
  expect(persisted).toMatchObject({
    instanceId: 'native-1',
    processCode: 'PROC-CORRECTION',
    credentialFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  let sent = false;
  const restored = mockGateway((req) => {
    if (req.url.endsWith('/execute')) {
      sent = true;
      return { success: true, result: true };
    }
    return nativeResponse({
      processCode: undefined,
      ...(sent
        ? {
            tasks: [
              {
                taskId: 201,
                userId: 'supervisor',
                taskStatus: 'COMPLETED',
                taskResult: 'agree',
              },
            ],
          }
        : {}),
    });
  });
  const result = await restored.gateway.executeNativeTask({
    ...nativeAction,
    proof: persisted,
  });
  expect(result.proof).toEqual(persisted);
  expect(restored.request.mock.calls.map(([req]) => req.url)).toEqual([
    'https://api.dingtalk.com/v1.0/oauth2/accessToken',
    'https://api.dingtalk.com/v1.0/workflow/processInstances',
    'https://api.dingtalk.com/v1.0/workflow/processInstances/execute',
    'https://api.dingtalk.com/v1.0/workflow/processInstances',
  ]);
});

it('rejects saved proof for a different instance, credential, template, or explicit conflicting provider code', async () => {
  const seeded = mockGateway(() => nativeResponse());
  const persisted = (await seeded.gateway.getNativeApproval('native-1')).proof!;
  const noCode = mockGateway(() => nativeResponse({ processCode: undefined }));
  await expect(
    noCode.gateway.executeNativeTask({
      ...nativeAction,
      instanceId: 'other-instance',
      proof: persisted,
    }),
  ).rejects.toMatchObject({ outcome: 'not-written' });
  await expect(
    noCode.gateway.executeNativeTask({
      ...nativeAction,
      processCode: 'PROC-OTHER',
      proof: persisted,
    }),
  ).rejects.toMatchObject({ outcome: 'not-written' });
  const conflicting = mockGateway(() =>
    nativeResponse({ processCode: 'PROC-OTHER' }),
  );
  await expect(
    conflicting.gateway.executeNativeTask({
      ...nativeAction,
      proof: persisted,
    }),
  ).rejects.toMatchObject({ outcome: 'not-written' });
  process.env.DINGTALK_CORRECTION_WORKFLOW_CLIENT_SECRET =
    'rotated-fixture-secret';
  await expect(
    noCode.gateway.executeNativeTask({ ...nativeAction, proof: persisted }),
  ).rejects.toMatchObject({ outcome: 'not-written' });
  expect(
    [...conflicting.request.mock.calls, ...noCode.request.mock.calls].filter(
      ([req]) => req.url.endsWith('/execute'),
    ),
  ).toHaveLength(0);
});

it('preserves budget refusal before native POST as no write, but a refused post-write readback is unknown', async () => {
  const denied = Object.assign(
    Object.create(DingTalkApiBudgetError.prototype),
    { message: 'fixture budget exhausted' },
  );
  const { gateway, request } = mockGateway((req) =>
    req.url.endsWith('/execute')
      ? { success: true, result: true }
      : nativeResponse(),
  );
  await gateway.getNativeApproval('native-1'); // warm only the fake app token
  reserve.mockResolvedValueOnce(undefined).mockRejectedValueOnce(denied);
  await expect(gateway.executeNativeTask(nativeAction)).rejects.toBe(denied);
  expect(
    request.mock.calls.filter(([req]) => req.url.endsWith('/execute')),
  ).toHaveLength(0);
  reserve
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(denied);
  await expect(gateway.executeNativeTask(nativeAction)).rejects.toMatchObject({
    outcome: 'unknown',
    verificationBudget: denied,
  });
  expect(
    request.mock.calls.filter(([req]) => req.url.endsWith('/execute')),
  ).toHaveLength(1);
});

it('does not execute a task returned for a different applicant, ambiguous task ID, or inconsistent status', async () => {
  const otherOwner = mockGateway(() => nativeResponse({ originatorUserId: 'other-worker' }));
  const duplicate = mockGateway(() => nativeResponse({
    tasks: [
      { taskId: 201, userId: 'supervisor', taskStatus: 'RUNNING' },
      { taskId: 201, userId: 'other-supervisor', taskStatus: 'RUNNING' },
    ],
  }));
  const alreadyDecided = mockGateway(() => nativeResponse({
    tasks: [{ taskId: 201, userId: 'supervisor', taskStatus: 'RUNNING', taskResult: 'agree' }],
  }));
  for (const { gateway, request } of [otherOwner, duplicate, alreadyDecided]) {
    await expect(gateway.executeNativeTask({
      ...nativeAction, originatorUserId: 'worker',
    })).rejects.toMatchObject({ outcome: 'not-written' });
    expect(request.mock.calls.some(([req]) => req.url.endsWith('/execute'))).toBe(false);
  }
});

it('does not dispatch an old admitted task under a rotated credential even if detail has an explicit template', async () => {
  const mock = mockGateway(() => nativeResponse());
  const originalProof = (await mock.gateway.getNativeApproval(nativeAction.instanceId)).proof!;
  mock.request.mockClear();
  process.env.DINGTALK_CORRECTION_WORKFLOW_CLIENT_SECRET = 'rotated-fixture-secret';
  await expect(mock.gateway.executeNativeTask({
    ...nativeAction, proof: originalProof,
  })).rejects.toMatchObject({ outcome: 'not-written' });
  expect(mock.request).not.toHaveBeenCalled();
});

it('honors a scope or write-switch change while the fresh original detail is being read', async () => {
  let allowed = true;
  const { gateway, request } = mockGateway(() => {
    allowed = false;
    return nativeResponse();
  });
  await expect(gateway.executeNativeTask({
    ...nativeAction, canDispatch: () => allowed,
  })).rejects.toMatchObject({ outcome: 'not-written' });
  expect(reserve.mock.calls).toEqual([['legacyOther'], ['supplementInteractive']]);
  expect(request.mock.calls.some(([req]) => req.url.endsWith('/execute'))).toBe(false);
});

it('checks the scope again after waiting for a refreshed workflow token', async () => {
  let authorized = true;
  let tokens = 0;
  const request = jest.fn(async (req: Request) => {
    if (req.url.endsWith('/oauth2/accessToken')) {
      if (++tokens === 2) authorized = false;
      return { data: { accessToken: 'fixture-token', expireIn: 7200 } };
    }
    jest.setSystemTime(Date.now() + 3 * 60 * 60_000);
    return { data: nativeResponse() };
  });
  const gateway = new DingTalkCorrectionGateway({ axiosRef: { request } } as unknown as HttpService);
  await expect(gateway.executeNativeTask({ ...nativeAction, canDispatch: () => authorized }))
    .rejects.toMatchObject({ outcome: 'not-written' });
  expect(tokens).toBe(2);
  expect(reserve.mock.calls).toEqual([['legacyOther'], ['supplementInteractive'], ['legacyOther']]);
  expect(request.mock.calls.some(([req]) => req.url.endsWith('/execute'))).toBe(false);
});

it('does not reach HTTP if the workflow credential changes during asynchronous POST quota reservation', async () => {
  const { gateway, request } = mockGateway(() => nativeResponse());
  reserve.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
    process.env.DINGTALK_CORRECTION_WORKFLOW_CLIENT_SECRET = 'rotated-fixture-secret';
  });
  await expect(gateway.executeNativeTask(nativeAction)).rejects.toMatchObject({ outcome: 'not-written' });
  expect(reserve).toHaveBeenCalledTimes(3);
  expect(request.mock.calls.some(([req]) => req.url.endsWith('/execute'))).toBe(false);
});

it('does not cache a card-point read that started before a correction write', async () => {
  let release!: (data: unknown) => void;
  let started!: () => void;
  const readStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const stale = new Promise<unknown>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  const { gateway } = mockGateway((req) => {
    if (!req.url.endsWith('/listbyday')) return { errcode: 0 };
    if (++reads === 1) {
      started();
      return stale;
    }
    return { errcode: 0, result: [] };
  });
  const pending = gateway.listPunchPoints('worker', date);
  await readStarted;
  await gateway.writeApprovedCorrection({
    ...proof,
    url: 'https://panorama.example/',
  });
  release({
    errcode: 0,
    result: [
      {
        user_id: 'worker',
        work_date: date,
        id: 4101,
        check_type: 'OffDuty',
        plan_check_time: checkTime,
        check_status: 'Timeout',
      },
    ],
  });
  await expect(pending).resolves.toHaveLength(1);
  await expect(gateway.listPunchPoints('worker', date)).resolves.toEqual([]);
  expect(reads).toBe(2);
});

it('refuses to dispatch a correction whose dates could never be verified with one bounded read', async () => {
  const { gateway, request } = mockGateway(() => ({ errcode: 0 }));
  const bad = { ...proof, userCheckTime: '2026-12-04 09:03:00' };
  await expect(
    gateway.writeApprovedCorrection({
      ...bad,
      url: 'https://panorama.example/',
    }),
  ).rejects.toMatchObject({ outcome: 'not-written' });
  await expect(gateway.verifyApprovedCorrection(bad)).rejects.toMatchObject({
    outcome: 'not-written',
  });
  expect(request).not.toHaveBeenCalled();
});

it('reports malformed approval detail after an acknowledged POST as unknown, never as safe to repeat', async () => {
  let sent = false;
  const { gateway, request } = mockGateway((req) => {
    if (req.url.endsWith('/execute')) {
      sent = true;
      return { success: true, result: true };
    }
    return sent
      ? { success: true, result: { status: 'RUNNING' } }
      : nativeResponse();
  });
  await expect(gateway.executeNativeTask(nativeAction)).rejects.toMatchObject({
    outcome: 'unknown',
  });
  expect(
    request.mock.calls.filter(([req]) => req.url.endsWith('/execute')),
  ).toHaveLength(1);
});
