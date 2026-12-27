'use strict';
// Синтаксис всего PHP редактора проверяется парсером php-parser (чистый JS),
// без PHP CLI: 113 PHP-WASM тестов без php в окружении пропускаются, и ошибка
// синтаксиса в api/*.php оставалась бы незамеченной до первого запуска сервера.
// Это не замена исполнению (типы и логику проверяют PHP-тесты), но ловит
// именно класс «сервер не стартует» в любом окружении, включая CI без PHP.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Engine = require('php-parser');

const ROOT = path.join(__dirname, '..');

function listPhpFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listPhpFiles(full, out);
    else if (entry.name.endsWith('.php')) out.push(full);
  }
  return out;
}

test('every PHP file parses', () => {
  const files = listPhpFiles(ROOT).sort();
  assert.ok(files.length >= 50, `expected the whole PHP tree (>= 50 files), found ${files.length}`);
  const parser = new Engine({ parser: { php7: true, debug: false }, ast: { withPositions: false } });
  const failures = [];
  for (const file of files) {
    try {
      parser.parseCode(fs.readFileSync(file, 'utf8'), path.relative(ROOT, file));
    } catch (e) {
      failures.push(`${path.relative(ROOT, file)}: ${String(e.message).split('\n')[0]}`);
    }
  }
  assert.deepEqual(failures, [], failures.join('\n'));
});
