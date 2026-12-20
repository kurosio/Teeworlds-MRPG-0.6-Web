'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const studio = path.join(__dirname, '..');
const context = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(studio, 'editor-core/registry.js'), 'utf8'), context);
const { componentSchemas, scenarioModeSchemas, normalizeComponent, applyDefaults } = context.window.EditorCore.schemas;

test('legacy dynamic condition fields survive form defaults', () => {
  const c = { type: 'dynamic_condition', required: 7, condition: 'finished' };
  assert.equal(normalizeComponent(c), true);
  applyDefaults(c, componentSchemas.dynamic_condition.fields);
  assert.equal(c.value, 7);
  assert.equal(c.quest_state, 'finished');
  assert.equal('required' in c, false);
  assert.equal('condition' in c, false);
  const explicit = { type: 'dynamic_condition', required: 7, value: 2, condition: 'finished', quest_state: 'accepted' };
  normalizeComponent(explicit);
  assert.equal(explicit.value, 2);
  assert.equal(explicit.quest_state, 'accepted');
});

test('omitted quest action and wait duration retain server defaults', () => {
  for (const [type, field, expected] of [['quest_action', 'action', 'reset'], ['wait', 'duration', 0]]) {
    const c = { type };
    applyDefaults(c, componentSchemas[type].fields);
    assert.equal(c[field], expected);
  }
});

const server = process.env.MRPG_SERVER_ROOT;
test('scenario catalogue matches the game server checkout', { skip: !server && 'Set MRPG_SERVER_ROOT to a server checkout' }, () => {
  const dir = path.join(server, 'src/game/server/core/scenarios/impl/components');
  const names = ['actions.h', 'conditions.h', 'objectives.h'].flatMap(file =>
    [...fs.readFileSync(path.join(dir, file), 'utf8').matchAll(/static constexpr std::string_view Name = "([^"]+)";/g)].map(match => match[1]));
  const sort = list => Array.from(list).sort();
  assert.deepEqual(sort(Object.keys(componentSchemas)), sort(names));
  for (const mode of Object.values(scenarioModeSchemas)) {
    for (const type of mode.componentTypes) assert.ok(names.includes(type), `${type} must be registered by the server`);
  }
  const actions = fs.readFileSync(path.join(dir, 'actions.h'), 'utf8');
  const conditions = fs.readFileSync(path.join(dir, 'conditions.h'), 'utf8');
  assert.match(actions, /j\.value\("action", "reset"\)/);
  assert.match(conditions, /j\.value\("duration", 0\)/);
  assert.match(conditions, /j\.value\("value", j\.value\("required", 1\)\)/);
  assert.match(conditions, /j\.value\("quest_state", j\.value\("condition", "accepted"\)\)/);
});
