#!/usr/bin/env node
/**
 * tools/audit-editors.mjs — аудит страниц редактора «по факту».
 *
 *   node tools/audit-editors.mjs                 # все 25 страниц
 *   node tools/audit-editors.mjs quests-editor.html scenario-editor.html
 *   node tools/audit-editors.mjs --json           # машинный отчёт
 *
 * Что делает: поднимает каждую страницу в JSDOM с реальными скриптами
 * (page-loader, bootstrap, модули editor-core) и фейковым API, затем
 *   • нажимает все кнопки и пункты [role=button];
 *   • заполняет поля, переключает чекбоксы и селекты, отправляет формы;
 *   • ловит необработанные исключения и отклонённые промисы;
 *   • проверяет ссылки ARIA (aria-controls/labelledby/describedby/owns/
 *     activedescendant, label[for]) на существование цели;
 *   • ищет повторяющиеся id в отрендеренном DOM.
 *
 * <dialog> эмулируется по спецификации (showModal на открытом диалоге
 * бросает InvalidStateError), canvas отдаёт рабочий контекст, наблюдатели и
 * matchMedia — заглушки. Поэтому падение означает ошибку страницы, а не
 * ограничение JSDOM.
 *
 * Код возврата 1, если что-то найдено.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { JSDOM, VirtualConsole } = require('jsdom');
const { localResources } = require(path.join(ROOT, 'tests/helpers/page-boot.cjs'));

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const requested = args.filter((a) => a.endsWith('.html'));

const loaderSource = fs.readFileSync(path.join(ROOT, 'editor-core/page-loader.js'), 'utf8');
const PAYLOAD = {
  success: true, ok: true, csrf: 't', data: [], records: [], items: [], files: [], rows: [],
  results: [], tables: [], sections: [], groups: [], settings: {}, config: {}, manifest: { pages: [] },
};

/** Разворачивает тег page-loader в реальный список скриптов страницы. */
function expandLoader(html) {
  const core = loaderSource.slice(loaderSource.indexOf('const scriptTags = ['));
  const srcs = [...core.matchAll(/'<script src="([^"]+)"><\/script>'/g)].map((m) => m[1]);
  const declared = (html.match(/data-map-modules="([^"]+)"/)?.[1] || '')
    .split(',').map((s) => s.trim()).filter(Boolean).map((f) => `editor-core/maps/${f}`);
  const mapMods = ['editor-core/maps/map-worlds.js', 'editor-core/maps/point-map.js', ...declared];
  const tags = [];
  for (const src of srcs) {
    tags.push(src);
    if (src === 'localization/index.js') tags.push('localization/lang_ru.js');
    if (src === 'editor-core/data/db-editor-runtime.js') for (const mm of mapMods) if (!tags.includes(mm)) tags.push(mm);
  }
  const prologue = loaderSource.slice(
    loaderSource.indexOf('let reportedErrors'),
    loaderSource.indexOf("  if (document.readyState === 'loading')"),
  );
  return html.replace(/<script src="editor-core\/page-loader\.js"[^>]*><\/script>/, () => '<script>' + prologue + '</script>'
    + tags.map((t) => `<script src="${t}"></script>`).join('')
    + '<script>window.EditorCore?.bootstrapEditor?.();</script>');
}

/** Контекст 2d, которого достаточно, чтобы отрисовка не падала на заглушке. */
function fakeContext() {
  const gradient = { addColorStop() {} };
  return new Proxy({}, {
    get(_target, prop) {
      if (prop === 'canvas') return null;
      if (prop === 'measureText') return () => ({ width: 10 });
      if (prop === 'createLinearGradient' || prop === 'createRadialGradient' || prop === 'createPattern') return () => gradient;
      if (prop === 'getImageData' || prop === 'createImageData') return () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 });
      if (prop === 'isPointInPath') return () => false;
      return () => {};
    },
    set() { return true; },
  });
}

async function auditPage(page) {
  const errors = [];
  const console_ = [];
  const vc = new VirtualConsole();
  vc.on('error', (...a) => errors.push(a.map((x) => (x && x.stack) || String(x)).join(' ')));
  vc.on('warn', (...a) => console_.push(a.map((x) => String((x && x.message) || x)).join(' ')));
  vc.on('jsdomError', (e) => {
    const message = (e.detail && (e.detail.stack || e.detail.message)) || e.message;
    if (/not implemented/i.test(message)) return; // ограничение JSDOM, не страницы
    errors.push('jsdom: ' + message);
  });

  let html = fs.readFileSync(path.join(ROOT, page), 'utf8').replace(/<script type="module">/g, '<script>');
  if (/<script src="editor-core\/page-loader\.js"/.test(html)) html = expandLoader(html);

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
      window.HTMLElement.prototype.scrollBy = function () {};
      window.Element.prototype.scrollBy = function () {};
      window.confirm = () => true;
      window.alert = () => {};
      window.prompt = () => '';
      window.fetch = async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(PAYLOAD) });
      window.HTMLCanvasElement.prototype.getContext = () => fakeContext();
      const proto = window.HTMLDialogElement && window.HTMLDialogElement.prototype;
      if (proto) {
        // Спецификация: повторный showModal на открытом диалоге — исключение.
        proto.showModal = function () {
          if (this.open) throw new DOMException('The element is already open', 'InvalidStateError');
          this.setAttribute('open', '');
        };
        proto.show = function () { this.setAttribute('open', ''); };
        proto.close = function (value) {
          if (!this.hasAttribute('open')) return;
          this.removeAttribute('open');
          this.returnValue = value ?? '';
          this.dispatchEvent(new window.Event('close'));
        };
      }
      window.addEventListener('unhandledrejection', (event) => errors.push('unhandled rejection: ' + (event.reason?.stack || event.reason)));
    },
  });

  const w = dom.window;
  await new Promise((resolve) => (w.document.readyState === 'complete' ? resolve() : w.addEventListener('load', resolve)));
  await new Promise((resolve) => setTimeout(resolve, 800));

  const click = (el) => {
    try { el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, view: w })); }
    catch (err) { errors.push('click: ' + (err && err.stack || err)); }
  };

  let clicks = 0;
  // Каждую кнопку нажимаем дважды: двойной клик — обычное действие
  // пользователя, и именно он вскрывает неидемпотентные обработчики
  // (повторный showModal, двойная отправка, повторная подписка).
  for (const el of [...w.document.querySelectorAll('button, [role="button"], summary')].slice(0, 60)) {
    if (!el.isConnected || el.disabled) continue;
    click(el);
    clicks++;
    await new Promise((resolve) => setTimeout(resolve, 12));
    if (el.isConnected && !el.disabled) {
      click(el);
      clicks++;
      await new Promise((resolve) => setTimeout(resolve, 12));
    }
  }

  // Поля и формы
  let fields = 0;
  for (const field of [...w.document.querySelectorAll('input, select, textarea')].slice(0, 60)) {
    if (field.type === 'file') continue;
    try {
      if (field.type === 'checkbox' || field.type === 'radio') field.checked = !field.checked;
      else if (field.tagName === 'SELECT') { if (field.options.length > 1) field.selectedIndex = 1; }
      else field.value = field.type === 'number' ? '7' : 'audit';
      field.dispatchEvent(new w.Event('input', { bubbles: true }));
      field.dispatchEvent(new w.Event('change', { bubbles: true }));
      fields++;
    } catch (err) { errors.push('field: ' + (err && err.stack || err)); }
    await new Promise((resolve) => setTimeout(resolve, 4));
  }
  for (const form of w.document.querySelectorAll('form')) {
    try { form.dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true })); }
    catch (err) { errors.push('submit: ' + (err && err.stack || err)); }
  }
  await new Promise((resolve) => setTimeout(resolve, 400));

  // DOM-гигиена отрендеренной страницы
  const doc = w.document;
  const ids = new Map();
  for (const el of doc.querySelectorAll('[id]')) ids.set(el.id, (ids.get(el.id) || 0) + 1);
  const duplicateIds = [...ids].filter(([, count]) => count > 1).map(([id, count]) => `${id} ×${count}`);

  const dangling = [];
  const known = (token) => ids.has(token);
  for (const attr of ['aria-controls', 'aria-labelledby', 'aria-describedby', 'aria-owns', 'aria-activedescendant']) {
    for (const el of doc.querySelectorAll(`[${attr}]`)) {
      for (const token of (el.getAttribute(attr) || '').split(/\s+/).filter(Boolean)) {
        if (!known(token)) dangling.push(`${attr}="${token}" у ${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}`);
      }
    }
  }
  const unnamedDialogs = [];
  for (const dialog of doc.querySelectorAll('dialog')) {
    const named = dialog.getAttribute('aria-label')
      || (dialog.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).some((id) => doc.getElementById(id))
      || dialog.getAttribute('title');
    if (!named) unnamedDialogs.push(`<dialog${dialog.id ? '#' + dialog.id : ''}> без доступного имени`);
  }
  for (const label of doc.querySelectorAll('label[for]')) {
    const target = label.getAttribute('for');
    if (target && !known(target)) dangling.push(`label for="${target}"`);
  }

  w.close();
  return {
    page, clicks, fields,
    errors: [...new Set(errors)],
    warnings: [...new Set(console_)],
    duplicateIds,
    dangling: [...new Set([...dangling, ...unnamedDialogs])],
  };
}

const pages = requested.length ? requested : fs.readdirSync(ROOT).filter((f) => f.endsWith('.html')).sort();
const results = [];
for (const page of pages) results.push(await auditPage(page));

if (asJson) {
  console.log(JSON.stringify(results, null, 2));
} else {
  for (const result of results) {
    const problems = result.errors.length + result.duplicateIds.length + result.dangling.length;
    if (!problems) {
      if (!process.env.AUDIT_VERBOSE) continue;
      console.log(`ok   ${result.page} — кликов ${result.clicks}, полей ${result.fields}`);
      continue;
    }
    console.log(`\n${problems ? '✗' : 'ok'}  ${result.page} — кликов ${result.clicks}, полей ${result.fields}`);
    for (const error of result.errors.slice(0, 6)) console.log('   •', error.split('\n').slice(0, 3).join('\n     '));
    for (const id of result.duplicateIds.slice(0, 6)) console.log('   • повторяющийся id:', id);
    for (const ref of result.dangling.slice(0, 6)) console.log('   • висячая ссылка:', ref);
  }
}

const failed = results.filter((r) => r.errors.length || r.duplicateIds.length || r.dangling.length);
const total = results.length;
console.log(`\nстраниц: ${total}, с замечаниями: ${failed.length}, ошибок: ${results.reduce((sum, r) => sum + r.errors.length, 0)}`);
process.exit(failed.length ? 1 : 0);
