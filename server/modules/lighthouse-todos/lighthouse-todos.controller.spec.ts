import { createHmac, randomBytes } from 'node:crypto';
import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { LighthouseTodosController } from './lighthouse-todos.controller';
import { DEFAULT_ACTIVE_PERSONNEL_TABLE_ID } from '../bitable-sync/active-personnel-directory';
import { reportTasks } from './personal-tasks';

const key = randomBytes(32);
const original = process.env.LIGHTHOUSE_PANORAMA_TODO_KEY;
beforeEach(() => { process.env.LIGHTHOUSE_PANORAMA_TODO_KEY = key.toString('hex'); });
afterEach(() => {
  if (original === undefined) delete process.env.LIGHTHOUSE_PANORAMA_TODO_KEY;
  else process.env.LIGHTHOUSE_PANORAMA_TODO_KEY = original;
});

const person = { openId:'ou_fixture', name:'演示人员' };
const other = { openId:'ou_else', name:person.name };
function room(scope:string, status:string, assigned = person) {
  return { room:'南通-'+scope, recordId: 'rec'+scope, status, leaders:[], submitters:[assigned], steps:[] };
}
function dashboard() {
  return { period:{year:2026,month:12,editable:true, milestones:[{key:'initial_submit',calendarSupported:true,date:'2026-12-22'}]},
    stale:false, rooms:[room('A','initial_pending'),room('B','initial_review',other),room('C','completed'),
      room('D','initial_pending',other),room('E','recheck_review',other)],
    schedule:[{room:'南通-B',reviewer:person,round:'initial',year:2026,month:12},
      {room:'南通-E',reviewer:other,round:'recheck',year:2026,month:12}],
    history:[], monthlySnapshots:[], reviewOpinions:[],
  };
}
function fixture() {
  const principal = {role:'admin', purchaseBuilding:null, accountId:'feishu-'+'a'.repeat(64),authorizationVersion:2};
  const people = [
    {...person, active:true, type:'employee', recordId:'recTest',buildings:['A楼']},
    {...other, active:true, type:'employee', recordId:'recOther',buildings:['B楼']},
  ];
  const employee = {appId:'fixture',personnelComplete:true,snapshotAt:Date.now(),
    personnelAuthority:{source:{appId:'fixture',tableId:DEFAULT_ACTIVE_PERSONNEL_TABLE_ID},version:'1',people}};
  const directory = { read:jest.fn(async()=>employee) };
  const access = {feishuPrincipal:jest.fn(()=>principal),pagePermissions:jest.fn(()=>({
    paths:['/system-monthly-report','/meeting-management'],revision:1}))};
  const reports = {readTodoDashboard:jest.fn(async()=>dashboard())};
  const meetings = {weeklySnapshot:jest.fn(async()=>({syncState:'ready',latestActions:{items:[
    {id:'week1',dueText:'2026-12-19',content:'周会工作',buildings:['A楼'],assignee:{...person,kind:'employee'}},
    {id:'week2',content:'同名排除',buildings:['A楼'],assignee:{...other,kind:'employee'}},
    {id:'week3',content:'文字负责人排除',buildings:['A楼'],assignee:{...person,kind:'custom'}},
  ]}}))};
  const attendance = {personalApprovals:jest.fn(()=>[{id:'check1',ownerOpenId:other.openId,workDate:'2026-12-09'}])};
  const controller = new LighthouseTodosController(directory as any,access as any,reports as any,meetings as any,attendance as any,
    {personalApprovals:async()=>[]} as any,{personalTasks:async()=>[]} as any,
    {personalApprovals:async()=>[]} as any,{personalTaskRows:async()=>[]} as any,{todoAssignments:async()=>[]} as any);
  return { controller, directory, access, reports, meetings, attendance, employee };
}
function args(scopes=['A','B','C','D','E'], timestamp=Math.floor(Date.now()/1000)): [string,string] {
  const nonce=randomBytes(16).toString('hex'), tableId=DEFAULT_ACTIVE_PERSONNEL_TABLE_ID, recordId='recTest';
  const input={tableId,recordId,scopes,timestamp,nonce};
  return [Buffer.from(JSON.stringify(input)).toString('base64url'),
    createHmac('sha256',key).update(['v1',tableId,recordId,scopes.join(','),timestamp,nonce].join('\n')).digest('hex')];
}

test('only assigned actions, no titles from another user or completed rooms',async()=>{
  const {controller}=fixture();
  const response=await controller.read(...args());
  expect(response.items.map(x=>[x.kind,x.scope,x.status])).toEqual([
    ['monthly_report','A','待提交'],['monthly_report','B','待审核'],['meeting','A','待跟进'],['attendance','B','待审批']]);
  expect(response.items[0].dueAt).toBe('2026-12-22T23:59:59+08:00');
  expect(response.items[2].dueAt).toBe('2026-12-19T23:59:59+08:00');
  expect(response.items[3].dueAt).toBeUndefined();
  expect(JSON.stringify(response)).not.toMatch(/同名排除|文字负责人|ou_|演示人员/);
  expect((await controller.read(...args(['A']))).items.every(row=>row.scope==='A')).toBe(true);
  expect((await controller.read(...args(['E']))).items).toEqual([]);
});
test('missing trust, invalid proof, expired requests and replay do not trigger business reads',async()=>{
  const {controller, directory}=fixture();
  const p=args();
  await expect(controller.read(p[0],args()[1])).rejects.toThrow(ForbiddenException);
  await expect(controller.read(...args(['A'],1))).rejects.toThrow(ForbiddenException);
  await expect(controller.read(...args(['Z']))).rejects.toThrow(ForbiddenException);
  expect(directory.read).not.toHaveBeenCalled();
  await controller.read(...p);
  await expect(controller.read(...p)).rejects.toThrow(ForbiddenException);
  process.env.LIGHTHOUSE_PANORAMA_TODO_KEY='disabled';
  await expect(controller.read(...args())).rejects.toThrow(ServiceUnavailableException);
});
test('denied pages, changing permissions, ambiguous identity and unavailable sibling',async()=>{
  const f=fixture();
  f.access.pagePermissions.mockReturnValue({paths:[],revision:1});
  await f.controller.read(...args());
  expect(f.meetings.weeklySnapshot).not.toHaveBeenCalled();
  expect(f.reports.readTodoDashboard).not.toHaveBeenCalled();
  f.access.pagePermissions.mockReturnValueOnce({paths:['/meeting-management'],revision:3});
  await expect(f.controller.read(...args())).rejects.toThrow(ForbiddenException);
  f.access.pagePermissions.mockReturnValue({paths:['/meeting-management','/system-monthly-report'],revision:3});
  f.reports.readTodoDashboard.mockRejectedValueOnce(new Error('fixture'));
  const partial=await f.controller.read(...args());
  expect(partial.unavailable).toEqual(['monthly_report']);
  expect(partial.items.some(row=>row.kind==='meeting')).toBe(true);
  f.employee.personnelAuthority.people.push({...f.employee.personnelAuthority.people[0],recordId:'recAnother'});
  await expect(f.controller.read(...args())).rejects.toThrow(ForbiddenException);
});
test('a stalled monthly report does not block meeting and attendance results',async()=>{
  jest.useFakeTimers();
  try {
    const f=fixture();
    f.reports.readTodoDashboard.mockImplementationOnce(()=>new Promise(()=>{}));
    const pending=f.controller.read(...args());
    await jest.advanceTimersByTimeAsync(1900);
    const result=await pending;
    expect(result.unavailable).toEqual(['monthly_report']);
    expect(result.items.map(task=>task.kind)).toEqual(['meeting','attendance']);
  } finally {
    jest.useRealTimers();
  }
});
test('same name, no stable id and missing action permission cannot authorize a task',()=>{
  const value=dashboard();
  value.rooms[0].submitters=[{name:person.name,openId:''}];
  expect(reportTasks(value as any,person.openId,['A','B'],action=>action==='create')).toEqual([]);
});
