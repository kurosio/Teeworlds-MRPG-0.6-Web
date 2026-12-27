'use strict';
// Reroute knots on graph wires (editor-core/scenario/blueprint-view.js) and the menu
// that a wire released on empty space opens.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const { scenarioEditorSource } = require('./helpers/core-file.cjs');
const plain = value => JSON.parse(JSON.stringify(value));

function makeView(t, extra = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="bp-canvas"><div id="bp-world"><svg id="bp-wires"></svg></div></div>
    <div id="bp-zoom-label"></div><div id="bp-minimap"></div>
  </body></html>`, { url: 'https://studio.test/scenario-editor.html', runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const w = dom.window;
  w.eval(read('editor-core/scenario/blueprint-view.js'));
  let dirty = 0;
  const linked = [];
  const editor = {
    scenarioData: {
      steps: [
        { id: 's1', components: [{ component_id: 'c1', type: 'message', next_step_id: 's2' }] },
        { id: 's2', components: [{ component_id: 'c2', type: 'message' }] },
        { id: 's3', components: [] },
      ],
      editor_data: { blueprint: { positions: { s1: { x: 10, y: 20 }, s2: { x: 600, y: 20 }, s3: { x: 900, y: 20 } } } },
    },
    dirty: { markDirty: () => { dirty++; } },
    getComponentLinks: (comp) => (comp?.next_step_id ? [{ field: 'next_step_id', targetId: comp.next_step_id }] : []),
    findComponent: (stepId, componentId) => editor.scenarioData.steps.find(s => s.id === stepId)?.components.find(c => c.component_id === componentId),
    renderAll: () => {},
    ...extra,
  };
  const view = new w.EditorCore.BlueprintView(editor, w.document.getElementById('bp-canvas'));
  const node = () => {
    const n = w.document.createElement('div');
    const header = w.document.createElement('div');
    header.className = 'bp-node-header';
    n.appendChild(header);
    return n;
  };
  ['s1', 's2', 's3'].forEach(id => view.nodeEls.set(id, node()));
  const row = w.document.createElement('div');
  const pin = w.document.createElement('div');
  pin.title = 'Next → s2 (drag to redirect; double-click to delete)';
  row.appendChild(pin);
  view.pinOut.set('s1:c1:next_step_id', { row, pin });
  view.flashNode = () => {};
  return { w, view, editor, linked, dirtyCount: () => dirty };
}

test('double-click on a wire adds a knot, the path bends through it and the knot can be removed', (t) => {
  const { w, view, editor, dirtyCount } = makeView(t);
  view.drawWires();
  const hit = view.wires.querySelector('.bp-wire-hit');
  assert.ok(hit);
  // view at scale 1, origin 0: client = world
  view.view = { x: 0, y: 0, scale: 1 };
  hit.dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true, clientX: 300, clientY: 200 }));
  const key = 's1:c1:next_step_id';
  assert.deepEqual(plain(editor.scenarioData.editor_data.blueprint.reroutes[key]), [{ x: 300, y: 200 }]);
  assert.equal(dirtyCount(), 1);
  const path = view.wires.querySelector('path.bp-wire');
  assert.match(path.getAttribute('d'), /300 200 C/, 'the wire passes the knot');
  const knot = view.wires.querySelector('circle.bp-knot');
  assert.ok(knot, 'the knot is drawn');
  assert.match(knot.querySelector('title').textContent, /^Next → s2 · /, 'the knot repeats what the branch means');

  // a second knot lands on the stretch that was clicked, not at the end
  view.wires.querySelector('.bp-wire-hit').dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true, clientX: 150, clientY: 120 }));
  assert.deepEqual(plain(editor.scenarioData.editor_data.blueprint.reroutes[key]), [{ x: 150, y: 120 }, { x: 300, y: 200 }]);

  // double-click on a knot removes only that knot
  view.wires.querySelectorAll('circle.bp-knot')[0].dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true }));
  assert.deepEqual(plain(editor.scenarioData.editor_data.blueprint.reroutes[key]), [{ x: 300, y: 200 }]);
  // the link itself is untouched by knots
  assert.equal(editor.scenarioData.steps[0].components[0].next_step_id, 's2');

  // a real click first goes through pointerdown/up: without a move the knot
  // element must stay, so that the following dblclick still reaches it
  const before = view.wires.querySelector('circle.bp-knot');
  before.dispatchEvent(new w.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 300, clientY: 200 }));
  w.dispatchEvent(new w.MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 300, clientY: 200 }));
  assert.equal(view.wires.querySelector('circle.bp-knot'), before, 'no redraw after a click without a move');

  // Alt+click removes a knot already on pointerdown
  view.wires.querySelector('.bp-wire-hit').dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true, clientX: 150, clientY: 120 }));
  assert.equal(plain(editor.scenarioData.editor_data.blueprint.reroutes[key]).length, 2);
  view.wires.querySelector('circle.bp-knot').dispatchEvent(new w.MouseEvent('pointerdown', { bubbles: true, button: 0, altKey: true }));
  assert.deepEqual(plain(editor.scenarioData.editor_data.blueprint.reroutes[key]), [{ x: 300, y: 200 }]);
  assert.equal(editor.scenarioData.steps[0].components[0].next_step_id, 's2', 'Alt on a knot never cuts the link');
});

test('a plain double-click no longer deletes a wire; Alt+click does and drops its knots', (t) => {
  const { w, view, editor } = makeView(t);
  editor.scenarioData.editor_data.blueprint.reroutes = { 's1:c1:next_step_id': [{ x: 300, y: 200 }] };
  view.drawWires();
  view.wires.querySelector('.bp-wire-hit').dispatchEvent(new w.MouseEvent('click', { bubbles: true, altKey: true }));
  assert.equal(editor.scenarioData.steps[0].components[0].next_step_id, undefined);
  assert.equal(editor.scenarioData.editor_data.blueprint.reroutes['s1:c1:next_step_id'], undefined);
});

test('knots of a link that is gone are pruned on redraw', (t) => {
  const { view, editor } = makeView(t);
  editor.scenarioData.editor_data.blueprint.reroutes = {
    's1:c1:next_step_id': [{ x: 1, y: 2 }],
    's1:c1:fail_step_id': [{ x: 3, y: 4 }],
    'gone:c9:next_step_id': [{ x: 5, y: 6 }],
  };
  view.drawWires();
  assert.deepEqual(Object.keys(editor.scenarioData.editor_data.blueprint.reroutes), ['s1:c1:next_step_id']);
});

test('a wire released on empty space opens a menu: a new step or any step of the run', (t) => {
  const { w, view } = makeView(t);
  const created = [];
  const linked = [];
  view.openLinkMenu(100, 100, {
    fromKey: view.eventKeyOfStep('s1'), stepId: 's1',
    create: () => created.push('new'), link: id => linked.push(id), color: '#fff'
  });
  const menu = w.document.querySelector('.bp-link-menu');
  assert.ok(menu, 'menu opened, nothing created yet');
  assert.deepEqual(created, []);
  const options = [...menu.querySelectorAll('[data-link-step]')].map(b => b.dataset.linkStep);
  assert.deepEqual(options, ['s2', 's3'], 'the source step is not offered');
  const filter = menu.querySelector('.bp-link-filter');
  filter.value = 's3';
  filter.dispatchEvent(new w.Event('input'));
  filter.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter' }));
  assert.deepEqual(linked, ['s3']);
  assert.equal(w.document.querySelector('.bp-link-menu'), null, 'menu closed');

  view.openLinkMenu(100, 100, { fromKey: view.eventKeyOfStep('s1'), stepId: 's1', create: () => created.push('new'), link: id => linked.push(id) });
  w.document.querySelector('[data-link-new]').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(created, ['new']);
});

test('the saved blueprint block keeps knots of known steps and a renamed step keeps its place and knots', () => {
  const html = scenarioEditorSource();
  assert.match(html, /if \(Object\.keys\(reroutes\)\.length\) block\.reroutes = reroutes;/);
  assert.match(html, /ed\.blueprint = \{ positions, groupRects, comments, frames, reroutes \};/);
  assert.match(html, /layout\.positions\[newId\] = layout\.positions\[oldId\];/);
  assert.match(html, /layout\.reroutes\[`\$\{newId\}\$\{key\.slice\(oldId\.length\)\}`\]/);
});
