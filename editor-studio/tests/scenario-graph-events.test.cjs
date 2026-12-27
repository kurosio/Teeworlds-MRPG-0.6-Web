const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { scenarioEditorSource } = require('./helpers/core-file.cjs');
const path = require('node:path');

// Настоящий рендер графа в jsdom: проверяем, что провода между событиями
// (on_end / on_recieve_objectives) действительно не появляются на канвасе,
// а сами события видны в легенде и на рамках групп.
//
// jsdom необязателен: без него тест пропускается, как и остальные DOM-тесты.

let JSDOM = null;
try { ({ JSDOM } = require('jsdom')); } catch { /* ignore */ }

const SKIP = JSDOM ? false : 'jsdom не установлен (npm install --no-save jsdom)';

const ROOT = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');

const CANVAS_HTML = `<!DOCTYPE html><html><body>
  <div id="bp-canvas">
    <div class="bp-toolbar"></div>
    <div id="bp-event-legend" class="bp-event-legend"></div>
    <canvas id="bp-minimap" width="220" height="150"></canvas>
    <div id="bp-world"><svg id="bp-wires"></svg></div>
    <div class="bp-legend"></div>
  </div>
  <div id="bp-zoom-label">100%</div>
</body></html>`;

/** Сценарий: два события + базовый блок. step_b (objectives) идёт в списке
 *  сразу после step_a (on_end) — раньше это рисовало «ложную» пунктирную связь. */
const STEPS = [
  { id: 'step_a', components: [{ component_id: 'c_a', type: 'message' }] },
  { id: 'step_b', components: [{ component_id: 'c_b', type: 'message' }] },
  { id: 'step_c', components: [{ component_id: 'c_c', type: 'message' }] },
  { id: 'step_d', components: [{ component_id: 'c_d', type: 'message' }] },
];

const EVENTS = {
  general: 'Standard',
  on_recieve_objectives: 'On objectives received',
  on_end: 'On step end',
};

function buildEditor(extraLinks = {}) {
  const scope = new Map();
  const groups = [
    { id: 'g_end', name: 'v1', event_key: 'on_end', steps: ['step_a'] },
    { id: 'g_obj', name: 'v2', event_key: 'on_recieve_objectives', steps: ['step_b'] },
    { id: 'g_base', name: 'v3', steps: ['step_c'] },
    { id: 'g_end2', name: 'v4', event_key: 'on_end', steps: ['step_d'] },
  ];
  groups.forEach((g) => (g.steps || []).forEach((id) => scope.set(id, g.event_key || '')));

  const steps = STEPS.map((s) => {
    const comp = { ...s.components[0], next_step_id: extraLinks[s.id] || '' };
    return { id: s.id, components: [comp] };
  });

  const editor = {
    scenarioData: {
      steps,
      editor_data: { groups, ungrouped_steps: [] },
    },
    scenarioEvents: EVENTS,
    dirty: { markDirty() {} },
    componentTypes: {},
    allComponentTypes: {},
    getComponentLinkFields: (comp) => ['next_step_id'],
    getComponentLinks: (comp) => (comp.next_step_id
      ? [{ field: 'next_step_id', label: '', targetId: comp.next_step_id }]
      : []),
    getComponentSummary: () => '',
    findStep(id) { return steps.find((s) => s.id === id) || null; },
    findComponent(stepId, componentId) {
      return (this.findStep(stepId)?.components || []).find((c) => c.component_id === componentId) || null;
    },
    getCurrentViewState() {
      return {
        groups: groups.map((g) => ({ ...g, collapsed: false })),
        ungroupedSteps: [],
      };
    },
    isKnownScenarioEvent(key) {
      return typeof key === 'string' && key !== 'general' && Object.prototype.hasOwnProperty.call(EVENTS, key);
    },
    getGroupEventLabel(key) { return this.isKnownScenarioEvent(key) ? EVENTS[key] : 'No event'; },
    getStepEventKey(id) { return scope.get(id) || ''; },
    getEventStyles() {
      return {
        on_recieve_objectives: { color: '#60a5fa', icon: 'fa-solid fa-inbox' },
        on_end: { color: '#f59e0b', icon: 'fa-solid fa-flag-checkered' },
      };
    },
    getEventStyle(key) {
      const isEvent = this.isKnownScenarioEvent(key);
      const meta = (isEvent && this.getEventStyles()[key]) || {};
      return {
        key: isEvent ? key : '',
        isEvent,
        color: meta.color || '#64748b',
        icon: meta.icon || 'fa-solid fa-layer-group',
        label: isEvent ? this.getGroupEventLabel(key) : 'No event',
      };
    },
    renderAll() {},
    switchViewMode() {},
    addNewStepAt() { return null; },
    addNewGroup() {},
    moveStepToGroup() {},
    openDeleteGroupModal() {},
    renameGroupSilent() {},
    setGroupEventKey() {},
    generateUUID: () => 'uuid',
  };
  return editor;
}

function renderGraph(extraLinks) {
  const dom = new JSDOM(CANVAS_HTML, {
    pretendToBeVisual: true,
    runScripts: 'outside-only',
    url: 'https://editor.test/scenario-editor.html'
  });
  const { window } = dom;
  window.requestAnimationFrame = (cb) => { cb(); return 0; };
  window.localStorage.clear();
  // blueprint-view.js — обычный IIFE, который вешает класс на window.
  window.eval(read('editor-core/scenario/blueprint-view.js'));
  const editor = buildEditor(extraLinks);
  const canvas = window.document.getElementById('bp-canvas');
  const view = new window.EditorCore.BlueprintView(editor, canvas);
  view.show();
  return { window, view, editor };
}

test('graph draws no wire between different events', { skip: SKIP }, () => {
  const { window, view } = renderGraph();
  const wires = Array.from(window.document.querySelectorAll('#bp-wires path'));

  // Ни одного провода между step_a (on_end) и step_b (objectives) и т.п.
  const nodePos = (id) => view.bp.positions[id];
  assert.ok(nodePos('step_a') && nodePos('step_b'), 'узлы не разложены');

  const implicit = wires.filter((p) => p.classList.contains('bp-wire-implicit'));
  // Export joins the two on_end groups even though different events are between them.
  assert.deepEqual(Array.from(view.getImplicitEdges(), edge => [edge.from, edge.to]), [['step_a','step_d']]);
  assert.equal(implicit.length, 1);
  assert.ok(view.getImplicitEdges().every(edge => view.stepsShareEvent(edge.from,edge.to)));
});

test('dashed arrows inside one event are still drawn', { skip: SKIP }, () => {
  const { window, view, editor } = renderGraph();
  // Добавим второй шаг в то же событие on_end и перерисуем.
  editor.scenarioData.editor_data.groups[0].steps.push('step_d');
  editor.scenarioData.editor_data.groups[3].steps = [];
  view.render();
  const implicit = Array.from(window.document.querySelectorAll('#bp-wires path.bp-wire-implicit'));
  assert.equal(implicit.length, 1, 'внутри одного события стрелка нужна');
  // …и она покрашена в цвет своего события.
  assert.match(implicit[0].style.stroke, /#f59e0b|rgb\(245, 158, 11\)/i);
});

test('a stored link into another event is not drawn but flagged', { skip: SKIP }, () => {
  const { window, view } = renderGraph({ step_a: 'step_b' });
  assert.equal(window.document.querySelectorAll('#bp-wires path.bp-wire:not(.bp-wire-implicit)').length, 0,
    'провод между событиями не должен рисоваться');
  // Источник помечен предупреждением, чтобы мёртвую связь можно было убрать.
  const row = window.document.querySelector('.bp-node[data-step-id="step_a"] .bp-comp.is-cross-event');
  assert.ok(row, 'строка с межсобытийной связью не помечена');
  const pin = row.querySelector('.bp-pin-dot.is-cross-event');
  assert.ok(pin, 'точка связи не помечена');
  assert.match(pin.title, /different event/);
});

test('event legend lists the events and frames one on click', { skip: SKIP }, () => {
  const { window, view } = renderGraph();
  const chips = Array.from(window.document.querySelectorAll('#bp-event-legend .bp-event-chip'));
  assert.equal(chips.length, 3, 'ожидались «No event» + два события');
  const labels = chips.map((c) => c.textContent.replace(/\s+/g, ' ').trim());
  assert.ok(labels.some((l) => l.includes('On step end')));
  assert.ok(labels.some((l) => l.includes('On objectives received')));
  assert.ok(labels.some((l) => l.includes('No event')));

  const endChip = chips.find((c) => c.dataset.eventKey === 'on_end');
  endChip.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(endChip.classList.contains('is-active'), false, 'чип перерисовывается после клика');
  assert.equal(view._focusEventKey, 'on_end');
});

test('event groups and nodes carry their event colour', { skip: SKIP }, () => {
  const { window } = renderGraph();
  const endGroup = window.document.querySelector('.bp-group[data-group-id="g_end"]');
  assert.ok(endGroup.classList.contains('is-event'));
  assert.equal(endGroup.dataset.eventKey, 'on_end');
  assert.match(endGroup.style.getPropertyValue('--bp-event-color'), /#f59e0b/i);
  // Иконка события и его название в селекторе окрашены тем же цветом.
  assert.ok(endGroup.querySelector('.bp-group-flag.fa-flag-checkered'));
  assert.equal(endGroup.querySelector('.bp-group-event').value, 'on_end');
  // Узел внутри события: акцент + подпись «начало события» у корневого шага.
  const node = window.document.querySelector('.bp-node[data-step-id="step_a"]');
  assert.ok(node.classList.contains('has-event'));
  assert.ok(node.querySelector('.bp-node-event'), 'нет метки начала события');
});

test('linking into another event is refused with a toast, inside one event it is applied', { skip: SKIP }, () => {
  const { view, editor } = renderGraph();
  const toasts = [];
  editor.showToast = (message, type) => toasts.push({ message, type });

  assert.equal(view.applyLink('step_a', 'c_a', 'next_step_id', 'step_b'), false);
  assert.equal(editor.scenarioData.steps[0].components[0].next_step_id, '', 'мёртвая связь записана');
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].message, /different events/);
  assert.equal(toasts[0].type, 'warning');

  // Внутри одного события (on_end: step_a + step_d) связь создаётся.
  assert.equal(view.applyLink('step_a', 'c_a', 'next_step_id', 'step_d'), true);
  assert.equal(editor.scenarioData.steps[0].components[0].next_step_id, 'step_d');
});

test('graph draws and edits a nested choice link without creating a dotted property', { skip: SKIP }, () => {
  const { window, view, editor } = renderGraph();
  const component = editor.findComponent('step_a', 'c_a');
  component.options = [{ label:'A', step_id:'step_d' }];
  editor.getGraphComponentFields = () => ['next_step_id', 'options.0.step_id'];
  editor.getGraphComponentLinks = c => c.options?.[0]?.step_id
    ? [{ field:'options.0.step_id', targetId:c.options[0].step_id }] : [];
  editor.setGraphComponentLink = (c, field, target) => {
    if (field !== 'options.0.step_id') return false;
    c.options[0].step_id = target;
    return true;
  };
  view.render();
  assert.ok(window.document.querySelector('[data-step-id="step_a"] [data-field="options.0.step_id"]'));
  assert.ok(view.getEdges().some(edge => edge.field === 'options.0.step_id' && edge.to === 'step_d'));
  assert.equal(view.applyLink('step_a', 'c_a', 'options.0.step_id', 'step_a'), true);
  assert.equal(component.options[0].step_id, 'step_a');
  assert.equal(Object.hasOwn(component, 'options.0.step_id'), false);
  view.clearLink('step_a', 'c_a', 'options.0.step_id');
  assert.equal(component.options[0].step_id, '');
});

test('graph shows and edits the call target on the step', { skip: SKIP }, () => {
  const { window, view, editor } = renderGraph();
  const step = editor.findStep('step_a');
  step.call_step_id = 'step_d';
  view.render();
  assert.ok(window.document.querySelector('[data-step-id="step_a"] [data-field="call_step_id"]'));
  assert.ok(view.getEdges().some(edge => edge.field === 'call_step_id' && edge.to === 'step_d'));
  assert.equal(view.applyLink('step_a', '', 'call_step_id', 'step_a'), true);
  assert.equal(step.call_step_id, 'step_a');
  view.clearLink('step_a', '', 'call_step_id');
  assert.equal(step.call_step_id, undefined);
});

// ── Перетаскивание: одно измерение смещения на все жесты ───────────────────

test('graph drags share one offset helper instead of a copy per handler', () => {
  const js = read('editor-core/scenario/blueprint-view.js');
  // Точка захвата и перевод в мировые координаты — один помощник.
  assert.match(js, /dragOrigin\(e\) \{/);
  assert.match(js, /isMoved: \(\) => moved/);
  // Начальное положение выделения тоже снимается в одном месте.
  assert.match(js, /selectionStart\(moveSet\) \{/);
  // Копии блока «точка захвата + деление на масштаб» не вернулись:
  // каждый такой обработчик считал `moved` по-своему и ломал порог сдвига.
  assert.equal((js.match(/const startMouse = \{ x: e\.clientX/g) || []).length, 0);
  // Снимок групп снимается только внутри selectionStart(), а не в каждом жесте.
  assert.equal((js.match(/const startGroupRect = new Map\(\)/g) || []).length, 1);
  assert.ok((js.match(/drag\.delta\(ev\)/g) || []).length >= 5, 'все жесты считают смещение помощником');
});

test('stop-scenario target is neither broken nor a cross-event wire', { skip: SKIP }, () => {
  const { window, view } = renderGraph({ step_a: '::end' });
  try {
    assert.equal(view.getEdges().some(edge => edge.to === '::end'), false);
    assert.equal(view.stepHasExplicitOut(view.editor.findStep('step_a')), true);
    assert.equal(window.document.querySelector('.bp-node[data-step-id="step_a"] .bp-comp.is-broken'), null);
  } finally { window.close(); }
});

// ── «Свернул граф → вернулся в список → больше нельзя войти в граф» ────────
// Полноэкранный класс прячет шапку с вкладками List/Graph; если он протекает
// в список, вернуться в граф нечем. Оба выхода из графа обязаны его снимать.

test('hide() and show() always clear the graph fullscreen class', { skip: SKIP }, () => {
  const { window, view } = renderGraph();
  try {
    window.document.body.classList.add('bp-fullscreen');
    view.hide();
    assert.equal(window.document.body.classList.contains('bp-fullscreen'), false,
      'fullscreen протекает в список после hide()');
    assert.equal(window.document.body.classList.contains('bp-mode'), false);

    // Повторный вход: show() тоже чистит stale-класс и ставит bp-mode обратно.
    window.document.body.classList.add('bp-fullscreen');
    view.show();
    assert.equal(window.document.body.classList.contains('bp-fullscreen'), false,
      'stale fullscreen пережил повторный вход в граф');
    assert.equal(window.document.body.classList.contains('bp-mode'), true);
  } finally { window.close(); }
});

test('switching back to the list clears fullscreen at the editor level too', () => {
  const html = scenarioEditorSource().replace(/\r\n/g, '\n');
  assert.match(html, /this\.clearGraphFullscreen\(\);\s*\n\s*this\.blueprint\?\.hide\(\);/,
    'list-ветка switchViewMode не чистит bp-fullscreen перед hide()');
  // Повторный клик по вкладке Graph при рассинхроне обязан оживить канвас.
  assert.match(html, /if \(bp\.active\) bp\.render\(\);\s*\n\s*else bp\.show\(\);/);
  // Клик по индикатору зума — сброс к 100%.
  assert.match(html, /bp-zoom-label'\)\?\.addEventListener\('click'/);
  // Иконки Fit и Fullscreen больше не совпадают.
  assert.match(html, /id="bp-fit"[\s\S]{0,120}?fa-arrows-to-dot/);
  assert.match(html, /id="bp-fullscreen"[^>]*aria-pressed="false"/);
});

test('graph cards have depth and node actions stay reachable on touch', () => {
  const css = read('editor-core/scenario/blueprint-view.css');
  assert.match(css, /--bp-node-bg: linear-gradient/);
  assert.match(css, /@media \(pointer: coarse\) \{\s*\.bp-node-actions \{ opacity: \.65; \}/);
  assert.match(css, /\.bp-comp:hover \.bp-pin::after/);
});

test('implicit paths reflect waiting, immediate decisions and timeouts', { skip: SKIP }, () => {
  const { window, view, editor } = renderGraph();
  try {
    editor.getComponentLinks = c => Object.keys(c).filter(k => k.endsWith('_step_id') && c[k])
      .map(field => ({field, targetId:c[field]}));
    editor.componentTypes.shootmarkers = {timedObjective:true};
    const exits = c => !!view.stepHasExplicitOut({id:'step_a',components:[{type:'item_condition',...c}]});
    assert.equal(exits({}),false);
    assert.equal(exits({fail_step_id:'step_d'}),false);
    assert.equal(exits({pass_step_id:'step_d'}),true);
    assert.equal(exits({pass_step_id:'step_b'}),false);
    assert.equal(exits({pass_step_id:'step_d',timeout:3}),false);
    assert.equal(exits({pass_step_id:'step_d',timeout:3,fail_step_id:'::end'}),true);
    assert.equal(exits({type:'dynamic_condition',pass_step_id:'step_d',check_once:true}),false);
    assert.equal(exits({type:'shootmarkers',pass_step_id:'step_d',timeout:3}),true);
  } finally {window.close();}
});

test('step timeout has its own wire without suppressing the ordinary route', { skip: SKIP }, () => {
  const { window, view, editor } = renderGraph();
  try {
    const step = editor.findStep('step_a');
    Object.assign(step, { timeout: '30 + players', timeout_step_id: 'step_d' });
    view.render();
    assert.match(window.document.querySelector('.bp-step-timer').textContent, /30 \+ players.*step_d/);
    assert.equal(window.document.querySelectorAll('.bp-wire-timeout').length, 1);
    assert.equal(window.document.querySelectorAll('.bp-wire-implicit').length, 1);
    step.timeout_step_id = 'step_b';
    view.render();
    assert.equal(window.document.querySelectorAll('.bp-wire-timeout').length, 0);
    assert.ok(window.document.querySelector('.bp-step-timer [data-invalid]'));
  } finally { window.close(); }
});

test('a timeout target without a running timer is shown muted and offers no pin', { skip: SKIP }, () => {
  const { window, view, editor } = renderGraph();
  try {
    const step = editor.findStep('step_a');
    Object.assign(step, { timeout: 0, timeout_step_id: 'step_c' });
    view.render();
    const row = window.document.querySelector('.bp-step-timer');
    assert.equal(row.dataset.inactive, 'true');
    assert.match(row.textContent, /timer off.*step_c/);
    assert.equal(row.querySelector('.bp-pin'), null);
    assert.equal(window.document.querySelectorAll('.bp-wire-timeout').length, 0);
    step.timeout = 5;
    view.render();
    const armed = window.document.querySelector('.bp-step-timer');
    assert.equal(armed.dataset.inactive, undefined);
    assert.ok(armed.querySelector('.bp-pin'));
  } finally { window.close(); }
});

