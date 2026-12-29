'use strict';
const { coreFilePath, scenarioEditorClassSource } = require('./helpers/core-file.cjs');
// SCENARIO_SQL_DUMP=/path/to/mrpg_shared.sql node --test tests/scenario-dump.test.cjs
// Read-only audit of a MySQL dump. No database or user data is written by this test.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const dump = process.env.SCENARIO_SQL_DUMP;

function rowsFromDump(sql, table) {
  const match = new RegExp('INSERT INTO `' + table + '`\\s*\\(([^)]*)\\)\\s*VALUES\\s*', 'g').exec(sql);
  assert.ok(match, `missing ${table} INSERT`);
  const columns = [...match[1].matchAll(/`([^`]*)`/g)].map(m => m[1]);
  let i = match.index + match[0].length;
  const rows = [];
  const space = () => { while (/\s/.test(sql[i] || '')) i++; };
  while (true) {
    space();
    if (sql[i] === ';') break;
    assert.equal(sql[i++], '(');
    const row = [];
    while (true) {
      space();
      let value = '';
      if (sql[i] === "'") {
        i++;
        while (i < sql.length) {
          const c = sql[i++];
          if (c === "'") {
            if (sql[i] === "'") { value += "'"; i++; continue; }
            break;
          }
          if (c === '\\') {
            const escaped = sql[i++];
            value += ({n:'\n', r:'\r', t:'\t', 0:'\0', b:'\b', Z:'\x1a'})[escaped] ?? escaped;
          } else value += c;
        }
      } else {
        const start = i;
        while (i < sql.length && sql[i] !== ',' && sql[i] !== ')') i++;
        value = sql.slice(start, i).trim();
        if (value === 'NULL') value = null;
      }
      row.push(value); space();
      if (sql[i] === ',') { i++; continue; }
      assert.equal(sql[i++], ')');
      break;
    }
    assert.equal(row.length, columns.length);
    rows.push(Object.fromEntries(columns.map((key, index) => [key, row[index]])));
    space();
    if (sql[i] === ',') { i++; continue; }
    assert.equal(sql[i], ';');
    break;
  }
  return rows;
}

const canonicalJson = value => JSON.stringify(value, (key, v) =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v);

function makeEditor(t) {
  const {JSDOM} = require('jsdom');
  const dom = new JSDOM('', {runScripts:'outside-only'});
  t.after(() => dom.window.close());
  const w = dom.window;
  for (const f of ['registry', 'utils', 'defaults', 'field-renderer', 'scenario-events', 'scenario-cutscenes']) {
    w.eval(fs.readFileSync(coreFilePath(f + '.js'), 'utf8'));
  }
  const Editor = w.eval(scenarioEditorClassSource() + '\nScenarioEditor');
  const schemas = w.EditorCore.schemas;
  return mode => {
    const editor = Object.create(Editor.prototype);
    Object.assign(editor, {
      scenarioEvents: Object.fromEntries(Object.keys(w.EditorCore.ScenarioEvents.COLORS).map(k => [k,k])),
      scenarioModes: schemas.scenarioModeSchemas, allComponentTypes: schemas.componentSchemas,
      currentMode: mode, componentTypes: schemas.componentSchemas, embed: {enabled:true, mode},
      uiState: {collapsedSteps:new Set()}, renderAll(){}, resetHistory(){},
      dirty:{markDirty(){}, setClean(){}}, showToast(){}
    });
    return {editor, realm: w};
  };
}

test('SQL dump scenarios round-trip through the editor without changing component data', {skip: !dump && 'Set SCENARIO_SQL_DUMP to a server SQL dump'}, t => {
  const openEditor = makeEditor(t);
  const sql = fs.readFileSync(dump, 'utf8');
  let count = 0, blocks = 0, steps = 0, components = 0, placeholders = 0;
  for (const [table, field, mode] of [['tw_bots_quest', 'ScenarioData', 'universal'], ['tw_dungeons', 'Scenario', 'dungeon'], ['tw_items_list', 'ScenarioData', null]]) {
    for (const row of rowsFromDump(sql, table)) {
      if (!row[field]) continue;
      let original;
      try { original = JSON.parse(row[field]); }
      catch (err) {
        // Some legacy item rows contain the item's own name instead of JSON.
        if (table === 'tw_items_list' && row[field] === row.Name) { placeholders++; continue; }
        assert.fail(`${table}/${row.ID}: invalid JSON: ${err.message}`);
      }
      const scenarioMode = mode || row.ScenarioMode;
      const {editor, realm: w} = openEditor(scenarioMode);
      editor.loadScenarioData(w.JSON.parse(JSON.stringify(original)), row.ID);
      assert.equal(editor.countComponentsOutsideMode(), 0, `${table}/${row.ID}: incompatible type`);
      assert.equal(editor.validateComponentsForSave(), true, `${table}/${row.ID}: preflight failed`);
      const saved = JSON.parse(JSON.stringify(editor.buildScenarioContent()));
      const eventBlocks = doc => Object.entries({base:doc, ...doc}).filter(([,v]) => Array.isArray(v?.steps) && v.steps.length);
      const before = eventBlocks(original), after = eventBlocks(saved);
      assert.deepEqual(after.map(([key]) => key), before.map(([key]) => key), `${table}/${row.ID}: event blocks`);
      for (let i = 0; i < before.length; i++) {
        const a = before[i][1].steps, b = after[i][1].steps;
        assert.deepEqual(b.map(s => s.id), a.map(s => s.id), `${table}/${row.ID}: step order`);
        for (let j = 0; j < a.length; j++) {
          const first = a[j].components || [], second = b[j].components || [];
          assert.equal(second.length, first.length, `${table}/${row.ID}/${a[j].id}: component count`);
          const normalize = component => {
            const c = w.JSON.parse(JSON.stringify(component));
            editor.applyComponentDefaults(c);
            delete c.component_id; delete c.delay;
            if (!c.timeout || Number(c.timeout) <= 0) delete c.timeout;
            if (!c.execution_time) delete c.execution_time;
            for (const f of editor.getComponentLinkFields(c)) if (!c[f]) delete c[f];
            return canonicalJson(c);
          };
          first.forEach((component, k) => assert.equal(normalize(second[k]), normalize(component), `${table}/${row.ID}/${a[j].id}: component ${k}`));
          components += first.length;
        }
        blocks++; steps += a.length;
      }
      count++;
    }
  }
  assert.ok(count > 0, 'no JSON scenarios found in dump');
  t.diagnostic(`${count} scenarios, ${blocks} event blocks, ${steps} steps, ${components} components; ${placeholders} item-name placeholder(s)`);
});

test('shipped scenario examples open, validate and retain their routes on save', t => {
  const openEditor = makeEditor(t);
  const files = fs.readdirSync(path.join(root, 'scenarios')).filter(name => /^example_.*\.json$/.test(name));
  assert.ok(files.length >= 4);
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, 'scenarios', file), 'utf8');
    const original = JSON.parse(source);
    const {editor, realm} = openEditor(original.scenario_mode);
    editor.loadScenarioData(realm.JSON.parse(source), 1);
    const validationMessages = [];
    const showToast = editor.showToast.bind(editor);
    editor.showToast = (message, ...args) => { validationMessages.push(String(message)); showToast(message, ...args); };
    assert.equal(editor.validateComponentsForSave(), true, `${file}: ${validationMessages.join(' | ')}`);
    const saved = JSON.parse(JSON.stringify(editor.buildScenarioContent()));
    assert.deepEqual(saved.example, original.example, `${file}: example notes`);
    for (const [scope, expected] of [['', original], ...Object.entries(original).filter(([key]) => key.startsWith('on_'))]) {
      const currentRun = scope ? saved[scope] : saved;
      const label = `${file} ${scope || 'base'}`;
      assert.ok(currentRun, label);
      const steps = expected.steps || [];
      assert.deepEqual((currentRun.steps || []).map(step => step.id), steps.map(step => step.id), label);
      assert.deepEqual(currentRun.triggers, expected.triggers, label);
      assert.deepEqual(currentRun.group_policy, expected.group_policy, label);
      for (const [index, step] of steps.entries()) {
        const current = currentRun.steps[index];
        assert.equal(current.timeout_step_id, step.timeout_step_id, label);
        assert.equal(current.completion_logic, step.completion_logic, label);
        assert.equal(current.call_step_id, step.call_step_id, label);
        assert.equal(current.components.length, step.components.length, label);
        step.components.forEach((component, position) => {
          for (const key of ['type', 'next_step_id', 'pass_step_id', 'fail_step_id', 'equal_step_id', 'less_step_id', 'greater_step_id']) {
            assert.equal(current.components[position][key], component[key], `${label} ${step.id} ${key}`);
          }
        });
      }
    }
  }
});
