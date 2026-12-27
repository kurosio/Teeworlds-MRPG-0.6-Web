'use strict';
// Boots the whole scenario-editor.html page in JSDOM: the real scripts of page-loader.js,
// the real bootstrap and ScenarioApp, and a fake api.php that serves `files` (an object, or a
// function returning one, possibly late) and records every POST. `window.__app` is ScenarioApp.
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM, VirtualConsole, requestInterceptor } = require('jsdom');
const ROOT = path.join(__dirname, '..', '..');

// jsdom 31 убрал ResourceLoader: локальные файлы раздаём через requestInterceptor,
// который возвращает синтетический Response и не даёт запросу уйти в сеть.
function localResources() {
  return {
    interceptors: [requestInterceptor((request) => {
      const u = new URL(request.url);
      if (u.pathname.endsWith('.css') || /\.(woff2?|ttf|png|svg)$/.test(u.pathname)) return new Response('');
      const file = path.join(ROOT, decodeURIComponent(u.pathname));
      try {
        return new Response(fs.readFileSync(file), { headers: { 'Content-Type': 'application/javascript' } });
      } catch {
        return new Response('Not Found', { status: 404 });
      }
    })],
  };
}

async function boot({ files = {}, onPost } = {}) {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('error', (...a) => errors.push(a.map(x => (x && x.stack) || String(x)).join(' ')));
  vc.on('jsdomError', (e) => errors.push('jsdom: ' + (e.stack || e.message) + (e.detail ? ' ' + (e.detail.stack || e.detail) : '')));
  // Маркеры загрузки: если структура scenario-editor.html изменится, тест
  // должен падать здесь с понятной причиной, а не таймаутиться в ожидании
  // редактора, который так и не поднялся.
  const rawHtml = fs.readFileSync(path.join(ROOT, 'scenario-editor.html'), 'utf8');
  for (const marker of ['<script type="module">', 'ScenarioApp.mount();']) {
    if (!rawHtml.includes(marker)) {
      throw new Error(`page-boot: scenario-editor.html не содержит маркер ${JSON.stringify(marker)} — обновите page-boot.cjs под новую структуру страницы`);
    }
  }
  let html = rawHtml.replace('<script type="module">', '<script>').replace('ScenarioApp.mount();', 'ScenarioApp.mount(); window.__app = ScenarioApp;');
  const loaderTag = /<script src="editor-core\/page-loader.js"[^>]*><\/script>/;
  if (!loaderTag.test(rawHtml)) {
    throw new Error('page-boot: scenario-editor.html не подключает editor-core/page-loader.js ожидаемым тегом');
  }
  const loader = fs.readFileSync(path.join(ROOT, 'editor-core/page-loader.js'), 'utf8');
  for (const anchor of ['const scriptTags = [', 'let reportedErrors', "if (document.readyState === 'loading')"]) {
    if (!loader.includes(anchor)) {
      throw new Error(`page-boot: якорь ${JSON.stringify(anchor)} не найден в page-loader.js — обновите page-boot.cjs под новую структуру лоадера`);
    }
  }
  const core = loader.slice(loader.indexOf('const scriptTags = ['));
  const srcs = [...core.matchAll(/'<script src="([^"]+)"><\/script>'/g)].map(m => m[1]);
  const map = ['editor-core/maps/map-worlds.js', 'editor-core/maps/point-map.js', 'editor-core/maps/position-picker.js'];
  const tags = [];
  for (const src of srcs) {
    tags.push(src);
    if (src === 'localization/index.js') tags.push('localization/lang_ru.js');
    if (src === 'editor-core/data/db-editor-runtime.js') tags.push(...map);
  }
  const expanded = '<script>' + loader.slice(loader.indexOf('let reportedErrors'), loader.indexOf("  if (document.readyState === 'loading')")) + '</script>'
    + tags.map(t => `<script src="${t}"></script>`).join('') + '<script>window.EditorCore?.bootstrapEditor?.();</script>';
  html = html.replace(loaderTag, () => expanded);
  const posts = [];
  const dom = new JSDOM(html, {
    url: 'http://localhost/scenario-editor.html', runScripts: 'dangerously', resources: localResources(),
    pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w) {
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
      w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
      w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
      w.HTMLElement.prototype.scrollIntoView = function () {};
      w.fetch = async (url, opts = {}) => {
        const u = new URL(url, 'http://localhost/');
        const reply = (obj, status = 200) => ({ ok: status < 400, status, headers: { get: () => null }, text: async () => JSON.stringify(obj) });
        if (!u.pathname.endsWith('api.php')) return reply({ ok: true });
        if ((opts.method || 'GET') !== 'GET') {
          const body = JSON.parse(opts.body || '{}');
          posts.push(body);
          if (onPost) return reply(await onPost(body));
          return reply({ success: true, message: 'saved', csrf: 't' });
        }
        if (u.searchParams.get('action') === 'list') return reply({ success: true, files: Object.keys(files), csrf: 't' });
        if (u.searchParams.get('action') === 'csrf') return reply({ ok: true, csrf: 't' });
        const f = u.searchParams.get('file');
        if (f && f in files) {
          const v = files[f];
          if (typeof v === 'function') return reply(await v());
          return reply(v);
        }
        return reply({ ok: true, csrf: 't' });
      };
    },
  });
  const w = dom.window;
  await new Promise(r => w.addEventListener('load', r));
  for (let i = 0; i < 100 && !w.__app?.state?.editor; i++) await new Promise(r => setTimeout(r, 20));
  return { dom, w, errors, posts };
}
async function bootEditor(t, options) {
  const page = await boot(options);
  // let the answers of the fake api and the UI timers finish before the window goes away
  if (t) t.after(async () => { await new Promise(resolve => setTimeout(resolve, 300)); page.w.close(); });
  const editor = page.w.__app?.state?.editor;
  if (!editor) {
    const details = page.errors.slice(0, 3).join('\n');
    throw new Error(`page-boot: ScenarioEditor не поднялся после загрузки страницы${details ? `\nПервые ошибки страницы:\n${details}` : ''}`);
  }
  return { ...page, editor };
}

module.exports = { boot, bootEditor, localResources };

