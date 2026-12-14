import { LeaveWorkflowStore } from '../leave-workflow/leave-workflow.store';
import { LeaveWorkflowService } from '../leave-workflow/leave-workflow.service';
import { OvertimeWorkflowStore } from '../overtime-workflow/overtime-workflow.store';
import { OvertimeWorkflowService } from '../overtime-workflow/overtime-workflow.service';
import { purchaseTasks } from './purchase-tasks';
import { PeerKey, publicPeerKey } from './peer-key';
import { generateKeyPairSync,createPublicKey,diffieHellman,hkdfSync } from 'node:crypto';

const openId='ou_me';
const card={recipientOpenId:openId,messageId:'om_local'};
const approval={openId};
const session={role:'admin',purchaseBuilding:null,accountId:'feishu-'+'a'.repeat(64),authorizationVersion:2};
const run=(f:()=>Promise<unknown>)=>f();

test('leave requires the current stage, actual card recipient and duty membership, ignores claims in flight',async()=>{
  const good={recordId:'lv',currentStage:{key:'manager',version:2,approverOpenIds:[openId]},status:'manager_pending',
    snapshot:{applicantName:'同事',building:'A楼',startAt:'2026-12-11',reason:'请假隐私'},terminalCardMessageIds:[],
    stageCards:[{...card,businessKey:'leave:lv:stage:manager:2:'+openId}]};
  const ledger={applications:[good,{...good,status:'approved'}, {...good,terminalCardMessageIds:['om_local']},
    {...good,currentStage:{...good.currentStage,version:3}},{...good,stageCards:[]}],actions:[] as any[],tasks:[] as any[]};
  const store=Object.assign(Object.create(LeaveWorkflowStore.prototype),{enqueue:run,read:async()=>ledger});
  const service=Object.assign(Object.create(LeaveWorkflowService.prototype),{store,isEnabled:()=>true,canConfirmStage:()=>true});
  const items=await service.personalApprovals(openId);
  expect(items).toHaveLength(1);
  expect(JSON.stringify(items)).not.toContain('请假隐私');
  expect(await service.personalApprovals('ou_other')).toEqual([]);
  ledger.tasks=[{businessKey:'leave:lv:validate-approval:manager:2:evt',status:'pending',kind:'validate_stage_approval'}];
  expect(await service.personalApprovals(openId)).toEqual([]);
  ledger.tasks=[];
  ledger.actions=[{recordId:'lv',stageKey:'manager',stageVersion:2}];
  expect(await service.personalApprovals(openId)).toEqual([]);
  ledger.actions=[];
  service.canConfirmStage=()=>false;
  expect(await service.personalApprovals(openId)).toEqual([]);
});

test('overtime approval, confirmation handover, not yet due, deletion and concurrent decisions',async()=>{
  const row={recordId:'ot',phase:'approval_pending',approvers:[approval],approvalCards:[card],approvalGeneration:2,
    snapshot:{applicantName:'同事',building:'B楼',plannedStartAt:'2025-01-01',plannedEndAt:'2025-01-02'}};
  const confirmation={...row,recordId:'cf',phase:'awaiting_confirmation',confirmationCards:[card],actualApproverOpenId:openId};
  const ledger={applications:[row,confirmation,{...row,sourceDeletedAt:'yesterday'},{...row,approvalCards:[]},
    {...confirmation,confirmationResponsible:{openId:'ou_other',generation:2}},
    {...confirmation,snapshot:{...row.snapshot,plannedEndAt:'2099-01-01'}}],
    approvalActions:[] as any[],confirmations:[] as any[]};
  const store=Object.assign(Object.create(OvertimeWorkflowStore.prototype),{enqueueRead:run,read:async()=>ledger});
  const service=Object.assign(Object.create(OvertimeWorkflowService.prototype),{store,isEnabled:()=>true,
    currentDutyAllows:()=>true,canActorContinue:()=>true});
  expect((await service.personalTasks(openId)).map((i:any)=>i.confirm)).toEqual([false,true]);
  expect(await service.personalTasks('ou_other')).toEqual([]);
  service.currentDutyAllows=()=>false;
  expect(await service.personalTasks(openId)).toHaveLength(1);
  service.currentDutyAllows=()=>true;
  ledger.approvalActions=[{recordId:'ot'}];
  ledger.confirmations=[{recordId:'cf'}];
  expect(await service.personalTasks(openId)).toEqual([]);
});

test('purchase follows current record ID, recipient, stage, duty and page rights without name matching',()=>{
  const duty={currentDutyMembers:()=>[approval]};
  const rows=['未开始（待审批）','审批通过（待下单）','下单完成（待签收）','到货已签收（待入库）','采购完成（已入库）'].map((status,i)=>({
    recordId:'rec'+i,approvalBatchId:'batch',status,itemName:'物品',requesterOpenId:openId,purchaserOpenId:openId,building:'A楼',specialty:'电气'}));
  const tasks=rows.map((r,i)=>({id:r.recordId,batch:'batch',state:i?'resolved':'active',choice:'comprehensive',status:i?'approved':'pending',
    managers:[openId],requester:openId,buyer:openId}));
  const handled=new Set<string>(), single=new Set<string>();
  const project=(records=rows,assign=tasks,who=openId,access:any=duty,pages=true,scopes=['A'])=>purchaseTasks(records as any,
    {batches:assign as any,handled,single,direct:new Set<string>()},
    access,session as any,'app',who,scopes,pages,pages).map(row=>row.status);
  expect(project()).toEqual(['待审批','待下单','待签收','待入库']);
  expect(project(rows,tasks,'ou_other')).toEqual([]);
  expect(project(rows,tasks,openId,duty,false)).toEqual([]);
  expect(project(rows,tasks,openId,duty,true,['B'])).toEqual([]);
  expect(project(rows,tasks,openId,{currentDutyMembers:()=>[]})).toEqual(['待签收']);
  expect(project(rows,[...tasks,...tasks])).toEqual([]);
  expect(project(rows,tasks.map(r=>({...r,batch:'wrong'})))).toEqual([]);
  expect(project(rows,tasks.map(r=>({...r,state:'processing'})))).toEqual([]);
  expect(project(rows.map(r=>({...r,purchaserOpenId:'ou_other',requesterOpenId:'ou_other'})))).toEqual(['待审批','待入库']);
  single.add('rec0');
  expect(project([{...rows[0],approvalBatchId:''}],[])).toEqual(['待审批']);
  handled.add('rec0:approve');
  handled.add('rec1:order');
  handled.add('rec2:receive');
  expect(project()).toEqual(['待入库']);
});

test('peer verification uses one fixed TLS origin, shares concurrent reads and rejects foreign or invalid keys',async()=>{
  const original=process.env.LIGHTHOUSE_PANORAMA_TODO_KEY;
  delete process.env.LIGHTHOUSE_PANORAMA_TODO_KEY;
  const lamp=generateKeyPairSync('x25519');
  const raw=Buffer.from(lamp.publicKey.export({format:'jwk'}).x!,'base64url');
  const get=jest.spyOn(globalThis,'fetch').mockImplementation(async()=>new Response(JSON.stringify({publicKey:raw.toString('hex')})));
  try{
    const keys=new PeerKey();
    const [k1,k2]=await Promise.all([keys.get(),keys.get()]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('https://dt.sjhl.online:18443/api/personal-todos/peer-key',expect.objectContaining({redirect:'error'}));
    const pan=Buffer.from(publicPeerKey().publicKey,'hex');
    const pub=createPublicKey({format:'jwk',key:{kty:'OKP',crv:'X25519',x:pan.toString('base64url')}});
    const secret=diffieHellman({privateKey:lamp.privateKey,publicKey:pub});
    const expected=Buffer.from(hkdfSync('sha256',secret,Buffer.concat([raw,pan]),'lighthouse-panorama/personal-todos/1',32));
    expect(k1.equals(expected)&&k2.equals(k1)).toBe(true);
    get.mockResolvedValueOnce(new Response(JSON.stringify({publicKey:'0'.repeat(64)})));
    await expect(new PeerKey().get()).rejects.toThrow('身份待核实');
    get.mockResolvedValueOnce(new Response('',{status:503}));
    await expect(new PeerKey().get()).rejects.toThrow('身份待核实');
    process.env.LIGHTHOUSE_PANORAMA_TODO_KEY='invalid';
    await expect(keys.get()).rejects.toThrow('已停用');
  } finally {
    get.mockRestore();
    if(original===undefined) delete process.env.LIGHTHOUSE_PANORAMA_TODO_KEY;
    else process.env.LIGHTHOUSE_PANORAMA_TODO_KEY=original;
  }
});
