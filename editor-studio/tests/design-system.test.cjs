const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const {
  AA,
  THEME_FILE,
  TEMPLATE_FILE,
  audit,
  auditInk,
  loadTheme,
  resolve,
  colorTokens,
  toRgb,
  luminance,
} = require('../tools/design-tokens.cjs');

// Дизайн-система редактора: токены, контраст, мягкость.
//
// Правила проверяются «по факту» — по значениям в CSS, а не по обещаниям в
// комментариях. Это регрессионный забор для двух классов ошибок, которые уже
// случались: (1) токен объявлен только в тёмной теме и в светлой молча
// наследует тёмное значение; (2) цвет статуса подобран «на глаз» и в светлой
// теме не читается (акцент 3.1:1, предупреждение 3.4:1).

const themeSource = fs.readFileSync(THEME_FILE, 'utf8');
const templateSource = fs.readFileSync(TEMPLATE_FILE, 'utf8');
const report = audit();
const { dark, light } = loadTheme();

test('обе темы определяют один и тот же набор цветовых токенов', () => {
  assert.deepEqual(report.parity.missingInLight, [], 'эти цветовые токены есть только в тёмной теме');
  assert.deepEqual(report.parity.onlyInLight, [], 'эти цветовые токены есть только в светлой теме');
  assert.ok(colorTokens(dark).size >= 60, `в тёмной теме мало цветовых токенов: ${colorTokens(dark).size}`);
  assert.ok(colorTokens(light).size >= 60, `в светлой теме мало цветовых токенов: ${colorTokens(light).size}`);
});

test('текст проходит AA на всех поверхностях в обеих темах', () => {
  const failures = report.issues.filter((issue) => issue.kind === 'contrast');
  const message = failures
    .map((f) => `${f.theme}: ${f.token} ${f.value} на ${f.surface} = ${f.ratio.toFixed(2)}:1`)
    .join('\n');
  assert.equal(failures.length, 0, `контраст ниже ${AA}:1\n${message}`);
});

test('подписи на сплошных заливках читаются', () => {
  const failures = [...auditInk(dark), ...auditInk(light)].filter((issue) => issue.kind === 'ink-contrast');
  const message = failures.map((f) => `${f.token} ${f.value} на ${f.fill} ${f.fillValue} = ${f.ratio.toFixed(2)}:1`).join('\n');
  assert.equal(failures.length, 0, `белый текст на пастели — та же ошибка, что и серый на сером\n${message}`);
});

test('акцентные пресеты читаются как текст и как заливка в обеих темах', () => {
  const presets = report.presetRows;
  assert.ok(presets.length >= 20, `пресеты не найдены: ${presets.length} пар`);
  const bad = presets.filter((row) => Math.min(row.onInk, row.onPanel) < AA);
  const message = bad.map((b) => `${b.theme}/${b.preset} ${b.value}: onInk ${b.onInk.toFixed(2)}, onPanel ${b.onPanel.toFixed(2)}`).join('\n');
  assert.equal(bad.length, 0, `пресет ломает AA\n${message}`);
});

test('в CSS нет ссылок на необъявленные токены', () => {
  const dangling = report.dangling.map((item) => `${item.token} (${item.files.join(', ')})`);
  assert.deepEqual(dangling, [], 'var(--editor-*) без объявления делает свойство невалидным');
});

test('--editor-muted объявлен в обеих темах и совпадает с text-muted', () => {
  // Шаблоны ссылаются на --editor-muted с запасным #94a3b8; пока токен не
  // объявлен, светлая тема получала слейтовый серый из fallback.
  for (const [name, map] of [['dark', dark], ['light', light]]) {
    assert.ok(map.has('--editor-muted'), `--editor-muted не объявлен в ${name}`);
    assert.equal(resolve(map, '--editor-muted'), resolve(map, '--editor-text-muted'), `--editor-muted расходится с text-muted в ${name}`);
  }
});

test('главная кнопка берёт чернила из токена, а не из белого с тенью', () => {
  assert.match(themeSource, /\.editor-btn-primary\{[^}]*color:var\(--editor-on-accent\)/s);
  const rule = themeSource.match(/\.editor-btn-primary\{[^}]*\}/s)[0];
  assert.doesNotMatch(rule, /color:\s*#fff/i, 'белая подпись на пастельном акценте даёт ~2:1');
  assert.doesNotMatch(rule, /text-shadow:\s*0 1px 2px rgba\(0,0,0/i, 'контраст не лечится тенью');
  assert.match(themeSource, /\.editor-btn-danger\{[^}]*color:var\(--editor-on-danger\)/s);
});

test('статусные цвета в компонентах не зашиты hex-литералами', () => {
  // Эти пастельные литералы жили в блоке синхронизации и в светлой теме
  // давали 1.9–2.9:1 на белом. В объявлениях токенов и в таблице акцентных
  // пресетов такие значения — норма (там они и задают палитру), поэтому
  // из исходника вычитаем строки с `--studio-accent` и `--editor-…:`.
  const componentCss = themeSource
    .split('\n')
    .filter((line) => !/--studio-accent/.test(line) && !/^\s*--editor-[a-z0-9-]+\s*:/.test(line))
    .join('\n');
  for (const literal of ['#f87171', '#fca5a5', '#34d399', '#fbbf24', '#93c5fd', '#c4b5fd']) {
    assert.equal(componentCss.split(literal).length - 1, 0, `${literal} должен быть токеном (--editor-danger/warning/success/…)`);
  }
});

test('движение и фокус уважают системные настройки', () => {
  assert.match(themeSource, /--editor-ease:/);
  assert.match(themeSource, /--editor-dur-fast:/);
  assert.ok((themeSource.match(/var\(--editor-dur-fast\)/g) || []).length >= 8, 'токены движения почти не используются');
  assert.match(themeSource, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(themeSource, /@media \(prefers-contrast: more\)/);
  assert.match(themeSource, /:focus-visible/);
  assert.match(themeSource, /--editor-focus-ring:/);
});

test('темы мягкие: без чистого чёрного фона и белого текста', () => {
  const isPure = (value) => luminance(value) === 0 || luminance(value) === 1;
  for (const [name, map] of [['dark', dark], ['light', light]]) {
    for (const token of ['--editor-text', '--editor-text-strong', '--editor-surface', '--editor-bg', '--editor-input-bg']) {
      const value = resolve(map, token);
      assert.ok(toRgb(value), `${token} в ${name} должен быть простым цветом, получено ${value}`);
      assert.ok(!isPure(value), `${token} в ${name} = ${value}: чистый чёрный/белый слепит и «звенит»`);
    }
  }
  assert.ok(luminance(resolve(dark, '--editor-bg')) < 0.02, 'тёмный фон слишком светлый');
  assert.ok(luminance(resolve(light, '--editor-bg')) > 0.8, 'светлый фон слишком тёмный');
});

test('таблицы: зебра, табличные цифры и подложка заголовка', () => {
  assert.match(templateSource, /tbody tr:nth-child\(even\)[^{]*\{[^}]*var\(--editor-row-stripe\)/s);
  assert.match(themeSource, /font-variant-numeric:tabular-nums/);
  assert.match(templateSource, /thead th\{[^}]*box-shadow:inset 0 -1px 0 var\(--editor-line-strong\)/s);
});

test('карточки остаются плоскими: тень только у «висящих» слоёв', () => {
  const cardRule = themeSource.match(/\.editor-card\{[^}]*\}/s)[0];
  assert.match(cardRule, /box-shadow:none/);
  assert.match(themeSource, /--editor-shadow-lg:/);
});
