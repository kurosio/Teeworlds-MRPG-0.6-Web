'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'scenario-editor.html'), 'utf8');
const registry = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(root, 'editor-core/registry.js'), 'utf8'), registry);
const schemas = registry.window.EditorCore.schemas;
const source = html.slice(html.indexOf('        class ScenarioEditor {'), html.indexOf('        const ScenarioApp ='));
const ScenarioEditor = vm.runInNewContext(`${source}\nScenarioEditor`, { EditorCore: { schemas, utils: { cloneData: x => JSON.parse(JSON.stringify(x)) } } });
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
  const sourceWithWindow = vm.runInNewContext(`${source}\nScenarioEditor`, {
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
    for (const file of ['registry', 'utils', 'defaults', 'field-renderer']) {
      w.eval(fs.readFileSync(path.join(root, 'editor-core', file + '.js'), 'utf8'));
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
    for (const file of ['registry', 'utils', 'defaults', 'field-renderer']) {
      w.eval(fs.readFileSync(path.join(root, 'editor-core', file + '.js'), 'utf8'));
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
  e.isKnownScenarioEvent = key => key === 'on_start';
  e.scenarioData.editor_data.groups.push({event_key:'on_start', steps:['b']});
  assert.equal(e.validateComponentsForSave(), false);
  e.scenarioData.editor_data.groups[0].steps.push('a');
  assert.equal(e.validateComponentsForSave(), true);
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
    for (const file of ['registry', 'utils', 'defaults', 'field-renderer']) {
      w.eval(fs.readFileSync(path.join(root, 'editor-core', file + '.js'), 'utf8'));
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
    w.eval(fs.readFileSync(path.join(root, 'editor-core/scenario-expr.js'), 'utf8'));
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

test('trigger form switches actions and limits item filters to item events', () => {
  withComponentForm(({w,e}) => {
    w.eval(fs.readFileSync(path.join(root, 'editor-core/scenario-expr.js'), 'utf8'));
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
    change('event', 'BossDeath');
    assert.equal(e.scenarioData.triggers[0].filter, undefined);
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
