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

test('group settings round-trip, projection disappears when skip is unchecked, and preview has a continuation', async t => {
  const { w, editor } = await bootEditor(t);
  w.HTMLDialogElement.prototype.showModal ||= function () { this.setAttribute('open', ''); };
  w.HTMLDialogElement.prototype.close ||= function () { this.removeAttribute('open'); };
  editor.loadScenarioData(plain(scene), 'scene.json');
  const old = plain(editor.buildScenarioContent());
  editor.cutscenes.openGroup(editor.scenarioData.editor_data.groups[0]);
  const form = w.document.getElementById('sc-cutscene-form');
  const settings = form.elements;
  settings.skippable.checked = true;
  settings.skippable.dispatchEvent(new w.Event('change', { bubbles: true }));
  assert.ok(settings.skip_mode.disabled);
  assert.equal(settings.skip_to.value, 'after');
  form.dispatchEvent(new w.Event('submit', { cancelable: true }));
  const withSkip = plain(editor.buildScenarioContent());
  assert.deepEqual(withSkip.groups, [{
    id: 'intro', title: 'Intro', steps: ['arrival'], skippable: true, skip_mode: 'personal',
    skip_after: 3, skip_to: 'after', invoke: 'immediately', awards: 'none',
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
  form.elements.skippable.checked = false;
  form.dispatchEvent(new w.Event('submit', { cancelable: true }));
  assert.deepEqual(plain(editor.buildScenarioContent()), old);
});

const php = spawnSync('php', ['-v']).status === 0;
const serverRoot = process.env.MRPG_SERVER_ROOT || path.resolve(__dirname, '../../..', 'Teeworlds-MRPG-0.6');
const manifest = path.join(serverRoot, 'server_data/sounds/sound.manifest');

test('PHP validator accepts the cutscene and identifies invalid sound, seconds and skip target', {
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
  block.groups = [{ id: 'intro', steps: ['arrival'], skippable: true, skip_to: 'after' }];
  const valid = validate(block);
  assert.deepEqual(valid.errors, []);
  assert.ok(valid.warnings.some(issue => issue.code === 'message_without_actor'));
  block.groups[0].skip_to = 'arrival';
  block.steps[0].delay = 150;
  block.steps[0].components[1].id = 'SOUND_UNKNOWN';
  block.steps[0].components[1].at = '1.5';
  const invalid = validate(block);
  assert.deepEqual(invalid.errors.map(issue => issue.code), [
    'group_skip_inside', 'cutscene_delay', 'cutscene_seconds', 'sound_manifest',
  ]);
  assert.ok(invalid.errors.every(issue => issue.step_id === 'arrival'));
});
