import type { RepairPart, RepairPartLine, RepairPartsCandidate, RepairPartsDocument,
  RepairPartsOp, RepairPartsPayload, RepairPartsOptions } from './contract';
import { attachment, dateTime, describeItem, el, field, files, grid, hint, input, numberInput,
  requiredText, scopeCode, searchBox, select, type Option, type Send } from './fields';

export const operations: Record<RepairPartsOp, string> = {
  accept: '接单', bind: '关联已有单据', outbound: '申请出库', 'approve-outbound': '批准出库',
  'confirm-outbound':'确认出库', 'start-purchase':'确认库房并启动采购', 'prepare-category':'生成物品类别号',
  'reject-outbound': '驳回出库', inbound: '手工入库', borrow: '发起借调', 'report-return': '登记归还',
  extend: '延期归还', 'confirm-receipt': '确认收回', 'cancel-borrow': '撤销借调',
  purchase: '申请采购', 'approve-purchase': '审批通过', 'reject-purchase': '驳回采购',
  order: '登记下单', receive: '到货签收', 'purchase-inbound': '采购入库',
};
export const documents: Record<RepairPartsDocument, string> = {
  outbound:'出库单', inbound:'入库单', borrow:'借调单', purchase:'采购单',
};
type ReadPayload = () => RepairPartsPayload | Promise<RepairPartsPayload>;
type LoadOptions = (query: string, signal: AbortSignal) => Promise<RepairPartsOptions>;

function matches(part: RepairPart, item: Option) {
  return part.name === item.name && part.unit === item.unit && part.specialty === item.specialty &&
    part.specification === (item.specification || '') && (!part.sku || item.sku === part.sku);
}

function purchaseForm(host: HTMLElement, part: RepairPart, line: RepairPartLine, load: LoadOptions): ReadPayload {
  const channel = select(['线下', '线上']);
  const method = select(['综合采购', '需求自采（楼内）']);
  const immediate = input('', 'checkbox', false);
  const reminder = hint('已选择立即领用，请先核对原出库结果，避免重复申请。');
  reminder.role = 'status';
  reminder.hidden = true;
  immediate.onchange = () => { reminder.hidden = !immediate.checked; };
  const supplier = input(), expected = input('', 'date'), form = select(['三方比价', '单一采购']);
  const reason = input(), comparison = attachment(false, true);
  const links = el('textarea');
  links.placeholder = '每行一个链接，最多 3 个';
  const summary = input('维修备件 · ' + part.name), note = input('', 'text', false);
  const primary = input(), secondary = input(), brand = input('', 'text', false);
  const price = numberInput('', true), shipping = numberInput(0, true), discount = numberInput(0, true);
  const amount = hint('');
  function update() {
    const value = price.valueAsNumber * line.quantity + shipping.valueAsNumber - discount.valueAsNumber;
    amount.textContent = Number.isFinite(value) ? '申请合计 ¥ ' + value.toFixed(2) : '填写单价后计算申请金额';
    return value;
  }
  price.oninput = shipping.oninput = discount.oninput = update;
  update();
  let option: Option | undefined;
  const picker = searchBox('查找采购目录', async (query, signal) => (await load(query, signal)).items
    .filter(v => !!v.catalogRecordId && scopeCode(v.building) === part.scope && matches(part, v)), describeItem, value => {
      option = value;
      primary.value = value?.primaryCategory || '';
      secondary.value = value?.secondaryCategory || '';
      brand.value = value?.brand || '';
    }, part.sku || part.name);
  const singleReason = field('单一采购原因', reason), attachments = field('比价附件', comparison);
  const online = field('采购链接', links);
  function conditions() {
    online.hidden = links.disabled = channel.value !== '线上';
    links.required = !links.disabled;
    singleReason.hidden = reason.disabled = form.value !== '单一采购';
    attachments.hidden = comparison.disabled = !reason.disabled;
  }
  channel.onchange = form.onchange = conditions;
  conditions();
  host.append(picker.root, grid(field('一级分类', primary), field('二级分类', secondary), field('品牌', brand),
    field('单价（元）', price), field('运费（元）', shipping), field('优惠（元）', discount)), amount,
    grid(field('采购方式', method), field('采购渠道', channel), field('供应商', supplier), field('期望交付日期', expected),
      field('采购形式', form), field('需求简述', summary)), online, singleReason, attachments,
    el('label','rp-row',immediate,'到货后立即领用出库'), reminder, field('备注', note));
  void picker.search();
  return async () => {
    if (update() < 0) throw new Error('优惠不能超过商品总价和运费之和');
    const urls = links.disabled ? [] : links.value.split(/\s+/).filter(Boolean);
    if (!links.disabled && (!urls.length || urls.length > 3 || urls.some(url => !/^https?:\/\/\S+$/i.test(url))))
      throw new Error('线上采购请填写 1 至 3 个有效链接');
    const catalogRecordId = option?.catalogRecordId || line.catalogRecordId || '';
    return {
      shared: {
        purchaseMethod: method.value === '综合采购' ? '综合采购' : '需求自采（楼内）',
        purchaseChannel: links.disabled ? '线下' : '线上', supplier:requiredText(supplier, '供应商'),
        onlineUrl:urls[0] || '', procurementForm:reason.disabled ? '三方比价' : '单一采购',
        comparisonSatisfied:reason.disabled ? '是' : '否', singleReason:reason.disabled ? '' : requiredText(reason, '单一采购原因'),
        expectedDeliveryDate:expected.value, requirementSummary:requiredText(summary, '需求简述'),
        immediateOutbound:immediate.checked, notes:note.value.trim(),
      },
      item: { mode:catalogRecordId ? 'existing' : 'new', catalogRecordId, sku:option?.sku || part.sku,
        primaryCategory:requiredText(primary, '一级分类'), secondaryCategory:requiredText(secondary, '二级分类'),
        itemName:part.name, specification:part.specification, brand:brand.value.trim(), unit:part.unit,
        unitPrice:price.valueAsNumber, shippingFee:shipping.valueAsNumber, discount:discount.valueAsNumber, onlineUrls:urls },
      ...(comparison.disabled ? {} : {comparisonAttachments:await files(comparison)}),
    };
  };
}

function movement(host: HTMLElement, part: RepairPart, line: RepairPartLine, op: RepairPartsOp, load: LoadOptions): ReadPayload {
  const preparing = op === 'prepare-category';
  const prepared = op === 'purchase-inbound' && !!line.preparedCatalogRecordId && !!line.generatedSku;
  const inbound = op === 'inbound' || op === 'purchase-inbound' || preparing;
  const borrowing = op === 'borrow';
  const at = dateTime(), reason = input('维修领用 · ' + part.name, 'text', !inbound);
  const returnMode = select(['需要归还', '无需归还']);
  const due = input('', 'datetime-local');
  const dueField = field('预计归还时间', due);
  returnMode.onchange = () => { dueField.hidden = due.disabled = returnMode.value === '无需归还'; };
  let selected: Option | undefined;
  const picker = searchBox(inbound ? '查找入库目录' : '查找可用库存', async (query, signal) => {
    const response = await load(query, signal);
    return response.items.filter(item => scopeCode(item.building) === (borrowing ? line.sourceScope : part.scope)
      && matches(part,item) && (!line.generatedSku || item.sku === line.generatedSku)
      && (inbound ? item.catalogRecordId : item.inventoryRecordId));
  }, describeItem, item => { selected = item; }, line.generatedSku || part.sku || part.name);
  const mode = select(['已有物品','新增物品']);
  const primary = input(), secondary = input();
  let location: {recordId:string;name:string} | undefined;
  const locations = searchBox('查找存放位置', async (query, signal) =>
    ((await load('',signal)).locations || []).filter(v => v.name.includes(query)), v => v.name, value => {location = value;});
  const details = el('div','rp-stack',grid(field('一级分类',primary),field('二级分类',secondary)),locations.root);
  const isNew = () => preparing || mode.value === '新增物品';
  function changeMode() {
    picker.root.hidden = prepared || isNew();
    details.hidden = primary.disabled = secondary.disabled = !isNew();
    if (isNew()) void locations.search();
    else if (!prepared) void picker.search();
  }
  if (op === 'inbound' && !part.sku) host.append(field('入库方式',mode));
  mode.onchange = changeMode;
  host.append(picker.root,details);
  changeMode();
  if (prepared) host.append(hint('沿用已生成的类别号和库位 · ' + line.generatedSku));
  else host.append(field('办理时间', at));
  if (!inbound || op === 'inbound') host.append(field(inbound ? '入库说明' : borrowing ? '借调原因' : '出库原因', reason));
  if (borrowing) host.append(grid(field('归还安排', returnMode), dueField));
  const photos = attachment(true,false,true);
  if (inbound && !preparing) host.append(field('入库照片',photos));
  return async () => {
    const occurredAt = new Date(at.value).toISOString();
    const payload: RepairPartsPayload = prepared ? { preparedCatalogRecordId: line.preparedCatalogRecordId, generatedSku:line.generatedSku } : {occurredAt};
    if (!inbound || op === 'inbound') payload.reason = reason.value.trim();
    if (isNew()) {
      if (!location) throw new Error('请从该楼栋的库位中选择存放位置');
      payload.newItem = { specialty:part.specialty, name:part.name, specification:part.specification,
        primaryCategory:requiredText(primary,'一级分类'), secondaryCategory:requiredText(secondary,'二级分类'),
        location:location.name, locationRecordId:location.recordId };
    } else if (!prepared) {
      if (!selected) throw new Error(inbound ? '请选择入库目录物料' : '请选择对应库存物料');
      if (selected.stockConsistencyError) throw new Error(selected.stockConsistencyError);
      if (!inbound && selected.availableQuantity < line.quantity) throw new Error('可用库存不足，请重新选择库存');
      payload.catalogRecordId = selected.catalogRecordId;
      payload.inventoryRecordId = selected.inventoryRecordId;
    }
    if (inbound && !preparing) payload.inboundPhotos = await files(photos);
    if (op === 'purchase-inbound' && line.responsibilityGeneration !== undefined)
      payload.responsibilityGeneration = line.responsibilityGeneration;
    if (borrowing) {
      payload.requiresReturn = !due.disabled;
      if (!due.disabled) {
        if (Date.parse(due.value) <= Date.parse(occurredAt)) throw new Error('预计归还时间须晚于借调时间');
        payload.expectedReturnAt = new Date(due.value).toISOString();
      }
    }
    return payload;
  };
}

export function actionForm(host: HTMLElement, part: RepairPart, line: RepairPartLine, op: RepairPartsOp, send: Send): ReadPayload {
  const context = { scope:part.scope, repairId:part.repairId, followupId:part.followupId, partId:part.id, lineId:line.id };
  // After procurement or a transfer, inventory is selected in the repair building.
  const load: LoadOptions = (query, signal) => send({ ...context, action:'options', query,
    source:op === 'borrow' || op === 'purchase' ? op : 'stock',
    ...(op === 'borrow' && {sourceScope:line.sourceScope}), specialty:part.specialty }, signal);
  const note = input('', 'text', false);
  switch (op) {
    case 'accept':
      host.append(hint('确认由本人接手此项备件需求。'));
      return () => ({});
    case 'start-purchase': case 'confirm-outbound': case 'approve-outbound':
      host.append(hint(op === 'start-purchase' ? '请核对采购单及收货楼栋。' : op === 'approve-outbound'
        ? '请核对申请物料、数量及领用楼栋，审批结果以原出库单为准。' : '请确认实物已按该单据发出。'));
      return () => ({});
    case 'bind': {
      const kind = select([['', '全部单据'], ...Object.entries(documents)], '', false);
      let candidate: RepairPartsCandidate | undefined;
      const search = searchBox('搜索已有单据', async (query, signal) => (await send({ ...context,
        action:'candidates', query, ...(kind.value && {kind:kind.value as RepairPartsDocument}) }, signal)).items,
        item => [documents[item.kind], item.label, item.recordId, '可分配 ' + item.availableQuantity + part.unit].join(' · '),
        item => { candidate = item; });
      kind.onchange = search.search;
      host.append(field('单据类型', kind), search.root, hint('关联时按该来源的数量分摊，不会重复创建原单。'));
      void search.search();
      return () => {
        if (!candidate) throw new Error('请先选择一张有效单据');
        if (candidate.availableQuantity < line.quantity) throw new Error('可分配数量不足');
        return {kind:candidate.kind, recordId:candidate.recordId};
      };
    }
    case 'outbound': case 'inbound': case 'borrow': case 'purchase-inbound': case 'prepare-category':
      return movement(host, part, line, op, load);
    case 'report-return': case 'extend': case 'confirm-receipt': case 'cancel-borrow': {
      const at = op === 'extend' ? input('', 'datetime-local') : dateTime();
      if (op === 'report-return' || op === 'extend') host.append(field(op === 'extend' ? '新预计归还时间' : '实际归还时间', at));
      if (op === 'cancel-borrow') host.append(hint('撤销后将按原借调单回转库存，请先核对数量和楼栋。'));
      if (op === 'confirm-receipt') host.append(hint('请确认借出的备件已全部收到。'));
      return () => {
        const revision = op === 'cancel-borrow' ? line.cancelRevision : line.revision;
        if (!revision) throw new Error('未取得原借调单版本，请刷新后核对');
        if (op === 'extend' && Date.parse(at.value) <= Date.now()) throw new Error('请填写将来的归还时间');
        if (op === 'report-return' && Date.parse(at.value) > Date.now()) throw new Error('实际归还时间不能晚于当前时间');
        return {revision, ...(op === 'extend' && {expectedReturnAt:new Date(at.value).toISOString()}),
          ...(op === 'report-return' && {returnedAt:new Date(at.value).toISOString()})};
      };
    }
    case 'purchase': return purchaseForm(host, part, line, load);
    case 'approve-purchase': {
      const method = select(['综合采购', '需求自采']);
      host.append(field('采购方式', method));
      return () => ({purchaseMethod:method.value === '综合采购' ? '综合采购' : '需求自采'});
    }
    case 'reject-purchase':
      host.append(hint('请核对原采购单，确认驳回本次采购申请。'));
      return () => ({});
    case 'reject-outbound': {
      note.required = true;
      host.append(field('驳回原因', note));
      return () => {
        const text = requiredText(note, '驳回原因');
        if (Array.from(text).length < 2) throw new Error('驳回原因至少填写两个字');
        return {reason:text};
      };
    }
    case 'order': {
      const quantity = numberInput(line.quantity), amount = numberInput('', true), pay = attachment();
      quantity.min = String(line.quantity);
      host.append(grid(field('实际数量', quantity), field('实际金额（元）', amount)), field('付款附件', pay), field('下单备注', note));
      return async () => ({actualQuantity:quantity.valueAsNumber, actualAmount:amount.valueAsNumber,
        note:note.value.trim(), paymentAttachments:await files(pay)});
    }
    case 'receive': {
      const at = dateTime(), photos = attachment(true, true), invoices = attachment();
      host.append(field('签收时间', at), field('签收照片', photos), field('发票附件', invoices), field('签收备注', note));
      return async () => ({receiptTime:Date.parse(at.value), note:note.value.trim(),
        receiptPhotos:await files(photos), invoices:await files(invoices)});
    }
  }
}
