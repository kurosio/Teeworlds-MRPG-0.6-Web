const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { coreFilePath } = require('./helpers/core-file.cjs');

// Чистый модуль индекса ссылок: загружаем в vm-песочницу с фейковым window,
// DOM не нужен — модуль зависит только от инжектируемых хуков.
const ROOT = path.join(__dirname, '..');
const sandbox = { window: {} };
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(coreFilePath('scenario-links.js'), 'utf8'), sandbox);
const SL = sandbox.window.EditorCore.ScenarioLinks;
assert.ok(SL, 'ScenarioLinks не зарегистрирован');

const EVENTS = { a: '', b: 'on_end', c: 'on_end', d: '' };
const hooks = {
  fieldsOf: (comp) => [...(comp._schemaFields || []), ...Object.keys(comp).filter((k) => /_step_id$/.test(k) && !(comp._schemaFields || []).includes(k))],
  schemaFieldsOf: (comp) => comp._schemaFields || [],
  eventKeyOf: (id) => EVENTS[id] || ''
};

// vm-реалм массивы не проходят deepStrictEqual по прототипу — нормализуем.
const plain = (v) => JSON.parse(JSON.stringify(v));

const comp = (id, fields) => ({ component_id: id, type: 'message', ...fields });
const steps = [
  { id: 'a', components: [
    comp('c1', { _schemaFields: ['next_step_id'], next_step_id: 'b' }),        // cross-event (a='' → b=on_end)
    comp('c2', { _schemaFields: ['pass_step_id'], pass_step_id: 'gone' }),    // dangling
    comp('c3', { custom_step_id: 'd' })                                        // legacy field, schema:false
  ]},
  { id: 'b', components: [
    comp('c4', { _schemaFields: ['next_step_id'], next_step_id: 'c' }),       // same event
    comp('c5', { _schemaFields: ['next_step_id'], next_step_id: '::end' })    // stop target: never a problem
  ]},
  { id: 'c', components: [] },
  { id: 'd', components: [comp('c6', { _schemaFields: ['target_step_id'], target_step_id: 'a' })] } // self-event ok
];

test('nested targets are indexed as inbound links without being pruned as ordinary fields', () => {
  const row = { step_id: 'b', label: 'b' };
  const component = { type: 'choice', component_id: 'choice1', options: [row] };
  const index = SL.buildIndex([{ id:'a', components:[component] }, { id:'b', components:[] }], {
    ...hooks, nestedRefsOf: item => item.type === 'choice'
      ? item.options.map((owner, i) => ({ owner, field:'step_id', path:`options.${i}.step_id` })) : []
  });
  const link = index.inbound.get('b')[0];
  assert.equal(link.owner, row);
  assert.equal(link.key, 'step_id');
  assert.equal(link.field, 'options.0.step_id');
  assert.equal(index.linksOfComponent(component).length, 1);
  assert.equal(index.dangling.length, 0);
  assert.equal(row.label, 'b');
  assert.equal(index.crossEvent.length, 1);
  assert.equal(index.problemsByStep.get('a'), 1);
  row.step_id = 'missing';
  const missing = SL.buildIndex([{id:'a', components:[component]}], {
    ...hooks, nestedRefsOf: item => item.options.map((owner, i) => ({owner, field:'step_id', path:`options.${i}.step_id`}))
  });
  assert.equal(missing.problemsByStep.get('a'), 1);
  assert.equal(missing.dangling.length, 0, 'loading does not erase the required target');
  assert.equal(row.step_id, 'missing');
});

test('buildIndex groups inbound/outgoing in one pass', () => {
  const idx = SL.buildIndex(steps, hooks);
  assert.equal(idx.inbound.get('b').length, 1);
  assert.equal(idx.inbound.get('b')[0].componentId, 'c1');
  assert.equal(idx.outgoing.get('a').length, 3);
  assert.equal(idx.knownIds.has('c'), true);
  assert.equal(idx.knownIds.has('gone'), false);
});

test('dangling includes legacy fields but never the stop target', () => {
  const idx = SL.buildIndex(steps, hooks);
  assert.deepEqual(plain(idx.dangling.map((l) => [l.stepId, l.field, l.targetId])),
    [['a', 'pass_step_id', 'gone']]);
  assert.equal(idx.dangling.some((l) => l.targetId === '::end'), false);
});

test('crossEvent is schema-only and carries from/to keys', () => {
  const idx = SL.buildIndex(steps, hooks);
  assert.deepEqual(plain(idx.crossEvent.map((l) => [l.stepId, l.field, l.fromKey, l.toKey])),
    [['a', 'next_step_id', '', 'on_end']]);
});

test('schema flag separates declared fields from legacy ones', () => {
  const idx = SL.buildIndex(steps, hooks);
  const legacy = idx.outgoing.get('a').find((l) => l.field === 'custom_step_id');
  assert.equal(legacy.schema, false);
  assert.equal(idx.outgoing.get('a').find((l) => l.field === 'next_step_id').schema, true);
});

test('problemsByStep counts schema problems (dangling + cross), not ::end or legacy', () => {
  const idx = SL.buildIndex(steps, hooks);
  assert.equal(idx.problemsByStep.get('a'), 2); // cross c1 + dangling c2; legacy c3 excluded
  assert.equal(idx.problemsByStep.has('b'), false); // c→same event, ::end excluded
  assert.equal(idx.problemsByStep.has('d'), false);
});

test('dangling links in event blocks are not misclassified as cross-event links', () => {
  const component = comp('nested-dangling', { options: [{ step_id: 'missing_nested' }] });
  const nestedCross = comp('nested-cross', { options: [{ step_id: 'other_event' }] });
  const doc = [
    { id: 'event_step', components: [
      comp('schema-dangling', { _schemaFields: ['next_step_id'], next_step_id: 'missing_step' }),
      component,
      comp('known-cross', { _schemaFields: ['next_step_id'], next_step_id: 'other_event' }),
      nestedCross
    ] },
    { id: 'other_event', components: [] }
  ];
  const index = SL.buildIndex(doc, {
    ...hooks,
    eventKeyOf: id => ({ event_step: 'on_end', other_event: 'on_use' })[id] || '',
    nestedRefsOf: item => item.type === 'message'
      ? (item.options || []).map((owner, i) => ({ owner, field: 'step_id', path: `options.${i}.step_id` }))
      : []
  });

  // Nested fields are indexed and warned about, but intentionally stay outside
  // the ordinary dangling list so generic cleanup cannot remove their data.
  assert.deepEqual(plain(index.dangling.map(link => [link.componentId, link.targetId])), [
    ['schema-dangling', 'missing_step']
  ]);
  assert.deepEqual(plain(index.crossEvent.map(link => [link.componentId, link.targetId])), [
    ['known-cross', 'other_event'],
    ['nested-cross', 'other_event']
  ]);
  assert.equal(index.linksOfComponent(doc[0].components[0])[0].crossEvent, false);
  assert.equal(index.linksOfComponent(component)[0].crossEvent, false);
  assert.equal(index.linksOfComponent(nestedCross)[0].crossEvent, true);
  assert.equal(index.problemsByStep.get('event_step'), 4);
});

test('buildIndex safely skips malformed component containers', () => {
  const index = SL.buildIndex([
    { id: 'bad-object', components: { type: 'message', next_step_id: 'ghost' } },
    { id: 'bad-string', components: 'not-an-array' },
    { id: 'missing', components: null }
  ], hooks);
  assert.equal(index.knownIds.size, 3);
  assert.equal(index.inbound.size, 0);
  assert.equal(index.outgoing.size, 0);
  assert.equal(index.dangling.length, 0);
});

test('LinksOfComponent is cached per component object', () => {
  const idx = SL.buildIndex(steps, hooks);
  const mine = idx.linksOfComponent(steps[0].components[0]);
  assert.equal(mine, idx.linksOfComponent(steps[0].components[0]));
  assert.equal(idx.linksOfComponent({}).length, 0);
});

test('linksTo resolves string, array and Set targets with source exclusion', () => {
  const idx = SL.buildIndex(steps, hooks);
  assert.equal(SL.linksTo(idx, 'gone').length, 1);
  assert.equal(SL.linksTo(idx, ['b', 'c']).length, 2);
  assert.equal(SL.linksTo(idx, new Set(['a'])).length, 1);
  // Excluding the source step drops its own links even to a wanted target.
  assert.equal(SL.linksTo(idx, 'b', { excludeStepIds: new Set(['a']) }).length, 0);
  assert.equal(SL.linksTo(null, 'b').length, 0);
});

test('resetLinks deletes the target fields', () => {
  const doc = [{ id: 'x', components: [{ component_id: 'k', type: 'message', next_step_id: 'y' }] }];
  const idx = SL.buildIndex(doc, hooks);
  SL.resetLinks(SL.linksTo(idx, 'y'));
  assert.equal('next_step_id' in doc[0].components[0], false);
});

test('buildIndex tolerates empty and malformed input', () => {
  for (const input of [[], null, undefined, [null, { id: 's' }]]) {
    const idx = SL.buildIndex(input, hooks);
    assert.equal(idx.inbound.size, 0);
    assert.equal(idx.dangling.length, 0);
  }
  const noHooks = SL.buildIndex([{ id: 's', components: [{ component_id: 'c', next_step_id: 't' }] }]);
  assert.equal(noHooks.outgoing.get('s').length, 1, 'default hooks: next_step_id only');
});
