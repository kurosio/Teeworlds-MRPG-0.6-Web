'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { JSDOM } = require('jsdom');
const { bootEditor } = require('./helpers/page-boot.cjs');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const clone = value => JSON.parse(JSON.stringify(value));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function loadSchemas() {
  const dom = new JSDOM('<main></main>', { runScripts: 'outside-only' });
  const w = dom.window;
  for (const file of ['localization/index.js', 'localization/lang_ru.js', 'editor-core/forms/registry.js', 'editor-core/foundation/utils.js', 'editor-core/forms/defaults.js', 'editor-core/forms/field-renderer.js']) {
    w.eval(read(file));
  }
  return { w, schemas: w.EditorCore.schemas, ru: w.EditorCoreLocalization.strings('ru') };
}

test('mob_condition exposes spawned with the exact Russian label', () => {
  const { schemas, ru } = loadSchemas();
  const options = schemas.componentSchemas.mob_condition.fields._condition.ui.options;
  const spawned = options.find(opt => opt.value === 'spawned');
  assert.ok(spawned, 'mob_condition._condition has spawned option');
  assert.equal(ru[spawned.label], 'Ждать, пока мобы реально появятся в мире');
  assert.equal(schemas.componentSchemas.mob_condition.fields.spawned.default, true);
  assert.equal(schemas.componentSchemas.mob_condition.fields.spawned.optional, true);
  assert.ok(schemas.mobConditionKeys.includes('spawned'));
});

test('spawn_mobs exposes on_spawn and per-mob position/offset matching mob_control behaviors', () => {
  const { w, schemas } = loadSchemas();
  const spawn = schemas.componentSchemas.spawn_mobs.fields;
  const ctrl = schemas.componentSchemas.mob_control.fields;

  assert.equal(spawn.on_spawn.type, 'object');
  assert.equal(spawn.on_spawn.optional, true);
  assert.equal(spawn.on_spawn.fields.invulnerable.type, 'boolean');
  assert.equal(spawn.on_spawn.fields.invulnerable.optional, true);
  assert.deepEqual(
    Array.from(spawn.on_spawn.fields.behavior.ui.options),
    Array.from(ctrl.behavior.ui.options),
    'on_spawn.behavior reuses the exact mob_control behavior list'
  );

  assert.equal(spawn.mobs.itemFields.position.type, 'vec2');
  assert.equal(spawn.mobs.itemFields.position.optional, true);
  assert.equal(spawn.mobs.itemFields.offset.type, 'vec2');
  assert.equal(spawn.mobs.itemFields.offset.optional, true);
  assert.deepEqual(clone(spawn.mobs.itemDefault), { bot_id: 0, count: 1 }, 'existing mob default is unchanged');

  const html = w.EditorCore.FieldRenderer.renderFields({
    fields: spawn,
    data: { tag: 'guards', on_spawn: { invulnerable: true, behavior: ['sleepy'] }, mobs: [{ bot_id: 51, count: 1, position: { x: 1200, y: 300 }, offset: { x: 50, y: -25 } }] },
    options: w.EditorCore.defaults.getFieldRenderOptions(),
  });
  const holder = w.document.querySelector('main');
  holder.innerHTML = html;
  assert.ok(holder.querySelector('input[type="checkbox"][name="on_spawn.invulnerable"]')?.checked);
  assert.equal(holder.querySelector('input[name="on_spawn.behavior"]')?.value, '["sleepy"]');
  assert.equal(holder.querySelector('input[name="mobs.0.position.x"]')?.value, '1200');
  assert.equal(holder.querySelector('input[name="mobs.0.position.y"]')?.value, '300');
  assert.equal(holder.querySelector('input[name="mobs.0.offset.x"]')?.value, '50');
  assert.equal(holder.querySelector('input[name="mobs.0.offset.y"]')?.value, '-25');
});

test('parity: every field shown for spawn_mobs and mob_condition exists in ai-schema.php', () => {
  const { schemas } = loadSchemas();
  const phpSource = read('api/ai-schema.php');
  const sharedMatch = phpSource.match(/'shared'\s*=>\s*'([^']+)'/);
  const sharedText = sharedMatch ? sharedMatch[1] : '';
  const extractBlock = (type) => {
    const start = phpSource.indexOf(`'${type}' => [`);
    assert.ok(start !== -1, `ai-schema.php documents ${type}`);
    const end = phpSource.indexOf('\n        ],', start);
    assert.ok(end !== -1, `closing bracket for ${type}`);
    return phpSource.slice(start, end);
  };

  const isDocumented = (block, key) => block.includes(`'${key}' =>`) || (key === 'execution_time' && sharedText.includes('execution_time'));

  const spawnVisible = Object.entries(schemas.componentSchemas.spawn_mobs.fields)
    .filter(([, f]) => f.showWhen !== false)
    .map(([k]) => k);
  const spawnBlock = extractBlock('spawn_mobs');
  for (const key of spawnVisible) {
    assert.ok(isDocumented(spawnBlock, key), `ai-schema.php documents spawn_mobs.${key}`);
  }
  for (const nested of ['invulnerable', 'behavior', 'position', 'offset']) {
    assert.match(spawnBlock, new RegExp(`\\b${nested}\\b`), `ai-schema.php documents nested spawn_mobs field ${nested}`);
  }

  const condFields = schemas.componentSchemas.mob_condition.fields;
  const condKeys = [
    ...Object.entries(condFields).filter(([k, f]) => k !== '_condition' && f.showWhen !== false).map(([k]) => k),
    ...schemas.mobConditionKeys,
  ];
  const condBlock = extractBlock('mob_condition');
  for (const key of new Set(condKeys)) {
    assert.ok(isDocumented(condBlock, key), `ai-schema.php documents mob_condition.${key}`);
  }

  const phpCheck = spawnSync('php', ['-d', 'display_errors=stderr', '-r', `
    require 'api/ai-schema.php';
    $fields = ai_schema_scenario_component_fields();
    echo json_encode(['spawn_mobs' => $fields['spawn_mobs'], 'mob_condition' => $fields['mob_condition'], 'shared' => $fields['shared']]);
  `], { cwd: root, encoding: 'utf8' });
  if (phpCheck.error?.code === 'ENOENT') return;
  assert.equal(phpCheck.status, 0, phpCheck.stderr);
  const live = JSON.parse(phpCheck.stdout);
  for (const key of spawnVisible) assert.ok(Object.hasOwn(live.spawn_mobs, key) || (key === 'execution_time' && live.shared.includes('execution_time')), `live get_schema has spawn_mobs.${key}`);
  for (const key of new Set(condKeys)) assert.ok(Object.hasOwn(live.mob_condition, key) || (key === 'execution_time' && live.shared.includes('execution_time')), `live get_schema has mob_condition.${key}`);
});

test('opening and saving existing shipped scenarios without edits keeps ScenarioData sha256 identical', async t => {
  const raw = read('scenarios/dynamic_boss.json');
  const scenario = JSON.parse(raw);
  const { editor } = await bootEditor(t, { files: { 'dynamic_boss.json': scenario } });
  await sleep(100);
  const before = JSON.stringify(editor.buildScenarioContent());
  const beforeHash = sha256(before);

  assert.equal(editor.scenarioData.steps.some(s => (s.components || []).some(c => c.type === 'spawn_mobs')), true);
  assert.equal(editor.scenarioData.steps.some(s => (s.components || []).some(c => c.type === 'mob_condition')), true);

  // 1) Direct save without editing any component keeps exact sha256.
  const directAfter = JSON.stringify(editor.buildScenarioContent());
  assert.equal(sha256(directAfter), beforeHash, 'ScenarioData sha256 must stay identical when saved without edits');

  // 2) Opening and saving mob_condition modals without edits keeps exact sha256.
  for (const step of editor.scenarioData.steps) {
    for (const comp of step.components || []) {
      if (comp.type !== 'mob_condition') continue;
      editor.openEditModal(step.id, comp.component_id);
      editor.saveModalChanges();
      assert.equal(editor.isModalOpen(), false, `${step.id}/mob_condition saved cleanly`);
    }
  }
  assert.equal(sha256(JSON.stringify(editor.buildScenarioContent())), beforeHash, 'mob_condition modal save keeps exact sha256');

  // 3) Opening and saving spawn_mobs modals without edits must not inject on_spawn or mobs[].position/offset.
  for (const step of editor.scenarioData.steps) {
    for (const comp of step.components || []) {
      if (comp.type !== 'spawn_mobs') continue;
      editor.openEditModal(step.id, comp.component_id);
      editor.saveModalChanges();
      assert.equal(editor.isModalOpen(), false, `${step.id}/spawn_mobs saved cleanly`);
      assert.equal(Object.hasOwn(comp, 'on_spawn'), false, `${step.id}: untouched spawn_mobs must not gain on_spawn`);
      for (const mob of comp.mobs || []) {
        assert.equal(Object.hasOwn(mob, 'position'), false, `${step.id}: untouched mob must not gain position`);
        assert.equal(Object.hasOwn(mob, 'offset'), false, `${step.id}: untouched mob must not gain offset`);
      }
    }
  }
});

test('editing spawn_mobs on_spawn and per-mob position/offset round-trips cleanly', async t => {
  const scenario = {
    scenario_mode: 'dungeon',
    steps: [{
      id: 'ambush',
      components: [{
        type: 'spawn_mobs',
        tag: 'guards',
        keep: 'scenario',
        position: { x: 2400, y: 900 },
        radius: 800,
        activeradius: 0,
        wanderradius: 0,
        mobs: [{ bot_id: 51, level: 1, power: 1, count: 1, boss: false, Behavior: [], Debuffs: [], drops: [] }],
      }],
    }],
    editor_data: { groups: [] },
  };
  const { editor } = await bootEditor(t, { files: { 'test.json': scenario } });
  await sleep(100);
  const comp = editor.scenarioData.steps[0].components[0];
  editor.openEditModal('ambush', comp.component_id);
  const form = editor.modal.formContainer;
  const Event = form.ownerDocument.defaultView.Event;

  const inv = form.querySelector('input[type="checkbox"][name="on_spawn.invulnerable"]');
  inv.checked = true;
  const beh = form.querySelector('input[name="on_spawn.behavior"]');
  beh.value = JSON.stringify(['sleepy', 'neutral']);
  form.querySelector('input[name="mobs.0.position.x"]').value = '1200';
  form.querySelector('input[name="mobs.0.position.y"]').value = '300';
  form.querySelector('input[name="mobs.0.offset.x"]').value = '250';
  form.querySelector('input[name="mobs.0.offset.y"]').value = '-100';
  beh.dispatchEvent(new Event('change', { bubbles: true }));

  editor.saveModalChanges();
  assert.equal(editor.isModalOpen(), false);
  assert.deepEqual(clone(comp.on_spawn), { invulnerable: true, behavior: ['sleepy', 'neutral'] });
  assert.deepEqual(clone(comp.mobs[0].position), { x: 1200, y: 300 });
  assert.deepEqual(clone(comp.mobs[0].offset), { x: 250, y: -100 });
});

test('shield_in_spawn_step rule is documented in guide, SCENARIO_LOGIC.md and analyzer', t => {
  const guide = read('api/ai-scenario-guide.php');
  const logic = read('SCENARIO_LOGIC.md');
  assert.ok(guide.includes("'shield_in_spawn_step'"));
  assert.ok(guide.includes('Щит или поведение в шаге спавна могут примениться раньше, чем моб появится; используйте `on_spawn`.'));
  assert.ok(guide.includes('Асинхронный спавн: почему on_spawn предпочтительнее отдельного mob_control'));
  assert.ok(logic.includes('Асинхронный спавн: почему `on_spawn` предпочтительнее отдельного `mob_control`'));

  const result = spawnSync('php', ['-d', 'display_errors=stderr', '-r', `
    require 'api/ai-scenario-guide.php';
    $cases = [
      'bad_invulnerable' => ['steps' => [['id' => 's', 'components' => [
        ['type' => 'spawn_mobs', 'tag' => 'bear', 'mobs' => [['bot_id' => 1, 'count' => 1]]],
        ['type' => 'mob_control', 'tag' => 'bear', 'invulnerable' => true],
      ]]]],
      'bad_behavior' => ['steps' => [['id' => 's', 'components' => [
        ['type' => 'spawn_mobs', 'tag' => 'bear', 'mobs' => [['bot_id' => 1, 'count' => 1]]],
        ['type' => 'mob_control', 'tag' => 'bear', 'behavior' => ['sleepy']],
      ]]]],
      'ok_on_spawn' => ['steps' => [['id' => 's', 'components' => [
        ['type' => 'spawn_mobs', 'tag' => 'bear', 'on_spawn' => ['invulnerable' => true], 'mobs' => [['bot_id' => 1, 'count' => 1]]],
        ['type' => 'mob_control', 'tag' => 'bear', 'invulnerable' => false],
      ]]]],
      'ok_spawned_gate' => ['steps' => [['id' => 's', 'completion_logic' => 'sequential', 'components' => [
        ['type' => 'spawn_mobs', 'tag' => 'bear', 'mobs' => [['bot_id' => 1, 'count' => 1]]],
        ['type' => 'mob_condition', 'tag' => 'bear', 'spawned' => true],
        ['type' => 'mob_control', 'tag' => 'bear', 'invulnerable' => true],
      ]]]],
      'ok_other_tag' => ['steps' => [['id' => 's', 'components' => [
        ['type' => 'spawn_mobs', 'tag' => 'adds', 'mobs' => [['bot_id' => 1, 'count' => 1]]],
        ['type' => 'mob_control', 'tag' => 'boss', 'invulnerable' => true],
      ]]]],
      'ok_despawn' => ['steps' => [['id' => 's', 'components' => [
        ['type' => 'spawn_mobs', 'tag' => 'bear', 'mobs' => [['bot_id' => 1, 'count' => 1]]],
        ['type' => 'mob_control', 'tag' => 'bear', 'despawn' => true, 'invulnerable' => true],
      ]]]],
      'example_07' => json_decode(file_get_contents('scenarios/example_07_mercenary_squad.json'), true),
    ];
    $out = [];
    foreach ($cases as $name => $c) {
      $out[$name] = array_values(array_filter(ai_scenario_design_hints($c), fn($h) => $h['code'] === 'shield_in_spawn_step'));
    }
    echo json_encode($out);
  `], { cwd: root, encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') {
    t.skip('PHP CLI unavailable for runtime analyzer check');
    return;
  }
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const out = JSON.parse(result.stdout);
  assert.equal(out.bad_invulnerable.length, 1);
  assert.equal(out.bad_invulnerable[0].severity, 'warning');
  assert.equal(out.bad_invulnerable[0].path, 'content.steps[0].components[1]');
  assert.equal(out.bad_invulnerable[0].message, 'Щит или поведение в шаге спавна могут примениться раньше, чем моб появится; используйте `on_spawn`.');
  assert.equal(out.bad_behavior.length, 1);
  assert.equal(out.bad_behavior[0].path, 'content.steps[0].components[1]');
  assert.equal(out.ok_on_spawn.length, 0);
  assert.equal(out.ok_spawned_gate.length, 0);
  assert.equal(out.ok_other_tag.length, 0);
  assert.equal(out.ok_despawn.length, 0);
  assert.equal(out.example_07.length, 0);
});
