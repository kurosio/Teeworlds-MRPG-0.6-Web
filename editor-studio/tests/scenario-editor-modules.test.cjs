'use strict';
// Структура редактора сценариев: разметка — в scenario-editor.html, код —
// в модулях зоны scenario/ (ядро класса + модули методов на прототипе +
// bootstrap). Этот тест охраняет именно модульность:
//   • страница не содержит инлайн-скриптов с кодом (только src-теги);
//   • порядок подключения фиксирован (ядро → модули → bootstrap);
//   • методы не дублируются между модулями (Object.assign молча затёр бы
//     одноимённый метод, и поведение изменилось бы без ошибки);
//   • ни один модуль не разрастается обратно в монолит.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { coreSource, scenarioEditorPartFiles } = require('./helpers/core-file.cjs');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'scenario-editor.html'), 'utf8');

const EXPECTED_ORDER = [
  'scenario-editor-core.js',
  'scenario-editor-variables.js',
  'scenario-editor-triggers.js',
  'scenario-editor-lifecycle.js',
  'scenario-editor-render.js',
  'scenario-editor-navigator.js',
  'scenario-editor-modal.js',
  'scenario-editor-persistence.js',
  'scenario-editor-links.js',
  'scenario-editor-viewstate.js',
  'scenario-app.js',
];

test('scenario page is markup only: editor code lives in zone modules', () => {
  assert.deepEqual(scenarioEditorPartFiles(), EXPECTED_ORDER, 'порядок подключения модулей на странице');
  assert.doesNotMatch(html, /<script type="module">/, 'инлайн-скрипт редактора вернулся в страницу');
  const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map(m => m[1].trim()).filter(Boolean);
  assert.deepEqual(inlineScripts, [], 'на странице не должно быть инлайн-скриптов с кодом');
  assert.ok(html.split('\n').length < 800, 'страница снова разрастается разметкой/кодом');
});

test('editor modules attach each method exactly once', () => {
  const seen = new Map();
  for (const file of EXPECTED_ORDER) {
    const source = coreSource(file);
    assert.ok(source.split('\n').length < 1200, `${file} разрастается в монолит`);
    if (file === 'scenario-editor-core.js') {
      assert.match(source, /window\.ScenarioEditor = ScenarioEditor;/);
    } else if (file !== 'scenario-app.js') {
      assert.match(source, /Object\.assign\(ScenarioEditor\.prototype, \{/, file);
    }
    if (file === 'scenario-app.js') continue;
    // Сигнатуры методов: в ядре — члены класса (indent 8), в модулях —
    // методы object-литерала (тоже indent 8 после сокращения).
    for (const m of source.matchAll(/^ {8}(?:async )?(?:get |set )?([A-Za-z_][A-Za-z0-9_]*)\s*\(/gm)) {
      const name = m[1];
      assert.ok(!seen.has(name), `метод ${name} определён и в ${seen.get(name)}, и в ${file}`);
      seen.set(name, file);
    }
  }
  assert.ok(seen.size >= 200, `методов собрано подозрительно мало: ${seen.size}`);
  // Ключевые методы каждого модуля на месте.
  for (const [method, file] of [
    ['buildModalForm', 'scenario-editor-modal.js'],
    ['saveScenario', 'scenario-editor-persistence.js'],
    ['drawConnections', 'scenario-editor-navigator.js'],
    ['renderAll', 'scenario-editor-render.js'],
    ['initialize', 'scenario-editor-lifecycle.js'],
    ['renderVariables', 'scenario-editor-variables.js'],
    ['renderTriggers', 'scenario-editor-triggers.js'],
    ['getLinkIndex', 'scenario-editor-links.js'],
    ['getCurrentViewState', 'scenario-editor-viewstate.js'],
    ['undo', 'scenario-editor-core.js'],
  ]) {
    assert.equal(seen.get(method), file, `${method} ожидается в ${file}`);
  }
});
