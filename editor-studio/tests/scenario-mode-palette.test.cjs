'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const context = { window: {} };
vm.runInNewContext(read('editor-core/registry.js'), context);
const { componentSchemas, scenarioModeSchemas, componentAliases } = context.window.EditorCore.schemas;
const html = read('scenario-editor.html');
const source = html.slice(html.indexOf('        class ScenarioEditor {'), html.indexOf('        const ScenarioApp ='));
const ScenarioEditor = vm.runInNewContext(`${source}\nScenarioEditor`, { EditorCore: { utils: { cloneData: value => JSON.parse(JSON.stringify(value)), escapeHtml: value => String(value) } } });
function editor() {
  const instance = Object.create(ScenarioEditor.prototype);
  instance.allComponentTypes = componentSchemas;
  instance.scenarioModes = scenarioModeSchemas;
  instance.currentMode = 'default';
  instance.scenarioData = { steps: [] };
  return instance;
}

test('palette offers common actions once and scopes group and dungeon components', () => {
  const e = editor();
  for (const mode of Object.keys(scenarioModeSchemas)) {
    const items = e.getComponentTypesByMode(mode);
    for (const type of ['scenario_complete', 'door_control', 'item_condition', 'pick_item_task', 'shootmarkers', 'dynamic_condition']) {
      assert.ok(items[type], `${mode}: missing shared ${type}`);
    }
    // a dungeon type is offered by the dungeon only, and it is the same door/lives/finish elsewhere
    assert.equal(Boolean(items.dungeon_activate_point), mode === 'dungeon');
    for (const type of ['dungeon_door_control', 'world_group_lives', 'quest_condition']) {
      assert.equal(items[type], undefined, `${mode}: the old name is an alias ${type}`);
      assert.equal(componentSchemas[type], undefined, `${type} is not a component of its own`);
      assert.ok(componentAliases[type], `${type} still loads through its alias`);
    }
    assert.equal(Boolean(items.dungeon_complete), mode === 'dungeon');
    for (const type of ['group_set_lives', 'group_set_flags', 'group_set_spawn']) {
      assert.equal(Boolean(items[type]), mode === 'dungeon' || mode === 'world', `${mode}: ${type}`);
    }
  }
});

test('changing mode only changes the palette and preserves existing components', () => {
  const e = editor();
  e.scenarioData.steps = [{ id: 'one', components: [{ type: 'dungeon_complete', successful: false }, { type: 'group_set_lives', action: 'add', value: 4 }] }];
  const before = JSON.stringify(e.scenarioData.steps);
  e.applyMode('universal');
  assert.equal(JSON.stringify(e.scenarioData.steps), before);
  assert.equal(e.componentTypes.dungeon_complete, undefined);
  assert.ok(e.allComponentTypes.dungeon_complete);
  assert.ok(e.allComponentTypes.group_set_lives);
  e.applyMode('dungeon');
  assert.ok(e.componentTypes.dungeon_complete);
  assert.equal(JSON.stringify(e.scenarioData.steps), before);
});

test('generic historical names do not imply a targeted mode', () => {
  const e = editor();
  for (const type of ['scenario_complete', 'pick_item_task']) {
    assert.equal(e.detectModeFromScenarioData({ steps: [{ components: [{ type }] }] }), 'default');
  }
  assert.equal(e.detectModeFromScenarioData({ steps: [{ components: [{ type: 'dungeon_complete' }] }] }), 'dungeon');
  assert.equal(e.detectModeFromScenarioData({ scenario_mode: 'world', steps: [{ components: [{ type: 'dungeon_complete' }] }] }), 'world');
  e.currentMode = 'dungeon';
  assert.equal(e.detectModeFromScenarioData({ steps: [{ components: [{ type: 'dungeon_activate_point' }] }] }), 'dungeon');
  assert.equal(e.detectModeFromScenarioData({ steps: [{ components: [{ type: 'scenario_complete' }] }] }), 'default');
});

test('editing components hidden from palette still uses their complete schema', () => {
  const e = editor();
  e.applyMode('universal');
  e.modal = { context: { data: { type: 'defeat_mobs', mobs: [{ bot_id: 10 }] } }, formContainer: { querySelector: () => ({ querySelectorAll: () => [] }) } };
  // A group component hidden by the mode can still have list fields in future versions;
  // the collector must consult the full schema, not the current palette.
  e.allComponentTypes = { ...componentSchemas, legacy_list: { fields: { entries: { type: 'list' } } } };
  e.modal.context.data = { type: 'legacy_list', entries: [1, 2] };
  assert.equal(e.collectModalFormData().entries.length, 0);
  assert.match(html, /this\.allComponentTypes\[originalComponent\.type\]\?\.preset\?\.forced/);
  assert.match(html, /const componentInfo = this\.allComponentTypes\[component\.type\]/);
});


test('standalone selector tracks mode, marks changes and embedded mode is locked', () => {
  const e = editor();
  let dirty = 0;
  e.dirty = { markDirty: () => { dirty++; } };
  e.scenarioModeSelect = { value: 'default' };
  e.applyMode('dungeon', { markDirty: true });
  assert.equal(e.scenarioModeSelect.value, 'dungeon');
  assert.equal(e.scenarioData.scenario_mode, 'dungeon');
  assert.equal(dirty, 1);
  assert.match(html, /scenarioModeSelect\?\.addEventListener\('change'/);
  assert.match(html, /scenarioModeSelect\) this\.scenarioModeSelect\.disabled = true/);
});


let JSDOM;
try { ({ JSDOM } = require('jsdom')); } catch {}
test('rendered add menu reflects the selected mode, including search', { skip: !JSDOM && 'jsdom not installed' }, () => {
  const document = new JSDOM('<div id="menu"></div>').window.document;
  const e = editor();
  e.addComponentMenu = { element: document.getElementById('menu') };
  e.applyMode('universal');
  e._renderAddComponentList('');
  assert.equal(e.addComponentMenu.element.querySelector('[data-type="dungeon_complete"]'), null);
  assert.equal(e.addComponentMenu.element.querySelector('[data-type="group_set_lives"]'), null);
  assert.ok(e.addComponentMenu.element.querySelector('[data-type="scenario_complete"]'));
  e._renderAddComponentList('dungeon');
  assert.equal(e.addComponentMenu.element.querySelector('[data-type="dungeon_complete"]'), null);
  e.applyMode('dungeon');
  e._renderAddComponentList('');
  assert.ok(e.addComponentMenu.element.querySelector('[data-type="dungeon_complete"]'));
  assert.ok(e.addComponentMenu.element.querySelector('[data-type="group_set_lives"]'));
  assert.equal(e.addComponentMenu.element.querySelector('[data-type="dungeon_activate_point"]') === null, false);
});
