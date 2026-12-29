const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { scenarioEditorSource } = require('./helpers/core-file.cjs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');

test('conditional decision defaults to the compatible waiting mode and exposes both links', () => {
  const context = {window: {}};
  vm.runInNewContext(read('editor-core/forms/registry.js'), context);
  const schemas = context.window.EditorCore.schemas;
  const schema = schemas.componentSchemas.dynamic_condition;
  const defaults = schemas.buildDefaults(schema.fields);
  assert.equal(defaults.check_once, false);
  assert.equal(defaults.timeout, 0);
  assert.deepEqual(Array.from(schema.linkTargets), ['pass_step_id', 'fail_step_id']);
});

test('picker groups are searchable and preserve input focus when clearing search', () => {
  const html = scenarioEditorSource();
  const registry = read('editor-core/forms/registry.js');
  assert.match(registry, /Logic & conditions/);
  assert.match(registry, /Messages & presentation/);
  assert.match(html, /Object\.entries\(EditorCore\.schemas\.componentCategories\)/);
  assert.match(html, /_renderAddComponentList\(search.value\)/);
  assert.match(html, /escape\(translate\(info.name\)\)/);
  assert.match(html, /escapeHtml\(s.id\)/);
  assert.match(html, /return knownFields;/);
});

const serverRoot = path.relative(root, process.env.MRPG_SERVER_ROOT || path.resolve(root, '../..'));
const serverComponentPath = serverRoot + '/src/game/server/core/scenarios/base/component.h';
const serverConditionsPath = serverRoot + '/src/game/server/core/scenarios/impl/components/conditions.h';
const serverGateBasePath = serverRoot + '/src/game/server/core/scenarios/impl/components/base.h';
test('one-shot branch survives serialization and server resets transient jumps on re-entry', {
  skip: !fs.existsSync(path.join(root, serverComponentPath)) || !fs.existsSync(path.join(root, serverConditionsPath)),
}, () => {
  const html = scenarioEditorSource();
  assert.doesNotMatch(html, /delete c\.fail_step_id/);
  const implementation = read(serverComponentPath.replace(/\.h$/, '.cpp'));
  assert.match(implementation, /m_NextStepId = m_ConfiguredNextStepId/);

  // The universal gate keeps the one-shot decision, the gate base owns the timer.
  const conditions = read(serverConditionsPath);
  assert.match(conditions, /class ItemConditionComponent final : public ConditionBranchComponent/);
  const gate = read(serverGateBasePath);
  assert.match(gate, /m_CheckOnce = j\.value\("check_once", false\)/);
  assert.match(gate, /m_CheckOnce \|\| \(!m_FailStepId.empty\(\) && !BranchTimeoutSeconds\(\)\)/);
  if (gate.includes('static constexpr int64_t Deadline(')) {
    assert.match(gate, /Deadline\(pServer->Tick\(\), pServer->TickSpeed\(\), m_TimeoutSeconds\)/);
    assert.match(gate, /int64_t\(Tick\) \+ int64_t\(TickSpeed\) \* Seconds/);
  } else {
    assert.match(gate, /int64_t\(m_TimeoutSeconds\) \* pServer->TickSpeed\(\)/);
  }
  assert.match(gate, /void OnStartImpl\(\) final\s*\{\s*StartBranchTimer\(\);\s*OnBranchStarted\(\);\s*\}/);
});
