'use strict';
// Mob tags: one picker for every tag field, and the errors that used to slip
// through silently (keep without a tag, formulas or filters on a group that
// this run never spawns).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const { coreSource } = require('./helpers/core-file.cjs');
const html = read('scenario-editor.html');
const source = html.slice(html.indexOf('        class ScenarioEditor {'), html.indexOf('        const ScenarioApp ='));

function editor(t) {
  const dom = new JSDOM('<main></main>', { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const w = dom.window;
  for (const file of ['registry', 'utils', 'defaults', 'field-renderer', 'scenario-links', 'scenario-expr']) {
    w.eval(coreSource(file + '.js'));
  }
  const Editor = w.eval(source + '\nScenarioEditor');
  const e = Object.create(Editor.prototype);
  e.scenarioData = {
    steps: [
      { id: 'fight', components: [{ component_id: 'a', type: 'spawn_mobs', tag: 'boss', keep: 'scenario', mobs: [{ bot_id: 1, count: 1 }] }] },
      { id: 'wait', components: [] },
    ],
    triggers: [],
    editor_data: { groups: [] },
  };
  e.allComponentTypes = w.EditorCore.schemas.componentSchemas;
  e.getStepEventKey = () => '';
  e.translateText = text => text;
  return { w, e };
}

test('tag fields carry their role and drop the native datalist', (t) => {
  const { w } = editor(t);
  const schemas = w.EditorCore.schemas.componentSchemas;
  assert.equal(schemas.spawn_mobs.fields.tag.ui.tagRole, 'spawn');
  assert.equal(schemas.defeat_mobs.fields.tag.ui.tagRole, 'spawn');
  assert.equal(schemas.mob_condition.fields.tag.ui.tagRole, 'read');
  assert.equal(schemas.mob_control.fields.tag.ui.tagRole, 'read');
  const html = w.EditorCore.FieldRenderer.renderField({ path: 'tag', field: schemas.mob_condition.fields.tag, data: { tag: 'boss' }, options: {} });
  assert.match(html, /data-scenario-tag="read"/);
  assert.doesNotMatch(html, /list="sc-mob-tags"/);
});

test('collectScenarioTags lists the groups with where they spawn and how long they live', (t) => {
  const { e } = editor(t);
  const tags = e.collectScenarioTags();
  assert.deepEqual([...tags.keys()], ['boss']);
  assert.equal(tags.get('boss').keep, 'scenario');
  assert.equal(tags.get('boss').where, '#1 fight');
});

test('keep «scenario» without a tag and formulas on unknown groups are errors', (t) => {
  const { e } = editor(t);
  const step = { id: 'wait' };
  const issue = component => JSON.parse(JSON.stringify(e.componentFieldError(component, step)));
  assert.deepEqual(issue({ type: 'defeat_mobs', keep: 'scenario', mobs: [{ bot_id: 1, count: 1 }] }),
    ['tag', 'Keeping mobs until the end of the scenario needs a mob tag.']);
  assert.equal(issue({ type: 'check', expr: 'hp(@boss) < 50' }), null);
  assert.deepEqual(issue({ type: 'check', expr: '@ghost == 0' }), ['expr', 'No mob group declares “ghost” in this run.']);
});

test('triggers: a filter or a formula on a group the run never spawns is an error', (t) => {
  const { e } = editor(t);
  e.scenarioData.triggers = [{ event: 'CharacterDeath', filter: { tag: 'ghost' }, do: { variable: 'kills', value: 1 } }];
  const ids = new Set(['fight', 'wait']);
  assert.equal(e.triggerFieldError('', ids)?.[0], 'triggers.0.filter.tag');
  e.scenarioData.triggers = [{ event: 'CharacterDeath', filter: { tag: 'boss' }, when: '@ghost == 0', do: { variable: 'kills', value: 1 } }];
  assert.equal(e.triggerFieldError('', ids)?.[0], 'triggers.0.when');
  e.scenarioData.triggers = [{ event: 'CharacterDeath', filter: { tag: 'boss' }, when: '@boss == 0', do: { variable: 'kills', value: 1 } }];
  assert.equal(e.triggerFieldError('', ids), null);
});

test('reroute knots survive save and reload although component ids are regenerated', (t) => {
  const { e } = editor(t);
  e.scenarioEvents = { general: {} };
  e.scenarioData.steps[0].components.push({ component_id: 'b', type: 'message', next_step_id: 'wait' });
  e.scenarioData.editor_data.blueprint = {
    positions: {},
    reroutes: {
      'fight:b:next_step_id': [{ x: 10.4, y: 20 }],
      'fight::timeout_step_id': [{ x: 1, y: 2 }],
      'fight:gone:next_step_id': [{ x: 5, y: 5 }],
      '@#0': [{ x: 3, y: 4 }],
    },
  };
  const block = JSON.parse(JSON.stringify(e.buildBlueprintBlock()));
  assert.deepEqual(block.reroutes, {
    'fight:1:next_step_id': [{ x: 10, y: 20 }],
    'fight::timeout_step_id': [{ x: 1, y: 2 }],
    '@#0': [{ x: 3, y: 4 }],
  });

  // reload: the same steps get new runtime ids
  e.scenarioData.steps[0].components.forEach((c, i) => { c.component_id = `new${i}`; });
  e.applyBlueprintBlock({ blueprint: block }, {});
  assert.deepEqual(JSON.parse(JSON.stringify(e.scenarioData.editor_data.blueprint.reroutes)), {
    'fight:new1:next_step_id': [{ x: 10, y: 20 }],
    'fight::timeout_step_id': [{ x: 1, y: 2 }],
    '@#0': [{ x: 3, y: 4 }],
  });
});

test('all mob conditions validate and conflicting conditions are rejected', (t) => {
  const { e } = editor(t);
  const step = e.scenarioData.steps[1];
  for (const key of ['all_dead', 'any_alive', 'not_spawned', 'spawned', 'hp_below_percent', 'hp_above_percent']) {
    for (const value of key.startsWith('hp_') ? [0, 50, 100] : [true]) {
      assert.equal(e.componentFieldError({ type: 'mob_condition', tag: 'boss', [key]: value }, step), null, key);
    }
  }
  for (const value of [-1, 101, 1.5]) {
    assert.ok(e.componentFieldError({ type: 'mob_condition', tag: 'boss', hp_above_percent: value }, step));
  }
  assert.ok(e.componentFieldError({ type: 'mob_condition', tag: 'boss', all_dead: true, any_alive: true }, step));
});

test('choice renders optional conditions and checks expressions, tags and fallback', t => {
  const { w, e } = editor(t);
  const field = e.allComponentTypes.choice.fields.options;
  const data = { type: 'choice', options: [{ when: 'hp(@boss) < 50' }, {}] };
  const form = w.document.querySelector('main');
  form.innerHTML = w.EditorCore.FieldRenderer.renderField({ path: 'options', field, data, options: {} });
  const inputs = form.querySelectorAll('[data-scenario-expr="text"]');
  assert.equal(inputs.length, 2);
  assert.equal(inputs[0].value, data.options[0].when);
  assert.equal(inputs[1].value, '');
  const issue = () => e.componentFieldError(data, { id: 'wait' });
  assert.equal(issue(), null);
  for (const when of ['@ghost > 0', 'players +', 'event_value', 1]) {
    data.options[0].when = when;
    assert.equal(issue()?.[0], 'options.0.when', String(when));
  }
  data.options[0].when = 'players >= 2';
  data.options[1].when = 'players == 1';
  assert.equal(issue()?.[0], 'options');
  data.options[1].when = '';
  assert.equal(issue(), null);
});

test('random bounds and branch chance round-trip as numbers or expressions and validate tags', t => {
  const { w, e } = editor(t);
  const renderer = w.EditorCore.FieldRenderer;
  const form = w.document.querySelector('main');
  const roll = { type: 'random_variable', variable: 'roll', minimum: 1, maximum: 'players * 6' };
  const branch = { type: 'branch_random', chance_percent: 50 };
  for (const [data, path] of [[roll, 'minimum'], [roll, 'maximum'], [branch, 'chance_percent']]) {
    const field = e.allComponentTypes[data.type].fields[path];
    form.innerHTML = renderer.renderField({ path, field, data, options: {} });
    const input = form.querySelector('input[data-scenario-expr]');
    assert.equal(renderer.getInputValue(input), data[path]);
    for (const value of ['hp(@boss) / 2', 'players +', '@ghost', 'event_value', '25']) {
      input.value = value;
      const component = { ...data, [path]: renderer.getInputValue(input) };
      assert.equal(component[path], value === '25' ? 25 : value);
      const error = e.componentFieldError(component, { id: 'wait' });
      if (value === '25' || value.startsWith('hp')) assert.equal(error, null);
      else assert.equal(error?.[0], path);
    }
  }
  assert.equal(e.variableError(roll), '');
  assert.ok(e.variableError({ ...roll, maximum: 0 }));
});

test('alive count accepts positive signed 32-bit integers and reports its own range', t => {
  const { e } = editor(t);
  const check = value => e.componentFieldError({ type:'mob_condition', tag:'boss', count_alive_below:value }, {id:'wait'});
  for (const n of [1, 2147483647]) assert.equal(check(n), null);
  for (const n of [0, 1.5, 2147483648]) {
    const error = check(n);
    assert.equal(error[0], 'count_alive_below');
    assert.match(error[1], /2147483647/);
  }
});
