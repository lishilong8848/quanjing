import { type RepairPart, type RepairPartLine, type RepairPartsCommand, type RepairPartsContext,
  type RepairPartsOp, type RepairPartsList, type RepairPartsScope } from './contract';
import { building, button, checkAttachments, el, field, grid, hint, input, message, mutationId, row, select, type Send } from './fields';
import { createForm, sources, type CreateDraft } from './create';
import { actionForm, documents, operations } from './actions';
import './board.css';

export type BoardConfig = {
  scopes: RepairPartsScope[];
  repairId?: string;
  followupId?: string;
  specialty?: string;
  readOnly?: boolean;
  chooseFollowup?: boolean;
  findFollowup?: (scope:RepairPartsScope, select:(project:string, followup:string)=>void) => HTMLElement;
  onPartsChange?: (before: RepairPart[], after: RepairPart[], op?: RepairPartsOp) => void;
  showAssigned?: boolean;
};
type ActDraft = Omit<Extract<RepairPartsCommand, {action:'act'}>, 'mutationId'>;
type Draft = CreateDraft | ActDraft;
type Target = {part: RepairPart; line: RepairPartLine; op: RepairPartsOp};

export function lineDisposition(line: RepairPartLine) {
  if (['已取消','已撤销'].includes(line.status)) return 'settled';
  if (line.source === 'borrow') {
    if (line.status === '双方已确认归还') return 'settled';
    if (['待借入方归还','待借出方确认','归还待核对'].includes(line.status)) return 'pending';
  }
  if (line.used >= line.quantity) return 'settled';
  if (['已驳回','驳回申请','已终止'].includes(line.status)) return 'review';
  return 'pending';
}

export function pendingParts(items: RepairPart[], kind: 'pending' | 'review' = 'pending') {
  return items.filter(part => part.lines.some(line => lineDisposition(line) === kind));
}

export function reviewMessage(line: RepairPartLine, unit: string) {
  return (line.status === '已终止' ? '已终止' : '已驳回') + '，还有 ' + (line.quantity - (line.used ?? 0)) +
    ' ' + unit + '未使用，请核对是否重办。';
}
function samePart(item: RepairPart, ctx: RepairPartsContext) {
  return item.scope === ctx.scope && (!ctx.repairId || ctx.repairId === item.repairId)
    && (!ctx.followupId || ctx.followupId === item.followupId);
}

export function mountBoard(root: HTMLElement, config: BoardConfig, send: Send) {
  const { scopes, repairId, followupId } = config;
  if (!scopes.length) throw new Error('无可用维修楼栋');
  const ctx: RepairPartsContext = { scope:scopes[0], ...(repairId && {repairId}), ...(followupId && {followupId}) };
  const buildingPicker = select(scopes.map(s => [s, building(s)] as const));
  buildingPicker.setAttribute('aria-label', '维修楼栋');
  const search = input('', 'search', false);
  search.placeholder = '查找物料、维修单或接单人';
  search.setAttribute('aria-label', '筛选备件');
  const filter = select([['all','全部需求'], ['todo','可办理'], ['open','未结清'], ['review','待核对重办']], '', false);
  if (config.showAssigned) filter.add(new Option('指派给我 · 待接单','assigned'));
  filter.setAttribute('aria-label', '办理状态');
  const list = el('div', 'rp-stack');
  const summary = hint('正在读取备件…'), alert = hint(''), receipt = hint('');
  alert.role = 'alert';
  alert.className = 'rp-warning';
  receipt.role = 'status';
  const edit = el('div');
  const create = button('新增需求', () => openEditor(), 'primary');
  create.hidden = true;
  const refresh = button('刷新', () => void load());
  const tools = row(buildingPicker, search, filter, refresh, create);
  const board = el('div', 'rp-board', tools, summary, alert, receipt, edit, list);
  const discard = el('div', 'rp-board');
  discard.hidden = true;
  discard.role = 'alertdialog';
  discard.setAttribute('aria-label','放弃备件表单');
  root.replaceChildren(board, discard);
  const lifetime = new AbortController();
  let reading: AbortController | undefined;
  let active: Target | undefined;
  let editing = false, busy = false, stale = false;
  let snapshot: RepairPartsList | undefined;
  let nextPoll = 0;
  function updateSnapshot(next: RepairPartsList, op?: RepairPartsOp) {
    const previous = snapshot;
    snapshot = next;
    if (previous && config.onPartsChange) {
      // A view refresh must never turn an acknowledged mutation into a failed submission.
      try { config.onPartsChange(previous.items, next.items, op); } catch { /* The board still has the receipt. */ }
    }
  }
  const canCreate = () => !!snapshot && !config.readOnly && (config.chooseFollowup || !!ctx.repairId && !!ctx.followupId) &&
    (!snapshot.permissions || snapshot.permissions.includes('create'));
  function valid() {
    if (config.readOnly || !snapshot || alert.textContent) return false;
    if (!active) return canCreate();
    const {part, line, op} = active;
    const current = snapshot.items.find(item => item.id === part.id);
    const currentLine = current?.lines.find(item => item.id === line.id);
    return current?.version === part.version && currentLine?.actions.includes(op)
      && currentLine.revision === line.revision && currentLine.cancelRevision === line.cancelRevision;
  }
  function card(item: RepairPart) {
    const meta = [item.specialty, item.specification, item.sku].filter(Boolean).join(' · ');
    const title = row(el('strong', '', item.name), el('span', 'rp-tag', item.status),
      el('b', 'rp-count', '已用 ' + item.used + ' / ' + item.quantity + ' ' + item.unit));
    const card = el('article', 'rp-card', title, hint(meta));
    if (!followupId) card.append(hint('维修单 ' + item.repairId + ' · 跟进 ' + item.followupId));
    for (const line of item.lines) {
      const info = [sources[line.source], line.sourceScope ? building(line.sourceScope) + '借出' : '',
        line.quantity + ' ' + item.unit, line.assigneeName || line.assignee || '未指派'].filter(Boolean).join(' · ');
      const status = config.showAssigned && line.actions.includes('accept') ? '指派给我 · 待接单' : line.status;
      const section = el('div', 'rp-line', row(el('strong','', info), el('span','rp-tag',status),
        el('span','rp-count', '已用 ' + (line.used ?? '—') + ' ' + item.unit)));
      const ids = Object.entries(line.documents || {}).map(([kind, id]) => (documents[kind as keyof typeof documents] || kind) + ' ' + id);
      if (!ids.length && line.recordId) ids.push('单据 ' + line.recordId);
      if (line.taskId) ids.push('任务 ' + line.taskId);
      if (ids.length) section.append(hint(ids.join(' · ')));
      if (line.message) section.append(hint(line.message));
      if (lineDisposition(line) === 'review') section.append(el('p','rp-warning',reviewMessage(line,item.unit)));
      if (!config.readOnly && !alert.textContent && !editing) {
        const actions = row();
        for (const op of line.actions) {
          if (!Object.prototype.hasOwnProperty.call(operations, op)) continue;
          const danger = op.startsWith('reject') || op === 'cancel-borrow';
          const primary = !danger && op !== 'bind' && op !== 'extend' && (op !== 'inbound' || !line.actions.includes('outbound'));
          actions.append(button(operations[op], () => openEditor({part:item,line,op}), danger ? 'danger' : primary ? 'primary' : ''));
        }
        if (actions.childElementCount) section.append(actions);
      }
      card.append(section);
    }
    return card;
  }
  function render() {
    create.hidden = !canCreate() || editing || !!alert.textContent;
    buildingPicker.disabled = editing;
    filter.disabled = search.disabled = editing;
    if (!snapshot) { list.replaceChildren(); return; }
    const query = search.value.trim().toLowerCase();
    const pending = pendingParts(snapshot.items);
    const review = pendingParts(snapshot.items,'review');
    const shown = snapshot.items.filter(item => {
      if (filter.value === 'todo' && !item.lines.some(line => line.actions.length)) return false;
      if (filter.value === 'assigned' && !item.lines.some(line => line.actions.includes('accept'))) return false;
      if (filter.value === 'open' && !pending.includes(item)) return false;
      if (filter.value === 'review' && !review.includes(item)) return false;
      return [item.name, item.specification, item.sku, item.repairId, item.followupId, item.specialty,
        ...item.lines.map(line => line.assigneeName)].join(' ').toLowerCase().includes(query);
    });
    summary.textContent = snapshot.items.length + ' 项需求 · ' + pending.length + ' 项未结清' +
      (review.length ? ' · ' + review.length + ' 项待核对重办' : '') + '。仅实际出库计入已用。';
    list.replaceChildren(...(shown.length ? shown.map(card) : [hint(snapshot.items.length ? '没有匹配的需求' : '当前范围暂无备件需求')]));
    if (editing && !busy && !valid() && !stale) {
      stale = true;
      const warning = el('p', 'rp-warning', '数据或权限已变化，请取消本次办理并重新核对。');
      edit.prepend(warning);
      const submit = edit.querySelector<HTMLButtonElement>('[type=submit]');
      if (submit) submit.disabled = true;
    }
  }

  function closeEditor() {
    board.hidden = false;
    discard.hidden = true;
    edit.replaceChildren();
    editing = stale = false;
    active = undefined;
    render();
  }
  // Keep the decision inside the active dialog, including when it is in the browser's top layer.
  function requestClose(close: () => void) {
    if (busy) return;
    if (!editing) return close();
    const resume = button('继续填写', () => {
      discard.hidden = true;
      board.hidden = false;
      edit.querySelector('button')?.focus();
    });
    discard.replaceChildren(el('strong', '', '放弃尚未提交的备件表单？'),
      hint('放弃后，本次填写的内容和选取的附件将不会保留。'),row(resume,button('放弃填写',close,'danger')));
    board.hidden = true;
    discard.hidden = false;
    resume.focus();
  }
  function openEditor(target?: Target) {
    if (editing || busy) return;
    active = target;
    if (!valid()) return;
    receipt.textContent = '';
    editing = true;
    render();
    const form = el('form', 'rp-edit');
    const controls = el('fieldset', 'rp-stack');
    const label = target ? operations[target.op] : '新增需求';
    let checkingLink = !target && !ctx.followupId;
    const error = el('p', 'rp-warning');
    error.role = 'alert';
    const submit = button('确认' + label, () => {}, 'primary');
    submit.type = 'submit';
    const cancel = button('取消', () => { if (!busy) closeEditor(); });
    const top = row(el('strong', '', label), cancel);
    const action = row(submit);
    controls.append(top);
    let read: () => Draft | Promise<Draft | void>;
    if (target) {
      const {part, line, op} = target;
      controls.append(hint([building(part.scope),part.name,part.specification,sources[line.source],
        line.quantity + ' ' + part.unit, line.recordId].filter(Boolean).join(' · ')));
      const payload = actionForm(controls, part, line, op, send);
      read = async () => ({ action:'act', scope:part.scope, repairId:part.repairId, followupId:part.followupId,
        partId:part.id, lineId:line.id, version:part.version, op, payload:await payload() });
    } else if (ctx.repairId && ctx.followupId) {
      read = createForm(controls, {scope:ctx.scope,repairId:ctx.repairId,followupId:ctx.followupId},
        config.specialty || '', send, snapshot?.permissions);
    } else {
      // Panorama history carries a repair ID only. Use a verified follow-up, never a device or inspection ID.
      const repair = input(ctx.repairId), followup = input();
      repair.readOnly = !!ctx.repairId;
      const previousItems = [...new Map(snapshot!.items.map(item => [item.followupId,item])).values()];
      const known = select([['','选择已有需求的跟进或填写编号'], ...previousItems.map(item =>
        [item.followupId,item.name + ' · ' + item.followupId] as const)], '', false);
      known.onchange = () => {
        repair.value = ctx.repairId || previousItems.find(item=>item.followupId === known.value)?.repairId || '';
        followup.value = known.value;
      };
      const lookup = el('div','rp-stack',hint('请使用灯塔已保存的维修单和跟进记录编号。'),
        grid(field('维修单记录编号',repair),field('跟进记录编号',followup)));
      if (previousItems.length) lookup.prepend(field('已有跟进',known));
      if (!ctx.repairId && config.findFollowup) {
        lookup.prepend(config.findFollowup(ctx.scope, (projectId, followupId) => {
          known.value = '';
          repair.value = projectId;
          followup.value = followupId;
        }));
      }
      controls.append(lookup);
      submit.textContent = '核对跟进';
      read = async () => {
        const link = {scope:ctx.scope,repairId:repair.value.trim(),followupId:followup.value.trim()};
        if (![link.repairId,link.followupId].every(id=>/^rec[A-Za-z0-9_-]{1,125}$/.test(id)))
          throw new Error('请核对维修单和跟进记录编号');
        const data = await send({action:'list', ...link},lifetime.signal);
        if (data.unchanged || !data.permissions?.includes('create') || !data.items.every(item=>samePart(item,link)))
          throw new Error('该跟进没有新增权限或关联不匹配');
        if (lifetime.signal.aborted) return;
        lookup.replaceWith(hint('维修单 ' + link.repairId + ' · 跟进 ' + link.followupId));
        read = createForm(controls,link,data.items[0]?.specialty || '',send,data.permissions);
        controls.append(error,action);
        checkingLink = false;
      };
    }
    controls.append(error, action);
    form.append(controls);
    edit.append(form);
    form.scrollIntoView({block:'nearest'});
    let previous = '', id = '';
    form.onsubmit = async e => {
      e.preventDefault();
      if (busy || stale || !valid() || !form.reportValidity()) return;
      try { checkAttachments(form); } catch (cause) { error.textContent = message(cause); return; }
      busy = controls.disabled = refresh.disabled = true;
      submit.textContent = '正在提交…';
      error.textContent = '';
      let sent = false;
      try {
        const draft = await read();
        if (!draft || lifetime.signal.aborted) return;
        if (!valid()) throw new Error('备件数据已变更，请核对最新进度');
        const body = JSON.stringify(draft);
        if (previous !== body) { id = mutationId(); previous = body; }
        reading?.abort();
        sent = true;
        const {item} = await send({...draft, mutationId:id});
        if (lifetime.signal.aborted) return;
        if (!item || !samePart(item, draft) || (target && item.id !== target.part.id))
          throw new Error('未收到匹配的业务回执，请刷新核对');
        updateSnapshot({ ...snapshot!, revision:'', items:[item, ...snapshot!.items.filter(old => old.id !== item.id)] }, target?.op);
        receipt.textContent = label + '已提交 · ' + item.name + ' · ' + item.status;
        if (draft.action === 'act' && draft.op === 'purchase' && draft.payload.shared?.immediateOutbound)
          receipt.textContent += '。已选择立即领用，请先核对原出库结果，避免重复申请。';
        search.value = '';
        filter.value = 'all';
        closeEditor();
      } catch (cause) {
        error.textContent = message(cause) + (sent ? '。请先核对当前状态，原内容重试将沿用本次请求编号。' : '');
        if (sent && (cause as {status?:number})?.status === 403) snapshot = undefined;
      } finally {
        busy = controls.disabled = refresh.disabled = false;
        submit.textContent = checkingLink ? '核对跟进' : '确认' + label;
        if (!lifetime.signal.aborted) { render(); if (sent) void load(); }
      }
    };
  }

  async function load(poll = false) {
    if (busy || lifetime.signal.aborted || (reading && !reading.signal.aborted)) return;
    const request = reading = new AbortController();
    refresh.disabled = true;
    try {
      const ifRevision = poll && !alert.textContent ? snapshot?.revision : undefined;
      let data = await send({action:'list', ...ctx, ...(ifRevision && {ifRevision})}, request.signal);
      if (request.signal.aborted) return;
      if (data.unchanged === true && ifRevision) {
        if (snapshot?.revision === ifRevision && data.revision === ifRevision && data.items?.length === 0 &&
            JSON.stringify(data.permissions) === JSON.stringify(snapshot.permissions)) {
          nextPoll = Date.now() + 950;
          return;
        }
        // The server did not acknowledge the exact snapshot we still have. Recover without clearing the list.
        data = await send({action:'list', ...ctx}, request.signal);
        if (request.signal.aborted) return;
      }
      if (data.unchanged || typeof data.revision !== 'string') throw new Error('备件清单版本未核对，请刷新');
      if (!Array.isArray(data.items) || data.items.some(item => !samePart(item, ctx) ||
        !Array.isArray(item.lines) || item.lines.some(line => !Array.isArray(line.actions))))
        throw new Error('备件数据范围或格式异常');
      const changed = !snapshot || !!alert.textContent || JSON.stringify(snapshot) !== JSON.stringify(data);
      alert.textContent = '';
      if (changed) { updateSnapshot(data); render(); }
      nextPoll = Date.now() + 950;
    } catch (e) {
      if (request.signal.aborted) return;
      const status = (e as {status?:number})?.status;
      if (status === 401 || status === 403) {
        snapshot = undefined;
        closeEditor();
      }
      alert.textContent = message(e);
      if (!snapshot) summary.textContent = '暂无法核对备件';
      render();
      nextPoll = Date.now() + 10000;
    } finally {
      if (reading === request) { reading = undefined; refresh.disabled = busy; }
    }
  }
  buildingPicker.onchange = () => {
    if (editing) return;
    reading?.abort();
    ctx.scope = scopes[buildingPicker.selectedIndex];
    snapshot = undefined;
    receipt.textContent = alert.textContent = search.value = '';
    summary.textContent = '正在读取备件…';
    render();
    void load();
  };
  search.oninput = filter.onchange = render;
  const tick = () => {
    if (!document.hidden && board.getClientRects().length && Date.now() >= nextPoll) void load(true);
  };
  const timer = window.setInterval(tick, 200);
  document.addEventListener('visibilitychange', tick);
  void load();
  return {
    requestClose,
    updateAssigned(counts: Partial<Record<RepairPartsScope, number>>) {
      scopes.forEach((code,index) => {
        const count = counts[code];
        buildingPicker.options[index].text = building(code) + (count ? ' · 待接单 ' + count : '');
      });
    },
    destroy() {
      lifetime.abort();
      reading?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
      board.remove();
      discard.remove();
    },
  };
}
