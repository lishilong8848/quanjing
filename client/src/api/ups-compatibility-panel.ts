// This panel runs inside the isolated, trusted UPS document. Its controls use
// the same ups-part events and training state as the 3D model.
export const UPS_COMPATIBILITY_STYLE = `
  .ups-compatibility{display:grid;gap:12px;padding:clamp(12px,2vw,24px)}
  .ups-compatibility h2,.ups-compatibility h3,.ups-compatibility p{margin:0}
  .ups-compatibility h2{font-size:18px;color:var(--accent)}
  .ups-compatibility h3{font-size:14px}
  .ups-compatibility p{color:var(--muted);font-size:13px;line-height:1.5}
  .ups-compatible-groups{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
  .ups-compatible-group{display:grid;align-content:start;gap:8px;padding:12px;border:1px solid var(--line);border-radius:8px;background:var(--surface)}
  .ups-compatible-controls{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
  .ups-compatibility button{min-height:40px;padding:5px 8px;border:1px solid var(--line);border-radius:6px;background:#0e1b27;color:#e8f1f5;font:inherit;font-size:13px;cursor:pointer;overflow-wrap:anywhere}
  .ups-compatibility button:hover{border-color:var(--accent)}
  .ups-compatibility button:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
  .ups-compatibility button[data-next="true"]{border-color:#f3cb84;background:#3b3428}
  .ups-compatibility button[aria-pressed="true"] small{color:#91dfb9}
  .ups-compatibility button small{display:block;margin-top:3px;color:var(--muted)}
  .ups-compatible-hold{touch-action:none;user-select:none}
  .ups-compatible-hold[data-holding="true"]{background:#244659;border-color:var(--accent)}
  .ups-compatible-confirm{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px;border:1px solid #8d7753;border-radius:6px}
  #stage[data-renderer="compatibility"]{height:auto;overflow:visible}
  .workbench[data-renderer="compatibility"]>.stage{order:1}
  @media(max-width:700px){.ups-compatible-groups{grid-template-columns:minmax(0,1fr)}}
`;

export const UPS_COMPATIBILITY_SCRIPT = `
  function openCompatibilityPanel(viewport, canvas, lastState) {
    if (typeof window.createUpsTraining !== 'function' || !document.getElementById('scenario-choice')) return false;
    const panel = document.createElement('div');
    panel.className = 'ups-compatibility';
    panel.innerHTML =
      '<h2 tabindex="-1">UPS 兼容模式</h2><p>可通过下方操作面板继续练习和考核。</p>';
    const groups = document.createElement('div');
    groups.className = 'ups-compatible-groups';
    panel.appendChild(groups);
    const switches = new Map();
    const holdButtons = new Map();
    const dispatch = action => canvas.dispatchEvent(new CustomEvent('ups-part', { detail: action }));
    function button(container, name, action) {
      const item = document.createElement('button');
      item.type = 'button';
      item.textContent = name;
      if (action) item.addEventListener('click', action);
      container.appendChild(item);
      return item;
    }
    function group(name, entries) {
      const section = document.createElement('section');
      section.className = 'ups-compatible-group';
      const heading = document.createElement('h3');
      heading.textContent = name;
      const controls = document.createElement('div');
      controls.className = 'ups-compatible-controls';
      section.append(heading, controls);
      groups.appendChild(section);
      for (const [id, title] of entries) {
        const control = button(controls, title, () => dispatch({ type: 'toggle', id }));
        const status = document.createElement('small');
        control.appendChild(status);
        switches.set(id, { control, status });
      }
      return { section, controls };
    }
    const input = group('输入配电柜', [['LOW_MAIN', '主路电源'], ['LOW_BYPASS', '旁路电源'], ['MAINT', '维修旁路 MAINT']]);
    const key = button(input.controls, '维修旁路钥匙', () => dispatch({ type: 'unlock' }));
    const main = group('UPS 主机', [['Q1', 'Q1 主路输入'], ['Q2', 'Q2 旁路输入'], ['Q4', 'Q4 内部输出']]);
    const screen = document.createElement('p');
    screen.setAttribute('role', 'status');
    main.section.appendChild(screen);
    const holdHint = document.createElement('p');
    holdHint.textContent = '按住面板键 3～10 秒后松开，键盘可按住空格或回车。';
    main.section.appendChild(holdHint);
    const keys = document.createElement('div');
    keys.className = 'ups-compatible-controls';
    main.section.appendChild(keys);
    let hold;
    function finishHold(token, commit) {
      if (!hold || hold.token !== token) return;
      const { id, control, start } = hold;
      hold = undefined;
      delete control.dataset.holding;
      if (commit) dispatch({ type: 'hold', id, ms: performance.now() - start });
    }
    function beginHold(id, control, token) {
      if (hold) return;
      hold = { id, control, token, start: performance.now() };
      control.dataset.holding = 'true';
    }
    for (const [id, name] of [['0', '0 关闭逆变器'], ['I', 'I 启动逆变器']]) {
      const control = button(keys, name);
      control.className = 'ups-compatible-hold';
      control.addEventListener('pointerdown', event => {
        if (event.button !== 0 || event.isPrimary === false) return;
        control.setPointerCapture(event.pointerId);
        beginHold(id, control, event.pointerId);
      });
      control.addEventListener('pointerup', event => finishHold(event.pointerId, true));
      control.addEventListener('lostpointercapture', event => finishHold(event.pointerId, false));
      control.addEventListener('pointercancel', event => finishHold(event.pointerId, false));
      const isHoldKey = event => event.key === ' ' || event.key === 'Enter';
      control.addEventListener('keydown', event => {
        if (!isHoldKey(event)) return;
        event.preventDefault();
        if (!event.repeat) beginHold(id, control, event.key);
      });
      control.addEventListener('keyup', event => {
        if (!isHoldKey(event)) return;
        event.preventDefault();
        finishHold(event.key, true);
      });
      control.addEventListener('blur', () => { if (hold) finishHold(hold.token, false); });
      holdButtons.set(id, control);
    }
    const confirmation = document.createElement('div');
    confirmation.className = 'ups-compatible-confirm';
    confirmation.hidden = true;
    const question = document.createElement('p');
    question.textContent = '确认关闭逆变器？';
    confirmation.appendChild(question);
    button(confirmation, '取消', () => dispatch({ type: 'confirm', accepted: false }));
    button(confirmation, '确认关闭', () => dispatch({ type: 'confirm', accepted: true }));
    main.section.appendChild(confirmation);
    group('输出配电柜', [['FEED', '总进线 FEED'], ...Array.from({ length: 6 }, (_, i) => ['L' + (i + 1), '负载 ' + (i + 1)])]);
    group('电池组开关箱', [['S1', '电池组 S1'], ['S2', '电池组 S2']]);

    function showOverview() {
      panel.scrollIntoView({ block: 'start' });
    }
    function syncPower(state) {
      screen.textContent = 'UPS 面板 · ' + state.screen + ' · 供电 ' + state.supply +
        (state.completed ? ' · 操作完成' : '');
      confirmation.hidden = !state.pending;
      key.setAttribute('aria-pressed', String(state.unlocked));
      key.textContent = state.unlocked ? '维修旁路钥匙 · 已解锁' : '维修旁路钥匙';
      key.dataset.next = String(state.practice && state.nextIds.includes('key'));
      for (const [id, { control, status }] of switches) {
        const closed = state.switches[id];
        control.setAttribute('aria-pressed', String(closed));
        control.dataset.next = String(state.practice && state.nextIds.includes(id));
        status.textContent = closed ? '合闸' : '分闸';
      }
      for (const [id, control] of holdButtons) control.dataset.next = String(state.practice && state.nextIds.includes(id));
    }
    window.upsStage = {
      syncPower,
      showOverview,
      resetScene() { if (hold) finishHold(hold.token, false); }
    };
    const wasFocused = document.activeElement === canvas;
    viewport.dataset.renderer = 'compatibility';
    viewport.parentElement.dataset.renderer = 'compatibility';
    canvas.hidden = true;
    for (const id of ['stage-status', 'focus-hint', 'cabinet-hint', 'gesture-note']) {
      const item = document.getElementById(id);
      if (item) item.style.display = 'none';
    }
    viewport.appendChild(panel);
    if (lastState) syncPower(lastState);
    else document.getElementById('scenario-choice').dispatchEvent(new Event('change'));
    if (wasFocused) panel.querySelector('h2').focus();
    return true;
  }
`;
