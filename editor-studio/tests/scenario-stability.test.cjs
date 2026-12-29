'use strict';
// Stability of the scenario editor: loading damaged or racing files, dirty tracking, history,
// pending edits and the component form. The page tests boot the whole scenario-editor.html.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const { coreSource } = require('./helpers/core-file.cjs');
const { bootEditor } = require('./helpers/page-boot.cjs');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const clone = value => JSON.parse(JSON.stringify(value));

const BASE = {
  steps: [
    { id: 'start', components: [{ type: 'message', text: 'Hello', next_step_id: 'end' }] },
    { id: 'end', components: [{ type: 'scenario_complete' }] }
  ],
  editor_data: { groups: [] }
};

async function page(t, files = { 'base.json': BASE }) {
  const booted = await bootEditor(t, { files });
  await sleep(100);
  assert.ok(booted.editor, 'the editor boots');
  return booted;
}

function utilsWindow(t) {
  const dom = new JSDOM('<main><input id="doc"><input id="filter" data-dirty-ignore><select id="pick" class="picker"></select></main>', { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  dom.window.eval(read('editor-core/foundation/utils.js'));
  return dom.window;
}

test('debounce can run a waiting call at once and tells whether one waits', (t) => {
  const w = utilsWindow(t);
  const calls = [];
  const update = w.EditorCore.utils.debounce(value => calls.push(value), 1000);
  assert.equal(update.pending(), false);
  update.flush();
  assert.deepEqual(calls, [], 'flush without a waiting call does nothing');
  update(1);
  update(2);
  assert.equal(update.pending(), true);
  update.flush();
  assert.deepEqual(calls, [2], 'only the last call runs, once');
  assert.equal(update.pending(), false);
  update(3);
  update.cancel();
  update.flush();
  assert.deepEqual(calls, [2]);
});

test('view-only controls do not mark the document dirty', (t) => {
  const w = utilsWindow(t);
  const doc = w.document;
  const tracker = w.EditorCore.utils.createDirtyTracker({ root: doc.querySelector('main'), beforeUnload: false, ignore: '.picker' });
  for (const id of ['filter', 'pick']) {
    doc.getElementById(id).dispatchEvent(new w.Event('input', { bubbles: true }));
    doc.getElementById(id).dispatchEvent(new w.Event('change', { bubbles: true }));
  }
  assert.equal(tracker.isDirty(), false);
  doc.getElementById('doc').dispatchEvent(new w.Event('input', { bubbles: true }));
  assert.equal(tracker.isDirty(), true);
});

test('a select whose options are all numbers reads back a number', (t) => {
  const dom = new JSDOM('<form></form>', { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const w = dom.window;
  for (const file of ['utils', 'registry', 'field-renderer']) w.eval(coreSource(file + '.js'));
  const field = w.EditorCore.schemas.componentSchemas.actor_action.fields.emote_type;
  const form = w.document.querySelector('form');
  form.innerHTML = w.EditorCore.FieldRenderer.renderField({ path: 'emote_type', field, data: { action: 'emote', emote_type: 3 }, options: {} });
  const select = form.querySelector('select[name="emote_type"]');
  assert.equal(w.EditorCore.FieldRenderer.getInputValue(select), 3);
  // text options stay text
  const action = w.EditorCore.schemas.componentSchemas.door_control.fields.action;
  form.innerHTML = w.EditorCore.FieldRenderer.renderField({ path: 'action', field: action, data: { action: 'remove' }, options: {} });
  assert.equal(w.EditorCore.FieldRenderer.getInputValue(form.querySelector('select')), 'remove');
});

test('a file that is not a scenario is refused and the open document stays', async (t) => {
  const { editor } = await page(t);
  assert.equal(editor.currentFilename, 'base.json');
  for (const bad of [[], null, 'text', { steps: 'nope' }, { editor_data: {} }]) {
    assert.throws(() => editor.loadScenarioData(bad, 'broken.json'), /format is invalid|Invalid scenario/i, JSON.stringify(bad));
    assert.equal(editor.currentFilename, 'base.json', 'Save must not write the empty document over the broken file');
    assert.equal(editor.scenarioData.steps.length, 2);
  }
});

test('loading repairs numeric and repeated step ids and dead timeout/trigger targets', async (t) => {
  const { editor } = await page(t);
  editor.loadScenarioData({
    steps: [
      { id: 1, timeout: 5, timeout_step_id: 'nowhere', components: [{ type: 'message', text: 'a', next_step_id: 2 }] },
      { id: 2, components: [{ type: 'message', text: 'b' }] },
      { id: '2', components: [{ type: 'message', text: 'c' }] }
    ],
    triggers: [{ event: 'PlayerDeath', goto: 'gone' }, { event: 'PlayerDeath', goto: 1 }],
    editor_data: { groups: [] }
  }, 'repair.json');
  const ids = editor.scenarioData.steps.map(step => step.id);
  assert.equal(ids.length, 3, 'no step is lost');
  assert.equal(new Set(ids).size, 3, 'ids are unique');
  assert.ok(ids.every(id => typeof id === 'string'));
  assert.deepEqual([...ids.slice(0, 2)], ['1', '2']);
  assert.equal(editor.scenarioData.steps[0].components[0].next_step_id, '2');
  assert.notEqual(editor.scenarioData.steps[0].timeout_step_id, 'nowhere');
  const gotos = editor.getRunTriggers('').map(trigger => trigger.goto);
  assert.ok(!gotos.includes('gone'));
  assert.equal(gotos[1], '1');
  assert.equal(editor.dirty.isDirty(), true, 'the repair needs a save');
  const built = editor.buildScenarioContent();
  assert.equal(built.steps.length, 3);
});

test('a slow answer for an earlier pick does not replace the later file', async (t) => {
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const files = { 'base.json': BASE, 'slow.json': () => slow, 'fast.json': { ...clone(BASE), steps: [{ id: 'fast', components: [] }] } };
  const { editor } = await page(t, files);
  const first = editor.loadScenario('slow.json');
  const second = await editor.loadScenario('fast.json');
  release({ ...clone(BASE), steps: [{ id: 'slow', components: [] }] });
  assert.equal(await first, false);
  assert.equal(second, true);
  assert.equal(editor.currentFilename, 'fast.json');
  assert.deepEqual([...editor.scenarioData.steps.map(step => step.id)], ['fast']);
  assert.equal(editor.scenarioSelect.value, 'fast.json');
});

test('a failed load keeps the document and points the picker back at it', async (t) => {
  const { editor } = await page(t, { 'base.json': BASE, 'bad.json': { error: 'denied' } });
  assert.equal(await editor.loadScenario('bad.json'), false);
  assert.equal(editor.currentFilename, 'base.json');
  assert.equal(editor.scenarioSelect.value, 'base.json');
  assert.equal(editor.scenarioData.steps.length, 2);
});

test('a late open leaves edits made while the file is loading in place', async (t) => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const { editor, w, posts } = await page(t, { 'base.json': BASE, 'slow.json': () => pending });
  const opening = editor.loadScenario('slow.json');
  assert.equal(editor.saveButton.disabled, true);
  await editor.saveScenario();
  assert.equal(posts.length, 0);
  const input = w.document.querySelector('#step-card-start .msg-info-input');
  input.value = 'Keep this edit';
  input.dispatchEvent(new w.Event('input', { bubbles: true }));
  release(BASE);
  assert.equal(await opening, false);
  assert.equal(editor.currentFilename, 'base.json');
  assert.equal(editor.findStep('start').msg_info, 'Keep this edit');
  assert.equal(editor.dirty.isDirty(), true);
});

test('new scenario clears an old Save As name and saves a separate file', async (t) => {
  const { editor, w, posts } = await page(t);
  editor.saveAsInput.value = 'old-copy';
  w.document.getElementById('new-scenario-btn').click();
  await sleep(20);
  assert.equal(editor.currentFilename, '');
  assert.equal(editor.scenarioData.steps.length, 0);
  assert.equal(editor.saveAsInput.value, '');
  assert.equal(w.document.activeElement, editor.saveAsInput);
  editor.addNewStep();
  editor.saveAsInput.value = 'new-file';
  await editor.saveScenario();
  assert.equal(posts.at(-1).filename, 'new-file.json');
  assert.equal(posts.at(-1).baseHash, null);
  assert.equal(posts.at(-1).content.steps.length, 1);
  assert.equal(editor.currentFilename, 'new-file.json');
});

test('a server conflict preserves the draft and exposes Save As', async (t) => {
  const hash = 'a'.repeat(64);
  const { editor, w, posts } = await bootEditor(t, {
    files: { 'base.json': { success: true, content: BASE, sha256: hash } },
    onPost: body => body.baseHash === hash
      ? { success: false, code: 'version_conflict' }
      : { success: true, sha256: 'b'.repeat(64) },
  });
  await sleep(100);
  editor.findStep('start').msg_info = 'Local change';
  editor.dirty.markDirty();
  await editor.saveScenario();
  assert.equal(posts.at(-1).baseHash, hash);
  assert.equal(editor.currentFilename, 'base.json');
  assert.equal(editor.dirty.isDirty(), true);
  assert.equal(editor.findStep('start').msg_info, 'Local change');
  assert.equal(w.document.activeElement, editor.saveAsInput);
  editor.saveAsInput.value = 'my-copy';
  await editor.saveScenario();
  assert.equal(posts.at(-1).baseHash, null);
  assert.equal(editor.currentRevision, 'b'.repeat(64));
});

test('inserting a step keeps its exact place in both the root and event run', async (t) => {
  const scenario = { ...clone(BASE), on_end: { steps: [
    { id: 'event_start', components: [{ type: 'scenario_complete' }] },
    { id: 'event_end', components: [{ type: 'scenario_complete' }] },
  ] } };
  const { editor, w } = await page(t, { 'base.json': scenario });
  const rootId = editor.generateUniqueId('step');
  w.document.querySelector('#step-card-start .insert-step-btn').click();
  const eventGroup = editor.scenarioData.editor_data.groups.find(group => group.event_key === 'on_end');
  assert.ok(eventGroup, 'the event run is represented by a group');
  const eventId = editor.generateUniqueId('step');
  w.document.getElementById('step-card-' + eventGroup.steps[0]).querySelector('.insert-step-btn').click();
  const output = editor.buildScenarioContent();
  assert.deepEqual(Array.from(output.steps, step => step.id), ['start', rootId, 'end']);
  assert.deepEqual(Array.from(output.on_end.steps, step => step.id), ['event_start', eventId, 'event_end']);
});

test('create actions place steps in the base run or the selected event group', async (t) => {
  const { editor, w } = await page(t, { 'events.json': {
    on_end: { steps: [{ id: 'farewell', components: [{ type: 'scenario_complete' }] }] },
  } });
  const group = editor.scenarioData.editor_data.groups.find(entry => entry.event_key === 'on_end');
  assert.ok(group);
  const baseId = editor.generateUniqueId('step');
  w.document.getElementById('navigator-add-step').click();
  const eventId = editor.generateUniqueId('step');
  w.document.querySelector(`[data-group-id="${group.id}"] .nav-add-step`).click();
  const result = editor.buildScenarioContent();
  assert.deepEqual(Array.from(result.steps, step => step.id), [baseId]);
  assert.deepEqual(Array.from(result.on_end.steps, step => step.id), ['farewell', eventId]);
});

test('component search keeps its input and creates the selected component with the keyboard', async (t) => {
  const { editor, w } = await page(t);
  const button = w.document.querySelector('#step-card-start .add-component-btn');
  button.querySelector('i').click();
  const picker = w.document.getElementById('add-component-menu');
  const search = picker.querySelector('.acm-search');
  assert.equal(w.document.activeElement, search);
  search.value = 'dungeon complete';
  search.setSelectionRange(3, 3);
  search.dispatchEvent(new w.Event('input', { bubbles: true }));
  assert.equal(picker.querySelector('.acm-search'), search);
  assert.equal(search.selectionStart, 3);
  search.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.equal(editor.findStep('start').components.at(-1).type, 'dungeon_complete');
  const newButton = w.document.querySelector('#step-card-start .add-component-btn');
  newButton.click();
  search.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(w.document.activeElement, newButton);
  assert.equal(newButton.getAttribute('aria-expanded'), 'false');
});

test('opening and editing independent event blocks preserves each run policy and metadata', async (t) => {
  const rootPolicy = { quorum: { min_participants: 2 } };
  const eventPolicy = { quorum: { min_participants: 3 } };
  const original = {
    ...clone(BASE), group_policy: rootPolicy, author_note: 'Root metadata',
    on_end: {
      steps: [{ id: 'start', components: [{ type: 'scenario_complete' }] }],
      group_policy: eventPolicy, author_note: 'Event metadata',
      editor_data: { notes: { purpose: 'Closing chapter' } },
    },
  };
  const { editor, posts } = await page(t, { 'scoped.json': original });
  editor.findStep('start').msg_info = 'Updated intro';
  await editor.saveScenario();
  const saved = posts.at(-1).content;
  assert.deepEqual(saved.group_policy, rootPolicy);
  assert.equal(saved.author_note, original.author_note);
  assert.deepEqual(saved.on_end.group_policy, eventPolicy);
  assert.equal(saved.on_end.author_note, original.on_end.author_note);
  assert.deepEqual(saved.on_end.editor_data.notes, original.on_end.editor_data.notes);
});

test('a visual group does not reorder authored steps on open, edit or rename', async (t) => {
  const scenario = {
    ...clone(BASE),
    editor_data: { groups: [{ id: 'later', name: 'Later', steps: ['end'] }] },
  };
  const { editor, posts } = await page(t, { 'ordered.json': scenario });
  editor.updateStepId(editor.findStep('start'), 'opening');
  editor.findStep('opening').msg_info = 'Updated intro';
  await editor.saveScenario();
  assert.deepEqual(posts.at(-1).content.steps.map(step => step.id), ['opening', 'end']);
  assert.equal(posts.at(-1).content.steps[0].components[0].next_step_id, 'end');
});

test('undo and redo wait while the component form is open', async (t) => {
  const { editor } = await page(t);
  const step = editor.scenarioData.steps[0];
  editor.commitHistorySnapshot();
  step.msg_info = 'changed';
  editor.dirty.markDirty();
  editor.commitHistorySnapshot();
  editor.openEditModal(step.id, step.components[0].component_id);
  assert.equal(editor.isModalOpen(), true);
  const index = editor.history.index;
  editor.undo();
  assert.equal(editor.history.index, index, 'the form would save over the restored step');
  assert.equal(editor.findStep('start').msg_info, 'changed');
  editor.closeModal();
  editor.undo();
  assert.equal(editor.findStep('start').msg_info, undefined);
});

test('an edit still waiting in the debounce reaches the save', async (t) => {
  const { editor, posts } = await page(t);
  const input = editor.editorContainer.querySelector('#step-card-start .msg-info-input');
  input.value = 'typed just now';
  input.dispatchEvent(new input.ownerDocument.defaultView.Event('input', { bubbles: true }));
  await editor.saveScenario();
  const saved = posts.find(post => post.content);
  assert.ok(saved, 'the file was saved');
  assert.equal(saved.content.steps[0].msg_info, 'typed just now');
});

test('the component form keeps unknown keys of list rows and the keep setting', async (t) => {
  const scenario = clone(BASE);
  scenario.steps[0].components = [{
    type: 'spawn_mobs', tag: 'wolves', keep: 'scenario', position: { x: 10, y: 20 }, radius: 100,
    mobs: [{ bot_id: 5, count: 2, level: 1, power: 1, boss: false, Debuffs: [], Behavior: [], drops: [], future_field: 'x' }]
  }];
  const { editor } = await page(t, { 'base.json': scenario });
  const comp = editor.scenarioData.steps[0].components[0];
  editor.openEditModal('start', comp.component_id);
  editor.saveModalChanges();
  assert.equal(editor.isModalOpen(), false);
  const saved = editor.findComponent('start', comp.component_id);
  assert.equal(saved.mobs[0].future_field, 'x');
  assert.equal(saved.keep, 'scenario');
});

test('the quick step settings keep the step card in sync', async (t) => {
  const { editor } = await page(t);
  const card = editor.editorContainer.querySelector('#step-card-start');
  editor.openStepQuickPopover('start', card.getBoundingClientRect());
  const qp = editor.quickPopover;
  const Event = card.ownerDocument.defaultView.Event;
  qp.msg.value = 'From the popover';
  qp.msg.dispatchEvent(new Event('input', { bubbles: true }));
  qp.delay.value = '7';
  qp.delay.dispatchEvent(new Event('input', { bubbles: true }));
  assert.equal(card.querySelector('.msg-info-input').value, 'From the popover');
  assert.equal(card.querySelector('.sc-step-objective').textContent, 'From the popover');
  assert.equal(card.querySelector('.step-delay-input').value, '7');
  assert.equal(editor.findStep('start').delay_s, 7);
  assert.equal(editor.findStep('start').delay, undefined);
  editor.closeStepQuickPopover();
});

test('example instructions appear in the editor and survive export', async (t) => {
  const example = { title: 'Dispatch rehearsal', focus: 'Reuse a briefing.', try: 'Test both routes.' };
  const { w, editor } = await page(t, { 'example.json': { ...clone(BASE), example } });
  const panel = w.document.getElementById('scenario-example');
  assert.equal(panel.hidden, false);
  assert.equal(panel.querySelector('h2').textContent, example.title);
  assert.equal(panel.querySelector('[data-example-try]').textContent, example.try);
  assert.deepEqual(clone(editor.buildScenarioContent().example), example);
  editor.loadScenarioData(clone(BASE), 'plain.json');
  assert.equal(panel.hidden, true);
});

test('expression fields share one variable scan per render and an edit refreshes it', async (t) => {
  const { editor } = await page(t);
  let scans = 0;
  const original = editor.collectScenarioVariables;
  editor.collectScenarioVariables = function () { scans++; return original.call(this); };
  editor.cachedScenarioVariables();
  editor.cachedScenarioVariables();
  assert.equal(scans, 1);
  editor.scenarioData.steps[0].msg_info = '${gold}';
  editor.dirty.markDirty();
  assert.ok(editor.cachedScenarioVariables().has('gold'), 'the edit is seen at once');
  assert.equal(scans, 2);
  await sleep(0);
  editor.cachedScenarioVariables();
  assert.equal(scans, 3, 'the next task scans again');
});

test('mob condition form preserves each condition through editing', async (t) => {
  const keys = ['all_dead', 'any_alive', 'not_spawned', 'spawned', 'hp_below_percent', 'hp_above_percent', 'count_alive_below'];
  const scenario = clone(BASE);
  scenario.steps[0].components = [
    { type: 'spawn_mobs', tag: 'wolves', keep: 'scenario', position: { x: 10, y: 20 }, mobs: [{ bot_id: 5, count: 1 }] },
    ...keys.map(key => ({ type: 'mob_condition', tag: 'wolves', [key]: (key.startsWith('hp_') || key === 'count_alive_below') ? 50 : true, future_field: 'kept' }))
  ];
  const { editor } = await page(t, { 'base.json': scenario });
  for (let i = 0; i < keys.length; i++) {
    const component = editor.scenarioData.steps[0].components[i + 1];
    editor.openEditModal('start', component.component_id);
    assert.equal(editor.modal.formContainer.querySelector('[name="_condition"]').value, keys[i]);
    editor.saveModalChanges();
    assert.equal(editor.isModalOpen(), false, keys[i]);
    assert.equal(component[keys[i]], (keys[i].startsWith('hp_') || keys[i] === 'count_alive_below') ? 50 : true);
    assert.equal(component.future_field, 'kept');
  }
});

test('all 49 mob condition transitions survive saving and reopening', async (t) => {
  const keys = ['all_dead', 'any_alive', 'not_spawned', 'spawned', 'hp_below_percent', 'hp_above_percent', 'count_alive_below'];
  const scenario = clone(BASE);
  scenario.steps[0].components = [
    { type: 'spawn_mobs', tag: 'wolves', keep: 'scenario', position: { x: 10, y: 20 }, mobs: [{ bot_id: 5, count: 1 }] },
    ...keys.flatMap(source => keys.map(target => ({
      type: 'mob_condition', tag: 'wolves', [source]: (source.startsWith('hp_') || source === 'count_alive_below') ? 37 : true,
      pass_step_id: 'end', future_field: `${source}/${target}`
    })))
  ];
  const { editor } = await page(t, { 'base.json': scenario });
  const total = keys.length * keys.length;
  for (let i = 0; i < total; i++) {
    const source = keys[Math.floor(i / keys.length)];
    const target = keys[i % keys.length];
    const component = editor.scenarioData.steps[0].components[i + 1];
    const label = `${source} -> ${target}`;
    editor.openEditModal('start', component.component_id);
    const form = editor.modal.formContainer;
    const select = form.querySelector('[name="_condition"]');
    assert.equal(select.value, source, label);
    select.value = target;
    select.dispatchEvent(new select.ownerDocument.defaultView.Event('change', { bubbles: true }));
    if ((target.startsWith('hp_') || target === 'count_alive_below')) {
      const input = form.querySelector(`[name="${target}"]`);
      input.value = '63';
      input.dispatchEvent(new input.ownerDocument.defaultView.Event('input', { bubbles: true }));
    }
    editor.saveModalChanges();
    assert.equal(editor.isModalOpen(), false, label);
    for (const key of keys) {
      if (key === target) assert.equal(component[key], (key.startsWith('hp_') || key === 'count_alive_below') ? 63 : true, label);
      else assert.equal(Object.hasOwn(component, key), false, `${label} retains ${key}`);
    }
    assert.equal(component.future_field, `${source}/${target}`, label);
    assert.equal(component.pass_step_id, 'end', label);
    assert.equal(Object.hasOwn(component, '_condition'), false, label);
    editor.openEditModal('start', component.component_id);
    assert.equal(editor.modal.formContainer.querySelector('[name="_condition"]').value, target, label);
    editor.closeModal();
  }
  const saved = clone(editor.buildScenarioContent());
  for (let i = 0; i < total; i++) {
    const target = keys[i % keys.length];
    const component = saved.steps[0].components[i + 1];
    assert.equal(component[target], (target.startsWith('hp_') || target === 'count_alive_below') ? 63 : true);
    assert.equal(component.future_field, `${keys[Math.floor(i / keys.length)]}/${target}`);
  }
  editor.loadScenarioData(saved, 'reloaded.json');
  for (let i = 0; i < total; i++) {
    const component = editor.scenarioData.steps[0].components[i + 1];
    const target = keys[i % keys.length];
    editor.openEditModal('start', component.component_id);
    assert.equal(editor.modal.formContainer.querySelector('[name="_condition"]').value, target);
    if ((target.startsWith('hp_') || target === 'count_alive_below')) {
      assert.equal(editor.modal.formContainer.querySelector(`[name="${target}"]`).value, '63');
    }
    editor.closeModal();
  }
});

test('world objectives switch modes in the form without stale settings or lost links', async t => {
  const scenario = clone(BASE);
  scenario.steps[0].components = [
    { type:'spawn_mobs', tag:'boss', keep:'scenario', position:{x:10,y:20}, mobs:[{bot_id:5,count:1}] },
    { type:'world_objective', mode:'defend', position:{x:10,y:20}, tag:'boss', radius:120, duration:12,
      timeout:60, fail_step_id:'::end', pass_step_id:'end', future_field:'kept' }
  ];
  const { editor } = await page(t, { 'base.json':scenario });
  const goal = editor.scenarioData.steps[0].components[1];
  for (const mode of ['escort', 'boss', 'defend']) {
    editor.openEditModal('start', goal.component_id);
    const form = editor.modal.formContainer;
    const input = key => form.querySelector('[name="'+key+'"]');
    const select = input('mode');
    select.value = mode;
    select.dispatchEvent(new select.ownerDocument.defaultView.Event('change', { bubbles:true }));
    assert.equal(!!input('radius'), mode !== 'boss');
    assert.equal(!!input('hp_target'), mode === 'boss');
    assert.equal(!!input('destination.x'), mode === 'escort');
    assert.equal(!!input('tag'), mode !== 'escort');
    if (mode !== 'escort') input('tag').value = 'boss';
    if (mode === 'boss') input('hp_target').value = '35';
    editor.saveModalChanges();
    assert.equal(editor.isModalOpen(), false, mode);
    assert.equal(goal.mode, mode);
    assert.equal(goal.hp_target, mode === 'boss' ? 35 : undefined);
    assert.equal('destination' in goal, mode === 'escort');
    assert.equal('duration' in goal, mode !== 'boss');
    assert.equal(goal.pass_step_id, 'end');
    assert.equal(goal.fail_step_id, '::end');
    assert.equal(goal.future_field, 'kept');
  }
});
