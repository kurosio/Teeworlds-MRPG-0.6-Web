'use strict';
// Объём контента не должен упираться в мелкие потолки.
//
// Сценарий с большим числом компонентов, катсцен и актёров — норма, а не
// исключение: ограничения на количество существуют только как защита от
// случайного мусора, и они обязаны быть одного порядка во всех слоях. Этот
// тест фиксирует коридор (заявка, файл сценария, ответ API, интерфейс) и
// падает, если кто-то снова затянет гайку до 500 операций или 1 МиБ.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** Значение PHP-константы `const NAME = <число>;` (или выражения из чисел и *). */
function phpConst(source, name) {
  const match = source.match(new RegExp(`const\\s+${name}\\s*=\\s*([0-9*\\s()+]+);`));
  assert.ok(match, `константа ${name} не найдена`);
  // eslint-disable-next-line no-new-func
  return Number(new Function(`return (${match[1]});`)());
}

test('пределы заявки: не меньше 5000 операций у администратора и в потолке настроек', () => {
  const core = read('api/db-core.php');
  const admin = phpConst(core, 'CR_MAX_OPERATIONS_ADMIN');
  const guestMax = phpConst(core, 'CR_MAX_OPERATIONS_GUEST_MAX');
  const guestDefault = phpConst(core, 'CR_MAX_OPERATIONS_GUEST_DEFAULT');
  const fallback = phpConst(core, 'CR_MAX_OPERATIONS_FALLBACK');
  assert.ok(admin >= 5000, `CR_MAX_OPERATIONS_ADMIN = ${admin}`);
  assert.ok(guestMax >= 5000, `CR_MAX_OPERATIONS_GUEST_MAX = ${guestMax}`);
  assert.ok(guestDefault >= 1000, `CR_MAX_OPERATIONS_GUEST_DEFAULT = ${guestDefault}`);
  assert.ok(fallback >= 1000, `CR_MAX_OPERATIONS_FALLBACK = ${fallback}`);
  assert.ok(guestMax <= admin, 'потолок гостя не должен превышать предел администратора');
});

test('предел заявки задан константами, а не числами по месту', () => {
  const files = ['api/db-core.php', 'api/change-requests.php', 'api/mcp.php', 'api/ai-lib.php', 'api/db-sync.php'];
  const offenders = [];
  for (const file of files) {
    const source = read(file);
    for (const [index, line] of source.split('\n').entries()) {
      if (line.trim().startsWith('//') || line.trim().startsWith('*')) continue;
      const aboutOperations = /operation/i.test(line);
      if ((aboutOperations && /clamp_int\([^)]*,\s*1\s*,\s*(500|1000)\s*,/.test(line))
        || (aboutOperations && /\?\s*(500|1000)\s*:/.test(line))
        || /count\(\$operations\)\s*>\s*(100|1000)\b/.test(line)) {
        offenders.push(`${file}:${index + 1} ${line.trim().slice(0, 80)}`);
      }
    }
  }
  assert.deepEqual(offenders, [], 'используйте CR_MAX_OPERATIONS_* из api/db-core.php');
});

test('файл сценария: не меньше 8 МиБ, и API может прочитать его целиком', () => {
  const scenarioBytes = phpConst(read('api/scenario-files.php'), 'SCENARIO_MAX_BYTES');
  const responseBytes = phpConst(read('api/ai-lib.php'), 'AI_MAX_RESPONSE_MAX_BYTES');
  assert.ok(scenarioBytes >= 8 * 1024 * 1024, `SCENARIO_MAX_BYTES = ${scenarioBytes}`);
  assert.ok(responseBytes >= scenarioBytes,
    `AI_MAX_RESPONSE_MAX_BYTES (${responseBytes}) меньше файла сценария (${scenarioBytes})`);
});

test('интерфейс и манифест называют те же пределы', () => {
  // поля настроек не должны обрезать значение раньше сервера
  for (const file of ['change-requests.html', 'guests-editor.html']) {
    const source = read(file);
    assert.match(source, /max="5000"/, `${file}: поле лимита операций`);
    assert.doesNotMatch(source, /max="500"/, `${file}: остался старый потолок 500`);
  }
  const openapi = JSON.parse(read('api/ai-openapi.json'));
  const json = JSON.stringify(openapi);
  assert.ok(!json.includes('"max_response_bytes": 2097152'), 'openapi описывает старый потолок ответа');
  assert.ok(!json.includes('"maximum": 2097152'), 'openapi описывает старый потолок max_bytes');
});

test('подсказка ИИ не предлагает дробить сценарий под квоту', () => {
  const playbook = read('api/ai-scenario-authoring.php');
  assert.match(playbook, /5000 operations/, 'в playbook нет реального предела заявки');
  assert.match(playbook, /8 MiB/, 'в playbook нет реального предела файла сценария');
  assert.match(playbook, /never split/i, 'playbook должен прямо запрещать дробление ради квоты');
});
