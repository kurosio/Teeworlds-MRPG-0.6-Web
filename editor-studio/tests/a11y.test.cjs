const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

// Кнопки без текста подписываются через title → aria-label; добавленные позже
// элементы (списки, карточки, диалоги) получают подписи автоматически.

const root = path.join(__dirname, '..');
const { coreSource: source } = require('./helpers/core-file.cjs');

function harness(body) {
  const dom = new JSDOM(`<body>${body}</body>`, { url: 'https://studio.test/items-editor.html', runScripts: 'outside-only' });
  const w = dom.window;
  w.EditorCore = {};
  w.eval(source('a11y.js'));
  return { dom, w, doc: w.document };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('a11y: title становится aria-label у icon-only кнопки', async () => {
  const { dom, doc } = harness('<button id="b" class="editor-icon-btn" title="Refresh"><i class="fa-solid fa-rotate"></i></button>');
  const btn = doc.getElementById('b');
  assert.equal(btn.getAttribute('aria-label'), 'Refresh');
  assert.equal(btn.querySelector('i').getAttribute('aria-hidden'), 'true');
  dom.window.close();
});

test('a11y: явный aria-label не перезаписывается title', async () => {
  const { dom, doc } = harness('<button id="b" title="Short" aria-label="Long accessible name">X</button>');
  assert.equal(doc.getElementById('b').getAttribute('aria-label'), 'Long accessible name');
  dom.window.close();
});

test('a11y: кнопки с видимым текстом не получают лишних подписей', async () => {
  const { dom, doc } = harness('<button id="b" title="Save the record">Save</button>');
  assert.equal(doc.getElementById('b').getAttribute('aria-label'), 'Save the record');
  dom.window.close();
});

test('a11y: динамически добавленные кнопки тоже подписываются', async () => {
  const { dom, w, doc } = harness('<div id="host"></div>');
  const btn = doc.createElement('button');
  btn.className = 'editor-icon-btn';
  btn.title = 'Delete the item';
  const icon = doc.createElement('i');
  icon.className = 'fa-solid fa-trash';
  btn.appendChild(icon);
  doc.getElementById('host').appendChild(btn);
  await tick();
  assert.equal(btn.getAttribute('aria-label'), 'Delete the item');
  assert.equal(icon.getAttribute('aria-hidden'), 'true');
  dom.window.close();
});

test('a11y: модуль подключён на страницах редакторов и в оболочке', () => {
  assert.match(source('page-loader.js'), /editor-core\/(?:[a-z]+\/)?a11y\.js/);
  const shell = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(shell, /editor-core\/(?:[a-z]+\/)?a11y\.js/);
});
