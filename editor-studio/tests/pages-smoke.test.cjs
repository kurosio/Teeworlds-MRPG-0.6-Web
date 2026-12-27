'use strict';
// Дымовая загрузка КАЖДОЙ страницы редактора: реальные скрипты page-loader.js,
// реальный bootstrapEditor() и универсальный фейковый API. Проверяем, что ядро
// поднялось и страница не выбросила ни одной JS-ошибки на инициализации.
// Раньше полностью загружалась только scenario-editor (page-boot), остальные
// 24 страницы покрывались лишь синтаксисом в check.mjs — падение инициализации
// на любой из них проходило бы незамеченным.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM, VirtualConsole } = require('jsdom');
const { localResources } = require('./helpers/page-boot.cjs');

const ROOT = path.join(__dirname, '..');
const loaderSource = fs.readFileSync(path.join(ROOT, 'editor-core/page-loader.js'), 'utf8');

function expandedLoaderTags(html) {
  const core = loaderSource.slice(loaderSource.indexOf('const scriptTags = ['));
  const srcs = [...core.matchAll(/'<script src="([^"]+)"><\/script>'/g)].map(m => m[1]);
  const declared = (html.match(/data-map-modules="([^"]+)"/)?.[1] || '')
    .split(',').map(s => s.trim()).filter(Boolean).map(f => `editor-core/maps/${f}`);
  // Картографические модули лоадер подставляет сам по data-map-modules с
  // зависимостями из MAP_MODULE_TAGS; здесь тот же порядок зависимостей.
  const mapMods = ['editor-core/maps/map-worlds.js', 'editor-core/maps/point-map.js', ...declared];
  const tags = [];
  for (const src of srcs) {
    tags.push(src);
    if (src === 'localization/index.js') tags.push('localization/lang_ru.js');
    if (src === 'editor-core/data/db-editor-runtime.js') {
      for (const mm of mapMods) if (!tags.includes(mm)) tags.push(mm);
    }
  }
  const prologue = loaderSource.slice(
    loaderSource.indexOf('let reportedErrors'),
    loaderSource.indexOf("  if (document.readyState === 'loading')"),
  );
  return '<script>' + prologue + '</script>'
    + tags.map(t => `<script src="${t}"></script>`).join('')
    + '<script>window.EditorCore?.bootstrapEditor?.();</script>';
}

const GENERIC_PAYLOAD = {
  success: true, ok: true, csrf: 't',
  data: [], records: [], items: [], files: [], rows: [], results: [],
  tables: [], sections: [], groups: [], settings: {}, config: {},
  manifest: { pages: [] },
};

async function bootPage(page) {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('error', (...a) => errors.push(a.map(x => (x && x.stack) || String(x)).join(' ')));
  vc.on('jsdomError', e => errors.push('jsdom: ' + ((e.detail && (e.detail.stack || e.detail.message)) || e.message)));
  let html = fs.readFileSync(path.join(ROOT, page), 'utf8').replace(/<script type="module">/g, '<script>');
  if (/<script src="editor-core\/page-loader\.js"/.test(html)) {
    html = html.replace(/<script src="editor-core\/page-loader\.js"[^>]*><\/script>/, () => expandedLoaderTags(html));
  }
  const dom = new JSDOM(html, {
    url: 'http://localhost/' + page,
    runScripts: 'dangerously',
    resources: localResources(),
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(w) {
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
      w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
      w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
      w.HTMLElement.prototype.scrollIntoView = function () {};
      w.HTMLCanvasElement.prototype.getContext = () => null;
      w.fetch = async () => ({
        ok: true, status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify(GENERIC_PAYLOAD),
      });
    },
  });
  try {
    await Promise.race([
      new Promise(resolve => dom.window.addEventListener('load', resolve)),
      new Promise(resolve => setTimeout(resolve, 8000)),
    ]);
    // Даём отработать таймерам инициализации и ответам фейкового API.
    await new Promise(resolve => setTimeout(resolve, 700));
    return { hasCore: !!dom.window.EditorCore, errors };
  } finally {
    try { dom.window.close(); } catch { /* already closed */ }
  }
}

const pages = fs.readdirSync(ROOT).filter(f => f.endsWith('.html')).sort();
assert.ok(pages.length >= 25, `expected at least the 25 studio pages, found ${pages.length}`);

for (const page of pages) {
  test(`page boots without errors: ${page}`, async () => {
    const { hasCore, errors } = await bootPage(page);
    assert.ok(hasCore, 'EditorCore загружен');
    assert.deepEqual(errors, [], errors.join('\n').slice(0, 2000) || 'page errors');
  });
}
