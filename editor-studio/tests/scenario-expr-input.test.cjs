'use strict';
// Formula colouring and completion (editor-core/scenario/scenario-expr-input.js) and
// the editor helpers that feed it: what is offered where, and that every
// field the server evaluates is marked in the forms and the reference card.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');

function loadInput() {
  const context = {};
  context.window = context;
  vm.createContext(context);
  vm.runInContext(read('editor-core/scenario/scenario-expr.js'), context);
  vm.runInContext(read('editor-core/scenario/scenario-expr-input.js'), context);
  const api = context.EditorCore.ScenarioExprInput;
  api.setVariableProvider(() => new Map([['kills', { writes: 2, reads: 1 }], ['ghost', { writes: 0, reads: 1 }]]));
  return api;
}

const plain = value => JSON.parse(JSON.stringify(value));
const strip = html => html.replace(/<[^>]+>/g, '');
const spans = html => [...html.matchAll(/<span class="([^"]+)">([^<]*)<\/span>/g)].map(([, cls, text]) => [text, cls]);

test('highlight colours every token kind and keeps the text intact', () => {
  const view = loadInput();
  const source = 'clamp(players * ${kills}, 1, max_level) >= 3 && !step_time';
  const html = view.highlight(source);
  assert.equal(strip(html).replace(/&amp;/g, '&').replace(/&gt;/g, '>'), source);
  const kinds = new Map(spans(html));
  assert.equal(kinds.get('clamp'), 'sx-fn');
  assert.equal(kinds.get('players'), 'sx-name');
  assert.equal(kinds.get('${kills}'), 'sx-var');
  assert.equal(kinds.get('1'), 'sx-num');
  assert.equal(kinds.get('&gt;='), 'sx-cmp');
  assert.equal(kinds.get('&amp;&amp;'), 'sx-logic');
  assert.equal(kinds.get('*'), 'sx-op');
});

test('errors are marked on the token where the server stops reading', () => {
  const view = loadInput();
  const marked = spans(view.highlight('players + foo')).filter(([, cls]) => cls.includes('is-error'));
  assert.deepEqual(plain(marked), [['foo', 'sx-bad is-error']]);
  // a missing operand is drawn after the text
  assert.match(view.highlight('max(1,'), /sx-missing/);
  // a plain number is never an error
  assert.doesNotMatch(view.highlight('15'), /is-error/);
});

test('event_value is valid only in trigger formulas', () => {
  const view = loadInput();
  assert.match(view.highlight('event_value * 2', { event: true }), /class="sx-event"/);
  assert.match(view.highlight('event_value * 2'), /sx-bad is-error/);
  const inTrigger = view.suggestions('ev', 2, { event: true }).map(item => item.key);
  const inStep = view.suggestions('ev', 2).map(item => item.key);
  assert.equal(inTrigger[0], 'event_value');
  assert.ok(!inStep.includes('event_value'));
});

test('mob attack target HP names are accepted and suggested only in damage formulas', () => {
  const view = loadInput();
  const formula = 'pct(25, target_max_hp)';
  assert.match(view.highlight(formula, { damage: true }), /class="sx-name">target_max_hp<\/span>/);
  assert.match(view.highlight(formula), /sx-bad is-error/);
  const contextual = view.suggestions('target_', 7, { damage: true }).map(item => item.key);
  assert.deepEqual(plain(contextual), ['target_hp', 'target_max_hp', 'target_hp_pct']);
  const regular = view.suggestions('target_', 7).map(item => item.key);
  assert.deepEqual(plain(regular), []);
});

test('unknown ${name} in a text is flagged, an unclosed one stays open', () => {
  const view = loadInput();
  const html = view.highlightText('Kills: ${kills}, ${nope} and ${ki');
  assert.match(html, /<span class="sx-var">\$\{kills\}<\/span>/);
  assert.match(html, /<span class="sx-var is-unknown">\$\{nope\}<\/span>/);
  assert.match(html, /<span class="sx-var is-open">\$\{ki<\/span>/);
  assert.equal(strip(html), 'Kills: ${kills}, ${nope} and ${ki');
});

test('suggestions follow the prefix: names, functions, then variables', () => {
  const view = loadInput();
  assert.deepEqual(plain(view.suggestions('pl', 2).map(item => item.label)), ['players']);
  const fn = view.suggestions('cla', 3)[0];
  assert.equal(fn.insert, 'clamp()');
  assert.equal(fn.caretBack, 1, 'the caret lands between the brackets');
  assert.deepEqual(plain(view.suggestions('${k', 3).map(item => item.insert)), ['${kills}']);
  assert.deepEqual(plain(view.suggestions('$', 1).map(item => item.key)), ['ghost', 'kills']);
  // the hint says where a variable comes from
  const hints = Object.fromEntries(view.suggestions('$', 1).map(item => [item.key, item.hint]));
  assert.match(hints.kills, /2 place/);
  assert.match(hints.ghost, /reads 0/);
});

test('plain texts offer only ${variables}', () => {
  const view = loadInput();
  const items = view.suggestions('Hello $', 7, { mode: 'text' });
  assert.ok(items.length > 0);
  assert.ok(items.every(item => item.kind === 'var'));
});

test('formulaHtml keeps numbers plain and wraps formulas in a coloured chip', () => {
  const view = loadInput();
  assert.equal(view.formulaHtml(30), '<span class="sx-num">30</span>');
  assert.equal(view.formulaHtml('45'), '<span class="sx-num">45</span>');
  assert.match(view.formulaHtml('players * 10'), /^<code class="sx-formula"/);
  assert.equal(view.formulaHtml(''), '');
  assert.match(view.formulaHtml('<b>'), /&lt;/, 'escapes markup');
});

test('the module knows exactly the names and functions of the server parser', () => {
  const view = loadInput();
  const cpp = ['players', 'alive', 'avg_level', 'max_level', 'step_time'];
  assert.deepEqual(plain(Object.keys(view.names())), cpp);
  assert.deepEqual(plain(view.functions()), ['min', 'max', 'clamp', 'rand', 'pct', 'hp']);
});

test('@tag and hp(@tag): colours, completion and tag pickers', () => {
  const view = loadInput();
  view.setTagProvider(() => new Map([['boss', { spawns: 1, where: '#2 fight', keep: 'scenario' }], ['wave', { spawns: 2 }]]));
  const colours = spans(view.highlight('hp(@boss) < 50 && @ghost == 0', { errors: false }));
  assert.deepEqual(colours.filter(([text]) => text.startsWith('@')), [['@boss', 'sx-tag'], ['@ghost', 'sx-tag is-unknown']]);
  assert.deepEqual(colours.find(([text]) => text === 'hp'), ['hp', 'sx-fn']);
  // after '@' only the groups are offered, with where they spawn
  const tags = plain(view.suggestions('hp(@b', 5));
  assert.deepEqual(tags.map(item => item.insert), ['@boss']);
  assert.match(tags[0].desc, /#2 fight/);
  // a letter offers hp() (inserted with the '@' ready) and the groups next to names
  const any = plain(view.suggestions('h', 1));
  assert.equal(any.find(item => item.key === 'hp').insert, 'hp(@)');
  assert.ok(plain(view.suggestions('', 0)).some(item => item.insert === '@wave'));
  // in a message text a group is read inside ${…}; outside it '@' is plain text
  assert.deepEqual(plain(view.suggestions('HP: ${hp(@', 10, { mode: 'text' })).map(item => item.insert), ['@boss', '@wave']);
  assert.equal(strip(view.highlightText('mail@boss ${hp(@boss)}')), 'mail@boss ${hp(@boss)}');
  assert.match(view.highlightText('${hp(@boss)} ${kills} ${nope}'), /sx-var is-formula[^]*sx-var"[^]*sx-var is-unknown/);
  // tag inputs: a new name where a group is created, a warning where one is read
  assert.match(view.highlightTag('boss'), /class="sx-tag"/);
  assert.match(view.highlightTag('elite', { role: 'spawn' }), /sx-tag is-new/);
  assert.match(view.highlightTag('elite', { role: 'read' }), /sx-tag is-unknown/);
  assert.match(view.highlightTag('bad-tag'), /sx-bad/);
});

// ---- editor side -------------------------------------------------------------
const html = read('scenario-editor.html');
const registry = { window: {} };
vm.runInNewContext(read('editor-core/forms/registry.js'), registry);
const schemas = registry.window.EditorCore.schemas;
const { scenarioEditorClassSource } = require('./helpers/core-file.cjs');
const source = scenarioEditorClassSource();

function editor(extra = {}) {
  const sandbox = { EditorCore: { schemas, utils: { cloneData: x => JSON.parse(JSON.stringify(x)) }, Page: { confirm: async () => true }, ...extra } };
  sandbox.window = sandbox;
  const ScenarioEditor = vm.runInNewContext(`${source}\nScenarioEditor`, sandbox);
  const e = Object.create(ScenarioEditor.prototype);
  e.allComponentTypes = schemas.componentSchemas;
  e.componentTypes = schemas.componentSchemas;
  e.scenarioData = { steps: [], editor_data: { groups: [] } };
  return e;
}

test('collectScenarioVariables finds writes and reads across steps and triggers', () => {
  const e = editor();
  e.scenarioData = {
    steps: [
      { id: 'a', msg_info: 'Left: ${left}', timeout: '${base} * 2', components: [
        { type: 'set_variable', variable: 'kills', value: '${kills} + 1' },
        { type: 'random_variable', variable: 'roll' },
        { type: 'branch_variable', route_variable: 'roll' },
        { type: 'message', text: 'Got ${kills} of ${goal}' }
      ] }
    ],
    triggers: [{ event: 'CharacterDeath', do: { variable: 'deaths', value: 'event_value' }, when: '${deaths} < 5' }],
    eventTriggers: { boss: [{ do: { variable: 'hits' } }] }
  };
  const vars = e.collectScenarioVariables();
  assert.deepEqual(plain([...vars.keys()].sort()), ['base', 'deaths', 'goal', 'hits', 'kills', 'left', 'roll']);
  assert.deepEqual(plain(vars.get('kills')), { writes: 1, reads: 2 });
  assert.equal(vars.get('goal').writes, 0);
  assert.equal(vars.get('deaths').writes, 1);
});

test('outcome chips: pass, fail and a coloured timer formula', () => {
  const e = editor();
  e.escapeHtml = value => String(value ?? '').replace(/</g, '&lt;');
  const chips = e.formatBranchSuffix({ pass_step_id: 'win', fail_step_id: 'lose', timeout: 'players * 10' });
  assert.match(chips, /sc-link is-pass[^>]*>✓ <b>win<\/b>/);
  assert.match(chips, /sc-link is-timer/);
  assert.match(chips, /sc-link is-fail[^>]*>✗ <b>lose<\/b>/);
  assert.equal(e.formatBranchSuffix({}), '');
});

test('the formula reference lists every registry field that takes formulas or ${var}', () => {
  const e = editor({ ScenarioExprInput: { names: () => ({ players: 'x' }), functions: () => ['min'] } });
  e.escapeHtml = value => String(value ?? '');
  e.collectScenarioVariables = () => new Map([['kills', { writes: 1, reads: 0 }]]);
  const card = e.buildFormulaReference();
  for (const [type, schema] of Object.entries(schemas.componentSchemas)) {
    const marked = JSON.stringify(schema.fields, (key, value) => value).match(/"(expr|textVars)":(true|"text")/);
    if (marked) assert.ok(card.includes(schema.name), `${type} is missing from the reference`);
  }
  assert.match(card, /event_value/);
  assert.match(card, /\$\{kills\}/);
});

test('only the texts the server expands carry ${var} expansion', () => {
  const marked = [];
  for (const [type, schema] of Object.entries(schemas.componentSchemas)) {
    for (const [key, field] of Object.entries(schema.fields || {})) {
      if (field?.textVars) marked.push(`${type}.${key}`);
      for (const [name, sub] of Object.entries(field?.itemFields || {})) if (sub?.textVars) marked.push(`${type}.${key}[].${name}`);
    }
  }
  assert.deepEqual(marked.sort(), [
    'activate_point.action_text', 'actor_action.dialog[].text', 'actor_action.lines[].text', 'actor_action.text',
    'actor_create.dialog[].text', 'message.text', 'pick_item_task.broadcast', 'pick_item_task.chat'
  ]);
  assert.match(html, /class="msg-info-input[^"]*" data-scenario-text-vars="true"/);
  assert.match(html, /id="qp-msg" data-scenario-text-vars="true"/);
  assert.match(read('editor-core/forms/field-renderer.js'), /field\?\.textVars\) attrs\.push\('data-scenario-text-vars="true"'\)/);
});

test('compact header: secondary actions live in the «⋯» menu, the IDs stay', () => {
  const menu = html.slice(html.indexOf('<div id="scenario-more-menu"'), html.indexOf('</header>'));
  for (const id of ['save-as-filename', 'preview-json-button', 'import-json-button', 'arrow-mode-toggle', 'delete-scenario-btn']) {
    assert.match(menu, new RegExp(`id="${id}"`), `${id} belongs to the menu`);
  }
  for (const id of ['view-mode-list', 'view-mode-graph', 'undo-button', 'redo-button', 'scenario-select', 'scenario-mode-select', 'check-scenario', 'save-button']) {
    assert.doesNotMatch(menu, new RegExp(`id="${id}"`), `${id} stays in the toolbar`);
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(html, /<link rel="stylesheet" href="editor-core\/(?:[a-z]+\/)?scenario-studio\.css">\s*<\/head>/);
  assert.match(html, /<script src="editor-core\/(?:[a-z]+\/)?scenario-expr-input\.js"><\/script>/);
});

test('variable name fields offer described variables first, with their description', () => {
  const view = loadInput();
  view.setVariableProvider(() => new Map([
    ['lives', { writes: 0, reads: 0, declared: true, description: 'Tries left' }],
    ['kills', { writes: 2, reads: 1 }],
    ['alpha', { writes: 1, reads: 0 }]
  ]));
  const all = plain(view.suggestions('', 0, { mode: 'name' }));
  assert.deepEqual(all.map(item => item.label), ['lives', 'alpha', 'kills']);
  assert.equal(all[0].desc, 'Tries left');
  assert.ok(all.every(item => item.kind === 'var'), 'a name field offers no functions or formula names');
  const typed = plain(view.suggestions('ki', 2, { mode: 'name' }));
  assert.deepEqual(typed.map(item => item.label), ['kills']);
  // a name field holds a bare name: known, new or invalid
  assert.match(view.highlightName('kills'), /class="sx-var"/);
  assert.match(view.highlightName('brand_new'), /sx-var is-new/);
  assert.match(view.highlightName('9 bad'), /is-error/);
});
