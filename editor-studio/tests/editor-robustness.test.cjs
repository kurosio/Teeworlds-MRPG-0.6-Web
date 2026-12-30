'use strict';
// Устойчивость редакторов к тому, что не является «счастливым путём».
//
// Аудит нашёл три класса ошибок, которые не ловились ни синтаксисом, ни
// дымовой загрузкой страниц:
//   1. `dialog.showModal()` бросает InvalidStateError на уже открытом диалоге,
//      а в браузерах без showModal (Safari < 15.4, старые webview) — TypeError;
//      обработчик умирал на середине, и окно оставалось отрисованным, но не
//      показанным;
//   2. `canvas.getContext('2d')` может вернуть null — исключение вылетало из
//      отрисовки и обрывало весь проход render(), а не только мини-карту;
//   3. `structuredClone` вызывался напрямую в трёх страницах, хотя в
//      editor-core/foundation/utils.js есть cloneData именно для окружений без
//      structuredClone — там страница падала с ReferenceError посреди действия.
//
// Здесь проверяется и сам помощник, и то, что страницы больше не зовут
// браузерные API напрямую.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const { localResources } = require('./helpers/page-boot.cjs');

const ROOT = path.join(__dirname, '..');
const UTILS = path.join(ROOT, 'editor-core/foundation/utils.js');
const loaderSource = fs.readFileSync(path.join(ROOT, 'editor-core/page-loader.js'), 'utf8');

function utilsHarness() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only', url: 'https://studio.test/' });
  dom.window.eval(fs.readFileSync(UTILS, 'utf8'));
  const utils = dom.window.EditorCore.utils;
  const dialog = () => {
    const el = dom.window.document.createElement('dialog');
    dom.window.document.body.append(el);
    return el;
  };
  return { dom, utils, dialog, window: dom.window };
}

test('openDialog: второй вызов не бросает и не открывает диалог заново', () => {
  const { utils, dialog, window } = utilsHarness();
  const el = dialog();
  let calls = 0;
  el.showModal = function () {
    if (this.open) throw new Error('InvalidStateError');
    calls++;
    this.setAttribute('open', '');
  };
  assert.equal(utils.openDialog(el), true);
  assert.equal(utils.openDialog(el), true, 'повторное открытие — не ошибка');
  assert.equal(calls, 1, 'showModal вызван ровно один раз');
  assert.ok(el.hasAttribute('open'));
  window.close();
});

test('openDialog: без showModal показывает диалог атрибутом open', () => {
  const { utils, dialog, window } = utilsHarness();
  const el = dialog(); // в jsdom у <dialog> нет showModal — как в Safari 15.3
  assert.equal(utils.openDialog(el), false, 'модальности нет, но окно показано');
  assert.ok(el.hasAttribute('open'));
  window.close();
});

test('openDialog: InvalidStateError от showModal не ломает обработчик', () => {
  const { utils, dialog, window } = utilsHarness();
  const el = dialog();
  el.showModal = () => { throw new Error('InvalidStateError'); };
  assert.equal(utils.openDialog(el), false);
  assert.ok(el.hasAttribute('open'));
  window.close();
});

test('openDialog: мусор на входе — не исключение', () => {
  const { utils, window } = utilsHarness();
  assert.equal(utils.openDialog(null), false);
  assert.equal(utils.openDialog(undefined), false);
  assert.equal(utils.openDialog({}), false);
  window.close();
});

test('closeDialog: закрывает и в fallback-режиме, повторное закрытие — false', () => {
  const { utils, dialog, window } = utilsHarness();
  const el = dialog();
  utils.openDialog(el); // fallback без showModal
  let closed = 0;
  el.addEventListener('close', () => { closed++; });
  assert.equal(utils.closeDialog(el), true);
  assert.equal(el.hasAttribute('open'), false);
  assert.equal(closed, 1, 'событие close доставлено');
  assert.equal(utils.closeDialog(el), false, 'закрывать нечего');
  window.close();
});

test('cloneData работает без structuredClone', () => {
  const { utils, window } = utilsHarness();
  delete window.structuredClone;
  // данные создаём в том же realm, что и помощник: у объектов из разных
  // realm разные прототипы, и deepEqual сравнивал бы не то, что нужно
  const source = window.eval('({ a: [1, { b: 2 }] })');
  const copy = utils.cloneData(source);
  assert.deepEqual(copy, source);
  assert.notEqual(copy, source);
  assert.notEqual(copy.a, source.a, 'копия глубокая');
  assert.equal(utils.cloneData(null), null);
  window.close();
});

test('страницы и модули не зовут structuredClone напрямую', () => {
  // Разрешён только сам помощник: он один знает, как обойтись без API.
  const offenders = [];
  const check = (file) => {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    source.split('\n').forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return; // комментарий
      if (!/structuredClone\(/.test(line)) return;
      if (line.includes('typeof structuredClone')) return;
      if (file === 'editor-core/foundation/utils.js') return; // сам помощник
      offenders.push(`${file}:${index + 1}`);
    });
  };
  for (const file of fs.readdirSync(ROOT).filter((f) => f.endsWith('.html'))) check(file);
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = path.join(dir, entry.name);
      if (['node_modules', 'vendor', 'tests'].includes(entry.name)) continue;
      if (entry.isDirectory()) walk(rel);
      else if (rel.endsWith('.js')) check(rel);
    }
  };
  walk('editor-core');
  assert.deepEqual(offenders, [], 'используйте EditorCore.utils.cloneData');
});

test('диалоги открываются и закрываются только через помощник', () => {
  const offenders = [];
  const scan = (rel) => {
    const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    source.split('\n').forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
      const match = line.match(/\b([\w$]*(?:[Dd]ialog|picker|timeline|modal)[\w$]*)\.(showModal|close)\s*\(/);
      if (!match) return;
      // внутренности помощника — единственное разрешённое место
      if (rel === path.join('editor-core', 'foundation', 'utils.js')) return;
      offenders.push(`${rel}:${index + 1} ${match[0]}`);
    });
  };
  for (const file of fs.readdirSync(ROOT).filter((f) => f.endsWith('.html'))) scan(file);
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = path.join(dir, entry.name);
      if (['node_modules', 'vendor', 'tests'].includes(entry.name)) continue;
      if (entry.isDirectory()) walk(rel);
      else if (rel.endsWith('.js')) scan(rel);
    }
  };
  walk('editor-core');
  assert.deepEqual(offenders, [], 'showModal/close бросают исключения — используйте openDialog/closeDialog');
});

test('у каждого getContext есть проверка на null', () => {
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = path.join(dir, entry.name);
      if (['node_modules', 'vendor', 'tests'].includes(entry.name)) continue;
      if (entry.isDirectory()) { walk(rel); continue; }
      if (!rel.endsWith('.js')) continue;
      const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n');
      lines.forEach((line, index) => {
        const trimmed = line.trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return; // комментарий
        if (!/getContext\(\s*['"]2d['"]\s*\)/.test(line)) return;
        const next = lines.slice(index + 1, index + 4).join('\n');
        if (!/if\s*\(\s*!\s*\w+\s*\)\s*return/.test(next)) offenders.push(`${rel}:${index + 1}`);
      });
    }
  };
  walk('editor-core');
  assert.deepEqual(offenders, [], 'getContext может вернуть null — нужен ранний return');
});

test('drawMinimap не падает, если 2d-контекст недоступен', () => {
  const dom = new JSDOM('<!doctype html><html><body><canvas id="bp-minimap"></canvas></body></html>', { runScripts: 'outside-only', url: 'https://studio.test/' });
  dom.window.eval(fs.readFileSync(UTILS, 'utf8'));
  dom.window.eval(fs.readFileSync(path.join(ROOT, 'editor-core/scenario/blueprint-view.js'), 'utf8'));
  const View = dom.window.EditorCore.BlueprintView;
  assert.ok(View, 'BlueprintView загружен');
  const view = Object.create(View.prototype);
  view.minimap = dom.window.document.getElementById('bp-minimap');
  view.minimap.getContext = () => null; // браузер отказал в контексте
  view.minimapOn = true;
  view.active = true;
  view.worldBounds = () => ({ minX: 0, minY: 0, maxX: 100, maxY: 100 });
  view.groupEls = new Map();
  view.nodeEls = new Map();
  view.frameEls = new Map();
  view.canvas = view.minimap;
  view.view = { x: 0, y: 0, scale: 1 };
  assert.doesNotThrow(() => view.drawMinimap());
  dom.window.close();
});

test('у каждого <dialog> в разметке есть доступное имя', () => {
  const offenders = [];
  for (const file of fs.readdirSync(ROOT).filter((f) => f.endsWith('.html'))) {
    const dom = new JSDOM(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    const doc = dom.window.document;
    for (const dialog of doc.querySelectorAll('dialog')) {
      const labelledby = (dialog.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
      const named = dialog.getAttribute('aria-label')
        || (labelledby.length > 0 && labelledby.every((id) => doc.getElementById(id)))
        || dialog.getAttribute('title');
      if (!named) offenders.push(`${file}: <dialog${dialog.id ? '#' + dialog.id : ''}>`);
    }
    dom.window.close();
  }
  assert.deepEqual(offenders, [], 'имя берётся из aria-label, aria-labelledby или title');
});

/* ------------------------------------------------------------------ */
/* Интеграция: сценарий-редактор в окружении без showModal и без canvas */
/* ------------------------------------------------------------------ */

function scenarioPageWithoutDialogApi() {
  let html = fs.readFileSync(path.join(ROOT, 'scenario-editor.html'), 'utf8');
  const core = loaderSource.slice(loaderSource.indexOf('const scriptTags = ['));
  const srcs = [...core.matchAll(/'<script src="([^"]+)"><\/script>'/g)].map((m) => m[1]);
  const mapMods = ['editor-core/maps/map-worlds.js', 'editor-core/maps/point-map.js'];
  const tags = [];
  for (const src of srcs) {
    tags.push(src);
    if (src === 'localization/index.js') tags.push('localization/lang_ru.js');
    if (src === 'editor-core/data/db-editor-runtime.js') for (const mm of mapMods) if (!tags.includes(mm)) tags.push(mm);
  }
  const prologue = loaderSource.slice(loaderSource.indexOf('let reportedErrors'), loaderSource.indexOf("  if (document.readyState === 'loading')"));
  return html.replace(/<script src="editor-core\/page-loader\.js"[^>]*><\/script>/, () =>
    '<script>' + prologue + '</script>'
    + tags.map((t) => `<script src="${t}"></script>`).join('')
    + '<script>window.EditorCore?.bootstrapEditor?.();</script>');
}

async function bootStrict(html, page, tweak) {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('error', (...args) => errors.push(args.map((x) => (x && x.stack) || String(x)).join(' ')));
  vc.on('jsdomError', (e) => {
    const message = (e.detail && (e.detail.stack || e.detail.message)) || e.message;
    if (!/not implemented/i.test(message)) errors.push('jsdom: ' + message);
  });
  const dom = new JSDOM(html, {
    url: 'http://localhost/' + page,
    runScripts: 'dangerously',
    resources: localResources(),
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(window) {
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
      window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
      window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
      window.HTMLElement.prototype.scrollIntoView = function () {};
      window.confirm = () => true;
      window.fetch = async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ ok: true, success: true, data: [], files: [], csrf: 't' }) });
      // Браузер без <dialog>-API и без 2d-контекста: так ведут себя старые
      // Safari/webview и окружения с отключённой графикой.
      if (window.HTMLDialogElement) {
        delete window.HTMLDialogElement.prototype.showModal;
        delete window.HTMLDialogElement.prototype.show;
      }
      window.HTMLCanvasElement.prototype.getContext = () => null;
      if (tweak) tweak(window);
    },
  });
  const w = dom.window;
  await new Promise((resolve) => (w.document.readyState === 'complete' ? resolve() : w.addEventListener('load', resolve)));
  await new Promise((resolve) => setTimeout(resolve, 900));
  return { w, errors, close: () => { try { w.close(); } catch { /* already closed */ } } };
}

test('сценарий-редактор работает без showModal и с null-контекстом canvas', async () => {
  const { w, errors, close } = await bootStrict(scenarioPageWithoutDialogApi(), 'scenario-editor.html');
  try {
    const click = (selector) => {
      const el = w.document.querySelector(selector);
      if (!el) return false;
      el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, view: w }));
      return true;
    };
    // кнопки, которые раньше валили обработчик: таймлайн, мини-карта и
    // открытие любого <dialog> в окружении без showModal
    const clicked = ['#sc-open-timeline', '#bp-minimap-toggle', '[data-bp-minimap]', '#bp-toggle-minimap'].filter(click);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const timeline = w.document.getElementById('sc-cutscene-timeline');
    if (clicked.includes('#sc-open-timeline') && timeline) {
      assert.ok(timeline.hasAttribute('open'), 'диалог показан даже без showModal');
    }
    assert.deepEqual(errors, [], errors.join('\n').slice(0, 1500));
  } finally {
    close();
  }
});
