const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

// CRUD-редакторы: форма читается секциями (Overview → Gameplay → Relations →
// Advanced), а не одной длинной сеткой. Секции задаются только метаданными
// полей (`ui.section`), рендерер общий — страницы не рисуют заголовки сами.

const root = path.join(__dirname, '..');
const source = (name) => fs.readFileSync(path.join(root, 'editor-core', name), 'utf8');
const page = (name) => fs.readFileSync(path.join(root, name), 'utf8');

function renderer() {
  const dom = new JSDOM('<body></body>', { url: 'https://studio.test/items-editor.html', runScripts: 'outside-only' });
  const w = dom.window;
  w.EditorCore = {};
  w.eval(source('utils.js'));
  w.eval(source('field-renderer.js'));
  return { dom, w, renderer: w.EditorCore.FieldRenderer };
}

test('форма рисует заголовок секции перед первым полем секции', () => {
  const { dom, renderer: R } = renderer();
  const html = R.renderFields({
    fields: {
      Name: { type: 'text', label: 'Name', ui: { section: { title: 'Basic information', icon: 'fa-cube' } } },
      Group: { type: 'text', label: 'Group' },
      Price: { type: 'text', label: 'Base price', ui: { section: { title: 'Economy', icon: 'fa-coins' } } },
    },
    data: { Name: 'Sword', Group: 'Equipment', Price: 10 },
  });
  const order = [...html.matchAll(/editor-form-section-heading[\s\S]*?<span>([^<]+)<\/span>|data-field-path="([^"]+)"/g)]
    .map((m) => m[1] || m[2]);
  assert.deepEqual(order, ['Basic information', 'Name', 'Group', 'Economy', 'Price']);
  dom.window.close();
});

test('пилотные редакторы используют общие секции вместо локальной разметки', () => {
  const expect = {
    'items-editor.html': ['Basic information', 'Equipment stats', 'Economy and limits', 'Item scenario', 'Action parameters (JSON Data)'],
    'worlds-editor.html': ['Basic information', 'Related worlds and rules', 'Game rules'],
    'aethers-editor.html': ['Basic information', 'Teleport point'],
    'dungeons-editor.html': ['Basic information', 'Entry point', 'Dungeon scenario'],
    'nodes-collecting-editor.html': ['Basic information', 'Spawning and strength', 'Drops'],
    'warehouse-editor.html': ['Basic information', 'Placement on the map', 'Storage settings'],
    'vouchers-editor.html': ['Voucher code', 'Rewards'],
    'mobs-editor.html': ['Gameplay parameters'],
  };
  for (const [file, titles] of Object.entries(expect)) {
    const html = page(file);
    for (const title of titles) {
      assert.ok(html.includes(`title: '${title}'`), `${file}: нет секции «${title}»`);
    }
    assert.ok(!/editor-form-section-divider/.test(html), `${file}: страница рисует разделитель сама`);
  }
});

test('список Worlds показывает тип мира и учитывает его в поиске', () => {
  const worlds = page('worlds-editor.html');
  assert.match(worlds, /subtitle: `\$\{row\?\.Type \|\| 'default'\} · \$\{row\?\.Path \|\| '—'\} · ID \$\{row\?\.ID \?\? '—'\}`/);
});
