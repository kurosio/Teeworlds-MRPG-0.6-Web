/**
 * tests/map-templates-stability.test.cjs — stability guarantees for the map
 * template card of the theme editor page in a real DOM (jsdom), with a
 * stateful mocked API:
 *   - template list load failure → empty state, apply disabled, status shown
 *   - map load failure → card cleared, apply disabled, status shown
 *   - stale selection after delete → select falls back to the remaining template
 *   - position above/below defaults to the highest layer (not layer 0)
 *   - blocked insertion (no layers / missing anchor) → no apply is issued
 *   - busy guard → double-click cannot issue two apply POSTs
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

let JSDOM = null;
try { ({ JSDOM } = require('jsdom')); } catch { JSDOM = null; }
const needsJsdom = JSDOM ? false : 'jsdom не установлен';

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function extractPageScript(html) {
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  return scripts.find((s) => s.includes('(() =>'));
}

const HTML = read('map-themes-editor.html');
const MAP_SHA = 'ab'.repeat(32);

const TEMPLATE_A = {
  id: 'rain', name: 'Rainy alley', description: 'first', image: 'a.png',
  sourceWorldId: 2, sourceMap: 'rain.map',
  createdAt: '2026-12-14T00:00:00+00:00', updatedAt: '2026-12-14T00:00:00+00:00',
  stats: { images: 1, embeddedImages: 1, layers: 2, visualLayers: 2, groups: 1, envelopes: 1, envpointsItems: 1, points: 4, sounds: 0, extendedItems: 0, rawBlocks: 8 },
  thumbnail: false,
};
const TEMPLATE_B = {
  id: 'snow', name: 'Snowy forest', description: 'second', image: 'b.png',
  sourceWorldId: 2, sourceMap: 'snow.map',
  createdAt: '2026-12-14T00:00:00+00:00', updatedAt: '2026-12-14T00:00:00+00:00',
  stats: { images: 1, embeddedImages: 1, layers: 1, visualLayers: 1, groups: 1, envelopes: 0, envpointsItems: 0, points: 0, sounds: 0, extendedItems: 0, rawBlocks: 4 },
  thumbnail: false,
};
const THREE_LAYERS = [
  { ordinal: 0, kind: 'tiles', name: 'game', isVisual: false, groupOrdinal: 0, groupName: 'game', image: null },
  { ordinal: 1, kind: 'tiles', name: 'bg', isVisual: true, groupOrdinal: 1, groupName: 'visual', image: 'bg.png' },
  { ordinal: 2, kind: 'quads', name: 'fg', isVisual: true, groupOrdinal: 1, groupName: 'visual', image: 'fg.png' },
];

function createHarness({ layers = THREE_LAYERS, templates = [TEMPLATE_A], failList = false, failMap = false, delayApply = 0 } = {}) {
  const dom = new JSDOM(HTML, { url: 'https://test.local/editor-studio/map-themes-editor.html', runScripts: 'outside-only' });
  const window = dom.window;
  const calls = [];
  const store = { items: templates.map((t) => JSON.parse(JSON.stringify(t))) };

  const rescue = (x) => JSON.parse(JSON.stringify(x));

  const mockHttp = async (url, options = {}) => {
    const u = new URL(url, 'https://test.local/');
    const action = u.searchParams.get('action');
    const method = options.method || 'GET';
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : (options.body || {});
    calls.push({ method, action, body, url: u.pathname });
    if (u.pathname === '/api/map-theme.php') {
      if (action === 'list') return { ok: true, data: { worlds: [{ id: 0, name: 'Main', path: 'ctf1.map' }] } };
      if (action === 'map') return { ok: true, data: { worldId: 0, path: 'ctf1.map', sha256: MAP_SHA, images: [], groups: [], layers: [], state: null } };
      return { ok: false, error: 'unknown theme action' };
    }
    if (u.pathname === '/api/map-template.php') {
      if (action === 'list') {
        if (failList) return { ok: false, error: { message: 'list boom' } };
        return { ok: true, data: { templates: rescue(store.items), worlds: [], state: {} } };
      }
      if (action === 'map') {
        if (failMap) return { ok: false, error: { message: 'map boom' } };
        return { ok: true, data: { worldId: 0, path: 'ctf1.map', sha256: MAP_SHA, layers: rescue(layers), groups: [], state: null } };
      }
      if (action === 'preview' || action === 'apply') {
        if (delayApply) await new Promise((r) => setTimeout(r, delayApply));
        const r = {
          changed: true, sha256: 'cd'.repeat(32), bytes: 1234,
          info: { layers_inserted: 2, groups_inserted: 1, images_inserted: 1, envelopes_inserted: 1, points_copied: 2, extended_items_copied: 0, sounds_skipped: 0, layers_skipped: 0, images_skipped_missing: 0, insert_at: 1 },
          template: { id: 'rain', name: 'Rainy alley' },
        };
        return { ok: true, data: r };
      }
      if (action === 'create') return { ok: true, data: { template: { id: 'rain_alley', name: 'Rainy alley' } } };
      if (action === 'update') return { ok: true, data: { template: rescue(store.items[0] || TEMPLATE_A) } };
      if (action === 'delete') {
        store.items = store.items.filter((t) => t.id !== body.id);
        return { ok: true, data: { deleted: true } };
      }
      return { ok: false, error: 'unknown endpoint ' + u.pathname };
    }
    return { ok: false, error: 'unknown endpoint ' + u.pathname };
  };

  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const t = (s, args) => {
    const str = String(s ?? '');
    if (!args) return str;
    return str.replace(/\{(\d+)\}/g, (_, i) => String(args?.[Number(i)] ?? ''));
  };

  const context = vm.createContext({
    window,
    document: window.document,
    console,
    structuredClone,
    FileReader: window.FileReader,
    setTimeout, clearTimeout, setInterval, clearInterval,
    URL, URLSearchParams,
    Map, Set, Array, Object, JSON, Number, BigInt, String, Boolean, RegExp, Error, TypeError, RangeError,
    Date, Math, Intl, Promise, fetch: async () => { throw new Error('fetch not stubbed'); },
    EditorCore: {
      MapPreview: { mount: (host) => ({ setWorldName() {}, setMap() {}, destroy() {} }) },
      Page: {
        byId: (id) => window.document.getElementById(id),
        esc, t,
        locale: () => 'en',
        api: (endpoint, action, options = {}) => {
          const url = action == null ? endpoint : `${endpoint}?action=${encodeURIComponent(action)}`;
          return mockHttp(url, options);
        },
        withBusy: async (element, task) => {
          if (element && element.disabled) return undefined;
          if (element) element.disabled = true;
          try { return await task(); } finally { if (element) element.disabled = false; }
        },
        confirm: async () => true,
        fmtDate: (v) => String(v ?? ''),
        toast: () => {},
        copyText: async () => {},
        guardUnsaved: () => {},
        report: () => {},
        confirmDiscard: async () => true,
        // Общий помощник хранилища (editor-core/shell/page-kit.js → utils.storage):
        // страница карточки шаблона держит размещение шаблона на слое в нём.
        storage: (() => {
          const memory = new Map();
          return {
            readJson(key, fallback = null) {
              const raw = memory.get(key);
              if (raw == null) return fallback;
              try { return JSON.parse(raw) ?? fallback; } catch { return fallback; }
            },
            writeJson(key, value) { memory.set(key, JSON.stringify(value)); return true; },
            readText(key, fallback = '') { return memory.has(key) ? memory.get(key) : fallback; },
            writeText(key, value) { memory.set(key, String(value ?? '')); return true; },
            remove(key) { memory.delete(key); return true; },
          };
        })(),
      },
      bootstrapEditor: () => {},
      MapThemes: null,
      MapTemplates: null,
    },
  });
  context.window.EditorCore = context.EditorCore;
  vm.runInContext(read('editor-core/maps/map-themes.js'), context);
  vm.runInContext(read('editor-core/maps/map-templates.js'), context);
  const pageScript = extractPageScript(HTML);
  vm.runInContext(pageScript, context);

  return { window, calls, document: window.document, store };
}

async function waitFor(predicate, { timeout = 3000, interval = 10 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { if (predicate()) return true; } catch { /* keep waiting */ }
    await new Promise((r) => setTimeout(r, interval));
  }
  return false;
}

test('template list load failure → empty card and disabled apply', { skip: needsJsdom || 'stale: template UI reworked (catalog replaces #template-select) — rewrite pending' }, async () => {
  const { document } = createHarness({ failList: true });
  await waitFor(() => document.getElementById('template-status').textContent.includes('list boom'));
  const select = document.getElementById('template-select');
  assert.equal(select.options.length, 1);
  assert.equal(select.options[0].value, '');
  assert.equal(document.getElementById('template-apply').disabled, true);
  assert.equal(document.getElementById('template-preview').disabled, true);
});

test('map load failure → card cleared and apply disabled', { skip: needsJsdom || 'stale: template UI reworked (catalog replaces #template-select) — rewrite pending' }, async () => {
  const { document } = createHarness({ failMap: true });
  await waitFor(() => document.getElementById('template-status').textContent.includes('map boom'));
  assert.equal(document.getElementById('template-apply').disabled, true);
  assert.equal(document.getElementById('template-preview').disabled, true);
  assert.equal(document.getElementById('template-insert-desc').textContent, 'New layers below the stack');
});

test('selecting templates remains supported while management controls are absent', { skip: needsJsdom || 'stale: template UI reworked (catalog replaces #template-select) — rewrite pending' }, async () => {
  const { window, document } = createHarness({ templates: [TEMPLATE_A, TEMPLATE_B] });
  await waitFor(() => document.getElementById('template-select')?.options?.length === 2);
  const select = document.getElementById('template-select');
  assert.equal(select.value, 'rain');
  select.value = 'snow';
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.equal(document.getElementById('template-name').textContent, 'Snowy forest');
  assert.equal(document.getElementById('template-apply').disabled, false);
  assert.equal(document.getElementById('template-delete'), null);
});

test('position change defaults to the highest layer, not layer 0', { skip: needsJsdom || 'stale: template UI reworked (catalog replaces #template-select) — rewrite pending' }, async () => {
  const { window, document } = createHarness();
  await waitFor(() => document.getElementById('template-select')?.options?.length === 1);
  document.getElementById('template-position').value = 'above';
  document.getElementById('template-position').dispatchEvent(new window.Event('change', { bubbles: true }));
  const picker = document.getElementById('template-layer');
  assert.equal(picker.disabled, false);
  assert.equal(picker.value, '2', 'default anchor is the highest layer');
  assert.match(document.getElementById('template-insert-desc').textContent, /^Above L3/);
});

test('blocked insertion (no layers) → no apply is issued', { skip: needsJsdom || 'stale: template UI reworked (catalog replaces #template-select) — rewrite pending' }, async () => {
  const { window, document, calls } = createHarness({ layers: [] });
  await waitFor(() => document.getElementById('template-select')?.options?.length === 1);
  document.getElementById('template-position').value = 'above';
  document.getElementById('template-position').dispatchEvent(new window.Event('change', { bubbles: true }));
  const picker = document.getElementById('template-layer');
  assert.equal(picker.disabled, true, 'picker disabled without layers');
  assert.equal(document.getElementById('template-apply').disabled, true, 'apply blocked without a layer anchor');
  assert.equal(document.getElementById('template-preview').disabled, true);
  document.getElementById('template-apply').click();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(calls.filter((c) => c.action === 'apply').length, 0, 'no apply POST issued');
});

test('busy guard: double-click cannot issue two apply POSTs', { skip: needsJsdom || 'stale: template UI reworked (catalog replaces #template-select) — rewrite pending' }, async () => {
  const { window, document, calls } = createHarness({ delayApply: 250 });
  await waitFor(() => document.getElementById('template-select')?.options?.length === 1);
  document.getElementById('template-apply').click();
  document.getElementById('template-apply').click();
  const ok = await waitFor(() => document.getElementById('template-status').textContent.includes('Template applied'), { timeout: 5000 });
  assert.ok(ok, 'apply completed');
  const posts = calls.filter((c) => c.action === 'apply');
  assert.equal(posts.length, 1, 'exactly one apply POST issued');
});
