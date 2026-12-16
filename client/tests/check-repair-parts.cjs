// Run from the Panorama root. Only browser fixtures are used, with no app server or disk build.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { chromium } = require('playwright-core');

async function check() {
  const browser = await chromium.launch({headless:true});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const src = name => fs.readFileSync(path.resolve(__dirname,'../src/repair-parts',name),'utf8');
    const scripts = {};
    for (const name of ['board','contract','create','actions','fields']) {
      const content = name === 'contract' ? src('../../../shared/repair-parts.interface.ts') : src(name+'.ts');
      scripts['/'+name] = ts.transpileModule(content.replace("import './board.css';",''), {
        compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2020}
      }).outputText;
    }
    await page.route('**/*',route=>{
      const url = new URL(route.request().url());
      if (url.origin!=='http://panorama.invalid') return route.abort();
      if (url.pathname==='/') return route.fulfill({contentType:'text/html',body:
        '<meta charset="utf-8"><style>'+src('board.css')+'</style><main></main><script type="module">'+
        'import {mountBoard,pendingParts} from "/board";window.parts={mountBoard,pendingParts};</script>'});
      return scripts[url.pathname] ? route.fulfill({contentType:'text/javascript',body:scripts[url.pathname]}) : route.abort();
    });
    await page.goto('http://panorama.invalid/');
    const settled = await page.evaluate(()=>{
      const {mountBoard,pendingParts}=window.parts;
      const scope={scope:'A',repairId:'recRepair',followupId:'recFollow'};
      const part={...scope,id:'part',specialty:'电气',version:2,status:'待接单',quantity:2,unit:'个',used:0,
        name:'模拟模块',lines:[{id:'line',source:'stock',status:'待接单',used:0,quantity:2,actions:['accept']}]};
      const loan={source:'borrow',status:'双方已确认归还',quantity:2,used:0,actions:[]};
      const rejected={source:'stock',status:'已驳回',quantity:2,used:0,actions:[]};
      window.writes=[];
      window.board=mountBoard(document.querySelector('main'),{scopes:['A'],repairId:scope.repairId,followupId:scope.followupId,specialty:'电气'},
        async cmd=>{
          if(cmd.action==='list')return {revision:'r1',items:[part],permissions:['create']};
          if(cmd.action==='options')return {items:[],assignees:[{id:'recTest',name:'模拟库管'}]};
          window.writes.push(cmd);
          return {item:part};
        });
      return [pendingParts([{...part,lines:[loan]}]).length,
        pendingParts([{...part,lines:[loan,rejected]}],'review').length,
        pendingParts([{...part,lines:[loan,part.lines[0]]}]).length];
    });
    assert.deepEqual(settled,[0,1,1]);
    const button=name=>page.getByRole('button',{name,exact:true});
    const field=name=>page.getByLabel(name,{exact:true});
    await button('接单').click();
    await button('确认接单').click();
    await button('新增需求').click();
    await field('备件名称').fill('模拟模块');
    await field('单位').fill('个');
    await button('确认新增需求').click();
    assert.equal(await page.evaluate(()=>window.writes.length),1,'an assignee is mandatory without a stock grant');
    await field('接单人').selectOption('recTest');
    await button('确认新增需求').click();
    const [accept,create]=await page.evaluate(()=>{window.board.destroy();return window.writes});
    assert.equal(accept.version,2);
    assert.equal(accept.op,'accept');
    assert.equal(accept.followupId,'recFollow');
    assert.equal(create.lines[0].assignee,'recTest');
    assert.match(create.mutationId,/^[\da-f]{32}$/);
    await page.evaluate(()=>{
      const part={scope:'A',repairId:'recRepair',followupId:'recFollow',id:'buy',specialty:'电气',
        name:'采购测试件',specification:'测试规格',sku:'',quantity:1,unit:'个',status:'待办理',used:0,version:1,
        lines:[{source:'purchase',quantity:1,used:0,id:'purchase-line',status:'待办理',actions:['purchase']}]};
      window.writes=[];
      window.board=window.parts.mountBoard(document.querySelector('main'),{scopes:['A']},async command=>{
        if(command.action==='list')return {revision:'r1',items:[part],permissions:[]};
        if(command.action==='options')return {items:[],assignees:[]};
        window.writes.push(command);
        return {item:part};
      });
    });
    for(const immediate of [false,true]){
      await button('申请采购').click();
      const checkbox=page.getByRole('checkbox',{name:'到货后立即领用出库'});
      assert.equal(await checkbox.isChecked(),false);
      const reminder=page.locator('form').getByText(/请先核对原出库结果/);
      assert.equal(await reminder.isVisible(),false);
      if(immediate){
        await checkbox.check();
        assert.equal(await reminder.isVisible(),true);
        await checkbox.uncheck();
        assert.equal(await reminder.isVisible(),false);
        await checkbox.check();
      }
      await field('一级分类').fill('电气');
      await field('二级分类').fill('模块');
      await field('供应商').fill('模拟供货');
      await field('期望交付日期').fill('2099-05-01');
      await field('单价（元）').fill('10');
      await field('采购形式').selectOption('单一采购');
      await field('单一采购原因').fill('专用件');
      await button('确认申请采购').click();
      await button('申请采购').waitFor();
      assert.equal(await page.getByText(/请先核对原出库结果/).isVisible(),immediate);
    }
    const orders=await page.evaluate(()=>{window.board.destroy();return window.writes});
    assert.deepEqual(orders.map(cmd=>[cmd.op,cmd.payload.shared.immediateOutbound]),[['purchase',false],['purchase',true]]);
    console.log('PASS immediateOutbound off/on, reminder, no duplicate outbound command');
    assert.deepEqual(errors,[]);
    console.log('PASS Panorama repair parts: returned loans, rejection, split, versioned acceptance and delegated creation');
  } finally { await browser.close(); }
}
check().catch(error=>{ console.error(error);process.exitCode=1; });
