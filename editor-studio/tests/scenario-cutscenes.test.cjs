'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { bootEditor } = require('./helpers/page-boot.cjs');

const scene = {
  scenario_mode: 'universal',
  steps: [
    { id: 'arrival', delay_s: 4, components: [
      { type: 'message', mode: 'chat', text: 'Start', at: 0 },
      { type: 'sound', id: 'SOUND_SFX_DOOR', mode: 'player', at: 1.5 },
      { type: 'message', mode: 'chat', text: 'End', at: 3 },
    ] },
    { id: 'after', components: [{ type: 'scenario_complete' }] },
  ],
  editor_data: { groups: [{ id: 'intro', name: 'Intro', steps: ['arrival'] }] },
};
const plain = value => JSON.parse(JSON.stringify(value));

test('cutscene checkbox exports F3 voting and previews the automatic continuation', async t => {
  const { w, editor } = await bootEditor(t);
  w.HTMLDialogElement.prototype.showModal ||= function () { this.setAttribute('open', ''); };
  w.HTMLDialogElement.prototype.close ||= function () { this.removeAttribute('open'); };
  editor.loadScenarioData(plain(scene), 'scene.json');
  w.document.querySelector('.nav-group-wrapper[data-group-id="intro"] .sc-group-settings').click();
  const form = w.document.getElementById('sc-cutscene-form');
  form.elements.cutscene.checked = true;
  form.elements.cutscene.dispatchEvent(new w.Event('change', { bubbles: true }));
  assert.equal(form.elements.cutscene.checked, true);
  assert.match(form.querySelector('[data-cutscene-continuation]').textContent, /after/);
  form.dispatchEvent(new w.Event('submit', { cancelable: true }));
  const saved = plain(editor.buildScenarioContent());
  assert.deepEqual(saved.groups, [{
    id: 'intro', title: 'Intro', steps: ['arrival'], cutscene: true,
  }]);

  editor.loadScenarioData(saved, 'scene.json');
  assert.equal(w.document.querySelector('.nav-group-wrapper[data-group-id="intro"]').dataset.cutscene, 'true');
  assert.ok(w.document.querySelector('.step-group-container[data-cutscene="true"] .sc-group-settings'));
  const graphFrame = editor.ensureBlueprint().buildGroupFrame(editor.scenarioData.editor_data.groups[0]);
  assert.equal(graphFrame.dataset.cutscene, 'true');
  graphFrame.querySelector('.sc-group-settings').click();
  assert.equal(form.elements.cutscene.checked, true);
  editor.cutscenes.dialog.close();
  w.document.getElementById('sc-open-timeline').click();
  const timeline = w.document.getElementById('sc-cutscene-timeline');
  timeline.querySelector('[data-cutscene-preview-groups] button').click();
  assert.match(timeline.querySelector('output').textContent, /0\.02/);
});

test('group settings round-trip, projection disappears when skip is unchecked, and preview has a continuation', async t => {
  const { w, editor } = await bootEditor(t);
  w.HTMLDialogElement.prototype.showModal ||= function () { this.setAttribute('open', ''); };
  w.HTMLDialogElement.prototype.close ||= function () { this.removeAttribute('open'); };
  editor.loadScenarioData(plain(scene), 'scene.json');
  const old = plain(editor.buildScenarioContent());
  editor.cutscenes.openGroup(editor.scenarioData.editor_data.groups[0]);
  const form = w.document.getElementById('sc-cutscene-form');
  const settings = form.elements;
  settings.cutscene.checked = true;
  settings.cutscene.dispatchEvent(new w.Event('change', { bubbles: true }));
  form.dispatchEvent(new w.Event('submit', { cancelable: true }));
  const withSkip = plain(editor.buildScenarioContent());
  assert.deepEqual(withSkip.groups, [{
    id: 'intro', title: 'Intro', steps: ['arrival'], cutscene: true,
  }]);
  assert.deepEqual(withSkip.editor_data, old.editor_data);

  editor.loadScenarioData(withSkip, 'scene.json');
  w.document.getElementById('sc-open-timeline').click();
  const timeline = w.document.getElementById('sc-cutscene-timeline');
  assert.match(timeline.querySelector('output').textContent, /4\.02/);
  const marker = [...timeline.querySelectorAll('.sc-timeline-marker')].find(item => item.textContent === 'SOUND_SFX_DOOR');
  const before = plain(editor.findStep('arrival').components[1]);
  marker.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  assert.deepEqual(plain(editor.findStep('arrival').components[1]), { ...before, at: 1.52 });
  timeline.querySelector('[data-cutscene-preview-groups] button').click();
  assert.match(timeline.querySelector('output').textContent, /0\.02/);
  assert.equal(timeline.querySelectorAll('.sc-timeline-marker').length, 0);
  timeline.close();
  editor.findStep('arrival').components[1].at = before.at;

  editor.cutscenes.openGroup(editor.scenarioData.editor_data.groups[0]);
  form.elements.cutscene.checked = false;
  form.dispatchEvent(new w.Event('submit', { cancelable: true }));
  assert.deepEqual(plain(editor.buildScenarioContent()), old);
});

const php = spawnSync('php', ['-v']).status === 0;
const serverRoot = process.env.MRPG_SERVER_ROOT || path.resolve(__dirname, '../../..', 'Teeworlds-MRPG-0.6');
const manifest = path.join(serverRoot, 'server_data/sounds/sound.manifest');

test('PHP validator accepts the cutscene and identifies invalid sound, seconds and group membership', {
  skip: !php || !fs.existsSync(manifest),
}, () => {
  const validate = block => {
    const script = 'require "api/scenario-files.php"; echo json_encode(scenario_validate_content(json_decode($argv[1], true)));';
    const result = spawnSync('php', ['-r', script, JSON.stringify(block)], {
      cwd: path.join(__dirname, '..'), env: { ...process.env, MRPG_SERVER_ROOT: serverRoot },
      encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const block = plain(scene);
  block.groups = [{ id: 'intro', steps: ['arrival'], cutscene: true }];
  const valid = validate(block);
  assert.deepEqual(valid.errors, []);
  assert.ok(valid.warnings.some(issue => issue.code === 'message_without_actor'));
  block.groups[0].steps.push('arrival');
  block.steps[0].delay = 150;
  block.steps[0].components[1].id = 'SOUND_UNKNOWN';
  block.steps[0].components[1].at = '1.5';
  const invalid = validate(block);
  assert.deepEqual(invalid.errors.map(issue => issue.code), [
    'group_membership', 'cutscene_delay', 'cutscene_seconds', 'sound_manifest',
  ]);
  assert.ok(invalid.errors.every(issue => issue.step_id === 'arrival'));
});

test('PHP validates the automatic continuation and consecutive steps for F3 groups', { skip: !php }, () => {
  const block = { steps: ['first', 'second', 'next'].map(id => ({ id, components: [] })),
    groups: [{ id: 'intro', cutscene: true, steps: ['first', 'second'] }] };
  const script = 'require "api/scenario-cutscenes.php"; echo json_encode(scenario_cutscene_issues(json_decode($argv[1], true), "content")[0]);';
  const validate = () => {
    const result = spawnSync('php', ['-r', script, JSON.stringify(block)], {
      cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).map(issue => issue.code);
  };
  assert.deepEqual(validate(), []);
  block.groups[0].steps = ['first', 'next'];
  assert.deepEqual(validate(), ['group_cutscene_order']);
});

test('cutscene validation checks cleanup at the actual F3 destination', { skip: !php }, () => {
  const block = plain(scene);
  block.groups = [{ id: 'intro', cutscene: true, steps: ['arrival'] }];
  block.steps[0].components.unshift({ type: 'character_restrictions', fire_disabled: true });
  const warnings = () => {
    const script = 'require "api/scenario-cutscenes.php"; echo json_encode(scenario_cutscene_issues(json_decode($argv[1], true), "content")[1]);';
    const result = spawnSync('php', ['-r', script, JSON.stringify(block)], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).filter(issue => issue.code === 'cutscene_skip_restrictions');
  };
  assert.match(warnings()[0].message, /after/);
  block.steps[1].components.unshift({ type: 'character_restrictions', movement_disabled: false, fire_disabled: false });
  assert.deepEqual(warnings(), []);
  block.steps.pop();
  assert.equal(warnings().length, 1);
});

test('camera map coordinates round-trip and the easing preview uses the incoming key', async t => {
  const { w } = await bootEditor(t);
  const { cameraError, cameraPosition, mapTransform } = w.EditorCore.ScenarioCutscenes;
  const keys = [
    { pos: { x: 640, y: 960 }, t: 0 },
    { pos: { x: 960, y: 960 }, t: 1, ease: 'ease_in' },
    { pos: { x: 960, y: 1280 }, t: 2, ease: 'linear' },
    { pos: { x: 1280, y: 1280 }, t: 3, ease: 'ease_in_out' },
  ];
  assert.equal(cameraError({ keys }), null);
  const transform = mapTransform({
    viewport: { x0: 640, y0: 960, x1: 1600, y1: 1440 },
    coordinate_mapping: { map_origin_img_x: 42, map_origin_img_y: 24, map_draw_width_px: 480, map_draw_height_px: 240 },
  });
  for (const { pos } of keys) assert.deepEqual(plain(transform.toWorld(transform.toImage(pos))), pos);
  assert.deepEqual(plain(cameraPosition(keys, 0.5)), { x: 720, y: 960 });
  assert.deepEqual(plain(cameraPosition(keys, 1)), keys[1].pos);
  keys[3].t = 2;
  assert.equal(cameraError({ keys })[0], 'keys.3.t');
});

test('export and PHP validation keep F3 skip, the choice time gate and a four-key camera track', { skip: !php }, async t => {
  const { editor } = await bootEditor(t);
  const data = plain(scene);
  data.steps[0].components = [
    { type: 'camera', keys: [0, 1, 2, 3].map(t => ({ pos: { x: t * 32, y: 0 }, t, ease: 'linear' })), restore_seconds: 1 },
    { type: 'choice', mode: 'vote', tie_break: 'fail_step', timeout: 5, fail_step_id: 'after', options: [
      { label: 'A', variable: 'pick', value: 1, step_id: 'after' },
      { label: 'B', variable: 'pick', value: 2, step_id: 'after' },
    ] },
  ];
  data.groups = [{ id: 'intro', steps: ['arrival'], cutscene: true }];
  editor.loadScenarioData(data, 'vote.json');
  const exported = plain(editor.buildScenarioContent());
  assert.equal(exported.groups[0].cutscene, true);
  assert.equal(exported.steps[0].components[0].keys.length, 4);
  assert.equal(exported.steps[0].components[1].tie_break, 'fail_step');
  editor.openEditModal('arrival', editor.findStep('arrival').components[1].component_id);
  const preview = editor.modal.formContainer.querySelector('[data-choice-preview]');
  const choices = () => [...preview.querySelectorAll('[data-choice-votes] button')];
  choices()[0].click();
  choices()[1].click();
  assert.deepEqual(choices().map(button => button.textContent), ['1) A (0)', '2) B (1)']);
  preview.querySelector('[data-choice-voter]').value = '2';
  choices()[0].click();
  assert.match(preview.querySelector('output').textContent, /→ after/);
  const validate = body => {
    const script = 'require "api/scenario-files.php"; echo json_encode(scenario_validate_content(json_decode($argv[1], true)));';
    const result = spawnSync('php', ['-r', script, JSON.stringify(body)], {
      cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).errors.map(issue => issue.code);
  };
  assert.deepEqual(validate(exported), []);
  exported.steps[0].components[1].timeout = 4;
  assert.deepEqual(validate(exported), ['choice_vote_timeout']);
});

test('clicking the world screenshot commits four camera keys in world coordinates', async t => {
  const { w, editor } = await bootEditor(t);
  w.HTMLDialogElement.prototype.showModal ||= function () { this.setAttribute('open', ''); };
  w.HTMLDialogElement.prototype.close ||= function () { this.removeAttribute('open'); };
  w.HTMLCanvasElement.prototype.getContext = () => ({
    drawImage() {}, beginPath() {}, lineTo() {}, moveTo() {}, arc() {}, stroke() {}, fill() {},
  });
  w.Image.prototype.decode = async () => {};
  w.EditorCore.MapWorlds.list = async () => [{ id: 0, name: 'Test' }];
  editor.embed.worldId = 0;
  const point = i => ({ pos: { x: 0, y: 0 }, t: i, ease: 'linear' });
  const camera = { type: 'camera', keys: Array.from({ length: 4 }, (_, i) => point(i)) };
  editor.loadScenarioData({ ...plain(scene), steps: [
    { id: 'camera', components: [camera] }, { id: 'after', components: [] },
  ] }, 'camera.json');
  const step = editor.findStep('camera');
  editor.openEditModal(step.id, step.components[0].component_id);
  const oldFetch = w.fetch;
  const screenshot = {
    data_uri: 'data:image/png;base64,AAAA',
    viewport: { x0: 640, y0: 960, x1: 1600, y1: 1440 },
    width_px: 480, height_px: 240,
    coordinate_mapping: { map_origin_img_x: 0, map_origin_img_y: 0, map_draw_width_px: 480, map_draw_height_px: 240 },
  };
  w.fetch = (url, opts) => String(url).includes('action=map_screenshot') ? Promise.resolve({
    ok: true, status: 200, headers: { get: () => null },
    text: async () => JSON.stringify({ screenshot }),
    json: async () => ({ screenshot }),
  }) : oldFetch(url, opts);
  editor.modal.formContainer.querySelector('[data-camera-map]').click();
  await new Promise(resolve => setTimeout(resolve, 20));
  const map = w.document.querySelector('dialog[open] [data-key]').closest('dialog');
  const canvas = map.querySelector('canvas');
  assert.equal(canvas.hidden, false);
  canvas.getBoundingClientRect = () => ({ left: 10, top: 20, width: 240, height: 120 });
  for (let i = 0; i < 4; i++) {
    map.querySelector('[data-key]').value = String(i);
    canvas.dispatchEvent(new w.MouseEvent('click', { clientX: 20 + i * 10, clientY: 30 + i * 5 }));
  }
  map.querySelector('[data-apply]').click();
  assert.deepEqual(plain(editor.collectModalFormData().keys.map(key => key.pos)), [
    { x: 680, y: 1000 }, { x: 720, y: 1020 }, { x: 760, y: 1040 }, { x: 800, y: 1060 },
  ]);
});

test('camera track helpers insert, retime, duplicate and reverse keys', async t => {
  const { w } = await bootEditor(t);
  const { cameraError, cameraPosition, cameraInsertKey, cameraAddAtTime, cameraClampTime, cameraDuplicateKey, cameraReversed } =
    w.EditorCore.ScenarioCutscenes;
  const track = () => ([
    { pos: { x: 0, y: 0 }, t: 0, ease: 'linear' },
    { pos: { x: 100, y: 0 }, t: 2, ease: 'ease_in' },
    { pos: { x: 100, y: 100 }, t: 4, ease: 'ease_out' },
  ]);

  // Insert on a segment: time by the fraction along the segment, ease of the incoming key.
  const inserted = track();
  const key = cameraInsertKey(inserted, 0, { x: 32, y: 0 });
  assert.deepEqual(plain(key), { pos: { x: 32, y: 0 }, t: 0.64, ease: 'ease_in' });
  assert.equal(cameraError({ keys: inserted }), null);

  // Retiming is clamped between the neighbors (and at 0 for the first key).
  const clamped = track();
  assert.equal(cameraClampTime(clamped, 1, 99), 3.98);
  assert.equal(cameraClampTime(clamped, 1, -5), 0.02);
  assert.equal(cameraClampTime(clamped, 0, -1), 0);
  assert.equal(cameraClampTime(clamped, 2, 99), 99);

  // Duplicate sits between the source and the next key; add-at-time inserts sorted.
  const duplicated = track();
  const copy = cameraDuplicateKey(duplicated, 0);
  assert.equal(copy.t, 1);
  assert.deepEqual(plain(copy.pos), { x: 0, y: 0 });
  const added = cameraAddAtTime(duplicated, 3, { x: 50, y: 50 });
  assert.equal(added.t, 3);
  assert.equal(added.ease, 'linear');
  assert.deepEqual(duplicated.map(item => item.t), [0, 1, 2, 3, 4]);
  assert.equal(cameraError({ keys: duplicated }), null);

  // Reversed track plays the same positions backwards: the easing of a
  // segment becomes its mirror (ease_in <-> ease_out) on the incoming key.
  const forward = [
    { pos: { x: 0, y: 0 }, t: 0, ease: 'linear' },
    { pos: { x: 10, y: 0 }, t: 1, ease: 'ease_in' },
    { pos: { x: 20, y: 0 }, t: 3, ease: 'ease_in_out' },
  ];
  const reversed = cameraReversed(forward);
  assert.deepEqual(reversed.map(item => item.t), [0, 2, 3]);
  assert.deepEqual(reversed.map(item => item.ease), ['linear', 'ease_in_out', 'ease_out']);
  assert.deepEqual(plain(reversed.map(item => item.pos)), [{ x: 20, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 0 }]);
  assert.deepEqual(plain(cameraPosition(reversed, 0.5)), plain(cameraPosition(forward, 2.5)));
  assert.equal(cameraError({ keys: reversed }), null);
});

test('camera map dialog inserts on the path, retimes, duplicates, deletes, reverses — and cancel discards', async t => {
  const { w, editor } = await bootEditor(t);
  w.HTMLDialogElement.prototype.showModal ||= function () { this.setAttribute('open', ''); };
  w.HTMLDialogElement.prototype.close ||= function () { this.removeAttribute('open'); };
  w.HTMLCanvasElement.prototype.getContext = () => ({
    drawImage() {}, beginPath() {}, lineTo() {}, moveTo() {}, arc() {}, stroke() {}, fill() {},
  });
  w.Image.prototype.decode = async () => {};
  w.EditorCore.MapWorlds.list = async () => [{ id: 0, name: 'Test' }];
  editor.embed.worldId = 0;
  const camera = { type: 'camera', keys: [
    { pos: { x: 640, y: 960 }, t: 0, ease: 'linear' },
    { pos: { x: 1600, y: 960 }, t: 2, ease: 'linear' },
  ] };
  editor.loadScenarioData({ ...plain(scene), steps: [
    { id: 'camera', components: [camera] }, { id: 'after', components: [] },
  ] }, 'camera-edit.json');
  const step = editor.findStep('camera');
  editor.openEditModal(step.id, step.components[0].component_id);
  const oldFetch = w.fetch;
  const screenshot = {
    data_uri: 'data:image/png;base64,AAAA',
    viewport: { x0: 640, y0: 960, x1: 1600, y1: 1440 },
    width_px: 480, height_px: 240,
    coordinate_mapping: { map_origin_img_x: 0, map_origin_img_y: 0, map_draw_width_px: 480, map_draw_height_px: 240 },
  };
  w.fetch = (url, opts) => String(url).includes('action=map_screenshot') ? Promise.resolve({
    ok: true, status: 200, headers: { get: () => null },
    text: async () => JSON.stringify({ screenshot }),
    json: async () => ({ screenshot }),
  }) : oldFetch(url, opts);
  const openDialog = async () => {
    editor.modal.formContainer.querySelector('[data-camera-map]').click();
    await new Promise(resolve => setTimeout(resolve, 20));
    const dialog = w.document.querySelector('dialog[open]');
    dialog.querySelector('canvas').getBoundingClientRect = () => ({ left: 10, top: 20, width: 240, height: 120 });
    return dialog;
  };
  // Path midpoint in image coords is (240, 0) -> client (130, 20) at 2x scale.
  const clickPathMidpoint = canvas =>
    canvas.dispatchEvent(new w.MouseEvent('pointerdown', { clientX: 130, clientY: 20, bubbles: true }));

  let dialog = await openDialog();
  clickPathMidpoint(dialog.querySelector('canvas'));
  assert.equal(dialog.querySelectorAll('[data-key] option').length, 3, 'click on the path inserts a key');
  dialog.querySelector('[data-cancel]').click();
  assert.equal(editor.collectModalFormData().keys.length, 2, 'cancel discards the inserted key');

  dialog = await openDialog();
  const canvas = dialog.querySelector('canvas');
  clickPathMidpoint(canvas);
  assert.equal(dialog.querySelectorAll('[data-key] option').length, 3);
  const timeInput = dialog.querySelector('[data-key-time]');
  timeInput.value = '1.5';
  timeInput.dispatchEvent(new w.Event('change'));
  assert.match([...dialog.querySelectorAll('[data-key] option')].map(option => option.textContent).join(','), /1\.5 s/);
  dialog.querySelector('[data-duplicate-key]').click();
  assert.equal(dialog.querySelectorAll('[data-key] option').length, 4, 'duplicate adds a key');
  dialog.querySelector('[data-delete-key]').click();
  assert.equal(dialog.querySelectorAll('[data-key] option').length, 3, 'delete removes the duplicated key');
  dialog.querySelector('[data-reverse]').click();
  dialog.querySelector('[data-apply]').click();
  const applied = editor.collectModalFormData().keys;
  assert.deepEqual(plain(applied.map(key => key.t)), [0, 0.5, 2]);
  assert.deepEqual(plain(applied.map(key => key.pos)), [
    { x: 1600, y: 960 }, { x: 1120, y: 960 }, { x: 640, y: 960 },
  ]);
});
