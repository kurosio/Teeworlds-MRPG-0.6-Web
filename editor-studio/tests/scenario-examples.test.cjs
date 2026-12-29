'use strict';
// The example scenarios in scenarios/example_*.json are read by authors as reference material:
// every file has to stay valid for the editor and the server rules — links inside their own run,
// known components, correct formulas and trigger filters, editor groups that cover the steps.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const { coreSource } = require('./helpers/core-file.cjs');
const dir = path.join(root, 'scenarios');
const files = fs.readdirSync(dir).filter(name => /^example_\d+_[a-z0-9_]+\.json$/.test(name)).sort();

const dom = new JSDOM('<main></main>', { runScripts: 'outside-only' });
for (const file of ['registry', 'utils', 'defaults']) dom.window.eval(coreSource(file + '.js'));
const schemas = dom.window.EditorCore.schemas;
const exprContext = { window: {} };
vm.runInNewContext(read('editor-core/scenario/scenario-expr.js'), exprContext);
const { ScenarioExpr } = exprContext.window.EditorCore;

const EVENTS = ['on_recieve_objectives', 'on_complete_objectives', 'on_end', 'on_equip', 'on_got', 'on_lost', 'on_use', 'on_unequip'];
const LINKS = ['next_step_id', 'pass_step_id', 'fail_step_id', 'true_step_id', 'false_step_id', 'less_step_id', 'equal_step_id', 'greater_step_id'];
const VAR = /^[A-Za-z_][A-Za-z0-9_]{0,47}$/;

/** The base run and every event block: each one is a separate run on the server. */
function runs(data) {
  const list = [['', data]];
  for (const key of EVENTS) if (data[key] && typeof data[key] === 'object') list.push([key, data[key]]);
  return list.filter(([, run]) => Array.isArray(run.steps) && run.steps.length);
}

/** `${name}` is a variable; any other `${…}` in a text is a formula. */
function textFormulas(text) {
  return [...String(text).matchAll(/\$\{([^{}]*)\}/g)].map(m => m[1]).filter(inner => !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(inner));
}

test('there are enough examples and each one names its topic', () => {
  assert.ok(files.length >= 15, files.join(', '));
  const doc = read('SCENARIO_LOGIC.md');
  for (const name of files) assert.ok(doc.includes(`(scenarios/${name})`), `SCENARIO_LOGIC.md lists ${name}`);
});

for (const name of files) {
  test(`example ${name} is a valid scenario`, () => {
    const data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    assert.ok(['universal', 'world', 'dungeon', 'default'].includes(data.scenario_mode), 'scenario_mode');
    for (const field of ['title', 'focus', 'try']) assert.ok(data.example?.[field]?.trim(), `example.${field}`);
    const allIds = new Set();
    for (const [scope, run] of runs(data)) {
      const where = scope || 'base';
      const ids = new Set();
      const tags = new Set();
      for (const step of run.steps) {
        assert.equal(typeof step.id, 'string');
        assert.ok(step.id && step.id !== '::end', `${where}: step id`);
        assert.ok(!allIds.has(step.id), `${where}: «${step.id}» is unique in the file`);
        ids.add(step.id);
        allIds.add(step.id);
        for (const c of step.components) if ((c.type === 'spawn_mobs' || c.type === 'defeat_mobs') && c.tag) tags.add(c.tag);
      }
      const target = (value, label) => assert.ok(value === '::end' || ids.has(value), `${where}: ${label} → «${value}» exists in this run`);
      const formula = (value, label, options = {}) => {
        if (typeof value !== 'string') return;
        const parsed = ScenarioExpr.parse(value, options);
        assert.ok(parsed.ok, `${where}: ${label} «${value}»: ${parsed.error}`);
        for (const tag of parsed.tags) assert.ok(tags.has(tag), `${where}: ${label} reads @${tag}, which this run never spawns`);
      };
      const texts = (value, label) => {
        if (typeof value === 'string') for (const inner of textFormulas(value)) formula(inner, `${label} text`);
        else if (Array.isArray(value)) value.forEach((item, i) => texts(item, `${label}[${i}]`));
        else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) texts(item, `${label}.${key}`);
      };

      for (const step of run.steps) {
        if (step.timeout_step_id) target(step.timeout_step_id, `${step.id}.timeout_step_id`);
        if (step.delay !== undefined) assert.ok(Number.isInteger(step.delay), `${step.id}.delay`);
        formula(step.timeout, `${step.id}.timeout`);
        texts(step.msg_info, `${step.id}.msg_info`);
        step.components.forEach((c, index) => {
          const label = `${step.id}[${index}] ${c.type}`;
          const schema = schemas.componentSchemas[c.type];
          assert.ok(schema, `${label}: known component`);
          for (const key of LINKS) if (c[key]) target(c[key], `${label}.${key}`);
          for (const key of ['variable', 'source_variable', 'route_variable', 'route_source', 'execution_time_variable'])
            if (c[key]) assert.match(c[key], VAR, `${label}.${key}`);
          for (const [key, field] of Object.entries(schema.fields || {})) {
            if (field.expr) formula(c[key], `${label}.${key}`, c.type === 'mob_attack' && key === 'damage' ? { allowMobAttackDamage: true } : {});
            if (field.type === 'list' && field.itemFields && Array.isArray(c[key])) {
              for (const item of c[key]) for (const [sub, subField] of Object.entries(field.itemFields))
                if (subField.expr) formula(item[sub], `${label}.${key}.${sub}`);
            }
          }
          if (c.type === 'check') formula(c.expr, `${label}.expr`);
          texts(c, label);
          // a timed objective or gate with a failure path needs a timeout, else it fails on the first tick
          if (c.fail_step_id && (schema.timedObjective || ['dynamic_condition', 'condition_movement', 'item_condition'].includes(c.type)))
            assert.ok(c.timeout || c.check_once, `${label}: the failure path has a timeout`);
          for (const mob of c.mobs || []) assert.ok(Number.isInteger(mob.bot_id) && mob.bot_id > 0, `${label}: bot_id`);
        });
      }

      for (const [index, trigger] of (run.triggers || []).entries()) {
        const label = `${where} trigger #${index}`;
        assert.ok(schemas.triggerEvents.includes(trigger.event), `${label}: event`);
        assert.ok((trigger.goto === undefined) !== (trigger.do === undefined), `${label}: goto or do`);
        if (trigger.goto !== undefined) target(trigger.goto, `${label}.goto`);
        else assert.match(trigger.do.variable, VAR, `${label}.do.variable`);
        if (trigger.filter?.tag) assert.ok(tags.has(trigger.filter.tag), `${label}: filter.tag @${trigger.filter.tag} is spawned in this run`);
        if (trigger.filter?.item_id !== undefined) assert.equal(trigger.event, 'PlayerGotItem', `${label}: item filter`);
        formula(trigger.when, `${label}.when`, { allowEventValue: true });
        formula(trigger.do?.value, `${label}.do.value`, { allowEventValue: true });
      }

      // editor groups (optional in a hand-written file) list each step of their run once
      const grouped = (run.editor_data?.groups || []).flatMap(group => group.steps);
      if (grouped.length) {
        assert.deepEqual([...grouped].sort(), [...ids].sort(), `${where}: the editor groups cover the steps`);
        assert.deepEqual(run.steps.map(step => step.id), grouped, `${where}: the steps are stored in group order`);
      }
    }
    for (const variable of data.editor_data?.variables || []) assert.match(variable.name, VAR);
    const comments = data.blueprint?.comments || [];
    assert.equal(new Set(comments.map(c => c.id)).size, comments.length, 'comment ids');
    for (const c of comments) assert.ok([c.x, c.y, c.w, c.h].every(Number.isFinite) && c.text, 'comment geometry');
  });
}

// every registered component type has to be demonstrated by at least one example,
// so AI authors and humans see a working, editor-validated usage of each mechanism
test('the examples cover every registered component type', () => {
  const used = new Set();
  const collect = run => {
    for (const step of run?.steps || []) for (const c of step.components || []) if (c && c.type) used.add(c.type);
  };
  for (const file of files) {
    const data = JSON.parse(read(`scenarios/${file}`));
    collect(data);
    for (const event of EVENTS) collect(data[event]);
  }
  const known = Object.keys(schemas.componentSchemas);
  const missing = known.filter(type => !used.has(type));
  assert.deepEqual(missing, [], `component types without an example: ${missing.join(', ')}`);
  for (const modern of ['camera', 'sound', 'cinematic']) assert.ok(used.has(modern), `${modern} is demonstrated`);
});

test.after(() => dom.window.close());
