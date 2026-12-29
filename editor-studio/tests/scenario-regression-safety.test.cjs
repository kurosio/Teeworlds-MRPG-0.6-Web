'use strict';
const { coreFilePath, scenarioEditorClassSource, scenarioEditorSource } = require('./helpers/core-file.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'scenario-editor.html'), 'utf8');
// Стили страницы сценариев вынесены в зону scenario/: тесты про CSS читают их оттуда.
const pageCss = fs.readFileSync(path.join(root, 'editor-core/scenario/scenario-editor.css'), 'utf8');
const htmlWithCss = html + '\n' + pageCss;
const registry = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(root, 'editor-core/forms/registry.js'), 'utf8'), registry);
const schemas = registry.window.EditorCore.schemas;
const source = scenarioEditorClassSource();
vm.runInNewContext(fs.readFileSync(path.join(root, 'editor-core/scenario/scenario-cutscenes.js'), 'utf8'), registry);
const sandbox = { EditorCore: { schemas, ScenarioCutscenes: registry.window.EditorCore.ScenarioCutscenes, utils: { cloneData: x => JSON.parse(JSON.stringify(x)) }, Page: { confirm: async () => true } } };
sandbox.window = sandbox;
const ScenarioEditor = vm.runInNewContext(`${source}\nScenarioEditor`, sandbox);
function editor() {
  const e = Object.create(ScenarioEditor.prototype);
  e.allComponentTypes = schemas.componentSchemas;
  e.scenarioModes = schemas.scenarioModeSchemas;
  e.currentMode = 'universal';
  e.componentTypes = e.getComponentTypesByMode(e.currentMode);
  e.scenarioData = {steps: [], editor_data: {groups: []}};
  e.embed = {enabled: false};
  e.showToast = () => {};
  e.renderAll = () => {};
  e.dirty = {markDirty() { e.changed = true; }};
  e.generateUUID = (() => { let i = 0; return () => `uuid${++i}`; })();
  return e;
}

test('unknown types cannot be added or saved, even when called directly', () => {
  const e = editor();
  const step = {id: 'a', components: []};
  e.scenarioData.steps.push(step);
  e.findStep = () => step;
  e.addComponentMenu = {targetStepId: 'a', element: {classList: {add() {}}}};
  e._addComponentOfType('missing_type');
  e._addComponentOfType('missing');
  assert.equal(step.components.length, 0);
  assert.equal(e.addComponentMenu.targetStepId, null, 'a dismissed picker cannot target the previous step');
  e.addComponentMenu.targetStepId = 'a';
  e._addComponentOfType('message');
  assert.equal(step.components.length, 1);
  step.components.push({type:'dungeon_complete'}, {type:'unknown'});
  assert.equal(e.countComponentsOutsideMode(), 1);
  assert.equal(e.validateComponentsForSave(), false);
});

test('duplicate group finds newly cloned steps and rewrites their links', () => {
  const e = editor();
  const a = {id:'a', components:[{type:'branch_random', component_id:'1', true_step_id:'b'}]};
  const b = {id:'b', components:[{type:'message', component_id:'2', next_step_id:'a'}]};
  e.scenarioData.steps = [a,b];
  e.scenarioData.editor_data.groups = [{id:'g', name:'G', steps:['a','b']}];
  const staleIndex = new Map([[a.id,a],[b.id,b]]);
  e.findStep = id => staleIndex.get(id);
  e.generateUniqueId = id => id + '_copy';
  e.duplicateGroup('g');
  const [copyA, copyB] = e.scenarioData.steps.slice(2);
  assert.equal(copyA.components[0].true_step_id, 'b_copy');
  assert.equal(copyB.components[0].next_step_id, 'a_copy');
  assert.equal(e.changed, true);
});

test('copies and imports remap internal legacy links while preserving external links and triggers', () => {
  const e = editor();
  const a = { id: 'a', timeout_step_id: 'a', components: [{type:'message', component_id:'1', next_step_id:'outside', legacy_step_id:'a', text:'a'}] };
  const outside = { id:'outside', components:[{type:'message', next_step_id:'a'}] };
  e.scenarioData.steps = [a, outside];
  e.scenarioData.triggers = [{event:'BossSpawn', goto:'a'}];
  e.findStep = id => e.scenarioData.steps.find(step => step.id === id);
  e.generateUniqueId = id => id + '_copy';
  e.addStepToViewState = () => {};
  e.handleDuplicate('a');
  let copy = e.scenarioData.steps[1];
  assert.equal(copy.timeout_step_id, 'a_copy');
  assert.equal(copy.components[0].legacy_step_id, 'a_copy');
  assert.equal(copy.components[0].next_step_id, 'outside');
  assert.equal(copy.components[0].text, 'a');
  assert.equal(outside.components[0].next_step_id, 'a');
  assert.equal(e.scenarioData.triggers[0].goto, 'a');

  e.scenarioData.steps = [a, outside];
  e.scenarioData.editor_data.groups = [{id:'g', name:'G', steps:['a']}];
  e.duplicateGroup('g');
  copy = e.scenarioData.steps[2];
  assert.equal(copy.timeout_step_id, 'a_copy');
  assert.equal(copy.components[0].legacy_step_id, 'a_copy');
  assert.equal(copy.components[0].next_step_id, 'outside');
  assert.equal(e.scenarioData.triggers[0].goto, 'a');

  e.scenarioData.steps = [a, outside];
  e.scenarioData.editor_data.groups = [];
  e.scenarioEvents = {general:'General'};
  e.jsonImportModal = {mode:{value:'append'}, input:{value: JSON.stringify({steps:[a], triggers:[{event:'BossDeath', goto:'a'}]})}};
  e.uiState = {collapsedSteps:new Set()};
  e.closeJsonImport = () => {};
  e.applyJsonImport();
  copy = e.scenarioData.steps[2];
  assert.equal(copy.id, 'a_1');
  assert.equal(copy.timeout_step_id, 'a_1');
  assert.equal(copy.components[0].legacy_step_id, 'a_1');
  assert.equal(copy.components[0].next_step_id, 'outside');
  assert.equal(e.scenarioData.triggers[0].goto, 'a');
  assert.equal(e.scenarioData.triggers[1].goto, 'a_1');
});

test('group copies remap links in both directions without changing stop or outside targets', () => {
  const e = editor();
  const a = { id:'a', timeout_step_id:'b', components:[{type:'message', legacy_step_id:'b', next_step_id:'::end'}] };
  const b = { id:'b', timeout_step_id:'outside', components:[{type:'message', next_step_id:'a', legacy_step_id:'outside'}] };
  const outside = { id:'outside', components:[] };
  e.scenarioData.steps = [a, b, outside];
  e.scenarioData.editor_data.groups = [{id:'g', name:'G', steps:['a','b']}];
  e.findStep = id => e.scenarioData.steps.find(step => step.id === id);
  e.generateUniqueId = id => `${id}_copy`;
  e.duplicateGroup('g');
  const [copyA, copyB] = e.scenarioData.steps.slice(3);
  assert.equal(copyA.timeout_step_id, 'b_copy');
  assert.equal(copyA.components[0].legacy_step_id, 'b_copy');
  assert.equal(copyA.components[0].next_step_id, '::end');
  assert.equal(copyB.timeout_step_id, 'outside');
  assert.equal(copyB.components[0].next_step_id, 'a_copy');
  assert.equal(copyB.components[0].legacy_step_id, 'outside');
  assert.equal(a.timeout_step_id, 'b');
  assert.equal(b.components[0].next_step_id, 'a');
});

test('copy and import remap call and nested choice and rank targets within their block', () => {
  const e = editor();
  const a = { id:'a', call_step_id:'b', timeout_step_id:'a', components:[
    { type:'choice', options:[{label:'a', variable:'vote', value:1, step_id:'a', when:'players >= 2', note:'b'}, {label:'b', variable:'vote', value:2, step_id:'b'}, {label:'outside', variable:'vote', value:3, step_id:'outside'}] },
    { type:'rank_ending', score_variable:'score', default_step_id:'b', next_step_id:'outside', ranks:[{min_score:0, step_id:'b', label:'a'}, {min_score:10, step_id:'::end'}] },
    { type:'message', text:'b', metadata:{step_id:'b'} }
  ] };
  const b = { id:'b', call_step_id:'a', components:[] };
  const outside = { id:'outside', components:[] };
  e.scenarioData.steps = [a,b,outside];
  e.scenarioData.triggers = [{event:'BossSpawn', goto:'a'}];
  e.findStep = id => e.scenarioData.steps.find(step => step.id === id);
  e.generateUniqueId = id => id + '_copy';
  e.addStepToViewState = () => {};
  e.handleDuplicate('a');
  const single = e.scenarioData.steps[1];
  assert.equal(single.call_step_id, 'b');
  assert.equal(single.components[0].options[0].step_id, 'a_copy');
  assert.equal(single.components[0].options[1].step_id, 'b');

  e.scenarioData.steps = [a,b,outside];
  e.scenarioData.editor_data.groups = [{id:'g', name:'G', steps:['a','b']}];
  e.duplicateGroup('g');
  const [copyA,copyB] = e.scenarioData.steps.slice(3);
  assert.equal(copyA.call_step_id, 'b_copy');
  assert.equal(copyB.call_step_id, 'a_copy');
  assert.equal(copyA.components[0].options[0].step_id, 'a_copy');
  assert.equal(copyA.components[0].options[1].step_id, 'b_copy');
  assert.equal(copyA.components[0].options[2].step_id, 'outside');
  assert.equal(copyA.components[1].ranks[0].step_id, 'b_copy');
  assert.equal(copyA.components[1].ranks[1].step_id, '::end');
  assert.equal(copyA.components[1].default_step_id, 'b_copy');
  assert.equal(copyA.components[1].next_step_id, 'outside');
  assert.equal(copyA.components[0].options[0].note, 'b');
  assert.equal(copyA.components[0].options[0].when, 'players >= 2');
  assert.equal(copyA.components[2].metadata.step_id, 'b');
  assert.equal(e.scenarioData.triggers[0].goto, 'a');
  assert.equal(a.call_step_id, 'b');
  assert.equal(a.components[0].options[0].step_id, 'a');

  e.scenarioData.steps = [a,b,outside];
  e.scenarioData.editor_data.groups = [];
  e.scenarioEvents = {general:'General', on_end:'End'};
  e.jsonImportModal = {mode:{value:'append'}, input:{value: JSON.stringify({
    steps:[a,b], triggers:[{event:'BossDeath', goto:'b'}],
    on_end:{steps:[a,b], triggers:[{event:'BossDeath', goto:'a'}]}
  })}};
  e.uiState = {collapsedSteps:new Set()};
  e.closeJsonImport = () => {};
  e.applyJsonImport();
  const [mainA, mainB, eventA, eventB] = e.scenarioData.steps.slice(3);
  assert.equal(mainA.call_step_id, mainB.id);
  assert.equal(mainA.components[0].options[0].when, 'players >= 2');
  assert.equal(mainA.components[0].options[0].step_id, mainA.id);
  assert.equal(mainA.components[0].options[1].step_id, mainB.id);
  assert.equal(mainA.components[0].options[2].step_id, 'outside');
  assert.equal(mainA.components[1].ranks[0].step_id, mainB.id);
  assert.equal(mainA.components[1].ranks[1].step_id, '::end');
  assert.equal(mainA.components[1].default_step_id, mainB.id);
  assert.equal(mainA.components[1].next_step_id, 'outside');
  assert.equal(eventA.call_step_id, eventB.id);
  assert.equal(eventA.components[0].options[0].step_id, eventA.id);
  assert.equal(eventA.components[1].ranks[0].step_id, eventB.id);
  assert.equal(e.scenarioData.triggers[0].goto, 'a');
  assert.equal(e.scenarioData.triggers[1].goto, mainB.id);
  assert.equal(e.scenarioData.eventTriggers.on_end[0].goto, eventA.id);
});

test('loading and replace import keep nested links scoped when event step IDs collide', () => {
  const makeEditor = () => {
    const e = editor();
    e.scenarioEvents = {general:'General', on_end:'End'};
    e.uiState = {collapsedSteps:new Set()};
    e.dirty.setClean = () => {};
    e.resetHistory = () => {};
    return e;
  };
  const block = {steps:[
    {id:'a', call_step_id:'b', components:[
      {type:'choice', options:[{label:'A', variable:'v', value:1, step_id:'a'}, {label:'B', variable:'v', value:2, step_id:'b'}]},
      {type:'rank_ending', score_variable:'score', ranks:[{min_score:0, step_id:'b'}, {min_score:10, step_id:'::end'}]}
    ]},
    {id:'b', call_step_id:'a', components:[]}
  ], triggers:[{event:'BossSpawn', goto:'b'}]};
  const doc = {...JSON.parse(JSON.stringify(block)), on_end:JSON.parse(JSON.stringify(block))};
  for (const method of ['load', 'replace']) {
    const e = makeEditor();
    if (method === 'load') e.loadScenarioData(doc, 'test.json');
    else {
      e.jsonImportModal = {mode:{value:'replace'}, input:{value: JSON.stringify(doc)}};
      e.closeJsonImport = () => {};
      e.applyJsonImport();
    }
    const [mainA,mainB,eventA,eventB] = e.scenarioData.steps;
    assert.equal(mainA.call_step_id, mainB.id, method);
    assert.equal(eventA.call_step_id, eventB.id, method);
    assert.equal(eventB.call_step_id, eventA.id, method);
    assert.equal(eventA.components[0].options[0].step_id, eventA.id, method);
    assert.equal(eventA.components[0].options[1].step_id, eventB.id, method);
    assert.equal(eventA.components[1].ranks[0].step_id, eventB.id, method);
    assert.equal(eventA.components[1].ranks[1].step_id, '::end', method);
    const saved = e.buildScenarioContent();
    assert.equal(saved.on_end.steps[0].call_step_id, eventB.id, method);
    assert.equal(saved.on_end.steps[0].components[0].options[1].step_id, eventB.id, method);
    assert.equal(saved.on_end.steps[0].components[1].ranks[0].step_id, eventB.id, method);
    assert.equal(saved.on_end.triggers[0].goto, eventB.id, method);
  }
});

test('renaming and deleting a step update nested and call links without touching text', () => {
  const e = editor();
  const a = {id:'a', call_step_id:'b', components:[
    {type:'choice', options:[{label:'b', step_id:'b'}]},
    {type:'rank_ending', ranks:[{label:'b', min_score:0, step_id:'b'}]}
  ]};
  const b = {id:'b', components:[]};
  e.scenarioData.steps = [a,b];
  e.scenarioData.triggers = [{event:'BossSpawn', goto:'b'}];
  e.updateStepIdInViewState = () => {};
  e.updateStepId(b, 'renamed');
  assert.equal(a.call_step_id, 'renamed');
  assert.equal(a.components[0].options[0].step_id, 'renamed');
  assert.equal(a.components[1].ranks[0].step_id, 'renamed');
  assert.equal(a.components[0].options[0].label, 'b');
  assert.equal(e.scenarioData.triggers[0].goto, 'renamed');
  e.resetLinksToStepIds(['renamed']);
  assert.equal(a.call_step_id, undefined);
  assert.equal(a.components[0].options[0].step_id, '');
  assert.equal(a.components[1].ranks[0].step_id, '');
  assert.equal(a.components[1].ranks[0].label, 'b');
  assert.equal(e.scenarioData.triggers[0].goto, '');
});

test('indexed delete warnings include nested choices and calls and reset their targets', () => {
  const moduleSandbox = {window:{}};
  vm.runInNewContext(fs.readFileSync(path.join(root, 'editor-core/scenario/scenario-links.js'), 'utf8'), moduleSandbox);
  const e = editor();
  e.scenarioLinksModule = () => moduleSandbox.window.EditorCore.ScenarioLinks;
  const option = {label:'route', variable:'v', value:1, step_id:'b'};
  const a = {id:'a', call_step_id:'b', components:[{type:'choice', options:[option]}]};
  e.scenarioData.steps = [a, {id:'b', components:[]}];
  const links = e.findLinksToStepIds('b', {excludeStepIds:new Set(['b'])});
  assert.equal(links.length, 2);
  assert.ok(links.some(link => link.field === 'call_step_id'));
  assert.ok(links.some(link => link.field === 'options.0.step_id'));
  assert.equal(e.getInboundLinks('b').filter(link => link.field === 'options.0.step_id').length, 1);
  assert.equal(e.resetLinksToStepIds('b').length, 2);
  assert.equal(a.call_step_id, undefined);
  assert.equal(option.step_id, '');
  assert.equal(option.label, 'route');
});

test('embedded parent mode overrides mode stored in imported data', () => {
  const e = editor();
  e.embed = {enabled:true, mode:'dungeon'};
  assert.equal(e.detectModeFromScenarioData({scenario_mode:'world', steps:[]}), 'dungeon');
});

test('append import updates links when step IDs collide', () => {
  const e = editor();
  e.scenarioData.steps = [{id:'a', components:[]}];
  e.scenarioEvents = {general:'General'};
  e.jsonImportModal = {input:{value:JSON.stringify({steps:[{id:'a', components:[{type:'message', next_step_id:'b'}]}, {id:'b', components:[{type:'message', next_step_id:'a'}]}]})}, mode:{value:'append'}};
  e.uiState = {collapsedSteps:new Set()};
  e.closeJsonImport = () => {};
  e.applyJsonImport();
  assert.equal(e.scenarioData.steps[1].id, 'a_1');
  assert.equal(e.scenarioData.steps[2].components[0].next_step_id, 'a_1');
});

test('invalid component data is rejected before replacing the open document', () => {
  const e = editor();
  const original = e.scenarioData;
  e.scenarioEvents = {general:'General', on_end:'End'};
  assert.throws(() => e.loadScenarioData({steps:[{id:'bad', components:[null]}]}, 'bad.json'), /Invalid scenario/);
  assert.throws(() => e.loadScenarioData({on_end:{steps:[{id:'bad', components:'not an array'}]}}, 'bad.json'), /Invalid scenario/);
  assert.equal(e.scenarioData, original);
});

test('import rejects ambiguous duplicate IDs without modifying the current document', () => {
  const e = editor();
  const original = e.scenarioData.steps;
  e.scenarioEvents = {general:'General'};
  e.jsonImportModal = {input:{value:JSON.stringify({steps:[{id:'a'}, {id:'a'}]})}, mode:{value:'append'}};
  e.applyJsonImport();
  assert.equal(e.scenarioData.steps, original);
});

test('server defaults are preserved when loading existing components', () => {
  const e = editor();
  const load = c => e.applyComponentDefaults(c);
  const camera = load({type:'follow_camera'});
  assert.equal(camera.execution_time, 0);
  const point = load({type:'dungeon_activate_point'});
  assert.equal(point.type, 'activate_point');
  assert.equal(point.duration, 0);
  assert.equal(point.position.x, 0);
  assert.equal(point.action_text, 'Activating Point');
  const message = load({type:'message'});
  assert.equal(message.mode, '');
  assert.equal(message.text, '');
  const mobs = load({type:'defeat_mobs', mode:'wave', mobs:[{bot_id:1}]});
  assert.equal(mobs.kill_target, 0);
  assert.equal(mobs.mobs[0].count, 1);
  assert.equal(load({type:'defeat_mobs'}).mobs.length, 0);
  assert.equal(e.createComponentDefaults('follow_camera').execution_time, 300);
});

test('legacy all_players scope becomes server-equivalent per-player All', () => {
  const e = editor();
  const c = e.applyComponentDefaults({type:'dynamic_condition', condition_type:'item_count', item_scope:'all_players', entire_group:false});
  assert.equal(c.item_scope, 'any_player');
  assert.equal(c.entire_group, true);
});

test('item condition save keeps its All participants setting', () => {
  const e = editor();
  const component = {type:'dynamic_condition', condition_type:'item_count', item_scope:'any_player', entire_group:true};
  e.modal = {context: {stepId:'s', componentId:'c'}};
  e.findComponent = () => component;
  e.collectModalFormData = () => ({...component});
  e.closeModal = () => {};
  // saveModalChanges uses window for optional validation.
  const sourceWithWindow = vm.runInNewContext(`${source}\nwindow.ScenarioEditor`, {
    window: {EditorCore: {}}, EditorCore: {schemas, utils:{cloneData:x => JSON.parse(JSON.stringify(x))}}
  });
  sourceWithWindow.prototype.saveModalChanges.call(e);
  assert.equal(component.entire_group, true);
});

test('invalid embedded scenario is not silently replaced with an empty document', () => {
  const e = editor();
  e.embed = {enabled:true, mode:'universal'};
  e.normalizeExternalScenarioData('EIDOL Box');
  assert.equal(e.embed.invalidSource, true);
  let validated = false;
  e.validateAllStepIds = () => { validated = true; return true; };
  e.applyEmbeddedScenario();
  assert.equal(validated, false);
  e.normalizeExternalScenarioData('');
  assert.equal(e.embed.invalidSource, false);
});

test('participant controls show Any/All only for group scenarios and round-trip booleans', () => {
  const {JSDOM} = require('jsdom');
  const dom = new JSDOM('', {runScripts:'outside-only'});
  const w = dom.window;
  try {
    for (const file of ['registry', 'utils', 'defaults', 'field-renderer', 'scenario-links']) {
      w.eval(fs.readFileSync(coreFilePath(file + '.js'), 'utf8'));
    }
    const Editor = w.eval(source + '\nScenarioEditor');
    const e = Object.create(Editor.prototype);
    const sc = w.EditorCore.schemas;
    Object.assign(e, {scenarioModes:sc.scenarioModeSchemas, allComponentTypes:sc.componentSchemas,
      currentMode:'world', scenarioData:{steps:[]}, embed:{enabled:false}});
    e.componentTypes = e.getComponentTypesByMode('world');
    const data = sc.buildDefaults(sc.componentSchemas.dynamic_condition.fields);
    data.type = 'dynamic_condition'; data.condition_type = 'item_count'; data.item_id = 1; data.entire_group = true;
    const body = w.document.createElement('div');
    body.innerHTML = e.buildModalForm(data);
    const select = body.querySelector('[name="entire_group"]');
    assert.ok(select);
    assert.equal(select.value, 'true');
    assert.equal(select.options[0].textContent, 'Any');
    assert.equal(select.options[1].textContent, 'All participants');
    select.value = 'false';
    e.modal = {formContainer:body, context:{data}};
    assert.equal(e.collectModalFormData().entire_group, false);
    e.currentMode = 'universal';
    e.componentTypes = e.getComponentTypesByMode('universal');
    body.innerHTML = e.buildModalForm(data);
    assert.equal(body.querySelector('[name="entire_group"]'), null);
    assert.equal(e.collectModalFormData().entire_group, true);
  } finally { w.close(); }
});

test('shootmarker preview counts targets and updates their required hits', () => {
  const {JSDOM} = require('jsdom');
  const dom = new JSDOM('', {runScripts:'outside-only'});
  const w = dom.window;
  try {
    for (const file of ['registry', 'utils', 'defaults', 'field-renderer', 'scenario-links']) {
      w.eval(fs.readFileSync(coreFilePath(file + '.js'), 'utf8'));
    }
    const Editor = w.eval(source + '\nScenarioEditor');
    const e = Object.create(Editor.prototype), sc = w.EditorCore.schemas;
    Object.assign(e, {scenarioModes:sc.scenarioModeSchemas, allComponentTypes:sc.componentSchemas,
      currentMode:'world', scenarioData:{steps:[]}, embed:{enabled:false}});
    e.componentTypes = e.getComponentTypesByMode('world');
    const data = {type:'shootmarkers', markers:[{position:{x:0,y:0},health:2},{position:{x:1,y:1},health:3}]};
    const body = w.document.createElement('div');
    e.modal = {formContainer:body, context:{data}};
    e.renderModalForm(data);
    assert.equal(body.querySelector('[data-marker-progress]').textContent, 'Targets: 2 · Hits required: 5');
    const health = body.querySelector('[name="markers.1.health"]');
    health.value = '4';
    health.dispatchEvent(new w.Event('input', {bubbles:true}));
    assert.equal(body.querySelector('[data-marker-progress]').textContent, 'Targets: 2 · Hits required: 6');
  } finally { w.close(); }
});

test('event steps without editor groups remain in their event on export', () => {
  const e = editor();
  e.scenarioEvents = {general:'General', on_end:'End'};
  e.uiState = {collapsedSteps:new Set()};
  e.dirty.setClean = () => {};
  e.resetHistory = () => {};
  e.buildBlueprintBlock = () => null;
  const doc = {on_end:{steps:[{id:'first', components:[{type:'wait'}]}, {id:'second', components:[]}]}};
  e.loadScenarioData(doc, 'test.json');
  const result = e.buildScenarioContent();
  assert.equal(result.steps.length, 0);
  assert.equal(result.on_end.steps.map(step => step.id).join(','), 'first,second');
});

test('duplicating a step redirects its self-links to the copy', () => {
  const e = editor();
  const step = {id:'a', components:[{type:'wait', component_id:'old', next_step_id:'a'}]};
  e.scenarioData.steps = [step];
  e.findStep = () => step;
  e.generateUniqueId = () => 'a_1';
  e.addStepToViewState = () => {};
  e.handleDuplicate('a');
  assert.equal(e.scenarioData.steps[1].components[0].next_step_id, 'a_1');
  assert.equal(step.components[0].next_step_id, 'a');
});

test('event-only legacy scenario infers the mode from its targeted completion', () => {
  const e = editor();
  e.scenarioEvents = {general:'General', on_end:'End'};
  e.uiState = {collapsedSteps:new Set()};
  e.dirty.setClean = () => {};
  e.resetHistory = () => {};
  e.loadScenarioData({on_end:{steps:[{id:'finish',components:[{type:'dungeon_complete'}]}]}}, 'legacy.json');
  assert.equal(e.currentMode, 'dungeon');
});

test('preflight locates broken branches and accepts stop and same-event links', () => {
  const e = editor();
  const branch = {type:'branch_random', true_step_id:'b', false_step_id:'::end'};
  e.scenarioData.steps = [{id:'a', components:[branch]}, {id:'b', components:[]}];
  e.scenarioData.editor_data.groups = [{id:'base', name:'Base', steps:['a','b']}];
  e.viewMode = 'graph';
  let focused, message;
  e.blueprint = {focusStep(id) { focused = id; }};
  e.showToast = text => { message = text; };
  assert.equal(e.validateComponentsForSave(), true);
  branch.true_step_id = 'missing';
  assert.equal(e.validateComponentsForSave(), false);
  assert.equal(focused, 'a');
  assert.match(message, /missing/);
  branch.true_step_id = 'b';
  e.scenarioEvents = {on_start:'Start'};
  e.scenarioData.editor_data.groups.push({id:'event_on_start', event_key:'on_start', steps:['b']});
  assert.equal(e.validateComponentsForSave(), false);
  e.scenarioData.editor_data.groups[1].steps.push('a');
  assert.equal(e.validateComponentsForSave(), true, 'base and event execution groups may reuse step IDs');
  e.scenarioData.editor_data.groups = [{event_key:'on_start', steps:['a']}];
  assert.equal(e.validateGroupMembership(), true, 'legacy event blocks without a visual group ID remain supported');
});

test('preflight validates nested targets without rewriting the scenario', () => {
  const e = editor();
  const option = {label:'A', variable:'v', value:1, step_id:'b'};
  const rank = {label:'R', min_score:0, step_id:'::end'};
  e.scenarioData.steps = [{id:'a', completion_logic:'sequential', components:[
    {type:'choice', options:[option, {label:'B', variable:'v', value:2, step_id:'::end'}]}, {type:'rank_ending', score_variable:'score', ranks:[rank]}
  ]}, {id:'b', components:[]}];
  assert.equal(e.validateComponentsForSave(), true);
  option.step_id = 'missing';
  assert.equal(e.validateComponentsForSave(), false);
  assert.equal(option.step_id, 'missing');
  option.step_id = '';
  assert.equal(e.validateComponentsForSave(), false);
  option.step_id = 'b';
  e.isKnownScenarioEvent = key => key === 'on_end';
  e.scenarioData.editor_data.groups.push({event_key:'on_end', steps:['b']});
  assert.equal(e.validateComponentsForSave(), false);
  assert.equal(option.step_id, 'b');
});

test('graph link operations read and update only registered nested targets', () => {
  const e = editor();
  const component = {type:'choice', options:[{label:'first', step_id:'a'}, {label:'second', step_id:'b'}], metadata:{step_id:'b'}};
  assert.ok(e.getGraphComponentFields(component).includes('options.0.step_id'));
  assert.equal(e.getGraphComponentLinks(component).find(link => link.field === 'options.1.step_id').targetId, 'b');
  assert.equal(e.setGraphComponentLink(component, 'options.1.step_id', 'c'), true);
  assert.equal(component.options[1].step_id, 'c');
  assert.equal(e.setGraphComponentLink(component, 'options.0.step_id', ''), true);
  assert.equal(component.options[0].step_id, '');
  assert.equal(e.setGraphComponentLink(component, 'metadata.step_id', 'c'), false);
  assert.equal(component.metadata.step_id, 'b');
  const ranked = {type:'rank_ending', ranks:[{min_score:0, label:'rank', step_id:'a'}]};
  assert.ok(e.getGraphComponentFields(ranked).includes('ranks.0.step_id'));
  assert.equal(e.setGraphComponentLink(ranked, 'ranks.0.step_id', 'b'), true);
  assert.equal(ranked.ranks[0].step_id, 'b');
  assert.equal(ranked.ranks[0].label, 'rank');

  const distance = {
    type:'mob_distance',
    ranges:[{label:'near', radius:150, step_id:'a'}, {label:'far', radius:320, step_id:'b'}]
  };
  assert.ok(e.getGraphComponentFields(distance).includes('ranges.0.step_id'));
  assert.equal(e.getGraphComponentLinks(distance).find(link => link.field === 'ranges.1.step_id').targetId, 'b');
  assert.equal(e.setGraphComponentLink(distance, 'ranges.1.step_id', 'c'), true);
  assert.equal(distance.ranges[1].step_id, 'c');
  assert.equal(distance.ranges[1].radius, 320);
  const links = e.getComponentLinks(distance);
  assert.equal(links.length, 2);
  assert.equal(links[0].label, 'near');
  assert.equal(links[1].label, 'far');
});

test('preflight catches stalled empty any_of and invalid timers without rewriting data', () => {
  const e = editor();
  const step = {id:'a', completion_logic:'any_of', components:[], delay:-1};
  e.scenarioData.steps.push(step);
  assert.equal(e.validateComponentsForSave(), false);
  step.components.push({type:'wait', execution_time:0});
  assert.equal(e.validateComponentsForSave(), true);
  for (const delay of [1.2, 2147483648, '4', null]) {
    step.delay = delay;
    assert.equal(e.validateComponentsForSave(), false);
    assert.equal(step.delay, delay);
  }
  step.delay = 0;
  step.components[0].execution_time = -1;
  assert.equal(e.validateComponentsForSave(), false);
});

function withComponentForm(testForm) {
  const {JSDOM} = require('jsdom');
  const dom = new JSDOM('<main></main>', {runScripts:'outside-only'});
  const w = dom.window;
  try {
    for (const file of ['registry', 'utils', 'defaults', 'field-renderer', 'scenario-links']) {
      w.eval(fs.readFileSync(coreFilePath(file + '.js'), 'utf8'));
    }
    const Editor = w.eval(source + '\nScenarioEditor');
    const e = Object.create(Editor.prototype);
    const sc = w.EditorCore.schemas;
    const c = {type:'set_variable', variable:'score', operation:'add', value:1,
      route_variable:'score', route_value:5, less_step_id:'a', equal_step_id:'b', greater_step_id:'::end'};
    const a = {id:'a', components:[c]};
    const body = w.document.querySelector('main');
    Object.assign(e, {scenarioModes:sc.scenarioModeSchemas, allComponentTypes:sc.componentSchemas,
      currentMode:'world', scenarioData:{steps:[a, {id:'b',components:[]},
        {id:'c',components:[{type:'set_variable',variable:'foreign'}]}]},
      modal:{formContainer:body,context:{data:c}}, embed:{enabled:false}});
    e.getStepEventKey = id => id === 'c' ? 'on_end' : '';
    e.getStepEventStyle = () => ({isEvent:false});
    e.componentTypes = e.getComponentTypesByMode('world');
    const show = data => {
      a.components = [data];
      e.modal.context.data = data;
      body.innerHTML = e.buildModalForm(data,a);
      e.bindVariablePanel(body,a);
    };
    testForm({w,e,c,body,show});
  } finally {w.close();}
}

test('variable panel previews all routes and collects only configured inputs from the current event', () => {
  withComponentForm(({w,e,c,body,show}) => {
    show(c);
    assert.deepEqual([...body.querySelectorAll('datalist option')].map(o=>o.value), ['score']);
    const sample = body.querySelector('[data-sample]');
    for (const [value,target] of [[4,'a'],[5,'b'],[6,'End scenario']]) {
      sample.value = value;
      sample.dispatchEvent(new w.Event('input',{bubbles:true}));
      assert.ok(body.querySelector('output').textContent.endsWith('→ '+target));
      assert.equal(body.querySelectorAll('.sc-match').length,1);
    }
    const saved = e.collectModalFormData();
    for (const key of Object.keys(c)) assert.equal(saved[key],c[key],key);
    assert.ok(!('sample' in saved));
    assert.equal(e.variableError({...c,variable:'bad key'}).length > 0,true);
    assert.equal(e.variableError({...c,route_value:1.5}).length > 0,true);
    assert.equal(e.variableError(c),'');
  });
});

test('outcome controls show waiting and branching and save only selected links', () => {
  withComponentForm(({w,e,body,show}) => {
    const item = {type:'item_condition',item_id:1,required:2,pass_step_id:'b',fail_step_id:'::end'};
    show(item);
    const paths = body.querySelector('.sc-outcomes');
    assert.match(paths.textContent,/Has enough/);
    assert.match(paths.textContent,/Not enough/);
    assert.match(paths.querySelector('p').textContent,/Check now/);
    assert.equal(paths.querySelector('option[value="c"]'),null);
    const fail = paths.querySelector('[name=fail_step_id]');
    assert.equal(e.collectModalFormData().fail_step_id,'::end');
    fail.value = '';
    fail.dispatchEvent(new w.Event('change',{bubbles:true}));
    assert.match(paths.querySelector('p').textContent,/Wait until/);
    const saved = e.collectModalFormData();
    assert.ok(!saved.fail_step_id);
    assert.equal(saved.pass_step_id,'b');
    for (const type of ['use_chat_code','activate_point','pick_item_task','shootmarkers','defeat_mobs']) {
      const obj = {type,fail_step_id:'b',timeout:0};
      assert.ok(e.variableError(obj),type);
      assert.equal(e.variableError({...obj,timeout:10}),'',type);
    }
  });
});

test('deleting a step resets every inbound link to the initial empty value', async () => {
  const e = editor();
  const toasts = [];
  e.showToast = (text, type) => toasts.push({ text, type });
  const confirms = [];
  sandbox.EditorCore.Page.confirm = async (message, options) => { confirms.push({ message, options }); return true; };
  const kill = { type: 'defeat_mobs', component_id: 'kill', timeout: 30, pass_step_id: 'gone', fail_step_id: 'keep', next_step_id: 'keep' };
  const branch = { type: 'branch_random', component_id: 'branch', true_step_id: 'gone', false_step_id: 'keep' };
  const counter = { type: 'set_variable', component_id: 'counter', variable: 'score', route_variable: 'score',
    less_step_id: 'gone', equal_step_id: 'gone', greater_step_id: '::end', next_step_id: 'gone' };
  e.scenarioData.steps = [
    { id: 'a', components: [kill] },
    { id: 'b', components: [branch] },
    { id: 'c', components: [counter] },
    { id: 'keep', components: [{ type: 'message', component_id: 'msg', next_step_id: 'keep' }] },
    { id: 'gone', components: [{ type: 'wait', component_id: 'wait', next_step_id: 'gone' }] }
  ];
  e.scenarioData.editor_data.groups = [{ id: 'g', name: 'G', steps: ['a', 'b', 'c', 'keep', 'gone'] }];
  // The confirmation names the links that will be reset before anything changes.
  assert.equal(e.findLinksToStepIds('gone', { excludeStepIds: new Set(['gone']) }).length, 5);
  await e.handleDelete('gone');
  assert.deepEqual(e.scenarioData.steps.map(s => s.id), ['a', 'b', 'c', 'keep']);
  assert.match(confirms[0].message, /5 link\(s\) from step\(s\) a, b, c/);
  assert.equal(confirms[0].options.danger, true);
  // Every link kind (pass/true/less/equal/next) is back to the initial value:
  // the field is gone, so the default transition applies.
  for (const [component, fields] of [
    [kill, ['pass_step_id']],
    [branch, ['true_step_id']],
    [counter, ['less_step_id', 'equal_step_id', 'next_step_id']],
  ]) {
    for (const field of fields) assert.equal(component[field], undefined, `${component.type}.${field}`);
  }
  // Links to surviving steps (and ::end) are untouched.
  assert.equal(kill.fail_step_id, 'keep');
  assert.equal(kill.next_step_id, 'keep');
  assert.equal(branch.false_step_id, 'keep');
  assert.equal(counter.greater_step_id, '::end');
  assert.equal(e.validateComponentsForSave(), true);
  assert.match(toasts.at(-1).text, /5 link\(s\) reset/);
});

test('cancelling step deletion keeps the step and its links', async () => {
  const e = editor();
  sandbox.EditorCore.Page.confirm = async () => false;
  const component = { type: 'message', component_id: 'm', next_step_id: 'b' };
  e.scenarioData.steps = [
    { id: 'a', components: [component] },
    { id: 'b', components: [] }
  ];
  e.scenarioData.editor_data.groups = [{ id: 'g', name: 'G', steps: ['a', 'b'] }];
  await e.handleDelete('b');
  assert.deepEqual(e.scenarioData.steps.map(s => s.id), ['a', 'b']);
  assert.equal(component.next_step_id, 'b');
});

test('deleting a group with its steps resets links from surviving steps', () => {
  const make = () => {
    const e = editor();
    const toasts = [];
    e.showToast = (text, type) => toasts.push({ text, type });
    const inside = { type: 'message', component_id: 'in', next_step_id: 'outside' };
    const outside = { type: 'item_condition', component_id: 'out', pass_step_id: 'inside', fail_step_id: 'outside' };
    e.scenarioData.steps = [
      { id: 'inside', components: [inside] },
      { id: 'outside', components: [outside] }
    ];
    e.scenarioData.editor_data.groups = [
      { id: 'g1', name: 'G1', steps: ['inside'] },
      { id: 'g2', name: 'G2', steps: ['outside'] }
    ];
    e.deleteGroupModal = { contextGroupId: 'g1', backdrop: { classList: { add() {}, remove() {} } } };
    return { e, inside, outside, toasts };
  };
  // Group only: the step and the link to it stay.
  const only = make();
  only.e.handleDeleteGroup(false);
  assert.equal(only.e.scenarioData.steps.length, 2);
  assert.equal(only.outside.pass_step_id, 'inside');
  // Group and steps: the surviving link falls back to the default transition.
  const both = make();
  both.e.handleDeleteGroup(true);
  assert.deepEqual(both.e.scenarioData.steps.map(s => s.id), ['outside']);
  assert.equal(both.outside.pass_step_id, undefined);
  assert.equal(both.outside.fail_step_id, 'outside');
  assert.match(both.toasts.at(-1).text, /1 link\(s\) reset/);
});

test('loading heals links to deleted steps instead of stranding the chain', () => {
  const e = editor();
  const toasts = [];
  e.showToast = (text, type) => toasts.push({ text, type });
  e.scenarioEvents = { general: 'General' };
  e.uiState = { collapsedSteps: new Set() };
  e.dirty.setClean = () => {};
  e.resetHistory = () => {};
  const kill = { type: 'defeat_mobs', mode: 'wave', timeout: 30, pass_step_id: 'deleted_step', fail_step_id: '', next_step_id: 'deleted_too' };
  e.loadScenarioData({ steps: [
    { id: 'kill', components: [kill] },
    { id: 'after', components: [{ type: 'branch_random', true_step_id: 'kill', false_step_id: '::end' }] }
  ] }, 'broken.json');
  // The screenshot case: pass_step_id pointed at a deleted step (⚠ missing).
  assert.equal(kill.pass_step_id, undefined);
  assert.equal(kill.next_step_id, undefined);
  assert.equal(e.validateComponentsForSave(), true);
  assert.match(toasts.map(t => t.text).join('\n'), /Reset 2 broken link\(s\)/);
  // The healed document differs from disk, so it is marked unsaved.
  assert.equal(e.changed, true);
});

test('outcome form flags a missing target and resets it in one click', () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<main></main>', { runScripts: 'outside-only' });
  const w = dom.window;
  try {
    for (const file of ['registry', 'utils', 'defaults', 'field-renderer', 'scenario-links']) {
      w.eval(fs.readFileSync(coreFilePath(file + '.js'), 'utf8'));
    }
    const Editor = w.eval(source + '\nScenarioEditor');
    const e = Object.create(Editor.prototype);
    const sc = w.EditorCore.schemas;
    const killStep = { id: 'kill', components: [] };
    const component = { type: 'defeat_mobs', mode: 'wave', timeout: 30, pass_step_id: 'deleted_step', fail_step_id: '', mobs: [] };
    Object.assign(e, { scenarioModes: sc.scenarioModeSchemas, allComponentTypes: sc.componentSchemas,
      currentMode: 'world',
      scenarioData: { steps: [killStep, { id: 'after', components: [] }], editor_data: { groups: [] } },
      embed: { enabled: false }, showToast() {}, renderAll() {}, dirty: { markDirty() {} } });
    e.componentTypes = e.getComponentTypesByMode('world');
    e.getStepEventKey = () => '';
    e.getStepEventStyle = () => ({ isEvent: false, label: '' });
    const body = w.document.querySelector('main');
    e.modal = { formContainer: body, context: { data: component } };
    e.renderModalForm(component, killStep);
    const passSelect = body.querySelector('[name="pass_step_id"]');
    const passRow = passSelect.closest('.sc-modal-nav-row');
    assert.ok(passRow.classList.contains('is-invalid-link'), 'missing target row is flagged');
    assert.match(passRow.querySelector('[data-nav-warning]').textContent, /no longer exists/);
    assert.match(passRow.querySelector('[data-nav-default-hint]').textContent, /Continue chain/);
    assert.match(body.querySelector('[name="fail_step_id"]').closest('.sc-modal-nav-row')
      .querySelector('[data-nav-default-hint]').textContent, /Keep waiting/);
    const reset = passRow.querySelector('[data-nav-reset]');
    assert.equal(reset.hidden, false);
    assert.match(reset.title, /Continue chain/);
    reset.click();
    assert.equal(passSelect.value, '');
    assert.equal(passRow.classList.contains('is-invalid-link'), false);
    assert.equal(e.collectModalFormData().pass_step_id, '');
  } finally { w.close(); }
});

function withScenarioDom(testFn) {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM(html, { url: 'https://studio.test/scenario-editor.html', runScripts: 'outside-only' });
  const w = dom.window;
  try {
    for (const file of ['registry', 'utils', 'defaults', 'field-renderer', 'scenario-links', 'ui']) {
      w.eval(fs.readFileSync(coreFilePath(file + '.js'), 'utf8'));
    }
    const Editor = w.eval(source + '\nScenarioEditor');
    const e = Object.create(Editor.prototype);
    const sc = w.EditorCore.schemas;
    const stepA = { id: 'a', msg_info: 'Find the reactor', components: [
      { type: 'defeat_mobs', component_id: 'c1', pass_step_id: 'b' },
      { type: 'message', component_id: 'c2', next_step_id: 'gone' },
      { type: 'item_condition', component_id: 'c3', pass_step_id: 'other' }
    ] };
    const stepB = { id: 'b', components: [] };
    const stepOther = { id: 'other', components: [{ type: 'message', component_id: 'c4' }] };
    const toasts = [];
    Object.assign(e, {
      scenarioModes: sc.scenarioModeSchemas, allComponentTypes: sc.componentSchemas,
      currentMode: 'world', scenarioEvents: { general: 'General', on_end: 'On step end' },
      scenarioData: { steps: [stepA, stepB, stepOther], editor_data: { groups: [
        { id: 'g0', steps: ['a', 'b'] },
        { id: 'g1', event_key: 'on_end', steps: ['other'] }
      ] } },
      embed: { enabled: false }, uiState: { collapsedSteps: new Set(['a']) },
      templates: {
        step: w.document.getElementById('step-card-template'),
        component: w.document.getElementById('component-item-template')
      },
      stats: {
        steps: w.document.getElementById('scenario-stat-steps'),
        components: w.document.getElementById('scenario-stat-components'),
        groups: w.document.getElementById('scenario-stat-groups'),
        context: w.document.getElementById('scenario-stat-context')
      },
      addStepButton: w.document.getElementById('add-step-button'),
      showToast: (text) => toasts.push(text), renderAll() {}, dirty: { markDirty() {} },
      generateUUID: (() => { let i = 0; return () => `uuid${++i}`; })()
    });
    e.componentTypes = e.getComponentTypesByMode('world');
    e.rebuildDataIndexes();
    testFn({ w, e, stepA, stepB, stepOther, toasts });
  } finally { w.close(); }
}

test('collapsed step header previews message, components and outgoing links', () => {
  withScenarioDom(({ e, stepA, stepB }) => {
    const cardA = e.createStepElement(stepA);
    assert.ok(cardA.classList.contains('is-collapsed'));
    const preview = cardA.querySelector('.step-collapsed-preview');
    assert.match(cardA.querySelector('.sc-step-objective').textContent, /Find the reactor/);
    assert.match(preview.textContent, /3 component\(s\):/);
    assert.match(preview.textContent, /→ b, gone, other/);
    const cardB = e.createStepElement(stepB);
    assert.equal(cardB.classList.contains('is-collapsed'), false);
    assert.equal(cardB.querySelector('.step-collapsed-preview').textContent, 'Empty step');
  });
});

test('component rows flag missing and cross-event links; healthy rows stay clean', () => {
  withScenarioDom(({ e, stepA }) => {
    const [kill, msg, cross] = stepA.components;
    const broken = e.createComponentElement(msg, stepA, 1);
    assert.ok(broken.classList.contains('is-broken-link'));
    assert.match(broken.querySelector('.comp-link-tag').textContent, /missing link → gone/);
    const foreign = e.createComponentElement(cross, stepA, 2);
    assert.ok(foreign.classList.contains('is-cross-event'));
    assert.match(foreign.querySelector('.comp-link-tag').textContent, /other event → other/);
    const healthy = e.createComponentElement(kill, stepA, 0);
    assert.equal(healthy.classList.contains('is-broken-link'), false);
    assert.equal(healthy.classList.contains('is-cross-event'), false);
    assert.equal(healthy.querySelector('.comp-link-tag'), null);
  });
});

test('navigator and overview surface dead links; the card focuses the first one', () => {
  withScenarioDom(({ w, e, stepA, stepB, toasts }) => {
    const ids = new Set(['a', 'b', 'other']);
    const navA = e.createNavStepElement(stepA, ids);
    assert.match(navA.querySelector('.nav-step-broken').textContent, /⚠ 2/);
    const navB = e.createNavStepElement(stepB, ids);
    assert.equal(navB.querySelector('.nav-step-empty').textContent, 'Empty');
    assert.equal(navB.querySelector('.nav-step-broken'), null);

    e.renderScenarioOverview(e.scenarioData.editor_data.groups, []);
    assert.match(e.stats.context.textContent, /2 broken link\(s\)/);
    assert.ok(e.stats.context.closest('.scenario-overview-card').classList.contains('is-warning'));
    assert.equal(w.document.querySelector('[data-add-step-count]').textContent, '3');

    w.document.body.appendChild(e.createStepElement(stepA));
    assert.equal(e.focusFirstProblemLink(), true);
    assert.ok(w.document.getElementById('component-item-c2').classList.contains('ring-red-500'));

    stepA.components[1].next_step_id = '';
    stepA.components[2].pass_step_id = '';
    assert.equal(e.focusFirstProblemLink(), false);
    assert.ok(toasts.includes('No broken links.'));
  });
});

test('collapse-all / expand-all toggle every step card', () => {
  withScenarioDom(({ e }) => {
    e.setAllStepsCollapsed(true);
    assert.deepEqual([...e.uiState.collapsedSteps].sort(), ['a', 'b', 'other']);
    const card = e.createStepElement(e.scenarioData.steps[1]);
    assert.ok(card.classList.contains('is-collapsed'), 'freshly collapsed step renders folded');
    e.setAllStepsCollapsed(false);
    assert.equal(e.uiState.collapsedSteps.size, 0);
  });
});

test('scrollspy marks the nav row of the active step', () => {
  withScenarioDom(({ w, e }) => {
    e.navigatorTree = w.document.getElementById('navigator-tree-root');
    e.renderNavigator();
    e.setActiveNavStep('b');
    const marked = e.navigatorTree.querySelectorAll('li.is-nav-active');
    assert.equal(marked.length, 1);
    assert.equal(marked[0].dataset.stepId, 'b');
    e.setActiveNavStep(null);
    assert.equal(e.navigatorTree.querySelectorAll('li.is-nav-active').length, 0);
  });
});

test('scroll state is captured and restored around full re-renders', () => {
  withScenarioDom(({ w, e }) => {
    e.navigatorTree = w.document.getElementById('navigator-tree-root');
    Object.defineProperty(w, 'scrollY', { configurable: true, get: () => 480 });
    const state = e.captureScrollState();
    assert.equal(state.y, 480);
    e.navigatorTree.scrollTop = 120;
    e.restoreScrollState({ y: 480, nav: 0, navAside: 0 });
    assert.equal(e.navigatorTree.scrollTop, 0, 'navigator scroll restored');
  });
});

test('editor markup carries bulk buttons, overview icons and sticky group headings', () => {
  assert.match(htmlWithCss, /id="collapse-all-steps-btn"/);
  assert.match(htmlWithCss, /id="expand-all-steps-btn"/);
  assert.match(htmlWithCss, /scenario-overview-icon/);
  assert.match(htmlWithCss, /\.step-group-heading\{[^}]*position:sticky/);
  assert.match(scenarioEditorSource(), /observeStepsForNavigator/);
});

test('component modal fields use an adaptive two-column grid', () => {
  assert.match(htmlWithCss, /\.sc-modal-fields \{\s*display: grid;/);
  assert.match(htmlWithCss, /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(htmlWithCss, /\.sc-modal-field--wide \{ grid-column: 1 \/ -1; \}/);
  assert.match(htmlWithCss, /@media \(max-width: 720px\) \{\s*\.sc-modal-fields \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  // The old flex-wrap packing (ragged rows, misaligned labels) is gone.
  assert.equal(/\.sc-modal-fields \{\s*display: flex;/u.test(htmlWithCss), false);
});

test('saving mob modes removes stale settings from the stored component', () => {
  withComponentForm(({e,show}) => {
    e.closeModal = e.renderAll = () => {};
    e.dirty = {markDirty() {}};
    for (const mode of ['survival','wave','annihilation']) {
      const component = {type:'defeat_mobs',mode:'wave',duration:30,kill_target:5,mobs:[],next_step_id:'b'};
      show(component);
      e.findComponent = () => component;
      e.collectModalFormData = () => ({...component, mode});
      e.saveModalChanges();
      assert.equal(component.duration,mode === 'survival' ? 30 : undefined);
      assert.equal(component.kill_target,mode === 'wave' ? 5 : undefined);
      assert.equal(component.next_step_id,'b');
    }
  });
});
test('switching an actor action drops the fields of the action chosen before', () => {
  withComponentForm(({e,show}) => {
    e.closeModal = e.renderAll = () => {};
    e.dirty = {markDirty() {}};
    e.componentFieldError = () => null;
    const component = {type:'actor_action',tag:'guide',action:'move_to',position:{x:1,y:2},run:true,timeout:10};
    show(component);
    e.findComponent = () => component;
    e.collectModalFormData = () => ({...component, action:'dialog', dialog:[{speaker:'actor',text:'Hi'}]});
    e.saveModalChanges();
    assert.deepEqual(JSON.parse(JSON.stringify(component)),
      {type:'actor_action',tag:'guide',action:'dialog',dialog:[{speaker:'actor',text:'Hi'}]});
  });
});
test('switching an actor role and its fight off drops the settings chosen before', () => {
  withComponentForm(({e,show}) => {
    e.closeModal = e.renderAll = () => {};
    e.dirty = {markDirty() {}};
    e.componentFieldError = () => null;
    const component = {type:'actor_create',tag:'guard',bot_id:4,position:{x:1,y:2},fight:true,fight_tag:'wolves',radius:500,power:3};
    show(component);
    e.findComponent = () => component;
    e.collectModalFormData = () => ({...component, fight:false, behavior:'patrol', points:[{position:{x:5,y:6},wait:2}], loop:false, run:true});
    e.saveModalChanges();
    assert.deepEqual(JSON.parse(JSON.stringify(component)),
      {type:'actor_create',tag:'guard',bot_id:4,position:{x:1,y:2},behavior:'patrol',points:[{position:{x:5,y:6},wait:2}],loop:false,run:true});
  });
});
test('dynamic boss blueprint loads and exports with its timers, tags and triggers intact', () => {
  const e = editor();
  e.scenarioEvents = { general: 'General', on_end: 'End' };
  e.uiState = { collapsedSteps: new Set() };
  e.dirty.setClean = () => {};
  e.resetHistory = () => {};
  e.buildBlueprintBlock = () => null;
  const example = JSON.parse(fs.readFileSync(path.join(root, 'scenarios/dynamic_boss.json'), 'utf8'));
  e.loadScenarioData(JSON.parse(JSON.stringify(example)), 'dynamic_boss.json');
  assert.equal(e.validateComponentsForSave(), true);
  assert.deepEqual(JSON.parse(JSON.stringify(e.buildScenarioContent())), example);
});

test('legacy blueprint export is stable with the advanced fields collapsed', () => {
  const data = {scenario_mode:'world', editor_data:{groups:[], ungrouped_steps:['a']}, steps:[
    {id:'a', components:[{type:'wait', duration:5}]}
  ]};
  const e = editor();
  e.scenarioEvents = {general:'General'};
  e.uiState = {collapsedSteps:new Set()};
  e.dirty.setClean = () => {};
  e.resetHistory = () => {};
  e.buildBlueprintBlock = () => null;
  e.loadScenarioData(JSON.parse(JSON.stringify(data)), 'legacy.json');
  assert.deepEqual(JSON.parse(JSON.stringify(e.buildScenarioContent())), data);
});

test('expression controls show inline errors and preserve numbers as JSON integers', () => {
  withComponentForm(({w,e,body,show}) => {
    w.eval(fs.readFileSync(path.join(root, 'editor-core/scenario/scenario-expr.js'), 'utf8'));
    show({type:'wait', duration:'1 + players'});
    const input = body.querySelector('[name="duration"]');
    assert.equal(input.type, 'text');
    assert.equal(e.collectModalFormData().duration, '1 + players');
    assert.equal(body.querySelector('.sc-advanced').open, false);
    input.value = 'players +';
    assert.match(w.EditorCore.FieldRenderer.updateExpressionError(input), /at 9/);
    assert.equal(input.getAttribute('aria-invalid'), 'true');
    input.value = '12';
    assert.equal(e.collectModalFormData().duration, 12);
    assert.equal(w.EditorCore.FieldRenderer.updateExpressionError(input), '');
    show({type:'wait', duration:1, execution_time:10});
    assert.equal(body.querySelector('.sc-advanced').open, true);
  });
});

test('trigger form switches actions and keeps compatible item and quest filters', () => {
  withComponentForm(({w,e}) => {
    w.eval(fs.readFileSync(path.join(root, 'editor-core/scenario/scenario-expr.js'), 'utf8'));
    w.document.body.innerHTML = '<details id="sc-trigger-panel" open><div id="sc-trigger-body"></div></details>';
    e.dirty = {markDirty() {}};
    e.scenarioEvents = {general:'General'};
    e.setupTriggers();
    e.renderTriggers();
    const field = name => w.document.querySelector(`[name="triggers.0.${name}"]`);
    const change = (name, value) => {
      const input = field(name);
      input.value = value;
      input.dispatchEvent(new w.Event('change', {bubbles:true}));
    };
    w.document.querySelector('[data-list-action="add"]').click();
    assert.equal(field('filter.item_id'), null);
    change('event', 'PlayerGotItem');
    assert.ok(field('filter.item_id'));
    change('do.variable', 'crystals');
    change('do.value', 'event_value');
    assert.equal(e.scenarioData.triggers[0].do.value, 'event_value');
    change('_action', 'goto');
    assert.equal(field('do.value'), null);
    change('goto', 'b');
    assert.equal(e.scenarioData.triggers[0].goto, 'b');
    assert.equal(e.scenarioData.triggers[0].do, undefined);
    assert.equal(e.triggerFieldError('', new Set(['a', 'b'])), null);
    change('_action', 'do');
    assert.equal(field('do.variable').value, 'crystals');
    assert.equal(field('do.value').value, 'event_value');
    change('_action', 'goto');
    assert.equal(field('goto').value, 'b');
    change('filter.item_id', '412');
    change('event', 'PlayerCraftItem');
    assert.equal(field('filter.item_id').value, '412');
    change('event', 'PlayerQuestChangeState');
    assert.equal(field('filter.item_id'), null);
    change('filter.quest_id', '7');
    assert.equal(e.triggerFieldError('', new Set(['a', 'b'])), null);
    change('event', 'BossDeath');
    assert.equal(e.scenarioData.triggers[0].filter, undefined);
    change('event', 'PlayerQuestChangeState');
    assert.equal(field('filter.quest_id').value, '7');
    change('event', 'PlayerGotItem');
    assert.equal(field('filter.item_id').value, '412');
  });
});

test('JSON import preserves trigger blocks and redirects timeout and trigger links after ID collisions', () => {
  const e = editor();
  e.scenarioEvents = { general: 'Main', on_end: 'End', on_use: 'Use' };
  e.scenarioData.steps = [{id:'a', components:[]}];
  e.scenarioData.triggers = [{event:'BossSpawn', goto:'a'}];
  e.jsonImportModal = {mode:{value:'append'}, input:{value: JSON.stringify({
    steps:[{id:'a', timeout:2, timeout_step_id:'a', components:[]}],
    triggers:[{event:'BossDeath', goto:'a'}],
    on_end:{steps:[{id:'a', timeout:3, timeout_step_id:'a'}], triggers:[{event:'BossDeath', goto:'a'}]},
    on_use:{steps:[{id:'a'}], triggers:[{event:'BossSpawn', goto:'a'}]}
  })}};
  e.uiState = {collapsedSteps:new Set()};
  e.closeJsonImport = () => {};
  e.applyJsonImport();
  assert.equal(e.scenarioData.steps.map(s => s.id).join(','), 'a,a_1,a_2,a_3');
  assert.equal(e.scenarioData.steps[1].timeout_step_id, 'a_1');
  assert.equal(e.scenarioData.steps[2].timeout_step_id, 'a_2');
  assert.equal(e.scenarioData.triggers[0].goto, 'a');
  const content = e.buildScenarioContent();
  assert.equal(content.triggers[1].goto, 'a_1');
  assert.equal(content.on_end.triggers[0].goto, 'a_2');
  assert.equal(content.on_use.triggers[0].goto, 'a_3');
  assert.equal(e.validateComponentsForSave(), true);
});

test('replacing a blueprint removes trigger routes from the previous document', () => {
  const e = editor();
  e.scenarioEvents = {general:'Main', on_end:'End'};
  e.scenarioData.triggers = [{event:'BossSpawn', goto:'old'}];
  e.scenarioData.eventTriggers = {on_end:[{event:'BossSpawn', goto:'old'}]};
  e.jsonImportModal = {mode:{value:'replace'}, input:{value: JSON.stringify({
    on_end:{steps:[{id:'arrival'}], triggers:[{event:'BossSpawn', goto:'arrival'}]}
  })}};
  e.uiState = {collapsedSteps:new Set()};
  e.closeJsonImport = () => {};
  e.applyJsonImport();
  assert.equal(e.scenarioData.triggers, undefined);
  assert.equal(e.scenarioData.eventTriggers.on_end[0].goto, 'arrival');
  assert.equal(e.validateComponentsForSave(), true);
});

test('expression errors and scenario validation display in Russian', () => {
  withComponentForm(({w,e}) => {
    for (const file of ['localization/index.js', 'localization/lang_en.js', 'localization/lang_ru.js', 'editor-core/foundation/i18n.js', 'editor-core/scenario/scenario-expr.js']) {
      w.eval(fs.readFileSync(path.join(root, file), 'utf8'));
    }
    const fields = w.EditorCore.FieldRenderer;
    w.EditorCore.I18n.set('ru');
    assert.equal(fields.expressionError('bogus'), 'Неизвестное имя (позиция 0)');
    assert.equal(fields.expressionError(''), 'Введите выражение.');
    const [field, message] = e.componentFieldError({ type: 'mob_control', tag: 'Boss' }, { id: 'a' });
    assert.equal(field, 'tag');
    assert.equal(message, 'Тег мобов «Boss» не создаётся в этом же запуске (через spawn_mobs или defeat_mobs); теги актёров не считаются.');
    w.EditorCore.I18n.set('en');
    assert.equal(fields.expressionError('bogus'), 'Unknown name at 0');
  });
});

test('timeouts share one limit across the registry, the component check and the step check', () => {
  const limit = schemas.limits.timeoutSeconds;
  assert.equal(limit, 999999);
  for (const [type, schema] of Object.entries(schemas.componentSchemas)) {
    if (schema.fields?.timeout) assert.equal(schema.fields.timeout.ui.max, limit, type);
  }
  const e = editor();
  assert.equal(e.variableError({ type: 'defeat_mobs', timeout: limit }), '');
  assert.match(e.variableError({ type: 'defeat_mobs', timeout: limit + 1 }), /999999/);
  assert.equal(e.variableError({ type: 'defeat_mobs', timeout: '30 + players' }), '');
  e.scenarioData.steps = [{ id: 'a', timeout: -1, components: [] }];
  assert.equal(e.validateComponentsForSave(), false);
  e.scenarioData.steps = [{ id: 'a', timeout: limit + 1, components: [] }];
  assert.equal(e.validateComponentsForSave(), false);
  e.scenarioData.steps = [{ id: 'a', timeout: 30, components: [] }];
  assert.equal(e.validateComponentsForSave(), true);
});

test('new triggers and goto→do switches use one default action', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(schemas.triggerDefault)),
    { event: 'CharacterDeath', do: { variable: '', operation: 'add', value: 1 } });
  const field = schemas.triggerField([]);
  assert.equal(field.itemDefault.do.operation, schemas.triggerDefault.do.operation);
  assert.equal(field.itemDefault.do.value, schemas.triggerDefault.do.value);
  // the stored operation may be omitted: the field default must stay the server default
  assert.equal(field.itemFields['do.operation'].default, 'set');
  assert.equal(source.includes("operation: 'set', value: 0"), false);
});

test('scenario editor markup keeps the visual polish invariants', () => {
  assert.equal(/<div class="bp-sep"><\/div>\s*<div class="bp-sep"><\/div>/.test(html), false, 'no doubled toolbar separator');
  assert.equal(html.includes('component-delay-input'), false, 'no handler for the removed per-card input');
  const style = pageCss;
  for (const category of Object.keys(schemas.componentCategories)) {
    assert.ok(style.includes(`:is(.sc-category, .component-item)[data-category="${category}"]`), category);
    assert.ok(style.includes(`--sc-cat-${category}:`), category);
  }
  const outsideVars = style.replace(/(?::root|html\[data-editor-theme="light"\])\s*\{[^}]*\}/g, '');
  assert.equal(/#8b70e0|#d3a54c/i.test(outsideVars), false, 'trigger and timer colours come from variables');
  withComponentForm(({ e }) => {
    const summary = e.getComponentSummary({ type: 'spawn_mobs', tag: 'boss', mobs: [{}, {}], keep: 'scenario' });
    assert.match(summary, /Mob templates: 2/);
    assert.match(summary, /end of the scenario/);
  });
});

test('choice and ranked endings show only their actual fallback controls', () => {
  withComponentForm(({e,body,show}) => {
    show({type:'choice', options:[{label:'A',step_id:'b'},{label:'B',step_id:'::end'}], timeout:5, fail_step_id:'b'});
    assert.equal(body.querySelector('[name=pass_step_id]'), null);
    assert.match(body.querySelector('.sc-outcomes').textContent, /Time ran out/);
    assert.match(body.querySelector('.sc-outcomes p').textContent, /Each answer/);
    assert.equal(e.collectModalFormData().fail_step_id, 'b');
    const rank = {type:'rank_ending', score_variable:'score', ranks:[{min_score:1,step_id:'::end'}], default_step_id:'b'};
    show(rank);
    assert.equal(body.querySelector('.sc-outcomes'), null);
    assert.equal(body.querySelectorAll('[name=default_step_id]').length, 1);
    const fallback = body.querySelector('select[name=default_step_id]');
    assert.equal(fallback.value, 'b');
    fallback.value = '::end';
    assert.equal(e.collectModalFormData().default_step_id, '::end');
    assert.ok(e.getGraphComponentFields(rank).includes('default_step_id'));
  });
});

test('mob objective forms expose automatic wave size and show the actual goal on the card', () => {
  withComponentForm(({e,body,show}) => {
    const wave = {type:'defeat_mobs',mode:'wave',kill_target:0,mobs:[],tag:'guards'};
    show(wave);
    assert.equal(body.querySelector('[name=kill_target]').min, '0');
    assert.equal(body.querySelector('[name=duration]'), null);
    assert.equal(e.collectModalFormData().kill_target, 0);
    assert.match(e.getComponentSummary(wave), /guards.*spawned mob/);
    assert.match(e.getComponentSummary({...wave,kill_target:12}), /Kills required: 12/);
    const survival = {...wave, mode:'survival',duration:45};
    show(survival);
    assert.equal(body.querySelector('[name=kill_target]'), null);
    assert.match(e.getComponentSummary(survival), /Survive for 45 seconds/);
    assert.match(e.getComponentSummary({type:'mob_condition',tag:'guards',count_alive_below:3}), /Fewer than 3 mobs alive/);
  });
});


test('step ID preflight validates the in-memory model when the editor has no rendered inputs', () => {
  const e = editor();
  e.scenarioData.steps = [{id:'first',components:[]},{id:'second',components:[]}];
  e.editorContainer = { querySelectorAll: () => [] };
  assert.equal(e.validateAllStepIds(), true);
  e.scenarioData.steps[1].id = 'first';
  assert.equal(e.validateAllStepIds(), false, 'duplicate model IDs must fail without DOM inputs');
  e.scenarioData.steps[1].id = 'contains-dash';
  assert.equal(e.validateAllStepIds(), false, 'model IDs must follow the server-safe alphabet');
  e.scenarioData.steps[1].id = ' second ';
  assert.equal(e.validateAllStepIds(), false, 'whitespace must not be silently normalized on save');
  e.scenarioData.steps[1].id = '';
  assert.equal(e.validateAllStepIds(), false, 'missing IDs must fail');
});

test('scenario preflight rejects duplicate and dangling group membership', () => {
  const e = editor();
  e.scenarioEvents = {on_end:'End'};
  e.scenarioData.steps = [{id:'a',components:[]},{id:'b',components:[]}];
  e.scenarioData.editor_data.groups = [
    {id:'g1',name:'First',steps:['a']},
    {id:'g2',name:'Second',steps:['b']}
  ];
  assert.equal(e.validateGroupMembership(), true);
  e.scenarioData.editor_data.groups[1].steps.push('a');
  assert.equal(e.validateGroupMembership(), false, 'a step cannot be assigned to two groups');
  e.scenarioData.editor_data.groups[1].steps = ['missing'];
  assert.equal(e.validateGroupMembership(), false, 'groups cannot retain removed step IDs');
  e.scenarioData.editor_data.groups = [
    {id:'base',name:'Base',steps:['a']},
    {id:'event',name:'Event',event_key:'on_end',steps:['a']}
  ];
  assert.equal(e.validateGroupMembership(), true, 'base and event executions may independently contain the same step ID');
});

test('scenario preflight rejects duplicate group IDs and duplicate step entries', () => {
  const e = editor();
  e.scenarioData.steps = [{id:'a',components:[]}];
  e.scenarioData.editor_data.groups = [
    {id:'same',name:'First',steps:['a']},
    {id:'same',name:'Second',steps:[]}
  ];
  assert.equal(e.validateGroupMembership(), false, 'group IDs key graph frames and must be unique');
  e.scenarioData.editor_data.groups = [{id:'g',name:'One',steps:['a','a']}];
  assert.equal(e.validateGroupMembership(), false, 'duplicate membership within one group is invalid');
  e.scenarioData.editor_data.groups = [
    {id:'base1',name:'Base one',steps:['a']},
    {id:'base2',name:'Base two',steps:['a']}
  ];
  assert.equal(e.validateGroupMembership(), false, 'a step cannot be in two groups within the base execution');
  e.scenarioData.editor_data.groups = [
    {id:'event1',name:'Event one',event_key:'on_end',steps:['a']},
    {id:'event2',name:'Event two',event_key:'on_end',steps:['a']}
  ];
  assert.equal(e.validateGroupMembership(), false, 'a step cannot be in two groups within one event execution');
  e.scenarioData.editor_data.groups = [{id:' g ',name:'One',steps:['a']}];
  assert.equal(e.validateGroupMembership(), false, 'group IDs must not be normalized implicitly');
});

test('component and event links remain valid with disjoint group membership', () => {
  const e = editor();
  e.scenarioEvents = {general:'General', on_end:'End'};
  e.scenarioData.steps = [
    {id:'main',components:[{type:'message',next_step_id:'main_next'}]},
    {id:'main_next',components:[]},
    {id:'end',components:[{type:'message',next_step_id:'end_next'}]},
    {id:'end_next',components:[]}
  ];
  e.scenarioData.editor_data.groups = [
    {id:'base',name:'Base',steps:['main','main_next']},
    {id:'event',name:'End event',event_key:'on_end',steps:['end','end_next']}
  ];
  assert.equal(e.validateGroupMembership(), true);
  assert.equal(e.getStepEventKey('main'), '');
  assert.equal(e.getStepEventKey('end'), 'on_end');
  assert.equal(e.validateComponentsForSave(), true);
});

test('a step the server would refuse cannot be saved', () => {
  const e = editor();
  const save = steps => { e.scenarioData.steps = steps; return e.validateComponentsForSave(); };
  const wait = next => ({type:'wait', duration:1, ...(next && {next_step_id:next})});
  assert.equal(save([{id:'a',call_step_id:'b',components:[]}, {id:'b',components:[]}]), true);
  assert.equal(save([{id:'a',call_step_id:'a',components:[]}]), false, 'a phase cannot call itself');
  assert.equal(save([{id:'a',call_step_id:'b',components:[]}, {id:'b',call_step_id:'a',components:[]}]), false, 'nor through another phase');
  assert.equal(save([{id:'a',completion_logic:'all_of',components:[wait('b'), wait('b')]}, {id:'b',components:[]}]), false);
  assert.equal(save([{id:'a',completion_logic:'sequential',components:[wait('b'), wait('b')]}, {id:'b',components:[]}]), true);
});

test('the called step ID is shown as text, not as markup', () => {
  const editorSource = scenarioEditorSource();
  const start = editorSource.indexOf('        updateStepCallDisplay(stepCard, step) {');
  const method = editorSource.slice(start, editorSource.indexOf('\n        }\n', start));
  assert.ok(start > 0);
  for (const [, value] of method.matchAll(/\$\{([^}]*call_step_id[^}]*)\}/g)) assert.match(value, /escapeHtml|escapeHTML/);
});
