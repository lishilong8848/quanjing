import { REPAIR_PARTS_SCOPES, REPAIR_PARTS_FILE_LIMITS, type RepairPartsCommand, type RepairPartsFile,
  type RepairPartsResults, type RepairPartsScope } from './contract';

export type Send = <C extends RepairPartsCommand>(command: C, signal?: AbortSignal) => Promise<RepairPartsResults[C['action']]>;
export type Option = RepairPartsResults['options']['items'][number];
export type Choice = readonly [string, string];

export function scopeCode(value?: string): RepairPartsScope | undefined {
  const code = value?.trim().toUpperCase().replace(/^南通\s*[-－]?\s*/, '').replace(/楼$|站$/, '');
  return REPAIR_PARTS_SCOPES.find(scope => scope === code);
}
export const building = (code: string) => code === '110' ? '110站' : code + '楼';
export const message = (e: unknown) => e instanceof Error ? e.message : '请求失败，请重新核对';
export const mutationId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');

export function el<T extends keyof HTMLElementTagNameMap>(tag: T, cls = '', ...children: (Node | string)[]) {
  const node = document.createElement(tag);
  node.className = cls;
  node.append(...children);
  return node;
}
export const row = (...children: (Node | string)[]) => el('div', 'rp-row', ...children);
export const grid = (...children: (Node | string)[]) => el('div', 'rp-grid', ...children);
export const hint = (text: string) => el('p', 'rp-hint', text);
export function button(label: string, click: () => void, kind = '') {
  const b = el('button', 'rp-button ' + kind, label);
  b.type = 'button';
  b.onclick = click;
  return b;
}
export function field(text: string, control: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement) {
  control.setAttribute('aria-label', text);
  return el('label', 'rp-field', el('span', '', text, control.required ? ' *' : ''), control);
}
export function input(value = '', type = 'text', required = true) {
  const control = el('input');
  control.type = type;
  control.required = required;
  control.value = value;
  control.autocomplete = 'off';
  return control;
}
export function numberInput(value: number | string, money = false) {
  const control = input(String(value), 'number');
  control.step = money ? '0.01' : '1';
  control.min = money ? '0' : '1';
  return control;
}
export function dateTime() {
  const now = new Date();
  return input(new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16), 'datetime-local');
}
export function choices(control: HTMLSelectElement, options: readonly (Choice | string)[], selected = '') {
  control.replaceChildren(...options.map(option => typeof option === 'string' ? new Option(option, option) : new Option(option[1], option[0])));
  if (selected) control.value = selected;
}
export function select(options: readonly (Choice | string)[], selected = '', required = true) {
  const control = el('select');
  control.dataset.nativeSelect = '';
  control.required = required;
  choices(control, options, selected);
  return control;
}
export function requiredText(control: HTMLInputElement | HTMLTextAreaElement, label: string) {
  const text = control.value.trim();
  if (!text) { control.focus(); throw new Error('请填写' + label); }
  return text;
}

export function attachment(photos = false, required = false, inbound = false) {
  const control = input('', 'file', required);
  control.accept = photos ? 'image/jpeg,image/png,image/webp' : 'image/jpeg,image/png,image/webp,application/pdf,.xlsx,.xls,.doc,.docx';
  control.multiple = true;
  if (inbound) control.dataset.inbound = 'true';
  return control;
}
export function checkAttachments(form: HTMLFormElement) {
  const limits = REPAIR_PARTS_FILE_LIMITS;
  let total = 0;
  for (const control of form.querySelectorAll<HTMLInputElement>('input[type=file]')) {
    if (control.disabled) continue;
    const files = Array.from(control.files || []);
    if (files.length > limits.perGroup) throw new Error('每组最多选择 ' + limits.perGroup + ' 个附件');
    const limit = control.dataset.inbound ? limits.inboundPhotoBytes : limits.perFileBytes;
    for (const file of files) {
      if (file.size > limit) throw new Error(file.name + ' 超过 ' + limit / 1048576 + ' MiB，请压缩后再试');
      total += file.size;
    }
  }
  if (total > limits.totalBytes) throw new Error('附件合计不能超过 ' + limits.totalBytes / 1048576 + ' MiB');
}
export async function files(control: HTMLInputElement): Promise<RepairPartsFile[]> {
  const data: RepairPartsFile[] = [];
  for (const file of Array.from(control.files || [])) {
    if (!file.size) throw new Error(file.name + ' 是空文件，请重新选择');
    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('无法读取 ' + file.name));
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.readAsDataURL(file);
    });
    data.push({ name: file.name, mimeType: file.type || 'application/octet-stream', base64 });
  }
  return data;
}

// Late search responses must never repopulate a different source, line or building.
export function searchBox<T>(label: string, load: (query: string, signal: AbortSignal) => Promise<T[]>,
  describe: (value: T) => string, choose: (value?: T) => void, initial = '') {
  const query = input(initial, 'search', false);
  query.placeholder = label;
  query.setAttribute('aria-label', label);
  const results = el('div', 'rp-options');
  const info = hint('');
  info.role = 'status';
  let controller: AbortController | undefined;
  const clear = () => {
    controller?.abort();
    results.replaceChildren();
    info.textContent = '';
    choose();
  };
  async function search() {
    clear();
    const active = controller = new AbortController();
    info.textContent = '正在查找…';
    try {
      const items = await load(query.value.trim(), active.signal);
      if (active.signal.aborted) return;
      info.textContent = items.length ? '请选择匹配项' : '未找到可选记录';
      for (const item of items) {
        const text = describe(item);
        results.append(button(text, () => {
          choose(item);
          info.textContent = '已选 · ' + text;
          results.replaceChildren();
        }));
      }
    } catch (error) {
      if (!active.signal.aborted) info.textContent = message(error);
    }
  }
  query.oninput = clear;
  query.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); void search(); } };
  const root = el('div', 'rp-lookup', row(query, button('查询', search)), info, results);
  return { root, clear, search };
}
export function describeItem(item: Option) {
  return [item.name, item.specification, item.brand, item.sku, item.building, item.location,
    '可用 ' + item.availableQuantity + (item.unit || ''), item.stockConsistencyError].filter(Boolean).join(' · ');
}
