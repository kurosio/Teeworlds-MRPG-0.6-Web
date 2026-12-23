const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

// Командная палитра: результаты делятся на смысловые блоки (недавние,
// редакторы по группам, действия), а поиск понимает переведённые названия.

const root = path.join(__dirname, '..');
const source = (name) => fs.readFileSync(path.join(root, 'editor-core', name), 'utf8');

function palette(extra = {}) {
  const context = vm.createContext({ window: { ...extra }, console });
  vm.runInContext(source('studio-palette.js'), context);
  return context.window.EditorCore.StudioPalette;
}

const plain = (value) => JSON.parse(JSON.stringify(value));

const ITEMS = [
  { kind: 'editor', key: 'items', title: 'Items', group: 'Game content', recent: true, keywords: 'weapons armor' },
  { kind: 'editor', key: 'crafts', title: 'Crafts', group: 'Game content', keywords: 'recipes' },
  { kind: 'editor', key: 'quests', title: 'Quests', group: 'Quests and progression', keywords: 'steps' },
  { kind: 'action', action: 'theme', title: 'Toggle color theme', hotkey: 'Ctrl K' },
];

test('палитра: блоки результатов сохраняют порядок и склеивают одинаковые группы', () => {
  const P = palette();
  const groups = P.groupItems(ITEMS);
  assert.deepEqual(plain(groups.map((g) => g.title)), ['Recent', 'Game content', 'Quests and progression', 'Actions']);
  assert.deepEqual(plain(groups[0].items.map((i) => i.key || i.action)), ['items']);
  assert.deepEqual(plain(groups[1].items.map((i) => i.key)), ['crafts']);
  assert.deepEqual(plain(groups[3].items.map((i) => i.action)), ['theme']);
});

test('палитра: sectionOf различает редакторы, записи и действия', () => {
  const P = palette();
  assert.equal(P.sectionOf({ kind: 'editor', group: 'Game content' }), 'Game content');
  assert.equal(P.sectionOf({ kind: 'record', title: 'Item #1' }), 'Records');
  assert.equal(P.sectionOf({ kind: 'action', title: 'Reload' }), 'Actions');
  assert.equal(P.sectionOf({ kind: 'editor', title: 'No group' }), 'Editors');
  assert.equal(P.sectionOf({ kind: 'editor', group: 'Game content', recent: true }), 'Recent');
});

test('палитра: перевод названий участвует в поиске', () => {
  const strings = { Items: 'Предметы', Crafts: 'Крафты', 'Game content': 'Игровой контент' };
  const tr = (text) => strings[text] || text;
  const P = palette({ EditorCore: { I18n: { tr } } });
  assert.deepEqual(plain(P.filter(ITEMS, 'предмет').map((i) => i.key)), ['items']);
  assert.deepEqual(plain(P.filter(ITEMS, 'крафт').map((i) => i.key)), ['crafts']);
  // Английский источник продолжает работать.
  assert.deepEqual(plain(P.filter(ITEMS, 'quest').map((i) => i.key)), ['quests']);
});

test('палитра: без реестра языков поиск остаётся английским', () => {
  const P = palette();
  assert.deepEqual(plain(P.filter(ITEMS, 'предмет')), []);
  assert.deepEqual(plain(P.filter(ITEMS, 'theme').map((i) => i.action)), ['theme']);
});

test('оболочка передаёт палитре группы, недавние вкладки и горячие клавиши', () => {
  const shell = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(shell, /recent: true/, 'открытые вкладки не помечаются как недавние');
  assert.match(shell, /hotkey: 'Ctrl Shift T'/);
  assert.match(shell, /hotkey: 'Alt\+Left'/);
  assert.match(shell, /hotkey: 'Alt\+Right'/);
  const css = fs.readFileSync(path.join(root, 'editor-core', 'studio-shell.css'), 'utf8');
  assert.match(css, /\.studio-palette-group\s*\{/);
});
