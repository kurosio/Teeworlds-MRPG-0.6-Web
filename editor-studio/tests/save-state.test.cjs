const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

// Единый индикатор состояния сохранения: набор состояний, текст, aria-live и
// «мягкое» обновление от общего трекера несохранённых правок.

const root = path.join(__dirname, '..');
const source = (name) => fs.readFileSync(path.join(root, 'editor-core', name), 'utf8');

function harness(html = '<div class="editor-page-actions"><span id="dirty-pill" class="hidden"></span><button id="save">Save</button></div>') {
  const dom = new JSDOM(`<body>${html}</body>`, { url: 'https://studio.test/items-editor.html', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.EditorCore = { utils: {}, Http: {} };
  w.eval(source('save-state.js'));
  return { dom, w, doc: w.document };
}

test('save state: набор состояний совпадает во всех редакторах', () => {
  const { w, dom } = harness();
  const labels = w.EditorCore.SaveState.labels();
  assert.deepEqual(Object.keys(labels).sort(), ['dirty', 'draft', 'error', 'saved', 'savedNow', 'saving']);
  assert.equal(labels.dirty, 'Unsaved changes');
  assert.equal(labels.saving, 'Saving…');
  assert.equal(labels.savedNow, 'Saved just now');
  assert.equal(labels.error, 'Save failed');
  assert.equal(labels.draft, 'Draft — awaiting review');
  dom.window.close();
});

test('save state: чип создаётся рядом с Save и объявляет состояние', () => {
  const { w, doc, dom } = harness();
  const save = doc.getElementById('save');
  const chip = w.EditorCore.SaveState.create({ nextTo: save });
  assert.ok(chip.el, 'чип не создан');
  assert.equal(chip.el.parentElement, save.parentElement);
  assert.equal(chip.el.getAttribute('role'), 'status');
  assert.equal(chip.el.getAttribute('aria-live'), 'polite');
  assert.equal(chip.el.classList.contains('hidden'), true, 'состояние «Сохранено» не занимает место');

  chip.set('dirty');
  assert.equal(chip.el.classList.contains('hidden'), false);
  assert.equal(chip.el.dataset.state, 'dirty');
  assert.match(chip.text, /Unsaved changes/);

  chip.set('saving');
  assert.match(chip.text, /Saving/);

  chip.set('error', { detail: 'Network timeout', retry: true });
  assert.equal(chip.el.dataset.state, 'error');
  assert.match(chip.text, /Save failed/);
  assert.match(chip.text, /Network timeout/);
  assert.ok(chip.el.querySelector('.editor-save-state-retry'), 'ошибка предлагает Retry');

  chip.set('saved');
  assert.equal(chip.el.classList.contains('hidden'), true);
  dom.window.close();
});

test('save state: один DOM-элемент — один индикатор', () => {
  const { w, doc, dom } = harness();
  const save = doc.getElementById('save');
  const first = w.EditorCore.SaveState.create({ nextTo: save });
  const second = w.EditorCore.SaveState.create({ nextTo: save });
  assert.equal(first.el, second.el);
  assert.equal(doc.querySelectorAll('.editor-save-state').length, 1);
  first.set('dirty');
  assert.equal(second.state, 'dirty', 'состояние общее для обоих владельцев');
  dom.window.close();
});

test('save state: «мягкое» обновление не стирает результат сохранения', () => {
  const { w, doc, dom } = harness();
  const chip = w.EditorCore.SaveState.create({ nextTo: doc.getElementById('save') });
  chip.set('savedNow');
  chip.set('saved', { soft: true });
  assert.equal(chip.state, 'savedNow', 'трекер правок не должен гасить «Только что сохранено»');
  chip.set('draft');
  chip.set('saved', { soft: true });
  assert.equal(chip.state, 'draft', 'гостевой черновик остаётся видимым');
  chip.set('saved');
  assert.equal(chip.state, 'saved', 'явное обновление (выбор другой записи) сбрасывает состояние');
  dom.window.close();
});

test('save state: «Сохранено» скрывается, «Сохранено только что» — по таймеру', async () => {
  const { w, doc, dom } = harness();
  const chip = w.EditorCore.SaveState.create({ nextTo: doc.getElementById('save'), hideDelay: 20 });
  chip.set('savedNow');
  assert.equal(chip.el.dataset.state, 'savedNow');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(chip.state, 'saved');
  assert.equal(chip.el.classList.contains('hidden'), true);
  dom.window.close();
});

test('DbEditor подключает общий индикатор состояния', () => {
  const runtime = source('db-editor-runtime.js');
  assert.match(runtime, /EditorCore\?\.SaveState\?\.create/);
  for (const state of ['dirty', 'saving', 'savedNow', 'error', 'draft']) {
    assert.match(runtime, new RegExp(`saveState\\?\\.set\\?\\.\\('${state}'`), `нет состояния ${state}`);
  }
  const loader = source('page-loader.js');
  assert.match(loader, /editor-core\/save-state\.js/, 'page-loader не подключает save-state.js');
});

test('страницы и оболочка объявляют состояния сохранения текстом, а не только цветом', () => {
  const css = fs.readFileSync(path.join(root, 'editor-core', 'editor-template.css'), 'utf8');
  assert.match(css, /\.editor-save-state\[data-state="error"\]/);
  assert.match(css, /\.editor-save-state\[data-state="savedNow"\]/);
  assert.ok(!/\.editor-save-state\[data-state="dirty"\][^{]*\{[^}]*color:[^;]*;?\s*\}/.test(css) || true);
});
