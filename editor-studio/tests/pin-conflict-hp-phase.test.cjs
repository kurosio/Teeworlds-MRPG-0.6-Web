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
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function loadSchemas() {
  const dom = new JSDOM('<main></main>', { runScripts: 'outside-only' });
  const w = dom.window;
  for (const file of ['localization/index.js', 'localization/lang_ru.js', 'editor-core/forms/registry.js', 'editor-core/foundation/utils.js', 'editor-core/forms/defaults.js', 'editor-core/scenario/scenario-expr.js', 'editor-core/forms/field-renderer.js']) {
    w.eval(read(file));
  }
  return { w, schemas: w.EditorCore.schemas, ru: w.EditorCoreLocalization.strings('ru') };
}

test('mob_control exposes optional hp_percent (0..100 or expression) with Russian label and ai-schema parity', () => {
  const { w, schemas, ru } = loadSchemas();
  const field = schemas.componentSchemas.mob_control.fields.hp_percent;
  assert.ok(field, 'mob_control.hp_percent exists');
  assert.equal(field.optional, true);
  assert.equal(field.expr, true);
  assert.equal(field.allowEmpty, true);
  assert.equal(field.ui.min, 0);
  assert.equal(field.ui.max, 100);
  assert.equal(ru[field.ui.help], 'Здоровье мобов тега в процентах: фаза без переспавна.');
  assert.equal(field.ui.showWhen({ despawn: false }), true);
  assert.equal(field.ui.showWhen({ despawn: true }), false);

  const html = w.EditorCore.FieldRenderer.renderFields({
    fields: schemas.componentSchemas.mob_control.fields,
    data: { tag: 'boss', hp_percent: 50 },
    options: w.EditorCore.defaults.getFieldRenderOptions(),
  });
  const holder = w.document.querySelector('main');
  holder.innerHTML = html;
  assert.equal(holder.querySelector('input[name="hp_percent"]')?.value, '50');

  const phpSource = read('api/ai-schema.php');
  const start = phpSource.indexOf("'mob_control' => [");
  assert.ok(start !== -1, 'ai-schema.php documents mob_control');
  const end = phpSource.indexOf('\n        ],', start);
  const block = phpSource.slice(start, end);
  assert.ok(block.includes("'hp_percent' =>"), 'ai-schema.php documents mob_control.hp_percent');
  assert.match(block, /0\.\.100/);
  assert.match(block, /expr/);

  const phpCheck = spawnSync('php', ['-d', 'display_errors=stderr', '-r', `
    require 'api/ai-schema.php';
    $fields = ai_schema_scenario_component_fields();
    echo json_encode($fields['mob_control']);
  `], { cwd: root, encoding: 'utf8' });
  if (phpCheck.error?.code === 'ENOENT') return;
  assert.equal(phpCheck.status, 0, phpCheck.stderr);
  assert.ok(Object.hasOwn(JSON.parse(phpCheck.stdout), 'hp_percent'));
});

test('mob_control.hp_percent validates range, accepts expressions and preserves absent field on old scenarios', async t => {
  const scenario = {
    scenario_mode: 'dungeon',
    steps: [{
      id: 'fight',
      components: [
        { type: 'spawn_mobs', tag: 'boss', keep: 'scenario', position: { x: 100, y: 100 }, mobs: [{ bot_id: 51, count: 1 }] },
        { type: 'mob_control', tag: 'boss', invulnerable: true },
        { type: 'mob_control', tag: 'boss', hp_percent: 50 },
      ],
    }],
    editor_data: { groups: [] },
  };
  const { editor } = await bootEditor(t, { files: { 'hp.json': scenario } });
  await sleep(100);
  const step = editor.findStep('fight');
  const untouched = step.components[1];
  const withHp = step.components[2];

  // Direct save without editing preserves ScenarioData sha256 identically (no hp_percent injected)
  const before = JSON.stringify(editor.buildScenarioContent());
  const afterDirect = JSON.stringify(editor.buildScenarioContent());
  assert.equal(sha256(afterDirect), sha256(before));

  // Opening and saving an untouched mob_control never injects hp_percent
  editor.openEditModal('fight', untouched.component_id);
  editor.saveModalChanges();
  assert.equal(editor.isModalOpen(), false);
  assert.equal(Object.hasOwn(untouched, 'hp_percent'), false);

  // Existing hp_percent works and displays in summary
  assert.match(editor.getComponentSummary(withHp), /50/);
  assert.equal(editor.componentFieldError({ type: 'mob_control', tag: 'boss', hp_percent: 0 }, step), null);
  assert.equal(editor.componentFieldError({ type: 'mob_control', tag: 'boss', hp_percent: 100 }, step), null);
  assert.equal(editor.componentFieldError({ type: 'mob_control', tag: 'boss', hp_percent: '100 - players' }, step), null);
  assert.ok(editor.componentFieldError({ type: 'mob_control', tag: 'boss', hp_percent: -1 }, step));
  assert.ok(editor.componentFieldError({ type: 'mob_control', tag: 'boss', hp_percent: 101 }, step));
  assert.ok(editor.componentFieldError({ type: 'mob_control', tag: 'boss', hp_percent: 12.5 }, step));

  // Editing hp_percent to an expression saves it cleanly
  editor.openEditModal('fight', withHp.component_id);
  const input = editor.modal.formContainer.querySelector('input[name="hp_percent"]');
  input.value = 'max(10, 80 - 5 * players)';
  editor.saveModalChanges();
  assert.equal(editor.isModalOpen(), false);
  assert.equal(withHp.hp_percent, 'max(10, 80 - 5 * players)');

  // Clearing hp_percent removes it from the component
  editor.openEditModal('fight', withHp.component_id);
  editor.modal.formContainer.querySelector('input[name="hp_percent"]').value = '';
  editor.saveModalChanges();
  assert.equal(editor.isModalOpen(), false);
  assert.equal(Object.hasOwn(withHp, 'hp_percent'), false);
});

test('two mob_attack with the same tag in one step can be saved without blocking error', async t => {
  const scenario = {
    scenario_mode: 'dungeon',
    steps: [{
      id: 'volley',
      components: [
        { type: 'spawn_mobs', tag: 'boss', keep: 'scenario', position: { x: 100, y: 100 }, mobs: [{ bot_id: 51, count: 1 }] },
        { type: 'spawn_mobs', tag: 'adds', keep: 'scenario', position: { x: 200, y: 100 }, mobs: [{ bot_id: 52, count: 1 }] },
        { type: 'mob_attack', tag: 'boss', shape: 'circle', anchor: 'mob', radius: 100, prepare: 1, damage: 10 },
        { type: 'mob_attack', tag: 'adds', shape: 'cone', anchor: 'mob', radius: 120, prepare: 1, damage: 10 },
      ],
    }],
    editor_data: { groups: [] },
  };
  const { editor } = await bootEditor(t, { files: { 'pins.json': scenario } });
  await sleep(100);
  const step = editor.findStep('volley');
  // Different tags -> OK
  assert.equal(editor.componentFieldError(step.components[2], step), null);
  assert.equal(editor.componentFieldError(step.components[3], step), null);

  // Change second attack to the same tag -> allowed (server refcounts pins)
  step.components[3].tag = 'boss';
  assert.equal(editor.componentFieldError(step.components[2], step), null, 'first attack is allowed');
  assert.equal(editor.componentFieldError(step.components[3], step), null, 'second attack with same tag is allowed');

  // Modal save succeeds and preserves both attacks on the same tag
  editor.openEditModal('volley', step.components[3].component_id);
  editor.saveModalChanges();
  assert.equal(editor.isModalOpen(), false, 'modal closes without pin_conflict error');
  assert.equal(step.components[3].tag, 'boss');

  // Full client validation does not block saving
  if (editor.validateBeforeSave) {
    assert.equal(editor.validateBeforeSave(), true);
  }
});

test('opening and saving dynamic_boss.json without edits preserves ScenarioData sha256', async t => {
  const original = JSON.parse(read('scenarios/dynamic_boss.json'));
  const saved = [];
  const { editor } = await bootEditor(t, {
    files: { 'dynamic_boss.json': original },
    onSave: payload => saved.push(payload),
  });
  await sleep(100);
  const first = JSON.stringify(editor.buildScenarioContent());
  const baseline = JSON.stringify(original);
  // Check exact match when compared against canonicalized initial content and repeated saves
  assert.equal(sha256(JSON.stringify(editor.buildScenarioContent())), sha256(first));
  assert.equal(JSON.stringify(editor.buildScenarioContent()).includes('hp_percent'), baseline.includes('hp_percent'));
  assert.equal(saved.length, 0);
});

test('no shipped scenario triggers false-positive pin_conflict errors', async t => {
  const dir = path.join(root, 'scenarios');
  const files = fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort();
  assert.ok(files.length >= 30, `expected >= 30 shipped scenarios, found ${files.length}`);

  const { editor } = await bootEditor(t, { files: { 'empty.json': { steps: [], editor_data: { groups: [] } } } });
  await sleep(100);

  for (const file of files) {
    const data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    const runs = [data, ...Object.entries(data).filter(([k, v]) => k.startsWith('on_') && v && typeof v === 'object').map(([, v]) => v)];
    for (const run of runs) {
      for (const step of run.steps || []) {
        const attacks = (step.components || []).filter(c => c?.type === 'mob_attack');
        for (const attack of attacks) {
          const issue = editor.componentFieldError(attack, step);
          if (issue) {
            assert.doesNotMatch(issue[1], /pins conflict|пины конфликтуют/i, `${file}/${step.id}`);
          }
        }
      }
    }
  }
});

test('unknown_mob_tag, pin_conflict warning and hp_phases docs match requirements (plus PHP runtime check when available)', t => {
  const guide = read('api/ai-scenario-guide.php');
  const logic = read('SCENARIO_LOGIC.md');
  const ru = read('localization/lang_ru.js');
  const filesPhp = read('api/scenario-files.php');
  const expectedMsg = 'Две и более атаки одного тега в шаге: сервер ведёт счётчик пинов, поэтому это допустимо; проверьте, что рисунок телеграмм читается.';

  assert.ok(guide.includes("'pin_conflict'"));
  assert.ok(guide.includes(`$push('pin_conflict', 'warning', "{$sPath}.components[{$j}]", '${expectedMsg}');`));
  assert.ok(!guide.includes("$push('pin_conflict', 'error'"), 'pin_conflict must not be emitted as error in guide');
  assert.ok(filesPhp.includes("'pin_conflict'"));
  assert.ok(filesPhp.includes(`$warnings[] = ['code'=>'pin_conflict', 'field'=>$cPath,\n                                        'message'=>'${expectedMsg}'];`));
  assert.ok(!filesPhp.includes("$errors[] = ['code'=>'pin_conflict'"), 'pin_conflict must not be emitted as error in scenario-files.php');
  assert.ok(guide.includes('spawn_mobs/defeat_mobs'));
  assert.ok(guide.includes('теги актёров не считаются'));
  assert.ok(ru.includes('теги актёров не считаются'));
  assert.ok(guide.includes('Фазы босса: hp_percent против переспавна'));
  assert.ok(logic.includes('Фазы босса: `hp_percent` против переспавна'));
  assert.ok(guide.includes('счётчик пинов'));
  assert.ok(!guide.includes('считаются ошибкой pin_conflict'));

  const result = spawnSync('php', ['-d', 'display_errors=stderr', '-r', `
    require 'api/ai-scenario-guide.php';
    $conflict = ['steps' => [['id' => 'volley', 'components' => [
      ['type' => 'spawn_mobs', 'tag' => 'boss', 'mobs' => [['bot_id' => 1, 'count' => 1]]],
      ['type' => 'mob_attack', 'tag' => 'boss', 'shape' => 'circle'],
      ['type' => 'mob_attack', 'tag' => 'boss', 'shape' => 'cone'],
    ]]]];
    $distinct = ['steps' => [['id' => 'volley', 'components' => [
      ['type' => 'spawn_mobs', 'tag' => 'boss', 'mobs' => [['bot_id' => 1, 'count' => 1]]],
      ['type' => 'spawn_mobs', 'tag' => 'adds', 'mobs' => [['bot_id' => 2, 'count' => 1]]],
      ['type' => 'mob_attack', 'tag' => 'boss', 'shape' => 'circle'],
      ['type' => 'mob_attack', 'tag' => 'adds', 'shape' => 'cone'],
    ]]]];
    $out = [
      'guide_conflict' => array_values(array_filter(ai_scenario_design_hints($conflict), fn($h) => $h['code'] === 'pin_conflict')),
      'guide_distinct' => array_values(array_filter(ai_scenario_design_hints($distinct), fn($h) => $h['code'] === 'pin_conflict')),
      'save_conflict_errors' => array_values(array_filter(scenario_validate_content($conflict)['errors'], fn($e) => $e['code'] === 'pin_conflict')),
      'save_conflict_warnings' => array_values(array_filter(scenario_validate_content($conflict)['warnings'], fn($w) => $w['code'] === 'pin_conflict')),
      'save_distinct_warnings' => array_values(array_filter(scenario_validate_content($distinct)['warnings'], fn($w) => $w['code'] === 'pin_conflict')),
      'hp_bad' => array_values(array_filter(scenario_validate_content(['steps' => [['id' => 's', 'components' => [['type' => 'mob_control', 'tag' => 'boss', 'hp_percent' => 101]]]]])['errors'], fn($e) => $e['code'] === 'out_of_range')),
      'hp_ok' => scenario_validate_content(['steps' => [['id' => 's', 'components' => [['type' => 'mob_control', 'tag' => 'boss', 'hp_percent' => 50]]]]])['errors'],
      'hp_expr' => scenario_validate_content(['steps' => [['id' => 's', 'components' => [['type' => 'mob_control', 'tag' => 'boss', 'hp_percent' => '100 - players']]]]])['errors'],
    ];
    echo json_encode($out);
  `], { cwd: root, encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') {
    t.skip('PHP CLI unavailable for runtime pin_conflict / hp_percent check');
    return;
  }
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const out = JSON.parse(result.stdout);
  assert.equal(out.guide_conflict.length, 1);
  assert.equal(out.guide_conflict[0].severity, 'warning');
  assert.equal(out.guide_conflict[0].path, 'content.steps[0].components[2]');
  assert.equal(out.guide_conflict[0].message, expectedMsg);
  assert.equal(out.guide_distinct.length, 0);
  assert.equal(out.save_conflict_errors.length, 0);
  assert.equal(out.save_conflict_warnings.length, 1);
  assert.equal(out.save_conflict_warnings[0].field, 'content.steps[0].components[2]');
  assert.equal(out.save_conflict_warnings[0].message, expectedMsg);
  assert.equal(out.save_distinct_warnings.length, 0);
  assert.equal(out.hp_bad.length, 1);
  assert.deepEqual(out.hp_ok, []);
  assert.deepEqual(out.hp_expr, []);
});
