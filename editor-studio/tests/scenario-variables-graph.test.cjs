'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Блок переменных (описания, переименование, подсказки), триггеры и
// переменные на графе, провод от таймера шага и логика пунктирных линий.

const ROOT = path.join(__dirname, '..');
const read = name => fs.readFileSync(path.join(ROOT, name), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

// ---- the editor class without a page ------------------------------------
const { scenarioEditorClassSource, scenarioEditorSource } = require('./helpers/core-file.cjs');
const html = scenarioEditorSource();
const registry = { window: {} };
vm.runInNewContext(read('editor-core/forms/registry.js'), registry);
const schemas = registry.window.EditorCore.schemas;
const source = scenarioEditorClassSource();
const variablesSandbox = {
  EditorCore: { schemas, utils: { cloneData: x => JSON.parse(JSON.stringify(x)) }, Page: { confirm: async () => true } }
};
variablesSandbox.window = variablesSandbox;
const ScenarioEditor = vm.runInNewContext(`${source}\nScenarioEditor`, variablesSandbox);

function editor(data = {}) {
  const e = Object.create(ScenarioEditor.prototype);
  e.allComponentTypes = schemas.componentSchemas;
  e.scenarioModes = schemas.scenarioModeSchemas;
  e.currentMode = 'universal';
  e.componentTypes = e.getComponentTypesByMode(e.currentMode);
  e.scenarioData = { steps: [], editor_data: { groups: [] }, ...data };
  e.embed = { enabled: false };
  e.showToast = () => {};
  e.renderAll = () => {};
  e.refreshBlueprint = () => {};
  e.dirty = { markDirty() { e.changed = true; } };
  return e;
}

test('variable descriptions: add, describe, delete and stay out of the server data', () => {
  const e = editor();
  assert.equal(e.addVariableDef(), 'var1');
  assert.equal(e.addVariableDef('kills', 'Mobs killed'), 'kills');
  assert.equal(e.addVariableDef('kills'), '', 'a name is described once');
  assert.equal(e.addVariableDef('9bad'), '', 'invalid names are refused');
  assert.equal(e.describeVariable('var1', 'Waves cleared'), true);
  assert.deepEqual(plain(e.scenarioData.editor_data.variables), [
    { name: 'var1', description: 'Waves cleared' },
    { name: 'kills', description: 'Mobs killed' }
  ]);
  assert.equal(e.deleteVariableDef('var1'), true);
  assert.equal(e.deleteVariableDef('kills'), true);
  assert.equal('variables' in e.scenarioData.editor_data, false, 'an empty list is not saved');
  assert.equal(e.changed, true);
});

test('declared variables come first with their description, found ones follow', () => {
  const e = editor({
    steps: [{ id: 'a', components: [
      { type: 'set_variable', component_id: 'c1', variable: 'score', value: '${bonus} + 1' },
      { type: 'message', component_id: 'c2', text: 'Score: ${score}' }
    ] }],
    triggers: [{ event: 'CharacterDeath', do: { variable: 'deaths', operation: 'add', value: 1 } }]
  });
  e.addVariableDef('lives', 'Tries left');
  const all = e.collectScenarioVariables();
  const names = [...all.keys()];
  assert.equal(names[0], 'lives');
  assert.equal(all.get('lives').declared, true);
  assert.equal(all.get('lives').description, 'Tries left');
  assert.ok(['score', 'bonus', 'deaths'].every(name => names.includes(name)));
  assert.ok(all.get('score').writes >= 1 && all.get('score').reads >= 1);
  const uses = plain(e.variableUsages('score'));
  assert.ok(uses.some(use => use.componentId === 'c1' && use.kind === 'writes'));
  assert.ok(uses.some(use => use.componentId === 'c2' && use.kind === 'reads'));
});

test('renaming a variable rewrites names, ${tokens}, triggers and the description', () => {
  const e = editor({
    steps: [{ id: 'a', msg_info: 'Left: ${kills}', components: [
      { type: 'set_variable', component_id: 'c1', variable: 'kills', value: '${kills} + 1' },
      { type: 'branch_variable', component_id: 'c2', route_variable: 'kills' },
      { type: 'message', component_id: 'c3', text: '${kills_total} stays' }
    ] }],
    triggers: [{ event: 'CharacterDeath', when: '${kills} > 2', do: { variable: 'kills', operation: 'add', value: 1 } }],
    eventTriggers: { on_end: [{ event: 'BossDeath', do: { variable: 'kills', operation: 'set', value: 0 } }] }
  });
  e.addVariableDef('kills', 'Mobs killed');
  assert.ok(e.renameVariable('kills', 'slain') >= 6);
  const step = e.scenarioData.steps[0];
  assert.equal(step.msg_info, 'Left: ${slain}');
  assert.equal(step.components[0].variable, 'slain');
  assert.equal(step.components[0].value, '${slain} + 1');
  assert.equal(step.components[1].route_variable, 'slain');
  assert.equal(step.components[2].text, '${kills_total} stays', 'a longer name is a different variable');
  assert.equal(e.scenarioData.triggers[0].when, '${slain} > 2');
  assert.equal(e.scenarioData.triggers[0].do.variable, 'slain');
  assert.equal(e.scenarioData.eventTriggers.on_end[0].do.variable, 'slain');
  assert.deepEqual(plain(e.getVariableDefs()), [{ name: 'slain', description: 'Mobs killed' }]);
});

test('deleting a step resets step timers and trigger jumps that pointed at it', () => {
  const e = editor({
    steps: [
      { id: 'a', timeout: 30, timeout_step_id: 'b', components: [] },
      { id: 'b', components: [] }
    ],
    triggers: [{ event: 'BossDeath', goto: 'b' }]
  });
  e.scenarioData.steps = e.scenarioData.steps.filter(step => step.id !== 'b');
  const reset = e.resetLinksToStepIds('b', { keepTriggerGotos: true });
  assert.equal(reset.length, 2);
  assert.equal('timeout_step_id' in e.scenarioData.steps[0], false);
  // a dangling trigger goto is kept (and reported) instead of being blanked:
  // the server rejects both an empty and a missing target, so the author must repoint it
  assert.equal(e.scenarioData.triggers[0].goto, 'b');
  assert.equal(reset.filter(link => link.kept).length, 1);
});

test('graph trigger steps: a jump trigger is added without an action', () => {
  const e = editor();
  e.updateTriggerCount = () => {};
  const index = e.addTrigger('', { goto: '' });
  assert.equal(index, 0);
  assert.equal(e.scenarioData.triggers[0].goto, '');
  assert.equal(e.scenarioData.triggers[0].do, undefined);
  assert.equal(e.removeTrigger('', 0), true);
});

test('only the main block exports the variable descriptions and the column places', () => {
  assert.match(html, /if \(!includeUngrouped\) delete edRest\.variables;/);
  assert.match(html, /frames/);
  const fields = ['random_variable', 'set_variable'].map(type => schemas.componentSchemas[type]?.fields?.variable);
  fields.forEach(field => assert.equal(field?.varName, true));
  const fr = read('editor-core/forms/field-renderer.js');
  assert.match(fr, /data-scenario-var-name="true"/);
});

// ---- the graph -----------------------------------------------------------
let JSDOM = null;
try { ({ JSDOM } = require('jsdom')); } catch { /* optional */ }
const SKIP = JSDOM ? false : 'jsdom не установлен (npm install --no-save jsdom)';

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

function graphEditor() {
  const steps = [
    { id: 'a', components: [{ component_id: 'ca', type: 'message' }] },
    { id: 'b', components: [{ component_id: 'cb', type: 'message' }] },
    { id: 'c', components: [{ component_id: 'cc', type: 'message' }] }
  ];
  const data = {
    steps,
    triggers: [
      { event: 'CharacterDeath', do: { variable: 'deaths', operation: 'add', value: 1 } },
      { event: 'BossDeath', goto: 'c' }
    ],
    editor_data: { groups: [], ungrouped_steps: ['a', 'b', 'c'], variables: [{ name: 'deaths', description: 'Player deaths' }] }
  };
  const ed = {
    scenarioData: data,
    dirty: { markDirty() { ed.dirtyCount = (ed.dirtyCount || 0) + 1; } },
    componentTypes: {}, allComponentTypes: {},
    getComponentLinkFields: () => ['next_step_id'],
    getComponentLinks: c => Object.keys(c).filter(k => k.endsWith('_step_id') && c[k]).map(field => ({ field, targetId: c[field] })),
    getComponentSummary: () => '',
    findStep: id => steps.find(s => s.id === id) || null,
    findComponent: (stepId, id) => (steps.find(s => s.id === stepId)?.components || []).find(c => c.component_id === id) || null,
    getCurrentViewState: () => ({ groups: [], ungroupedSteps: steps.map(s => s.id) }),
    isKnownScenarioEvent: () => false,
    getGroupEventLabel: () => 'No event',
    getStepEventKey: () => '',
    renderAll() { ed.view?.render(); },
    switchViewMode() {}, addNewStepAt() { return null; }, addNewGroup() {}, moveStepToGroup() {},
    openDeleteGroupModal() {}, renameGroupSilent() {}, setGroupEventKey() {},
    generateUUID: () => 'uuid',
    getRunTriggers: scope => scope ? (data.eventTriggers?.[scope] || []) : data.triggers,
    collectScenarioVariables: () => new Map([
      ['deaths', { writes: 1, reads: 0, declared: true, description: 'Player deaths' }],
      ['loose', { writes: 0, reads: 1 }]
    ]),
    variableUsages: name => name === 'deaths' ? [{ trigger: 0, scope: '', kind: 'writes' }] : [],
    openTriggerPanel(scope, index) { ed.openedTrigger = [scope, index]; },
    openVariablePanel(name) { ed.openedVariable = name; },
    addVariableDef: name => name || 'var1',
    removeTrigger(scope, index) { data.triggers.splice(index, 1); return true; }
  };
  return ed;
}

function renderGraph() {
  const dom = new JSDOM(CANVAS_HTML, { pretendToBeVisual: true, runScripts: 'outside-only', url: 'https://editor.test/scenario-editor.html' });
  const { window } = dom;
  window.requestAnimationFrame = cb => { cb(); return 0; };
  window.localStorage.clear();
  window.eval(read('editor-core/forms/registry.js'));
  window.eval(read('editor-core/scenario/blueprint-view.js'));
  const ed = graphEditor();
  const view = new window.EditorCore.BlueprintView(ed, window.document.getElementById('bp-canvas'));
  ed.view = view;
  view.show();
  return { window, view, ed, doc: window.document };
}

test('graph shows a trigger column and a variable column beside the steps', { skip: SKIP }, () => {
  const { window, doc, ed } = renderGraph();
  try {
    const triggers = doc.querySelector('.bp-frame[data-frame="triggers"]');
    const variables = doc.querySelector('.bp-frame[data-frame="variables"]');
    assert.ok(triggers && variables);
    assert.equal(triggers.querySelectorAll('.bp-trigger').length, 2);
    assert.equal(variables.querySelectorAll('.bp-var').length, 2);
    assert.match(variables.querySelector('.bp-var[data-var="deaths"]').textContent, /Player deaths/);
    assert.ok(variables.querySelector('.bp-var[data-var="loose"]').classList.contains('is-undeclared'));
    // only a jump trigger has an output pin and a wire
    assert.equal(triggers.querySelectorAll('.bp-trigger.is-do .bp-pin').length, 0);
    assert.equal(triggers.querySelectorAll('.bp-trigger.is-goto .bp-pin').length, 1);
    assert.equal(doc.querySelectorAll('.bp-wire-trigger').length, 1);
    // the column remembers its place once shown
    assert.ok(Number.isFinite(ed.scenarioData.editor_data.blueprint.frames.triggers.x));
  } finally { window.close(); }
});

test('a trigger jump is wired to a step of the same run, and a wire double-click clears it', { skip: SKIP }, () => {
  const { window, view, ed, doc } = renderGraph();
  try {
    assert.equal(view.applyTriggerLink('', 1, 'b'), true);
    assert.equal(ed.scenarioData.triggers[1].goto, 'b');
    assert.ok(view.hasIncoming('b'));
    view.applyTriggerLink('', 1, '');
    assert.equal(ed.scenarioData.triggers[1].goto, '');
    assert.equal(doc.querySelectorAll('.bp-wire-trigger').length, 0);
    assert.match(doc.querySelector('.bp-trigger.is-goto').textContent, /Drag the dot to a step/);
  } finally { window.close(); }
});

test('changing the event of a trigger block drops an item filter other events ignore', { skip: SKIP }, () => {
  const { window, view, ed } = renderGraph();
  try {
    ed.scenarioData.triggers[1].filter = { item_id: 5 };
    view.setTriggerEvent('', 1, 'PlayerGotItem');
    assert.equal(ed.scenarioData.triggers[1].filter.item_id, 5);
    view.setTriggerEvent('', 1, 'PlayerEquipItem');
    assert.equal(ed.scenarioData.triggers[1].filter.item_id, 5);
    view.setTriggerEvent('', 1, 'PlayerQuestChangeState');
    assert.equal(ed.scenarioData.triggers[1].filter, undefined);
    ed.scenarioData.triggers[1].filter = { quest_id: 7 };
    view.setTriggerEvent('', 1, 'BossSpawn');
    assert.equal(ed.scenarioData.triggers[1].filter, undefined);
  } finally { window.close(); }
});

test('hovering a variable lights up where it is used', { skip: SKIP }, () => {
  const { window, view, doc } = renderGraph();
  try {
    view.highlightVariable('deaths');
    assert.ok(doc.getElementById('bp-world').classList.contains('is-var-focus'));
    assert.ok(doc.querySelector('.bp-trigger[data-index="0"]').classList.contains('is-var-related'));
    view.highlightVariable(null);
    assert.equal(doc.querySelectorAll('.is-var-related').length, 0);
  } finally { window.close(); }
});

test('the step timer is wired like an outcome: drag target, clear, dashed default', { skip: SKIP }, () => {
  const { window, view, ed, doc } = renderGraph();
  try {
    const a = ed.findStep('a');
    a.timeout = 30;
    a.components[0].next_step_id = 'c';
    view.render();
    const pin = doc.querySelector('.bp-step-timer .bp-pin');
    assert.ok(pin, 'an armed timer always offers its dot');
    assert.equal(pin.classList.contains('is-connected'), false);
    // no target: when the time is up the next step runs — dashed from the timer
    const timeoutDefault = view.getImplicitEdges().filter(edge => edge.from === 'a' && edge.kind === 'timeout');
    assert.equal(timeoutDefault.length, 1);
    assert.equal(timeoutDefault[0].to, 'b');
    assert.ok(doc.querySelector('.bp-wire-implicit.is-timeout'));
    assert.equal(view.applyLink('a', '', 'timeout_step_id', 'c'), true);
    assert.equal(a.timeout_step_id, 'c');
    assert.equal(view.getImplicitEdges().some(edge => edge.from === 'a'), false, 'every way out is linked');
    assert.equal(doc.querySelectorAll('.bp-wire-timeout').length, 1);
    view.clearLink('a', '', 'timeout_step_id');
    assert.equal(a.timeout_step_id, undefined);
  } finally { window.close(); }
});

test('dashed defaults start at the exact outcome that falls through', { skip: SKIP }, () => {
  const { window, view, ed } = renderGraph();
  try {
    ed.getComponentLinkFields = c => c.type === 'check' ? ['pass_step_id', 'fail_step_id'] : ['next_step_id'];
    const a = ed.findStep('a');
    a.components = [{ component_id: 'k', type: 'check', expr: '${deaths} > 2', pass_step_id: 'c' }];
    view.invalidateEdgeCache();
    const edges = view.getImplicitEdges().filter(edge => edge.from === 'a');
    assert.equal(edges.length, 1);
    assert.equal(edges[0].field, 'fail_step_id');
    assert.equal(edges[0].compId, 'k');
    a.components[0].fail_step_id = '::end';
    view.invalidateEdgeCache();
    assert.equal(view.getImplicitEdges().some(edge => edge.from === 'a'), false);
    // a component without any chosen branch: the step as a whole moves on
    a.components = [{ component_id: 'm', type: 'message' }];
    view.invalidateEdgeCache();
    const whole = view.getImplicitEdges().filter(edge => edge.from === 'a');
    assert.equal(whole.length, 1);
    assert.equal(whole[0].field, undefined);
  } finally { window.close(); }
});

test('the create menu offers a trigger step and a variable', { skip: SKIP }, () => {
  const { window, view, doc } = renderGraph();
  try {
    view.openCreateMenu(100, 100);
    const kinds = [...doc.querySelectorAll('[data-create]')].map(button => button.dataset.create);
    assert.deepEqual(kinds, ['step', 'group', 'trigger', 'variable', 'comment']);
  } finally { window.close(); }
});
