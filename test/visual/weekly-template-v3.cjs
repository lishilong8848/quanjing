const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { chromium } = require('playwright-core');
const out = path.resolve('output/weekly-template-v3-validation-20261009');
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const proof = { startedAt: new Date().toISOString(), passed: false, checks: [], pageErrors: [], toolSha256: sha(__filename) };
const hTopics = ['一、演练', '二、培训', '三、维护', '四、其他', '五、本周交接的值班注意事项', '六、下周工作安排'];
const hDetails = ['上月突袭演练', '上月计划演练', '本月突袭演练', '本月计划演练', '培训完成情况', '维护完成情况'];
async function assertVerticalProfessions(page) {
  const sections = await page.getByRole('heading', { name: '三、专业线', exact: true }).evaluate((heading) => {
    const result = [];
    for (let node = heading.nextElementSibling; node; node = node.nextElementSibling) {
      if (node.matches('hr,h2')) break;
      const { x, y } = node.getBoundingClientRect();
      result.push({ tag: node.tagName, text: node.textContent.trim(), x, y });
    }
    return result;
  });
  assert.deepEqual(sections.map(({ tag }) => tag), ['H3', 'OL', 'H3', 'OL', 'H3', 'OL', 'H3', 'OL']);
  const headings = sections.filter(({ tag }) => tag === 'H3');
  assert.deepEqual(headings.map(({ text }) => text), ['电气专业线', '暖通专业线', '弱电专业线', 'EHS & 消防专业线']);
  assert(headings.every(({ x, y }, index) => x === headings[0].x && (index === 0 || y > headings[index - 1].y)));
}
(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
    page.on('pageerror', (error) => proof.pageErrors.push(error.message));
    await page.goto('http://127.0.0.1:4200/meeting-templates/nantong-weekly-v3.html');
    for (const name of ['一、本周待办', '二、本周周会内容', '三、专业线', '四、运营线']) await page.getByRole('heading', { name, exact: true }).waitFor();
    const buildings = page.locator('#buildings > .building');
    assert.deepEqual(await buildings.locator('summary').allTextContents(), ['A楼', 'B楼', 'C楼', 'D楼', 'E楼', '110站', 'H楼']);
    const buildingH = buildings.last();
    await buildingH.locator('summary').click();
    assert.deepEqual(await buildingH.locator('h4').allTextContents(), hTopics);
    assert.deepEqual(await buildingH.locator('h5').allTextContents(), hDetails);
    await assertVerticalProfessions(page);
    await buildingH.locator('summary').click();
    await page.getByRole('button', { name: '简洁汇总', exact: true }).click();
    assert.equal(await page.locator('.detail-area').first().isVisible(), false);
    await page.getByRole('button', { name: '含场景简述', exact: true }).click();
    assert(await page.locator('.detail-area').first().isVisible());
    assert((await page.locator('.source').first().innerText()).includes('保留责任人员'));
    await page.screenshot({ path: path.join(out, 'v3-template-desktop.png') });
    proof.checks.push({ name: 'v3-reference-and-mode-switch', passed: true });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.goto('http://127.0.0.1:4200/meeting-templates/nantong-weekly-v3-generated-sample.html');
      const content = await page.locator('main').innerText();
      for (const value of ['一、本周待办', '二、本周周会内容', '三、专业线', '四、运营线', '二、效率（变更、维护、演练）', '本月已完成1/3项', '其中待审批1项', '场景简述', '演练楼栋待核对：1项', '马进宇', '2026-10-14', '电气专业线', '暖通专业线', '弱电专业线', 'EHS & 消防专业线', '成本支出']) assert(content.includes(value), value);
      const towerHeadings = (await page.locator('main > h4').allTextContents()).filter((name) => /^(?:[A-EH]楼|110站):$/.test(name));
      assert.deepEqual(towerHeadings, ['A楼:', 'B楼:', 'C楼:', 'D楼:', 'E楼:', '110站:', 'H楼:']);
      const hStructure = await page.getByRole('heading', { name: 'H楼:', exact: true }).evaluate((heading) => {
        const result = { topics: [], details: [], lists: [] };
        for (let node = heading.nextElementSibling; node && node.tagName !== 'HR'; node = node.nextElementSibling) {
          if (node.tagName === 'H5') result.topics.push(node.textContent);
          if (node.tagName === 'H6') result.details.push(node.textContent);
          if (node.tagName === 'OL') result.lists.push(node.children.length);
        }
        return result;
      });
      assert.deepEqual(hStructure, { topics: hTopics, details: hDetails, lists: [3, 1, 1, 1, 2, 2] });
      await assertVerticalProfessions(page);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      await page.screenshot({ path: path.join(out, `v3-generated-${width}.png`), fullPage: false });
      if (width === 1440) {
        await page.getByRole('heading', { name: '三、专业线', exact: true }).scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(out, 'v3-professional-desktop.png') });
      }
      proof.checks.push({ name: 'real-renderer-sample', width, passed: true });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto('http://127.0.0.1:4200/meeting-management/nantong-weekly');
    const card = page.locator('.weekly-workbench');
    await card.getByRole('combobox', { name: '目标周报' }).selectOption('new');
    await card.getByRole('button', { name: '生成周报', exact: true }).click();
    const link = page.getByRole('dialog').getByRole('link', { name: '查看周报模板 v3' });
    await link.waitFor();
    const opened = page.waitForEvent('popup');
    await link.click();
    const popup = await opened;
    await popup.getByRole('heading', { name: '三、专业线', exact: true }).waitFor();
    assert(popup.url().endsWith('/meeting-templates/nantong-weekly-v3.html'));
    await popup.close();
    proof.checks.push({ name: 'workbench-v3-entry', passed: true });
    assert.equal(proof.pageErrors.length, 0);
    const execution = JSON.parse(fs.readFileSync(path.join(out, 'execution-proof.json')));
    assert(execution.passed);
    for (const input of execution.inputs) assert.equal(sha(input.path), input.sha256);
    proof.executionProofSha256 = sha(path.join(out, 'execution-proof.json'));
    proof.passed = true;
  } catch (error) { proof.error = error.stack; process.exitCode = 1; }
  finally { await browser.close(); proof.finishedAt = new Date().toISOString(); fs.writeFileSync(path.join(out, 'browser-proof.json'), JSON.stringify(proof, null, 2)); console.log(JSON.stringify({ passed: proof.passed, checks: proof.checks.length, error: proof.error })); }
})();
