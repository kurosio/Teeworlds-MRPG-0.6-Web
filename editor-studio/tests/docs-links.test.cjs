'use strict';
// Документация не должна ссылаться на то, чего нет.
//
// 511 КБ markdown-а ссылки в нём стареют быстрее кода: файл переименовали,
// страницу разнесли на две, эндпоинт переехал — и документ ещё год уверенно
// ведёт читателя в пустоту. `tools/check-docs.mjs` проверяет каждый путь в
// обратных кавычках и в markdown-ссылках; здесь он запускается как обычный
// тест, чтобы `npm test` ловил мёртвую ссылку в том же коммите, где она
// появилась.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const STUDIO = path.join(__dirname, '..');

test('в документации нет мёртвых ссылок на файлы', () => {
  let output;
  try {
    output = execFileSync(process.execPath, [path.join(STUDIO, 'tools/check-docs.mjs')], {
      cwd: STUDIO,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    assert.fail(`${error.stdout || ''}${error.stderr || ''}`.trim() || 'check-docs.mjs упал');
  }
  assert.match(output, /мёртвых нет/, output.trim());
});
