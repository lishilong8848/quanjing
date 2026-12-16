const assert = require('node:assert/strict');
const path = require('node:path');
const { rspack } = require('@rspack/core');
const { Volume, createFsFromVolume } = require('memfs');
const { chromium } = require('playwright-core');

// Compile just the two native pages in memory. All identities and API responses are synthetic.
const root = path.resolve(__dirname,'../..');
const js = source => 'data:text/javascript;charset=utf-8,' + encodeURIComponent(source);
async function bundle() {
  const compiler = rspack({
    context:root, mode:'development', devtool:false, target:'web',
    entry:js(`
      import {createElement} from 'react';
      import {createRoot} from 'react-dom/client';
      import {BrowserRouter} from 'react-router-dom';
      import Inventory from '@/pages/InventoryManagement';
      import Purchase from '@/pages/PurchaseInventoryManagement';
      import {createEmptyPurchaseInventoryDashboard} from '@/pages/PurchaseInventoryManagement/logic';
      import {notifyPartsChange,affectedViews} from '@/repair-parts/native-refresh';
      window.fixture={notifyPartsChange,affectedViews,createEmptyPurchaseInventoryDashboard};
      createRoot(document.querySelector('main')).render(createElement(BrowserRouter,null,createElement(
        location.pathname.startsWith('/purchase') ? Purchase : Inventory
      )));
    `),
    output:{filename:'app.js',path:path.join(root,'memory-only')},
    optimization:{minimize:false,splitChunks:false},
    resolve:{extensions:['.tsx','.ts','.js','.mjs','.json'],alias:{
      '@':path.join(root,'client/src'),'@shared':path.join(root,'shared'),'@client':path.join(root,'client'),
    }},
    plugins:[
      new rspack.NormalModuleReplacementPlugin(/(?:^|\/)access\/AccessProvider$/,spec=>{
        spec.request=js(`const profile={role:'building_admin',accountId:'test',principalFingerprint:'test-only',
          authorizationVersion:3,purchaseBuilding:'A楼',buildings:['A楼','B楼'],expiresAt:null,
          capabilities:{canEdit:true,canForceRefresh:true},pagePaths:['/inventory-management','/purchase-inventory-management']};
          export const useAccess=()=>profile;`);
      }),
      new rspack.NormalModuleReplacementPlugin(/@lark-apaas\/client-toolkit\/utils\/getAxiosForBackend$/,spec=>{
        spec.request=js('export const axiosForBackend=options=>window.requestFixture(options);axiosForBackend.interceptors={request:{use(){}}};');
      }),
      new rspack.NormalModuleReplacementPlugin(/@lark-apaas\/client-toolkit\/logger$/,spec=>{
        spec.request=js('export const logger=console;');
      }),
    ],
    module:{rules:[
      {test:/\.tsx?$/,exclude:/node_modules/,loader:'builtin:swc-loader',options:{jsc:{parser:{syntax:'typescript',tsx:true},
        transform:{react:{runtime:'automatic'}}}}},
      {test:/\.(?:css|svg|png)$/,type:'asset/source'},
    ]},
  });
  const memory=createFsFromVolume(new Volume());
  compiler.outputFileSystem=memory;
  const stats=await new Promise((resolve,reject)=>compiler.run((err,result)=>err?reject(err):resolve(result)));
  await new Promise(resolve=>compiler.close(resolve));
  if(stats.hasErrors())throw new Error(stats.toJson({all:false,errors:true}).errors.map(e=>e.message).join('\n').slice(0,1200));
  return memory.readFileSync(path.join(root,'memory-only/app.js'));
}

function setup() {
  window.commands=[];
  window.reads=[];
  window.rev=1;
  window.mode='normal';
  window.todo=true;
  window.changeRevision='baseline';
  window.part={scope:'B',repairId:'recRepair',followupId:'recFollow',id:'part1',version:1,status:'待接单',quantity:8,
    specialty:'电气',name:'模拟备件',used:0,specification:'组件',unit:'个',sku:'sample',
    lines:[{id:'line',status:'待接单',source:'stock',quantity:8,used:0,actions:['accept']}]};
  window.requestFixture=async ({url,method,data,params})=>{
    const ok=body=>({data:body,status:200});
    if (url==='/api/inventory-management/repair-parts' && method==='POST') {
      window.commands.push(data);
      const result=body=>ok({ok:true,data:body});
      if (data.action==='todos')return result({revision:String(window.todo),changeRevision:window.changeRevision,
        items:window.todo?[{id:'part1',name:'模拟备件',repairId:'recRepair',followupId:'recFollow',scope:'B',version:1,count:1}]:[]});
      if(data.action==='act' && data.op==='accept'){
        window.todo=false;
        window.part.lines[0].actions=[];
        window.part.lines[0].status=window.part.status='待办理';
        window.part.version=++window.rev;
        return result({item:structuredClone(window.part)});
      }
      if(data.action!=='list')throw new Error('unexpected operation');
      const revision=String(window.rev);
      const permissions=['stock','create'];
      if(data.ifRevision && window.mode==='mismatch'){
        window.mode='normal';
        return result({revision:'different',unchanged:true,items:[],permissions});
      }
      if(data.ifRevision===revision)return result({revision,unchanged:true,items:[],permissions});
      return result({revision,permissions,items:data.scope==='B' && window.mode!=='empty'?[structuredClone(window.part)]:[]});
    }
    if(method!=='GET')throw new Error('unexpected write');
    const type=params?.type;
    window.reads.push({url,type,params,time:Date.now()});
    const page={items:[],page:1,pageSize:20,total:0,totalPages:1};
    if(url.endsWith('/items'))return ok({...page,categories:[]});
    if(url.endsWith('/movements'))return ok({...page,summary:{totalRecords:0,totalQuantity:0,overdueItems:0,statusCounts:[]}});
    if(url.endsWith('/pending'))return ok({items:[],refreshPending:false});
    if(url==='/api/purchase-inventory/dashboard')return ok({...window.fixture.createEmptyPurchaseInventoryDashboard(),
      refreshState:'fresh',refreshError:'',refreshPending:false});
    throw new Error('unexpected read: '+url);
  };
}
async function test(){
  const app=await bundle();
  const browser=await chromium.launch({headless:true});
  try{
    const context=await browser.newContext();
    await context.addInitScript(setup);
    const errors=[];
    await context.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if(url.origin!=='http://fixture.invalid') {errors.push('External request');return route.abort();}
      if(url.pathname==='/app.js')return route.fulfill({contentType:'application/javascript',body:app});
      if(url.pathname.startsWith('/assets/'))return route.fulfill({status:204});
      if(!['/inventory-management','/purchase-inventory-management'].includes(url.pathname))return route.abort();
      return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><main></main><script src="/app.js"></script>'});
    });
    const open=async path=>{
      const page=await context.newPage();
      page.setDefaultTimeout(5500);
      page.on('pageerror',error=>{errors.push(error.message);console.error(error.stack.slice(0,400))});
      await page.goto('http://fixture.invalid'+path);
      try { await page.getByRole('button',{name:/维修备件.*待接单 1/}).waitFor(); }
      catch(error) {console.error(await page.evaluate(()=>({body:document.body.innerText.slice(0,360),commands:commands.slice(0,2),reads:reads.slice(0,2)})));throw error;}
      return page;
    };
    const ledger=await open('/inventory-management?view=ledger');
    const initial=await ledger.evaluate(()=>({commands,reads}));
    assert.deepEqual(initial.commands[0],{action:'todos',scope:'A',scopes:['A','B']});
    assert.ok(initial.commands.every(c=>c.action==='todos'));
    assert.equal(initial.reads.length,1);
    await ledger.getByRole('button',{name:/维修备件/}).click();
    const board=ledger.locator('.rp-board:visible');
    await board.locator('.rp-tag',{hasText:'指派给我'}).waitFor();
    assert.equal(await board.getByLabel('维修楼栋').inputValue(),'B');
    await ledger.waitForFunction(()=>commands.some(c=>c.ifRevision==='1'));
    assert.equal(await board.locator('.rp-card').count(),1,'unchanged response must retain rows');
    await ledger.evaluate(()=>{window.mode='mismatch';commands.length=0});
    await ledger.waitForFunction(()=>commands.filter(c=>c.action==='list').length>=2);
    assert.deepEqual(await ledger.evaluate(()=>commands.filter(c=>c.action==='list').slice(0,2).map(c=>c.ifRevision||'')),['1','']);
    assert.equal(await board.locator('.rp-card').count(),1);
    await ledger.evaluate(()=>{commands.length=0});
    await board.getByRole('button',{name:'刷新',exact:true}).click();
    await ledger.waitForFunction(()=>commands.some(c=>c.action==='list' && !('ifRevision' in c)));
    await board.getByRole('button',{name:'接单',exact:true}).click();
    await board.getByRole('button',{name:'确认接单',exact:true}).click();
    await ledger.waitForFunction(()=>commands.some(c=>c.action==='act') && !window.todo);
    const after=await ledger.evaluate(()=>commands.slice(commands.findIndex(c=>c.action==='act')+1).find(c=>c.action==='list'));
    assert.ok(after && !('ifRevision' in after));
    await ledger.getByRole('button',{name:/待接单 1/}).waitFor({state:'hidden'});
    assert.equal(await ledger.evaluate(()=>reads.length),1,'assignment alone must not refresh stock');
    console.log('PASS scoped todos, matching and mismatched revisions, manual refresh, post-write read');
    const borrow=await open('/inventory-management?view=borrow');
    const inbound=await open('/inventory-management?view=inbound');
    const outbound=await open('/inventory-management?view=outbound');
    const purchase=await open('/purchase-inventory-management');
    const pages={ledger,borrow,inbound,outbound,purchase};
    const counts=async()=>Object.fromEntries(await Promise.all(Object.entries(pages).map(async ([k,p])=>[k,await p.evaluate(()=>reads.length)])));
    const changed=async (old,names)=>{
      await Promise.all(names.map(key=>pages[key].waitForFunction(n=>reads.length>n,old[key],{timeout:2000})));
      const actual=await counts();
      for(const key in pages) if(!names.includes(key))assert.equal(actual[key],old[key],key+' read unnecessarily');
      return actual;
    };
    const update=async (status,source,documents,used=0)=>{
      const start=Date.now();
      await ledger.evaluate(({status,source,documents,used})=>{
        const line=part.lines[0];
        Object.assign(line,{source,status,documents,used});
        Object.assign(part,{status,used,version:++window.rev});
      },{status,source,documents,used});
      return start;
    };
    const first=await counts();
    await ledger.waitForTimeout(1100);
    assert.deepEqual(await counts(),first,'idle version polls must not read full lists');
    // Closed dialogs have no board polling. No change to the assignment index is required.
    const remoteStart=Date.now();
    await Promise.all([borrow,purchase].map(p=>p.evaluate(()=>{window.changeRevision='external-order'})));
    const remote=await changed(first,['borrow','purchase']);
    const remoteDelay=Date.now()-remoteStart;
    assert.ok(remoteDelay < 2000);
    assert.equal(remote.borrow,first.borrow+1);
    assert.equal(remote.purchase,first.purchase+1);
    assert.equal(await purchase.evaluate(()=>reads.at(-1).params.refresh),'active');
    await borrow.evaluate(()=>{window.todo=false});
    await borrow.getByRole('button',{name:'维修备件',exact:true}).waitFor();
    await ledger.waitForTimeout(1100);
    assert.deepEqual(await counts(),remote,'same version, badge-only changes or server echo must not refresh again');
    console.log('PASS unopened native borrow/purchase pages, no duplicate or echo',remoteDelay,'ms');
    const started=await update('已出库','stock',{outbound:'recOut'},8);
    const issued=await changed(remote,['outbound','ledger']);
    const latency=Date.now()-started;
    assert.ok(latency<2000);
    await board.getByText('已用 8 / 8 个').waitFor();
    console.log('PASS source-change to native ledger/outbound reads',latency,'ms');
    await update('待借入方归还','borrow',{borrow:'recLoan'});
    const loan=await changed(issued,['borrow','ledger','outbound']);
    await update('待借出方确认','borrow',{borrow:'recLoan'});
    const returned=await changed(loan,['borrow']);
    await update('审批通过（待下单）','purchase',{purchase:'recPo'});
    const approved=await changed(returned,['purchase']);
    assert.equal(await purchase.evaluate(()=>reads.at(-1).params.refresh),'active');
    await update('物品签收（待入库）','purchase',{purchase:'recPo'});
    const received=await changed(approved,['purchase','inbound']);
    assert.ok(await inbound.evaluate(()=>reads.at(-1).url.endsWith('/pending')));
    await update('采购完成（已入库）','purchase',{purchase:'recPo',inbound:'recIn'});
    const stocked=await changed(received,['inbound','purchase','ledger']);
    await ledger.evaluate(()=>{
      for(let i=0;i<10;i++)fixture.notifyPartsChange([],[],'extend');
    });
    await changed(stocked,['borrow']);
    await ledger.waitForTimeout(850);
    assert.equal(await borrow.evaluate(()=>reads.length),stocked.borrow+1);
    for(const page of [borrow,inbound,outbound,purchase]){
      assert.ok(await page.evaluate(()=>commands.every(c=>c.action==='todos')));
      await page.close();
    }
    await ledger.evaluate(()=>{window.mode='empty';window.rev++});
    await board.getByText('当前范围暂无备件需求').waitFor();
    assert.equal(await board.locator('.rp-card').count(),0);
    await ledger.evaluate(()=>{commands.length=0});
    await board.getByLabel('维修楼栋').selectOption('A');
    await ledger.waitForFunction(()=>commands.some(c=>c.action==='list' && c.scope==='A'));
    assert.equal(await ledger.evaluate(()=>commands.find(c=>c.action==='list').ifRevision),undefined);
    await ledger.evaluate(()=>{document.querySelector('.rp-board').hidden=true;commands.length=0;});
    await ledger.waitForTimeout(1350);
    assert.ok(await ledger.evaluate(()=>commands.every(c=>c.action==='todos')),'hidden board should not poll list');
    const baseline=await ledger.evaluate(()=>reads.length);
    await ledger.evaluate(()=>{window.changeRevision='other-platform';});
    await ledger.waitForFunction(n=>reads.length>n,baseline,{timeout:2000});
    await ledger.waitForTimeout(1150);
    assert.equal(await ledger.evaluate(()=>reads.length),baseline+1);
    assert.ok(await ledger.evaluate(()=>commands.every(c=>c.action==='todos')));
    console.log('PASS borrow, purchase, pending-inbound, coalescing, real empty list, scope change and hidden board');
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); }
}
test().catch(error=>{console.error(error);process.exitCode=1;});
