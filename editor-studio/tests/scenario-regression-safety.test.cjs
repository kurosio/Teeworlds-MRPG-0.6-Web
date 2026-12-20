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

test('unknown and incompatible types cannot be added or saved, even when called directly', () => {
  const e = editor();
  const step = {id: 'a', components: []};
  e.scenarioData.steps.push(step);
  e.findStep = () => step;
  e.addComponentMenu = {targetStepId: 'a', element: {classList: {add() {}}}};
  e._addComponentOfType('dungeon_complete');
  e._addComponentOfType('missing');
  assert.equal(step.components.length, 0);
  e._addComponentOfType('message');
  assert.equal(step.components.length, 1);
  step.components.push({type:'dungeon_complete'}, {type:'unknown'});
  assert.equal(e.countComponentsOutsideMode(), 2);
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
