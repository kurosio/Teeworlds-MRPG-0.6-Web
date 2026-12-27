'use strict';
// Triggers / Variables / Formulas of the summary strip open as dropdowns:
// hover or click shows the list under the chip, leaving it, an outside click
// or Esc hides it, and a field being edited keeps it open.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'scenario-editor.html'), 'utf8');
const source = html.slice(html.indexOf('        class ScenarioEditor {'), html.indexOf('        const ScenarioApp ='));
const css = fs.readFileSync(path.join(root, 'editor-core/scenario/scenario-studio.css'), 'utf8');

function setup(t) {
  const dom = new JSDOM(`<div class="sc-strip">
      <details id="sc-trigger-panel"><summary>Triggers</summary><div id="sc-trigger-body"><input name="triggers.0.when"></div></details>
      <details id="sc-variable-panel"><summary>Variables</summary><div id="sc-variable-body"></div></details>
      <div id="sc-formula-pop" class="sc-formula-pop"><button type="button" id="sc-formula-help" aria-expanded="false">Formulas</button><div id="sc-formula-card" hidden></div></div>
    </div><main id="outside"></main>`, { runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const w = dom.window;
  const Editor = w.eval(source + '\nScenarioEditor');
  const e = Object.create(Editor.prototype);
  e.triggerPanel = w.document.getElementById('sc-trigger-panel');
  e.variablePanel = w.document.getElementById('sc-variable-panel');
  e.buildFormulaReference = () => '<section>reference</section>';
  e.setupStripPopovers();
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const pointer = (el, type, related = null) => el.dispatchEvent(new w.MouseEvent(type, { bubbles: false, relatedTarget: related }));
  return { w, e, wait, pointer, doc: w.document };
}

test('hovering a chip opens its list, leaving closes it, only one list is open', async (t) => {
  const { doc, wait, pointer } = setup(t);
  const triggers = doc.getElementById('sc-trigger-panel');
  const variables = doc.getElementById('sc-variable-panel');
  pointer(triggers, 'pointerenter');
  await wait(200);
  assert.equal(triggers.open, true);
  pointer(triggers, 'pointerleave', doc.getElementById('outside'));
  await wait(320);
  assert.equal(triggers.open, false);

  pointer(variables, 'pointerenter');
  await wait(200);
  assert.equal(variables.open, true);
  triggers.open = true; // a programmatic open (graph, «Check») …
  await wait(10);
  assert.equal(variables.open, false, '… closes the other list');
});

test('click toggles, a click right after hover keeps the list, outside click and Esc close it', async (t) => {
  const { w, doc, wait, pointer } = setup(t);
  const help = doc.getElementById('sc-formula-help');
  const card = doc.getElementById('sc-formula-card');
  help.click();
  assert.equal(card.hidden, false);
  assert.equal(help.getAttribute('aria-expanded'), 'true');
  assert.match(card.innerHTML, /reference/);
  help.click();
  assert.equal(card.hidden, true);

  const pop = doc.getElementById('sc-formula-pop');
  pointer(pop, 'pointerenter');
  await wait(200);
  assert.equal(card.hidden, false);
  help.click();
  assert.equal(card.hidden, false, 'the click that follows the hover does not close it');

  doc.getElementById('outside').dispatchEvent(new w.MouseEvent('pointerdown', { bubbles: true }));
  assert.equal(card.hidden, true);

  help.click();
  doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(card.hidden, true);
  assert.equal(doc.activeElement, help, 'focus returns to the chip');
});

test('a list with a field being edited survives the pointer leaving it', async (t) => {
  const { doc, wait, pointer } = setup(t);
  const triggers = doc.getElementById('sc-trigger-panel');
  triggers.querySelector('summary').click();
  assert.equal(triggers.open, true);
  triggers.querySelector('input').focus();
  pointer(triggers, 'pointerenter');
  pointer(triggers, 'pointerleave', doc.getElementById('outside'));
  await wait(320);
  assert.equal(triggers.open, true);
});

test('lists float over the page instead of pushing it down', () => {
  assert.doesNotMatch(css, /#sc-trigger-panel\[open\] \{ order: 4; flex: 1 1 100%; \}/);
  assert.match(css, /\.sc-strip #sc-trigger-body,\n\.sc-strip #sc-variable-body,\n\.sc-strip \.sc-formula-card \{\n  position: absolute;/);
  assert.match(html, /<div id="sc-formula-pop" class="sc-formula-pop">[^]*id="sc-formula-card"[^]*<\/div>\n    <\/div>\n    <\/div>/);
});
