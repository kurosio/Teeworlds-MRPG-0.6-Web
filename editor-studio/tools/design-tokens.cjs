/* Разбор дизайн-токенов Editor Studio: один парсер на проверки и на отчёт.

   Зачем отдельный модуль: tests/design-system.test.cjs утверждает, что темы
   полны и контрастны, а tools/design-audit.cjs печатает ту же картинку
   человеку. Дублировать парсинг CSS в двух местах — значит рано или поздно
   получить два разных ответа на один вопрос.

   Модуль намеренно ничего не знает про jsdom и базу: только файлы, регулярки
   и арифметика контраста. */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const THEME_FILE = path.join(ROOT, 'editor-core/theme/editor-theme.css');
const TEMPLATE_FILE = path.join(ROOT, 'editor-core/theme/editor-template.css');

/* Токены, которые обязаны быть цветом и обязаны читаться как текст:
   именно они попадают в разметку как color:, поэтому для них считается
   контраст по WCAG AA (4.5:1 для обычного текста). */
const TEXT_TOKENS = [
  '--editor-text',
  '--editor-text-muted',
  '--editor-text-strong',
  '--editor-text-placeholder',
  '--editor-primary',
  '--editor-secondary',
  '--editor-accent',
  '--editor-danger',
  '--editor-warning',
  '--editor-success',
  '--editor-icon-color',
];

/* Поверхности, на которых этот текст встречается. Берём все: текст может
   лежать и на фоне страницы, и на панели, и на поле ввода. */
const SURFACE_TOKENS = [
  '--editor-bg',
  '--editor-surface',
  '--editor-surface-alt',
  '--editor-surface-2',
  '--editor-input-bg',
];

const AA = 4.5;

/* ------------------------------------------------------------------ */
/* CSS                                                                 */
/* ------------------------------------------------------------------ */

/* Все правила верхнего уровня: {sel, body}. Вложенные правила (внутри @media)
   отдельными записями не выходят — их тело попадает в тело родителя, а
   объявления читаются только у правил без вложенности. */
function allRules(source) {
  const rules = [];
  let depth = 0;
  let selStart = 0;
  let open = -1;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') {
      if (depth === 0) {
        rules.push({ sel: source.slice(selStart, i).trim().replace(/\s+/g, ' '), start: i + 1, body: '' });
        open = rules.length - 1;
      }
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && open >= 0) {
        rules[open].body = source.slice(rules[open].start, i);
        selStart = i + 1;
        open = -1;
      }
      if (depth < 0) depth = 0;
    }
  }
  return rules;
}

/* Объявления `--имя: значение;` внутри тела правила. Комментарии начинаются
   с «/*» и под шаблон не подходят, поэтому их можно не вырезать. */
function declarations(body) {
  const out = new Map();
  /* Комментарии вырезаем: в них встречаются двоеточия, и разбор ломался бы
     на однострочных правилах вида `{ --a:#fff; --b:#000; }`, где второе
     объявление идёт не с начала строки. */
  const clean = body.replace(/\/\*[\s\S]*?\*\//g, ' ');
  for (const chunk of clean.split(';')) {
    const m = chunk.match(/(--[a-z0-9-]+)\s*:\s*([\s\S]+)$/i);
    if (!m) continue;
    const value = m[2].trim().replace(/\s+/g, ' ');
    if (value && !out.has(m[1])) out.set(m[1], value);
  }
  return out;
}

function loadTheme() {
  const theme = fs.readFileSync(THEME_FILE, 'utf8');
  const template = fs.readFileSync(TEMPLATE_FILE, 'utf8');
  const rules = allRules(theme).filter((r) => !r.body.includes('{'));
  const byWeight = (a, b) => declarations(b.body).size - declarations(a.body).size;
  const darkRule = rules.filter((r) => r.sel.includes('data-editor-theme="dark"') && !r.sel.includes('not(')).sort(byWeight)[0];
  const lightRule = rules.filter((r) => r.sel.includes('data-editor-theme="light"') && !r.sel.includes('not(')).sort(byWeight)[0];
  if (!darkRule || !lightRule) throw new Error('не найдены блоки токенов dark/light в editor-theme.css');
  return {
    theme,
    template,
    dark: declarations(darkRule.body),
    light: declarations(lightRule.body),
    base: declarations(template), // структурные токены страницы живут в editor-template.css (:root)
  };
}

/* Значение токена с подстановкой ссылок вида var(--другой-токен). */
function resolve(map, name, seen = new Set()) {
  if (seen.has(name)) return undefined;
  seen.add(name);
  const raw = map.get(name);
  if (raw === undefined) return undefined;
  const ref = raw.match(/^var\(\s*(--[a-z0-9-]+)\s*(?:,\s*([^)]+))?\)$/i);
  if (!ref) return raw;
  return resolve(map, ref[1], seen) ?? (ref[2] ? ref[2].trim() : undefined);
}

/* ------------------------------------------------------------------ */
/* Контраст                                                            */
/* ------------------------------------------------------------------ */

function toRgb(value) {
  if (typeof value !== 'string') return null;
  const hex = value.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].split('').map((c) => c + c).join('') : hex[1];
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  }
  const rgb = value.trim().match(/^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  return null;
}

function luminance(value) {
  const rgb = toRgb(value);
  if (!rgb) return null;
  const [r, g, b] = rgb.map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  if (la === null || lb === null) return null;
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

/* ------------------------------------------------------------------ */
/* Отчёт                                                               */
/* ------------------------------------------------------------------ */

function auditTheme(name, map) {
  const issues = [];
  const rows = [];
  const surfaces = SURFACE_TOKENS.map((token) => ({ token, value: resolve(map, token) }))
    .filter((s) => toRgb(s.value));
  for (const token of TEXT_TOKENS) {
    const value = resolve(map, token);
    if (!toRgb(value)) {
      issues.push({ kind: 'not-a-color', theme: name, token, value });
      continue;
    }
    for (const surface of surfaces) {
      const ratio = contrast(value, surface.value);
      rows.push({ theme: name, token, value, surface: surface.token, ratio });
      if (ratio !== null && ratio < AA) {
        issues.push({ kind: 'contrast', theme: name, token, value, surface: surface.token, surfaceValue: surface.value, ratio });
      }
    }
  }
  return { rows, issues };
}

/* Подписи на сплошной акцентной заливке: кнопки «Основное» и «Удалить»,
   счётчики, свотчи акцентов. */
function auditInk(map) {
  const issues = [];
  const pairs = [
    ['--editor-on-accent', '--editor-primary'],
    ['--editor-on-danger', '--editor-danger'],
    ['--editor-on-accent', '--editor-accent'],
    ['--editor-on-accent', '--editor-success'],
    ['--editor-on-accent', '--editor-warning'],
  ];
  for (const [inkToken, fillToken] of pairs) {
    const ink = resolve(map, inkToken);
    const fill = resolve(map, fillToken);
    const ratio = contrast(ink, fill);
    if (ratio === null) {
      issues.push({ kind: 'not-a-color', token: inkToken, value: ink });
    } else if (ratio < AA) {
      issues.push({ kind: 'ink-contrast', token: inkToken, value: ink, fill: fillToken, fillValue: fill, ratio });
    }
  }
  return issues;
}

/* Акцентные пресеты: один цвет на тему, а читаться он должен и как текст
   (ссылка, значение), и как заливка под подписью. */
function accentPresets(themeSource) {
  const out = new Map();
  for (const rule of allRules(themeSource)) {
    const m = rule.sel.match(/data-editor-accent="([a-z]+)"/);
    if (!m) continue;
    const decls = declarations(rule.body);
    if (!decls.size) continue;
    const entry = out.get(m[1]) || {};
    if (decls.has('--studio-accent-dark')) entry.dark = decls.get('--studio-accent-dark');
    if (decls.has('--studio-accent-light')) entry.light = decls.get('--studio-accent-light');
    out.set(m[1], entry);
  }
  return out;
}

function auditPresets({ theme, dark, light }) {
  const issues = [];
  const rows = [];
  const darkSurface = resolve(dark, '--editor-surface-2');
  const lightSurface = resolve(light, '--editor-surface-2');
  for (const [name, preset] of accentPresets(theme)) {
    for (const [themeName, value, ink, surface] of [
      ['dark', preset.dark, resolve(dark, '--editor-on-accent'), darkSurface],
      ['light', preset.light, resolve(light, '--editor-on-accent'), lightSurface],
    ]) {
      if (!toRgb(value)) continue;
      const onInk = contrast(value, ink);
      const onPanel = contrast(value, surface);
      rows.push({ theme: themeName, preset: name, value, onInk, onPanel });
      if (onInk !== null && onInk < AA) issues.push({ kind: 'preset-ink', theme: themeName, preset: name, value, ratio: onInk });
      if (onPanel !== null && onPanel < AA) issues.push({ kind: 'preset-text', theme: themeName, preset: name, value, ratio: onPanel });
    }
  }
  return { rows, issues };
}

/* Все `--editor-*`, объявленные где-либо в CSS редактора: так проверка
   «нет висячих ссылок» не ругается на локальные переменные страниц. */
function declaredTokens() {
  const defined = new Set();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['vendor', 'node_modules', 'dist', 'out'].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (full.endsWith('.css') && !full.endsWith('tailwind.css')) {
        for (const m of fs.readFileSync(full, 'utf8').matchAll(/(--[a-z0-9-]+)\s*:/gi)) defined.add(m[1]);
      }
    }
  };
  walk(path.join(ROOT, 'editor-core'));
  return defined;
}

/* Ссылки `var(--editor-x)` без запасного значения: если такой токен нигде не
   объявлен, свойство становится невалидным и молча не работает. Именно так
   когда-то потерялся --editor-muted (в светлой теме вылезал slate). */
function danglingReferences() {
  const defined = declaredTokens();
  const dangling = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['vendor', 'node_modules'].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (full.endsWith('.css') && !full.endsWith('tailwind.css')) {
        const source = fs.readFileSync(full, 'utf8');
        for (const m of source.matchAll(/var\(\s*(--editor-[a-z0-9-]+)\s*(,)?/gi)) {
          if (m[2]) continue;
          if (defined.has(m[1])) continue;
          if (!dangling.has(m[1])) dangling.set(m[1], new Set());
          dangling.get(m[1]).add(path.relative(ROOT, full));
        }
      }
    }
  };
  walk(path.join(ROOT, 'editor-core'));
  return [...dangling].map(([token, files]) => ({ token, files: [...files] }));
}

/* Токены цвета (а не размеров): те, чьё значение — цвет, тень или микс. */
function colorTokens(map) {
  const out = new Map();
  for (const [name, value] of map) {
    if (/#[0-9a-f]{3,8}|rgba?\(|hsla?\(|color-mix\(/i.test(value)) out.set(name, value);
  }
  return out;
}

function audit() {
  const theme = loadTheme();
  const dark = auditTheme('dark', theme.dark);
  const light = auditTheme('light', theme.light);
  const presets = auditPresets(theme);
  const issues = [...dark.issues, ...light.issues, ...presets.issues, ...auditInk(theme.dark), ...auditInk(theme.light)];
  return {
    theme,
    rows: [...dark.rows, ...light.rows],
    presetRows: presets.rows,
    issues,
    dangling: danglingReferences(),
    tokens: { dark: theme.dark.size, light: theme.light.size },
    parity: (() => {
      const darkColors = [...colorTokens(theme.dark).keys()];
      const lightColors = [...colorTokens(theme.light).keys()];
      return {
        missingInLight: darkColors.filter((t) => !theme.light.has(t)),
        onlyInLight: lightColors.filter((t) => !theme.dark.has(t)),
      };
    })(),
  };
}

module.exports = {
  AA,
  TEXT_TOKENS,
  SURFACE_TOKENS,
  THEME_FILE,
  TEMPLATE_FILE,
  allRules,
  audit,
  auditInk,
  auditPresets,
  auditTheme,
  colorTokens,
  contrast,
  danglingReferences,
  declarations,
  loadTheme,
  luminance,
  resolve,
  toRgb,
};
