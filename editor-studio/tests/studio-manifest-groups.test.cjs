const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

// Информационная архитектура меню Studio: группы описывают задачу пользователя
// (контент → существа → прогресс → мир → администрирование), а технические
// ключи редакторов остаются прежними — на них завязаны права и deep links.

const root = path.join(__dirname, '..');
const manifestSource = fs.readFileSync(path.join(root, 'studio.manifest.js'), 'utf8');

const plain = (value) => JSON.parse(JSON.stringify(value));

function load() {
  const window = {};
  vm.runInNewContext(manifestSource, { window, console });
  return window.STUDIO_MANIFEST;
}

test('меню: пять смысловых групп в порядке рабочего процесса', () => {
  const groups = load();
  assert.deepEqual(plain(groups.map((g) => g.id)), ['content', 'characters', 'progress', 'map_editors', 'system']);
  assert.deepEqual(plain(groups.map((g) => g.title)), [
    'Game content',
    'Characters and creatures',
    'Quests and progression',
    'World and maps',
    'Administration',
  ]);
});

test('меню: каждая вкладка остаётся ровно в одной группе', () => {
  const groups = load();
  const keys = groups.flatMap((g) => g.items.map((item) => item.key));
  assert.equal(new Set(keys).size, keys.length, 'дубли ключей вкладок');
  for (const key of ['items', 'crafts', 'vouchers', 'warehouses', 'bots_info', 'bots_mobs', 'bots_npc',
    'quests', 'quest_boards', 'dungeons', 'scenario', 'worlds', 'nodes_collecting', 'aethers',
    'map_themes', 'map_optimizer', 'accounts', 'requests', 'history', 'guests', 'settings',
    'ssh_servers', 'database']) {
    assert.ok(keys.includes(key), `вкладка ${key} пропала из меню`);
  }
});

test('меню: связанные редакторы стоят рядом', () => {
  const byId = new Map(load().map((g) => [g.id, g.items.map((item) => item.key)]));
  assert.deepEqual(plain(byId.get('content')), ['items', 'crafts', 'economy', 'vouchers', 'warehouses']);
  assert.deepEqual(plain(byId.get('characters')), ['bots_info', 'bots_mobs', 'bots_npc']);
  assert.deepEqual(plain(byId.get('progress')), ['quests', 'quest_boards', 'dungeons', 'scenario']);
  assert.deepEqual(plain(byId.get('map_editors')), ['worlds', 'nodes_collecting', 'aethers', 'map_themes', 'map_optimizer']);
  assert.deepEqual(plain(byId.get('system')), ['accounts', 'requests', 'history', 'guests', 'settings', 'ssh_servers', 'database']);
});

test('меню: гостевые вкладки и права не изменились', () => {
  const items = load().flatMap((g) => g.items);
  const byKey = new Map(items.map((item) => [item.key, item]));
  assert.equal(byKey.get('scenario').adminOnly, true);
  assert.equal(byKey.get('items').adminOnly, undefined, 'Items доступны гостю по разрешению');
  assert.equal(byKey.get('requests').guestTitle, 'My requests');
  for (const item of items) {
    assert.ok(item.src.endsWith('.html'), `у ${item.key} нет страницы`);
    assert.ok(item.icon.startsWith('fa-'), `у ${item.key} нет иконки`);
  }
});

test('названия групп переведены на русский', () => {
  let strings = null;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'localization', 'lang_ru.js'), 'utf8'), {
    window: { EditorCoreLocalization: { register: (language) => { strings = language.strings; } } },
    console,
  });
  for (const title of ['Game content', 'Characters and creatures', 'Quests and progression', 'World and maps', 'Administration']) {
    assert.ok(strings[title], `нет перевода для группы «${title}»`);
  }
  // Старые названия больше не используются, но перевод может остаться для
  // обратной совместимости: главное, чтобы новые группы читались по-русски.
});
