'use strict';
// Scenario actors: three components addressed by a tag of their own namespace
// (server: impl/components/actors.h, base/scenario_actors.h).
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
const plain = value => JSON.parse(JSON.stringify(value));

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
      { id: 'intro', components: [
        { component_id: 'a', type: 'actor_create', tag: 'guide', bot_id: 12, position: { x: 100, y: 200 } },
        { component_id: 'b', type: 'spawn_mobs', tag: 'wolves', mobs: [{ bot_id: 1, count: 1 }] }
      ] },
      { id: 'walk', components: [] },
      { id: 'side', components: [{ component_id: 'c', type: 'actor_create', tag: 'ghost', bot_id: 3 }] }
    ],
    triggers: [],
    editor_data: { groups: [] }
  };
  e.allComponentTypes = w.EditorCore.schemas.componentSchemas;
  e.componentTypes = e.allComponentTypes;
  // `side` is another run (event block): its actor does not exist in the base run
  e.getStepEventKey = id => (id === 'side' ? 'event' : '');
  e.translateText = text => text;
  return { w, e, schemas: w.EditorCore.schemas };
}

test('the three actor components live in their own category with an actor tag field', (t) => {
  const { schemas } = editor(t);
  const { componentSchemas, componentCategories } = schemas;
  assert.equal(componentCategories.actors, 'Actors');
  for (const type of ['actor_create', 'actor_action', 'actor_remove']) {
    assert.equal(componentSchemas[type].category, 'actors', type);
    assert.equal(componentSchemas[type].fields.tag.ui.tagKind, 'actor', type);
    assert.equal(componentSchemas[type].fields.tag.validate.required, true, type);
    assert.equal(componentSchemas[type].fields.follow_camera.default, false, type);
  }
  assert.equal(componentSchemas.actor_create.fields.tag.ui.tagRole, 'spawn');
  assert.equal(componentSchemas.actor_action.fields.tag.ui.tagRole, 'read');
  assert.equal(componentSchemas.actor_remove.fields.tag.ui.tagRole, 'read');
  // every scenario mode offers them
  for (const mode of Object.values(schemas.scenarioModeSchemas))
    for (const type of ['actor_create', 'actor_action', 'actor_remove']) assert.ok(mode.componentTypes.includes(type));
});

test('the actor tag input carries its kind so the picker lists actors, not mob groups', (t) => {
  const { w, schemas } = editor(t);
  const field = schemas.componentSchemas.actor_action.fields.tag;
  const out = w.EditorCore.FieldRenderer.renderField({ path: 'tag', field, data: { tag: 'guide' }, options: {} });
  assert.match(out, /data-scenario-tag="read"/);
  assert.match(out, /data-scenario-tag-kind="actor"/);
  const mob = w.EditorCore.FieldRenderer.renderField({ path: 'tag', field: schemas.componentSchemas.mob_condition.fields.tag, data: {}, options: {} });
  assert.doesNotMatch(mob, /data-scenario-tag-kind/);
});

test('tags are collected per kind: actors from actor_create, mobs from the mob spawners', (t) => {
  const { e } = editor(t);
  e.modal = { context: { stepId: 'walk' } };
  assert.deepEqual([...e.collectScenarioTags('actor').keys()], ['guide']);
  assert.deepEqual([...e.collectScenarioTags().keys()], ['wolves']);
  assert.equal(e.collectScenarioTags('actor').get('guide').where, '#1 intro');
  assert.deepEqual([...e.scenarioActorTags('event')], ['ghost']);
});

test('the server defaults are the form defaults', (t) => {
  const { schemas } = editor(t);
  const f = schemas.componentSchemas.actor_action.fields;
  // ScenarioActorActionComponent: action move_to, timeout 10, emote happy (2) for 2 s, emoticon exclamation (1)
  assert.equal(f.action.default, 'move_to');
  assert.equal(f.run.default, false);
  assert.equal(f.timeout.default, 10);
  assert.equal(f.emote_type.default, 2);
  assert.equal(f.duration.default, 2);
  assert.equal(f.emoticon_type.default, 1);
  // move_to waits by default; talk every 3 s; follow 64 px, catching up past 1200; fight within 400 px (actors.h ParseBehavior)
  assert.equal(f.wait.default, true);
  assert.equal(f.interval.default, 3);
  assert.equal(f.distance.default, 64);
  assert.equal(f.radius.default, 400);
  assert.equal(f.loop.default, true);
  assert.equal(f.behavior.default, 'idle');
  assert.equal(f.target.default, 'point');
  assert.equal(f.catch_up.default, 1200);
  assert.equal(f.fight.default, false);
  // the server's ParseAction list
  assert.deepEqual(plain(f.action.ui.options.map(o => o.value)).sort(),
    ['behavior', 'dialog', 'emote', 'emoticon', 'hammer_dialog', 'look_at', 'move_to', 'say', 'talk', 'teleport', 'wait_move']);
  // roles; fighting is a switch on top of any of them
  assert.deepEqual(plain(f.behavior.ui.options.map(o => o.value)), ['idle', 'patrol', 'follow']);
  assert.equal(f.behavior.label, 'Role');
});

test('each action, target and role shows only its own fields', (t) => {
  const { w, schemas } = editor(t);
  const shown = (type, data) => Object.entries(schemas.componentSchemas[type].fields)
    .filter(([key, field]) => w.EditorCore.FieldRenderer.renderField({ path: key, field, data: { type, ...data }, options: {} }))
    .map(([key]) => key).sort();
  const common = ['at', 'execution_time', 'execution_time_s', 'tag', 'action', 'follow_camera'];
  const own = {
    move_to: ['target', 'position', 'run', 'wait', 'timeout', 'on_move_timeout'], wait_move: [], teleport: ['target', 'position'],
    look_at: ['target', 'position'], say: ['text'], talk: ['lines', 'interval'], emote: ['emote_type', 'duration'],
    emoticon: ['emoticon_type'], dialog: ['dialog'], hammer_dialog: ['dialog'], behavior: ['behavior', 'fight']
  };
  for (const [action, keys] of Object.entries(own)) {
    assert.deepEqual(shown('actor_action', { action }), [...common, ...keys].sort(), action);
    // the renderer and the save pruning agree
    assert.deepEqual(plain(schemas.actorVisibleKeys({ type: 'actor_action', action })).sort(), [...common, ...keys].sort(), action);
  }
  // an actor or player target trades the point for a distance (a look needs none)
  assert.deepEqual(shown('actor_action', { action: 'move_to', target: 'actor' }),
    [...common, 'target', 'target_tag', 'distance', 'run', 'wait', 'timeout', 'on_move_timeout'].sort());
  assert.deepEqual(shown('actor_action', { action: 'teleport', target: 'player' }), [...common, 'target', 'distance'].sort());
  assert.deepEqual(shown('actor_action', { action: 'move_to', target: 'group' }), [...common, 'target', 'distance', 'run', 'wait', 'timeout', 'on_move_timeout'].sort());
  assert.deepEqual(shown('actor_action', { action: 'look_at', target: 'actor' }), [...common, 'target', 'target_tag'].sort());
  // roles, on the action and on the creation alike; the fight switch adds its own settings to any role
  const role = ['behavior', 'fight'];
  const fighting = ['fight_tag', 'radius', 'power'];
  assert.deepEqual(shown('actor_action', { action: 'behavior', behavior: 'patrol' }), [...common, ...role, 'points', 'loop', 'run'].sort());
  assert.deepEqual(shown('actor_action', { action: 'behavior', behavior: 'follow' }), [...common, ...role, 'target', 'distance', 'catch_up', 'run'].sort());
  assert.deepEqual(shown('actor_action', { action: 'behavior', behavior: 'follow', target: 'group', fight: true }),
    [...common, ...role, 'target', 'distance', 'catch_up', 'run', ...fighting].sort());
  assert.deepEqual(shown('actor_action', { action: 'behavior', behavior: 'idle', fight: true }), [...common, ...role, ...fighting].sort());
  const create = ['at', 'execution_time', 'execution_time_s', 'tag', 'bot_id', 'position', ...role, 'dialog', 'follow_camera'];
  assert.deepEqual(shown('actor_create', {}), create.sort());
  assert.deepEqual(shown('actor_create', { behavior: 'follow', target: 'actor' }), [...create, 'target', 'target_tag', 'distance', 'catch_up', 'run'].sort());
  assert.deepEqual(shown('actor_create', { fight: true }), [...create, ...fighting].sort());
  assert.deepEqual(shown('actor_create', { behavior: 'patrol', fight: true }), [...create, 'points', 'loop', 'run', ...fighting].sort());
});

test('a follower picks the group, a player or an actor, never a point', (t) => {
  const { w, schemas } = editor(t);
  const field = schemas.componentSchemas.actor_create.fields.target;
  const out = w.EditorCore.FieldRenderer.renderField({ path: 'target', field, data: { behavior: 'follow' }, options: {} });
  assert.doesNotMatch(out, /value="point"/);
  assert.match(out, /value="group"/);
  assert.match(out, /value="player"/);
  const walk = w.EditorCore.FieldRenderer.renderField({ path: 'target', field: schemas.componentSchemas.actor_action.fields.target, data: { action: 'move_to' }, options: {} });
  assert.match(walk, /value="point"/);
  // a saved follower without a target follows the group, like the server
  assert.equal(schemas.pruneActorComponent({ type: 'actor_create', tag: 'a', bot_id: 1, behavior: 'follow', target: 'point' }).target, 'group');
});

test('saving prunes what the chosen action, target and role do not read', (t) => {
  const { schemas } = editor(t);
  const prune = data => plain(schemas.pruneActorComponent(data));
  assert.deepEqual(prune({ type: 'actor_action', tag: 'a', action: 'move_to', target: 'actor', target_tag: 'b',
    position: { x: 1, y: 2 }, distance: 64, run: false, wait: false, timeout: 10, text: 'x', lines: [], behavior: 'idle', points: [] }),
  { type: 'actor_action', tag: 'a', action: 'move_to', target: 'actor', target_tag: 'b', distance: 64, run: false, wait: false, timeout: 10 });
  assert.deepEqual(prune({ type: 'actor_create', tag: 'a', bot_id: 1, position: { x: 0, y: 0 }, behavior: 'idle', points: [], loop: true,
    radius: 400, dialog: [], target: 'point', run: false, fight: false, catch_up: 1200 }), { type: 'actor_create', tag: 'a', bot_id: 1, position: { x: 0, y: 0 } });
  // a standing guard keeps its fight settings; an escort its target and catch-up too
  assert.deepEqual(prune({ type: 'actor_create', tag: 'a', bot_id: 1, behavior: 'idle', fight: true, fight_tag: '', radius: 300, power: 2, points: [] }),
    { type: 'actor_create', tag: 'a', bot_id: 1, fight: true, radius: 300, power: 2 });
  assert.deepEqual(prune({ type: 'actor_action', tag: 'a', action: 'behavior', behavior: 'follow', target: 'group', target_tag: 'x',
    distance: 96, catch_up: 0, run: true, fight: false, radius: 400, power: 1, position: { x: 1, y: 1 } }),
  { type: 'actor_action', tag: 'a', action: 'behavior', behavior: 'follow', target: 'group', distance: 96, catch_up: 0, run: true });
});

test('a new actor action carries only the fields of its default action', (t) => {
  const { e } = editor(t);
  const action = plain(e.createComponentDefaults('actor_action'));
  assert.deepEqual(Object.keys(action).sort(), ['action', 'execution_time', 'follow_camera', 'position', 'run', 'tag', 'target', 'timeout', 'type', 'wait']);
  const create = plain(e.createComponentDefaults('actor_create'));
  assert.equal('dialog' in create, false);
  assert.deepEqual(create.position, { x: 0, y: 0 });
});

test('validation: tag, bot, action needs and an actor created in the same run', (t) => {
  const { e } = editor(t);
  const step = { id: 'walk' };
  const issue = c => plain(e.componentFieldError(c, step));
  assert.deepEqual(issue({ type: 'actor_create', tag: '' , bot_id: 1 }), ['tag', 'Enter an actor tag.']);
  assert.deepEqual(issue({ type: 'actor_create', tag: 'bad tag', bot_id: 1 }), ['tag', 'Use up to 48 Latin letters, digits or _ in a tag.']);
  assert.deepEqual(issue({ type: 'actor_create', tag: 'guide2', bot_id: 0 }), ['bot_id', 'Choose a bot.']);
  assert.equal(issue({ type: 'actor_create', tag: 'guide2', bot_id: 5 }), null);
  assert.deepEqual(issue({ type: 'actor_create', tag: 'guide2', bot_id: 5, dialog: [{ speaker: 'actor', text: ' ' }] }),
    ['dialog.0.text', 'Enter the line or remove it.']);

  assert.equal(issue({ type: 'actor_action', tag: 'guide', action: 'move_to', position: { x: 1, y: 2 } }), null);
  assert.deepEqual(issue({ type: 'actor_action', tag: 'ghost', action: 'move_to' }), ['tag', 'No actor is created with “ghost” in this run.']);
  // a mob tag is not an actor
  assert.deepEqual(issue({ type: 'actor_remove', tag: 'wolves' }), ['tag', 'No actor is created with “wolves” in this run.']);
  assert.equal(issue({ type: 'actor_remove', tag: 'guide' }), null);
  assert.deepEqual(issue({ type: 'actor_action', tag: 'guide', action: 'fly' }), ['action', 'Choose an action.']);
  assert.deepEqual(issue({ type: 'actor_action', tag: 'guide', action: 'say', text: '' }), ['text', 'Enter the text.']);
  assert.deepEqual(issue({ type: 'actor_action', tag: 'guide', action: 'dialog', dialog: [] }), ['dialog', 'Add at least one line.']);
  assert.deepEqual(issue({ type: 'actor_action', tag: 'guide', action: 'dialog', dialog: [{ speaker: 'bard', text: 'x' }] }),
    ['dialog.0.speaker', 'Choose who speaks.']);
  assert.equal(issue({ type: 'actor_action', tag: 'guide', action: 'dialog', dialog: [{ speaker: 'player', text: 'Okay.' }] }), null);
  assert.deepEqual(issue({ type: 'actor_action', tag: 'guide', action: 'move_to', timeout: 1.5 }),
    ['timeout', 'Enter a timeout in whole seconds from 0 to 999999.']);
  // targets: an actor target needs an existing actor, the distance its server range
  assert.deepEqual(issue({ type: 'actor_action', tag: 'guide', action: 'move_to', target: 'actor' }), ['target_tag', 'Choose the target actor.']);
  assert.deepEqual(issue({ type: 'actor_action', tag: 'guide', action: 'move_to', target: 'actor', target_tag: 'ghost' }),
    ['target_tag', 'No actor is created with “ghost” in this run.']);
  assert.equal(issue({ type: 'actor_action', tag: 'guide', action: 'move_to', target: 'actor', target_tag: 'guide', distance: 80, wait: false }), null);
  assert.deepEqual(issue({ type: 'actor_action', tag: 'guide', action: 'teleport', target: 'player', distance: 10 }),
    ['distance', 'Enter a distance from 24 to 2000.']);
  // talk: lines with a text, speakers that exist, a whole interval
  assert.deepEqual(issue({ type: 'actor_action', tag: 'guide', action: 'talk', lines: [] }), ['lines', 'Add at least one line.']);
  assert.deepEqual(issue({ type: 'actor_action', tag: 'guide', action: 'talk', lines: [{ tag: '', text: '' }] }),
    ['lines.0.text', 'Enter the line or remove it.']);
  assert.deepEqual(issue({ type: 'actor_action', tag: 'guide', action: 'talk', lines: [{ tag: 'wolves', text: 'Hi' }] }),
    ['lines.0.tag', 'No actor is created with “wolves” in this run.']);
  assert.deepEqual(issue({ type: 'actor_action', tag: 'guide', action: 'talk', lines: [{ text: 'Hi' }], interval: 0 }),
    ['interval', 'Enter whole seconds from 1 to 60.']);
  assert.equal(issue({ type: 'actor_action', tag: 'guide', action: 'talk', lines: [{ text: 'Hi', emoticon: 2 }, { tag: 'guide', text: 'Yes' }], interval: 2 }), null);
  // behaviours
  assert.deepEqual(issue({ type: 'actor_action', tag: 'guide', action: 'behavior', behavior: 'dance' }), ['behavior', 'Choose a role.']);
  assert.equal(issue({ type: 'actor_action', tag: 'guide', action: 'behavior', behavior: 'follow', target: 'group', fight: true, fight_tag: 'wolves' }), null);
  assert.deepEqual(issue({ type: 'actor_action', tag: 'guide', action: 'behavior', behavior: 'follow', target: 'group', catch_up: -5 }),
    ['catch_up', 'Enter a distance from 0 to 10000.']);
  assert.equal(issue({ type: 'actor_action', tag: 'guide', action: 'move_to', target: 'group', distance: 100 }), null);
  assert.deepEqual(issue({ type: 'actor_create', tag: 'g2', bot_id: 5, behavior: 'patrol', points: [] }), ['points', 'Add at least one patrol point.']);
  assert.deepEqual(issue({ type: 'actor_create', tag: 'g2', bot_id: 5, behavior: 'patrol', points: [{ position: { x: 0, y: 0 }, wait: -1 }] }),
    ['points.0.wait', 'Enter whole seconds from 0 to 3600.']);
  assert.deepEqual(issue({ type: 'actor_create', tag: 'g2', bot_id: 5, behavior: 'follow', target: 'actor' }), ['target_tag', 'Choose the target actor.']);
  assert.equal(issue({ type: 'actor_create', tag: 'g2', bot_id: 5, behavior: 'follow', target: 'player', distance: 100 }), null);
  assert.deepEqual(issue({ type: 'actor_create', tag: 'g2', bot_id: 5, fight: true, fight_tag: 'bears' }),
    ['fight_tag', 'No mob group is tagged “bears” in this run.']);
  assert.equal(issue({ type: 'actor_create', tag: 'g2', bot_id: 5, fight: true, fight_tag: 'wolves', radius: 500, power: 3 }), null);
  assert.deepEqual(issue({ type: 'actor_create', tag: 'g2', bot_id: 5, behavior: 'patrol', points: [{ position: { x: 0, y: 0 } }], fight: true, radius: 10 }),
    ['radius', 'Enter a radius from 64 to 3000.']);
  // fight settings of a role that does not fight are not checked (saving drops them)
  assert.equal(issue({ type: 'actor_create', tag: 'g2', bot_id: 5, fight_tag: 'bears', radius: 10 }), null);
  // a dialogue line of another actor needs that actor
  assert.deepEqual(issue({ type: 'actor_create', tag: 'g2', bot_id: 5, dialog: [{ speaker: 'actor', tag: 'nobody', text: 'Hi' }] }),
    ['dialog.0.tag', 'No actor is created with “nobody” in this run.']);
  // the actor of another run does exist there
  assert.equal(plain(e.componentFieldError({ type: 'actor_remove', tag: 'ghost' }, { id: 'side' })), null);
});

test('saving the whole scenario stops at an action on a missing actor', (t) => {
  const { e } = editor(t);
  e.showToast = () => {};
  e.componentAllowedInMode = () => true;
  e.variableError = () => '';
  e.scenarioData.steps[1].components.push({ component_id: 'd', type: 'actor_action', tag: 'guide', action: 'look_at', position: { x: 0, y: 0 } });
  assert.equal(e.validateComponentsForSave(), true);
  e.scenarioData.steps[1].components.push({ component_id: 'e', type: 'actor_remove', tag: 'nobody' });
  assert.equal(e.validateComponentsForSave(), false);
});

test('summaries name the actor and what it does', (t) => {
  const { e } = editor(t);
  e.escapeHtml = value => String(value ?? '');
  const summary = data => e.getComponentSummary ? e.getComponentSummary(data) : e.formatComponentSummary(data);
  assert.match(summary({ type: 'actor_create', tag: 'guide', bot_id: 12, position: { x: 1, y: 2 }, dialog: [{}, {}] }), /guide.*12.*Dialogue: 2/);
  assert.match(summary({ type: 'actor_action', tag: 'guide', action: 'move_to', run: true, position: { x: 5, y: 6 } }), /guide.*Runs to.*5, 6/);
  assert.match(summary({ type: 'actor_action', tag: 'guide', action: 'say', text: 'Hi' }), /Says “Hi”/);
  assert.match(summary({ type: 'actor_action', tag: 'guide', action: 'move_to', target: 'actor', target_tag: 'smith', wait: false }), /Walks to <b>smith<\/b> · in the background/);
  assert.match(summary({ type: 'actor_action', tag: 'guide', action: 'talk', lines: [{}, {}, {}], interval: 2 }), /Talk: 3 line\(s\), every 2 sec\./);
  assert.match(summary({ type: 'actor_action', tag: 'guide', action: 'behavior', behavior: 'follow', target: 'group', fight: true, fight_tag: 'wolves' }),
    /Follows the group · fights <b>wolves<\/b>/);
  assert.match(summary({ type: 'actor_create', tag: 'guard', bot_id: 3, fight: true }), /Bot <b>3<\/b>.* · fights the scenario mobs$/);
  assert.match(summary({ type: 'actor_action', tag: 'guide', action: 'move_to', target: 'group' }), /Walks to the group/);
  assert.match(summary({ type: 'actor_create', tag: 'guide', bot_id: 3, behavior: 'patrol', points: [{}, {}], loop: false }), /Patrols 2 point\(s\) back and forth/);
  assert.doesNotMatch(summary({ type: 'actor_create', tag: 'guide', bot_id: 3 }), /Stands/);
  assert.match(summary({ type: 'actor_remove', tag: 'guide' }), /guide.*Remove actor/);
  // an untagged component (still being filled in) has no dangling separator
  assert.match(summary({ type: 'actor_action', tag: '', action: 'look_at', position: { x: 0, y: 0 } }), /^Looks at/);
});

test('the save API knows the actor component types', () => {
  const php = read('api/scenario-files.php');
  for (const type of ['actor_create', 'actor_action', 'actor_remove']) assert.match(php, new RegExp(`'${type}',`));
});

test('an older blueprint with the role «fight» opens as a standing fighter', (t) => {
  const { schemas } = editor(t);
  const old = { type: 'actor_create', tag: 'guard', bot_id: 3, behavior: 'fight', fight_tag: 'wolves' };
  assert.equal(schemas.normalizeComponent(old), true);
  assert.deepEqual(plain(old), { type: 'actor_create', tag: 'guard', bot_id: 3, behavior: 'idle', fight: true, fight_tag: 'wolves' });
});

test('actor timeout policy, formula and camera survive the form without leaking into other actions', (t) => {
  const { w, e, schemas } = editor(t);
  const move = { type: 'actor_action', tag: 'guide', action: 'move_to', timeout: '10 + players',
    on_move_timeout: 'stop', follow_camera: true, camera_smooth: false };
  assert.equal(e.componentFieldError(move, { id: 'walk' }), null);
  const camera = schemas.componentSchemas.actor_action.fields.camera_smooth;
  assert.match(w.EditorCore.FieldRenderer.renderField({ path: 'camera_smooth', field: camera, data: move, options: {} }), /name="camera_smooth"/);
  assert.deepEqual(plain(schemas.pruneActorComponent({ ...move })), move);
  assert.deepEqual(plain(schemas.pruneActorComponent({ ...move, action: 'say', follow_camera: false, text: 'Ready' })),
    { type: 'actor_action', tag: 'guide', action: 'say', follow_camera: false, text: 'Ready' });
  assert.equal(e.componentFieldError({ type: 'actor_action', tag: 'guide', action: 'hammer_dialog' }, { id: 'walk' }), null);
});

test('the actor directory lists re-creations, references and missing declarations in its block', (t) => {
  const { w } = editor(t);
  w.eval(read('editor-core/scenario/scenario-actors-panel.js'));
  const directory = w.EditorCore.ScenarioActorsPanel;
  const creation = { type: 'actor_create', tag: 'guide' };
  const walk = { type: 'actor_action', tag: 'guard', action: 'move_to', target: 'actor', target_tag: 'guide' };
  const steps = [{ id: 'one', components: [creation] }, { id: 'two', components: [walk, { ...creation }] }];
  const actors = directory.collect(steps);
  assert.deepEqual(plain(actors.get('guide').uses.map(({ step, direct }) => [step.id, direct])),
    [['one', true], ['two', false], ['two', true]]);
  assert.equal(actors.get('guard').created, false);
  assert.equal(directory.freeTag(directory.collect([{ id: 'one', components: [
    { type: 'actor_action', tag: 'actor', target: 'actor', target_tag: 'actor_2' },
  ] }])), 'actor_3');
});

test('renaming updates actor-specific references without changing an identically tagged mob or other run', (t) => {
  const { w, e } = editor(t);
  w.eval(read('editor-core/scenario/scenario-actors-panel.js'));
  const directory = w.EditorCore.ScenarioActorsPanel;
  const [main, walk, event] = e.scenarioData.steps;
  event.components[0].tag = 'guide';
  const dialogue = [{ speaker: 'actor', tag: 'guide', text: 'Ready' }, { speaker: 'player', tag: 'guide', text: 'Okay' }];
  const talk = { type: 'actor_action', tag: 'companion', action: 'talk', lines: [{ tag: 'guide', text: 'Here' }] };
  const move = { type: 'actor_action', tag: 'companion', action: 'move_to', target: 'actor', target_tag: 'guide' };
  const remove = { type: 'actor_remove', tag: 'guide' };
  const mob = { type: 'spawn_mobs', tag: 'guide' };
  walk.components = [talk, move, remove, mob, { type: 'actor_action', tag: 'guide', action: 'dialog', dialog: dialogue }];
  const scope = [main, walk];

  assert.equal(directory.rename(scope, 'guide', 'companion'), 'exists');
  assert.equal(directory.rename(scope, 'guide', 'with space'), 'invalid');
  assert.equal(directory.rename(scope, 'guide', 'scout'), '');
  assert.equal(main.components[0].tag, 'scout');
  assert.equal(move.target_tag, 'scout');
  assert.equal(remove.tag, 'scout');
  assert.equal(talk.lines[0].tag, 'scout');
  assert.deepEqual(dialogue.map(line => line.tag), ['scout', 'guide']);
  assert.equal(mob.tag, 'guide');
  assert.equal(event.components[0].tag, 'guide');
});

test('switching actor actions keeps unsaved lines until the user commits another action', (t) => {
  const { w, e, schemas } = editor(t);
  const fields = schemas.componentSchemas.actor_action.fields;
  const container = w.document.createElement('div');
  const talk = { type: 'actor_action', tag: 'guide', action: 'talk', lines: [{ text: 'Ready' }] };
  e.modal = { formContainer: container, context: { data: talk } };
  const display = (data) => {
    container.innerHTML = `<form>${w.EditorCore.FieldRenderer.renderFields({ fields, data })}</form>`;
  };
  display(talk);
  container.querySelector('[name="action"]').value = 'move_to';
  const moving = e.collectModalFormData();
  display(moving);
  assert.equal(container.querySelector('[data-list-container="lines"]'), null);
  container.querySelector('[name="action"]').value = 'talk';
  assert.equal(e.collectModalFormData().lines[0].text, 'Ready');
  assert.equal(schemas.pruneActorComponent(moving).lines, undefined);
});

test('action «behavior» needs a role, as the server does', (t) => {
  const { e } = editor(t);
  const issue = c => plain(e.componentFieldError({ type: 'actor_action', tag: 'guide', action: 'behavior', ...c }, { id: 'walk' }));
  assert.deepEqual(issue({}), ['behavior', 'Set a role: without one the server skips this action.']);
  assert.equal(issue({ fight: true }), null);
  assert.equal(issue({ behavior: 'idle' }), null);
});

test('actor tags are trimmed everywhere the server compares them', (t) => {
  const { schemas } = editor(t);
  const talk = { type: 'actor_action', tag: ' guide', action: 'talk', target: 'actor', target_tag: 'ally ',
    lines: [{ tag: 'elder ', text: 'a ' }] };
  assert.equal(schemas.normalizeComponent(talk), true);
  assert.deepEqual(plain(talk), { type: 'actor_action', tag: 'guide', action: 'talk', target: 'actor', target_tag: 'ally',
    lines: [{ tag: 'elder', text: 'a ' }] });
  assert.equal(schemas.normalizeComponent(talk), false);
  const create = { type: 'actor_create', tag: 'guard', bot_id: 1, fight: true, fight_tag: 'wolves ', dialog: [{ tag: ' guard', text: 'x' }] };
  assert.equal(schemas.normalizeComponent(create), true);
  assert.deepEqual([create.fight_tag, create.dialog[0].tag], ['wolves', 'guard']);
});

test('applying a new actor checks it as part of its run, so it may name itself', (t) => {
  const { w, e } = editor(t);
  const issues = [];
  Object.assign(e, { showComponentFieldError: issue => issues.push(plain(issue)), showToast() {}, renderAll() {},
    closeModal() {}, dirty: { markDirty() {} }, findStep: id => e.scenarioData.steps.find(step => step.id === id) });
  e.collectModalFormData = () => ({ type: 'actor_create', component_id: 'n', tag: 'herald ', bot_id: 5,
    dialog: [{ speaker: 'actor', tag: 'herald', text: 'Hear!' }] });
  const draft = { type: 'actor_create', component_id: 'n' };
  e.modal = { formContainer: w.document.createElement('div'), context: { stepId: 'walk', componentId: 'n', data: {}, draft } };
  e.saveModalChanges();
  assert.deepEqual(issues, []);
  assert.deepEqual(plain(e.scenarioData.steps[1].components.map(c => [c.tag, c.dialog[0].tag])), [['herald', 'herald']]);
});

test('tag lists are scanned once per task and are fresh on the next one', async (t) => {
  const { e } = editor(t);
  const first = e.collectScenarioTags('actor');
  assert.equal(e.collectScenarioTags('actor'), first);
  assert.notEqual(e.collectScenarioTags('mob'), first);
  e.scenarioData.steps[1].components.push({ type: 'actor_create', tag: 'late', bot_id: 1 });
  await null;
  assert.ok(e.collectScenarioTags('actor').has('late'));
});

test('Ctrl+S in the actors dialog closes it and saves the scenario', (t) => {
  const { e } = editor(t);
  const calls = [];
  e.actorPanel = { open: true, close: () => calls.push('close') };
  e.embed = { enabled: false };
  e.saveScenario = () => calls.push('save');
  const press = key => e.handleGlobalKeydown({ key, ctrlKey: true, preventDefault: () => calls.push('prevent') });
  press('s');
  assert.deepEqual(calls, ['prevent', 'close', 'save']);
  press('z');
  assert.equal(calls.length, 3);
});

test('the actors dialog opens where the author is and keeps the choice until they move on', (t) => {
  const { w, e } = editor(t);
  w.eval(read('editor-core/scenario/scenario-actors-panel.js'));
  const from = html.indexOf('<dialog id="sc-actors-dialog"');
  w.document.body.innerHTML = html.slice(from, html.indexOf('</dialog>', from) + 9) + '<button></button>';
  const dialog = w.document.querySelector('dialog');
  dialog.showModal = () => { dialog.open = true; };
  const button = w.document.body.lastElementChild;
  e.getEventStyle = () => ({ label: 'Event' });
  w.EditorCore.ScenarioActorsPanel.mount(e, dialog, [button]);
  const step = dialog.querySelector('[data-actors-step]');
  const reopen = () => { dialog.open = false; button.click(); return step.value; };
  e._activeNavStepId = 'walk';
  assert.equal(reopen(), 'walk');
  step.value = 'intro';
  assert.equal(reopen(), 'intro');
  e._activeNavStepId = 'side';
  assert.equal(reopen(), 'side');
  Object.assign(e, { viewMode: 'graph', blueprint: { selected: new Set(['walk']) } });
  assert.equal(reopen(), 'walk');
  e.blueprint.selected.clear();
  assert.equal(reopen(), 'walk');
});

const validActors = [
  { type: 'actor_create', tag: 'a', bot_id: 1 },
  { type: 'actor_create', tag: 'a', bot_id: 1, position: { x: 1, y: 2.5 }, behavior: 'patrol', loop: false,
    points: [{ position: { x: 0, y: 0 }, wait: 2 }, {}], fight: true, fight_tag: '', radius: 500, power: '5 + players' },
  { type: 'actor_create', tag: 'a', bot_id: 1, behavior: 'fight', dialog: [{ speaker: 'author', text: 'Hi' }] },
  { type: 'actor_action', tag: 'a', timeout: '10 + players', on_move_timeout: 'stop', camera_smooth: false },
  { type: 'actor_action', tag: 'a', action: 'behavior', behavior: 'follow', target: 'group', catch_up: 0 },
  { type: 'actor_action', tag: 'a', action: 'behavior', fight: true },
  { type: 'actor_action', tag: 'a', action: 'hammer_dialog', dialog: [] },
  { type: 'actor_action', tag: 'a', action: 'talk', lines: [{ tag: 'b', text: 'Hi', emoticon: -1 }] },
  { type: 'actor_remove', tag: 'a' },
];
// the server's constructor throws on each, so the component would silently drop out of its step
const brokenActors = [
  [{ type: 'actor_create', tag: 'a' }, 'bot_id'],
  [{ type: 'actor_create', tag: '', bot_id: 1 }, 'tag'],
  [{ type: 'actor_create', tag: 'a', bot_id: 1, position: { x: 1 } }, 'position'],
  [{ type: 'actor_create', tag: 'a', bot_id: 1, behavior: 'patrol' }, 'points'],
  [{ type: 'actor_create', tag: 'a', bot_id: 1, behavior: 'sleep' }, 'behavior'],
  [{ type: 'actor_create', tag: 'a', bot_id: 1, power: '1 +' }, 'power'],
  [{ type: 'actor_action', tag: 'a', action: 'fly' }, 'action'],
  [{ type: 'actor_action', tag: 'a', action: 'say' }, 'text'],
  [{ type: 'actor_action', tag: 'a', action: 'talk', lines: [{ text: '' }] }, 'lines'],
  [{ type: 'actor_action', tag: 'a', action: 'dialog', dialog: [{ speaker: 'bard', text: 'x' }] }, 'dialog[0].speaker'],
  [{ type: 'actor_action', tag: 'a', action: 'behavior' }, 'behavior'],
  [{ type: 'actor_action', tag: 'a', target: 'actor' }, 'target_tag'],
  [{ type: 'actor_action', tag: 'a', action: 'emote', duration: '3' }, 'duration'],
  [{ type: 'actor_remove', tag: 'a', follow_camera: 1 }, 'follow_camera'],
];

test('the save API rejects exactly what the server would skip', (t) => {
  const cases = [...validActors, ...brokenActors.map(([component]) => component),
    { type: 'actor_create', tag: 'старый страж', bot_id: 1 }];
  const result = require('node:child_process').spawnSync('php', ['-r', `
    require 'api/scenario-files.php';
    $out = [];
    foreach (json_decode(<<<'JSON'
    ${JSON.stringify(cases)}
    JSON, true) as $component) {
      $r = scenario_validate_content(['steps' => [['id' => 's', 'components' => [$component]]]]);
      $pick = fn($list) => array_values(array_map(fn($x) => str_replace('content.steps[0].components[0].', '', $x['field']),
        array_filter($list, fn($x) => str_contains($x['field'], '.components[0].'))));
      $out[] = [$pick($r['errors']), array_column($r['warnings'], 'code')];
    }
    echo json_encode($out);
  `], { cwd: root, encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') return t.skip('PHP CLI unavailable');
  assert.equal(result.status, 0, result.stderr);
  const checked = JSON.parse(result.stdout);
  validActors.forEach((component, i) => assert.deepEqual(checked[i][0], [], JSON.stringify(component)));
  brokenActors.forEach(([component, field], i) =>
    assert.deepEqual(checked[validActors.length + i][0], [field], JSON.stringify(component)));
  // a tag the game accepts but the editor does not is only a warning
  assert.deepEqual(checked.at(-1), [[], ['invalid_actor_tag']]);
});

// Conversations between several actors: speaker lists, the cast of the scene, chat-like typing.
function cast(t) {
  const context = editor(t);
  const { w, e } = context;
  w.eval(read('editor-core/scenario/scenario-actors-panel.js'));
  e.scenarioData.steps = [
    { id: 'intro', components: [
      { type: 'actor_create', tag: 'guide', bot_id: 12 }, { type: 'actor_create', tag: 'elder', bot_id: 4 }
    ] },
    { id: 'camp', components: [
      { type: 'actor_create', tag: 'smith', bot_id: 1 }, { type: 'actor_create', tag: 'herbalist', bot_id: 2 }
    ] },
    { id: 'walk', components: [] },
    { id: 'side', components: [{ type: 'actor_create', tag: 'ghost', bot_id: 3 }] }
  ];
  return context;
}

test('«who speaks» lists the actors of the run; the own actor stays implicit', (t) => {
  const { w, schemas } = editor(t);
  const options = (data, value, actorTags) => plain(schemas.actorSpeakerOptions(data, { value, renderOptions: { actorTags } }));
  assert.deepEqual(options({ tag: 'smith' }, '', ['herbalist', 'smith']),
    [{ value: '', label: 'smith' }, { value: 'herbalist', label: 'herbalist' }]);
  // a tag written out stays written; one nobody creates is kept and marked, as text
  assert.deepEqual(options({ tag: 'smith' }, 'smith', ['smith']), [{ value: 'smith', label: 'smith' }]);
  assert.deepEqual(options({ tag: 'smith' }, 'a<b', ['smith']).at(-1), { value: 'a<b', label: 'a&#60;b ⚠' });
  assert.deepEqual(options({ tag: '' }, '', ['smith'])[0], { value: '', label: '—' });

  // the lists of a form get them; a player's line in a dialogue window names no actor
  const fields = schemas.componentSchemas.actor_action.fields;
  const out = w.EditorCore.FieldRenderer.renderFields({ fields, options: { actorTags: ['smith', 'herbalist'] },
    data: { type: 'actor_action', tag: 'smith', action: 'talk', lines: [{ text: 'Hi' }, { tag: 'herbalist', text: 'Yo' }] } });
  assert.match(out, /<select[^>]*name="lines\.1\.tag"/);
  assert.match(out, /<option value="herbalist" selected>herbalist<\/option>/);
  const dialog = w.EditorCore.FieldRenderer.renderFields({ fields, options: { actorTags: ['smith'] },
    data: { type: 'actor_action', tag: 'smith', action: 'dialog', dialog: [{ speaker: 'actor', text: 'a' }, { speaker: 'player', text: 'b' }] } });
  assert.match(dialog, /name="dialog\.0\.tag"/);
  assert.doesNotMatch(dialog, /name="dialog\.1\.tag"/);
});

test('a new conversation takes the two actors closest to the step, the first created opens', (t) => {
  const { w, e } = cast(t);
  const seed = (stepId, tag = '') => {
    const talk = { type: 'actor_action', ...(tag ? { tag } : {}) };
    e.seedTalk(talk, stepId);
    return plain([talk.tag, ...talk.lines.map(line => line.tag)]);
  };
  assert.deepEqual(plain(e.actorsNear('walk')), ['herbalist', 'smith', 'elder', 'guide']);
  assert.deepEqual(seed('walk'), ['smith', 'smith', 'herbalist']);
  assert.deepEqual(seed('intro'), ['guide', 'guide', 'elder']);
  // the actor chosen in the «Actors» window speaks first, the closest other one answers
  assert.deepEqual(seed('walk', 'guide'), ['guide', 'guide', 'herbalist']);
  // a removed actor has left the scene; other runs have their own actors
  e.scenarioData.steps[2].components.push({ type: 'actor_remove', tag: 'herbalist' });
  assert.deepEqual(seed('walk'), ['elder', 'elder', 'smith']);
  assert.deepEqual(seed('side'), ['ghost', 'ghost']);
  assert.equal(w.EditorCore.ScenarioActorsPanel.nearby([], 'gone', ['a']).join(), 'a');
});

test('the next line is the reply of the one talked to', (t) => {
  const { w } = cast(t);
  const { nextLine } = w.EditorCore.ScenarioActorsPanel;
  const talk = { tag: 'smith', lines: [{ text: 'a' }, { tag: 'herbalist', text: 'b' }] };
  assert.equal(nextLine(talk, 'lines', 1).tag, 'smith');
  assert.equal(nextLine(talk, 'lines', 0).tag, 'herbalist');
  // one voice so far: somebody of the run answers
  assert.equal(nextLine({ tag: 'smith', lines: [{ text: 'a' }] }, 'lines', 0, ['smith', 'guide']).tag, 'guide');
  const dialog = { dialog: [{ speaker: 'actor', text: 'a' }, { speaker: 'player', text: 'b' }] };
  assert.deepEqual(plain(nextLine(dialog, 'dialog', 1)), { speaker: 'actor', text: '' });
  assert.deepEqual(plain(nextLine(dialog, 'dialog', 0)), { speaker: 'actor', text: '' });
});

test('chat lines are typed like a chat: Enter adds the reply, Alt+↑ moves a line', (t) => {
  const { w, e, schemas } = cast(t);
  const fields = schemas.componentSchemas.actor_action.fields;
  const container = w.document.createElement('div');
  w.document.body.append(container);
  e.findStep = id => e.scenarioData.steps.find(step => step.id === id);
  e.renderModalForm = (data) => {
    container.innerHTML = `<form>${w.EditorCore.FieldRenderer.renderFields({ fields, data, options: { actorTags: e.actorRoster('walk') } })}</form>`;
  };
  const data = { type: 'actor_action', tag: 'smith', action: 'talk', lines: [{ text: '' }] };
  e.modal = { formContainer: container, context: { stepId: 'walk', data } };
  e.renderModalForm(data);
  const field = index => container.querySelector(`[name="lines.${index}.text"]`);
  const press = (index, key, altKey = false) => e.handleTalkLineKey({ key, altKey, target: field(index), preventDefault() {} });
  const lines = () => plain(e.collectModalFormData().lines.map(line => `${line.tag || 'own'}:${line.text}`));

  press(0, 'Enter'); // nothing to answer yet
  assert.deepEqual(lines(), ['own:']);
  field(0).value = 'Hi';
  press(0, 'Enter');
  assert.deepEqual(lines(), ['own:Hi', 'herbalist:']);
  assert.equal(w.document.activeElement, field(1));
  field(1).value = 'Yo';
  press(1, 'Enter');
  assert.deepEqual(lines(), ['own:Hi', 'herbalist:Yo', 'smith:']);
  press(0, 'Enter'); // an existing next line only gets the cursor
  assert.equal(w.document.activeElement, field(1));
  press(1, 'ArrowUp', true);
  assert.deepEqual(lines(), ['herbalist:Yo', 'own:Hi', 'smith:']);
});

test('blank lines left at the end are not saved, nor are default line values', (t) => {
  const { schemas } = editor(t);
  const talk = { type: 'actor_action', tag: 'a', action: 'talk', interval: 3, lines: [
    { tag: '', text: 'x', emoticon: -1 }, { tag: 'b', text: '', emoticon: 2 }, { tag: 'b', text: ' ' }, { tag: '', text: '' }
  ] };
  assert.deepEqual(plain(schemas.pruneActorComponent(talk)).lines, [{ text: 'x' }, { tag: 'b', text: '', emoticon: 2 }]);
  const single = { type: 'actor_action', tag: 'a', action: 'talk', lines: [{ text: '' }] };
  assert.equal(schemas.pruneActorComponent(single).lines.length, 1);
});

test('a talk summary names who talks with whom and quotes the first line', (t) => {
  const { e } = editor(t);
  e.escapeHtml = value => String(value ?? '');
  const summary = e.getComponentSummary({ type: 'actor_action', tag: 'smith', action: 'talk', interval: 3,
    lines: [{ text: 'Steel first' }, { tag: 'herbalist', text: 'Herbs' }] });
  assert.match(summary, /^<b>smith<\/b> ↔ <b>herbalist<\/b> · Talk: 2 line\(s\), every 3 sec\. · <span class="sc-quote">Steel first<\/span>$/);
});

test('a copied «Create actor» is one more actor, two tiles to the right', (t) => {
  const { e } = cast(t);
  const toasts = [];
  const step = e.scenarioData.steps[1];
  step.components[0] = { component_id: 's', type: 'actor_create', tag: 'smith', bot_id: 1, position: { x: 100, y: 40 },
    dialog: [{ speaker: 'actor', tag: 'smith', text: 'Hm' }] };
  Object.assign(e, { showToast: message => toasts.push(message), translateText: (text, args) => text.replace('{0}', args?.[0]),
    findStep: () => step, findComponent: (_, id) => step.components.find(c => c.component_id === id),
    componentAllowedInMode: () => true, generateUUID: () => 'copy', renderAll() {}, dirty: { markDirty() {} } });
  e.handleDuplicate('camp', 's');
  assert.deepEqual(plain(step.components[1]), { component_id: 'copy', type: 'actor_create', tag: 'smith_2', bot_id: 1,
    position: { x: 164, y: 40 }, dialog: [{ speaker: 'actor', text: 'Hm' }] });
  assert.equal(step.components[0].tag, 'smith');
  assert.match(toasts[0], /smith_2/);
});

test('a pasted script becomes chat lines: «tag: text» names the speaker, the rest take turns', (t) => {
  const { w, e, schemas } = cast(t);
  const fields = schemas.componentSchemas.actor_action.fields;
  const container = w.document.createElement('div');
  w.document.body.append(container);
  e.findStep = id => e.scenarioData.steps.find(step => step.id === id);
  e.renderModalForm = (data) => {
    container.innerHTML = `<form>${w.EditorCore.FieldRenderer.renderFields({ fields, data, options: { actorTags: e.actorRoster('walk') } })}</form>`;
  };
  const data = { type: 'actor_action', tag: 'smith', action: 'talk', lines: [{ tag: 'smith', text: '' }, { tag: 'herbalist', text: '' }] };
  e.modal = { formContainer: container, context: { stepId: 'walk', data } };
  e.renderModalForm(data);
  const paste = (index, script) => {
    let prevented = false;
    e.handleTalkPaste({ target: container.querySelector(`[name="lines.${index}.text"]`),
      clipboardData: { getData: () => script }, preventDefault: () => { prevented = true; } });
    return prevented;
  };
  const lines = () => plain(e.collectModalFormData().lines.map(line => `${line.tag || 'own'}:${line.text}`));

  assert.equal(paste(0, 'one line only\n'), false); // an ordinary paste
  assert.equal(paste(0, 'HERBALIST: Herbs.\r\nSteel.\n\nNote: not an actor\nguide: Hush.\n'), true);
  assert.deepEqual(lines(), ['herbalist:Herbs.', 'smith:Steel.', 'herbalist:Note: not an actor', 'guide:Hush.']);
  assert.equal(w.document.activeElement.name, 'lines.3.text');
  // after a line with text the script is inserted, not merged into it
  paste(1, 'A\nB');
  assert.deepEqual(lines().slice(1, 4), ['smith:Steel.', 'herbalist:A', 'smith:B']);
});
