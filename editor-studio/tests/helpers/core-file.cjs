'use strict';
// Резолвер файлов editor-core для тестов: модули ядра лежат по зонам
// ответственности (foundation/, forms/, data/, maps/, scenario/, tuning/,
// shell/, theme/), а тесты исторически обращались к ним по голому имени
// файла. Этот помощник находит файл в его зоне по имени, чтобы тесты не
// зависели от того, в какой папке zone модуль живёт.
const fs = require('node:fs');
const path = require('node:path');

const CORE_DIR = path.join(__dirname, '..', '..', 'editor-core');

const byBasename = new Map();
(function scan(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) scan(full);
    else if (!byBasename.has(entry.name)) byBasename.set(entry.name, full);
  }
})(CORE_DIR);

/** Абсолютный путь к файлу ядра по его имени (или относительному пути внутри editor-core). */
function coreFilePath(name) {
  const requested = String(name);
  const direct = path.join(CORE_DIR, requested);
  if (fs.existsSync(direct)) return direct;
  const found = byBasename.get(path.basename(requested));
  if (found) return found;
  throw new Error(`core-file: файл ядра не найден: ${requested} (искали в ${CORE_DIR})`);
}

/** Содержимое файла ядра по имени — замена исторического `source(name)` в тестах. */
function coreSource(name) {
  return fs.readFileSync(coreFilePath(name), 'utf8');
}

/** Все JS-модули ядра относительными путями с зонами: data/db.js, forms/ui.js, … */
function listCoreModules(ext = '.js') {
  const found = [];
  (function walk(dir, prefix) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (entry.name.endsWith(ext)) found.push(rel);
    }
  })(CORE_DIR, '');
  return found.sort();
}

/**
 * Полный исходник редактора сценариев как единое целое: разметка страницы +
 * модули редактора из зоны scenario/ в порядке подключения на странице
 * (scenario-editor-core.js, scenario-editor-*.js, scenario-app.js).
 * Заменяет исторические чтения одного scenario-editor.html в тестах,
 * которые проверяют код редактора регулярками.
 */
function scenarioEditorPartFiles() {
  const root = path.join(__dirname, '..', '..');
  const html = fs.readFileSync(path.join(root, 'scenario-editor.html'), 'utf8');
  return [...html.matchAll(/editor-core\/scenario\/(scenario-(?:editor-[a-z]+|app)\.js)/g)]
    .map(m => m[1]);
}

function scenarioEditorSource() {
  const root = path.join(__dirname, '..', '..');
  const html = fs.readFileSync(path.join(root, 'scenario-editor.html'), 'utf8');
  return [html, ...scenarioEditorPartFiles().map(p => coreSource(p))].join('\n');
}

/**
 * Исходник только класса ScenarioEditor (ядро + модули методов, без
 * bootstrap из scenario-app.js) — для тестов, которые исторически вырезали
 * класс из scenario-editor.html и eval-или его в JSDOM/vm.
 */
function scenarioEditorClassSource() {
  return scenarioEditorPartFiles()
    .filter(p => p !== 'scenario-app.js')
    .map(p => coreSource(p))
    .join('\n');
}

module.exports = { CORE_DIR, coreFilePath, coreSource, listCoreModules, scenarioEditorSource, scenarioEditorPartFiles, scenarioEditorClassSource };
