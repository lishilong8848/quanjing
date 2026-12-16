import { REPAIR_PARTS_SCOPES, type RepairPartLineInput, type RepairPartsCommand,
  type RepairPartsContext, type RepairPartsSource } from './contract';
import { building, button, choices, describeItem, el, field, grid, hint, input, message, numberInput,
  requiredText, row, scopeCode, searchBox, select, type Option, type Send } from './fields';

export const sources = { stock: '库存领用', borrow: '跨楼借调', purchase: '采购申请' };
export type CreateDraft = Omit<Extract<RepairPartsCommand, {action:'create'}>, 'mutationId'>;

export function createForm(host: HTMLElement, context: Required<RepairPartsContext>, specialty: string, send: Send,
  permissions?: string[]) {
  const profession = input(specialty);
  profession.readOnly = !!specialty;
  const name = input(), spec = input('', 'text', false), sku = input('', 'text', false);
  const unit = input(), total = numberInput(1);
  const summary = hint('');
  const rows = el('div', 'rp-stack');
  const lines = new Map<HTMLElement, {quantity: HTMLInputElement; read: () => RepairPartLineInput; reload: () => void}>();
  function count() {
    const sum = [...lines.values()].reduce((n, line) => n + (line.quantity.valueAsNumber || 0), 0);
    const rest = total.valueAsNumber - sum;
    summary.textContent = '已分配 ' + sum + ' / ' + (total.value || '—') + ' ' + unit.value +
      (rest > 0 ? ' · 还需分配 ' + rest : rest < 0 ? ' · 超出 ' + -rest : '');
    summary.classList.toggle('rp-warning', rest !== 0);
    return sum;
  }
  function addLine() {
    const source = select(Object.entries(sources));
    const lender = select([['', '选择借出楼栋'], ...REPAIR_PARTS_SCOPES.filter(v => v !== context.scope)
      .map(v => [v, building(v)] as const)]);
    const other = field('借出楼栋', lender);
    const quantity = numberInput(Math.max(1, total.valueAsNumber - count()) || 1);
    const assignee = select([], '', false);
    const assigneeField = field('接单人',assignee);
    const note = hint('');
    const remove = button('移除', () => {
      request?.abort();
      picker.clear();
      lines.delete(block);
      block.remove();
      count();
    });
    const sourceType = () => source.value as RepairPartsSource;
    const options = (query: string, signal: AbortSignal) => send({ ...context, action:'options',
      source: sourceType(), query, specialty: profession.value.trim(),
      ...(source.value === 'borrow' && {sourceScope:scopeCode(lender.value)}) }, signal);
    let chosen: Option | undefined;
    const picker = searchBox('按名称、规格或类别号查找', async (query, signal) => {
      const result = await options(query, signal);
      return result.items.filter(item => scopeCode(item.building) === (source.value === 'borrow' ? lender.value : context.scope));
    }, describeItem, item => {
      chosen = item;
      if (item) {
        if (!name.value.trim()) name.value = item.name;
        if (!spec.value.trim()) spec.value = item.specification;
        if (!unit.value.trim()) unit.value = item.unit;
        if (!sku.value.trim()) sku.value = item.sku;
        if (!profession.value && item.specialty) profession.value = item.specialty;
        count();
      }
    });
    let request: AbortController | undefined;
    async function reload() {
      request?.abort();
      picker.clear();
      const borrowing = source.value === 'borrow';
      other.hidden = lender.disabled = !borrowing;
      picker.root.hidden = borrowing && !lender.value;
      assignee.required = !!permissions && !permissions.includes(source.value);
      assigneeField.firstChild!.textContent = assignee.required ? '接单人 *' : '接单人';
      const placeholder = assignee.required ? '请选择有权接单人员' : '本人办理';
      choices(assignee, [['', placeholder]]);
      note.textContent = '';
      if (picker.root.hidden || !profession.value.trim()) return;
      const current = request = new AbortController();
      note.textContent = '正在读取可指派人员…';
      try {
        const response = await options('', current.signal);
        if (current.signal.aborted) return;
        choices(assignee, [['', placeholder], ...response.assignees.map(person => [person.id, person.name] as const)]);
        note.textContent = response.assignees.length ? '' : '当前范围暂无可指派人员';
      } catch (error) {
        if (!current.signal.aborted) note.textContent = message(error);
      }
    }
    const block = el('section', 'rp-split',
      grid(field('来源', source), other, field('分拆数量', quantity), assigneeField),
      note, picker.root, row(button('刷新接单人', reload), remove));
    function read(): RepairPartLineInput {
      if (source.value === 'borrow') requiredText(sku,'借调物料类别号');
      if (chosen && (chosen.name !== name.value.trim() || chosen.unit !== unit.value.trim() ||
        (chosen.specification || '') !== spec.value.trim() || (sku.value.trim() && chosen.sku !== sku.value.trim()) ||
        chosen.specialty && chosen.specialty !== profession.value.trim())) {
        throw new Error('选中物料与需求不一致，请重新核对名称、规格、类别号、专业和单位');
      }
      return {
        source: sourceType(), quantity: quantity.valueAsNumber,
        ...(source.value === 'borrow' && {sourceScope: scopeCode(lender.value)}),
        ...(assignee.value && {assignee:assignee.value}),
        ...(chosen?.catalogRecordId && {catalogRecordId:chosen.catalogRecordId}),
        ...(chosen?.inventoryRecordId && {inventoryRecordId:chosen.inventoryRecordId}),
      };
    }
    lines.set(block, {read, quantity, reload});
    source.onchange = lender.onchange = reload;
    quantity.oninput = count;
    rows.append(block);
    void reload();
    count();
  }
  total.oninput = () => {
    if (lines.size === 1) [...lines.values()][0].quantity.value = total.value;
    count();
  };
  unit.oninput = count;
  profession.onchange = () => lines.forEach(line => line.reload());
  host.append(grid(field('专业', profession), field('需求数量', total), field('备件名称', name),
    field('规格型号', spec), field('类别号', sku), field('单位', unit)),
    hint('可手填需求并指派接单人，也可在下方选取物料。各来源数量合计须等于需求数量。'),
    row(el('strong', '', '数量分拆'), summary, button('添加来源', addLine)), rows);
  addLine();
  return (): CreateDraft => {
    if (!lines.size || count() !== total.valueAsNumber) throw new Error('请核对分拆数量和需求数量');
    return { ...context, action:'create', specialty: requiredText(profession, '专业'), name: requiredText(name, '备件名称'),
      specification: spec.value.trim(), sku:sku.value.trim(), unit:requiredText(unit, '单位'),
      quantity:total.valueAsNumber, lines:[...lines.values()].map(line => line.read()) };
  };
}
