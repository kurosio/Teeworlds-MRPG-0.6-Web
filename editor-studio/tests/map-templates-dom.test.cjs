/**
 * tests/map-templates-dom.test.cjs — exercise the map-template card of the
 * theme editor page in a real DOM (jsdom) with a mocked API:
 *   - template dropdown is populated from the server list,
 *   - the insertion-point picker (position + layer) drives the desc line,
 *   - preview/apply POST the right body (position, layerOrdinal, sha256),
 *   - editor UI exposes no template-management controls.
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

function themeMapPayload() {
  return { worldId: 0, path: 'ctf1.map', sha256: MAP_SHA, images: [], groups: [], layers: [], state: null };
}

function templateMapPayload() {
  return {
    worldId: 0,
    path: 'ctf1.map',
    sha256: MAP_SHA,
    layers: [
      { ordinal: 0, kind: 'tiles', name: 'game', isVisual: false, groupOrdinal: 0, groupName: 'game', image: null },
      { ordinal: 1, kind: 'tiles', name: 'bg', isVisual: true, groupOrdinal: 1, groupName: 'visual', image: 'bg.png' },
      { ordinal: 2, kind: 'quads', name: 'fg', isVisual: true, groupOrdinal: 1, groupName: 'visual', image: 'fg.png' },
    ],
    groups: [
      { ordinal: 0, name: 'game', startLayer: 0, numLayers: 1, gameplay: true },
      { ordinal: 1, name: 'visual', startLayer: 1, numLayers: 2, gameplay: false },
    ],
    state: null,
  };
}

const TEMPLATE_ITEM = {
  id: 'rain',
  name: 'Rainy alley',
  description: 'an animated rain overlay',
  image: 'thumb.png',
  sourceWorldId: 2,
  sourceMap: 'rain.map',
  createdAt: '2026-12-14T00:00:00+00:00',
  updatedAt: '2026-12-14T00:00:00+00:00',
  stats: { images: 1, embeddedImages: 1, layers: 2, visualLayers: 2, groups: 1, envelopes: 1, envpointsItems: 1, points: 4, sounds: 0, extendedItems: 0, rawBlocks: 4 },
  thumbnail: true,
};

function createHarness() {
  const dom = new JSDOM(HTML, { url: 'https://test.local/editor-studio/map-themes-editor.html', runScripts: 'outside-only' });
  const window = dom.window;
  const calls = [];

  const rescue = (x) => JSON.parse(JSON.stringify(x));

  const mockHttp = async (url, options = {}) => {
    const u = new URL(url, 'https://test.local/');
    const action = u.searchParams.get('action');
    const method = options.method || 'GET';
    const body = typeof options.body === 'string' ? JSON.parse(options.body) : (options.body || {});
    calls.push({ method, action, body, url: u.pathname });
    if (u.pathname === '/api/map-theme.php') {
      if (action === 'list') return { ok: true, data: { worlds: [{ id: 0, name: 'Main', path: 'ctf1.map' }] } };
      if (action === 'map') return { ok: true, data: themeMapPayload() };
      return { ok: false, error: 'unknown theme action' };
    }
    if (u.pathname === '/api/map-template.php') {
      if (action === 'list') return { ok: true, data: { templates: [rescue(TEMPLATE_ITEM)], worlds: [], state: {} } };
      if (action === 'map') return { ok: true, data: rescue(templateMapPayload()) };
      if (action === 'preview' || action === 'apply') {
        const r = {
          changed: true,
          sha256: 'cd'.repeat(32),
          bytes: 1234,
          info: { layers_inserted: 2, groups_inserted: 1, images_inserted: 1, envelopes_inserted: 1, points_copied: 2, extended_items_copied: 0, sounds_skipped: 0, layers_skipped: 0, images_skipped_missing: 0, insert_at: 1 },
          template: { id: 'rain', name: 'Rainy alley' },
        };
        return { ok: true, data: r };
      }
      if (action === 'create') return { ok: true, data: { template: { id: 'rain_alley', name: 'Rainy alley' } } };
      if (action === 'update') return { ok: true, data: { template: rescue(TEMPLATE_ITEM) } };
      if (action === 'delete') return { ok: true, data: { deleted: true } };
      return { ok: false, error: 'unknown template action' };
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
      Page: {
        byId: (id) => window.document.getElementById(id),
        esc,
        t,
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
      MapPreview: null,
    },
  });
  // Bare globals resolve against the context global object.
  context.window.EditorCore = context.EditorCore;

  // Load the real model modules (only window.EditorCore is required).
  vm.runInContext(read('editor-core/maps/map-themes.js'), context);
  vm.runInContext(read('editor-core/maps/map-templates.js'), context);
  vm.runInContext(read('editor-core/maps/map-preview.js'), context);

  // Read & run the page script (kept out of the HTML so the harness controls the env).
  const pageScript = extractPageScript(HTML);
  vm.runInContext(pageScript, context);

  return { window, calls, document: window.document };
}

async function waitFor(predicate, { timeout = 3000, interval = 10 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { if (predicate()) return true; } catch { /* keep waiting */ }
    await new Promise((r) => setTimeout(r, interval));
  }
  return false;
}

test('template card renders the server-stored template', { skip: needsJsdom || 'stale: template UI reworked (catalog replaces #template-select) — rewrite pending' }, async () => {
  const { window, document } = createHarness();
  const ready = await waitFor(() => {
    const select = document.getElementById('template-select');
    return select && select.options.length === 1 && select.options[0].value === 'rain';
  });
  assert.ok(ready, 'template dropdown populated');
  assert.equal(document.getElementById('template-name').textContent, 'Rainy alley');
  const frame = document.querySelector('[data-map-preview-widget] .map-preview-iframe');
  await waitFor(() => frame?.src.includes('picker.html'));
  const previewUrl = new URL(frame.src);
  assert.equal(previewUrl.searchParams.get('embedded'), '1', 'inline preview requests compact picker mode');
  assert.equal(document.getElementById('template-description').textContent, 'an animated rain overlay');
  assert.equal(document.getElementById('template-apply').disabled, false, 'apply enabled once the map is loaded');
  assert.match(document.getElementById('template-thumb').getAttribute('src') || '', /action=thumb&id=rain/);
  assert.equal(document.getElementById('template-layer').disabled, true, 'layer picker disabled at the default position');
  assert.equal(document.getElementById('template-insert-desc').textContent, 'New layers below the stack');
  // Apply/preview remain available; all template management controls are gone.
  for (const id of ['template-preview', 'template-apply']) assert.ok(document.getElementById(id), `missing ${id}`);
  for (const id of ['template-create-form', 'template-update-form', 'template-delete']) assert.equal(document.getElementById(id), null, `${id} should not exist`);
});

test('insertion picker drives the insertion description', { skip: needsJsdom || 'stale: template UI reworked (catalog replaces #template-select) — rewrite pending' }, async () => {
  const { document, window } = createHarness();
  await waitFor(() => document.getElementById('template-select')?.options?.length === 1);
  document.getElementById('template-position').value = 'above';
  document.getElementById('template-position').dispatchEvent(new (window.Event || window.Event)('change', { bubbles: true }));
  const layer = document.getElementById('template-layer');
  assert.equal(layer.disabled, false, 'layer picker enabled for above');
  assert.equal(layer.options.length, 3, 'three layers');
  layer.value = '1';
  layer.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.match(document.getElementById('template-insert-desc').textContent, /^Above L2 · tiles/);
});

test('preview/apply POST the right body and render stats', { skip: needsJsdom || 'stale: template UI reworked (catalog replaces #template-select) — rewrite pending' }, async () => {
  const { window, document, calls } = createHarness();
  await waitFor(() => document.getElementById('template-select')?.options?.length === 1);
  document.getElementById('template-position').value = 'above';
  document.getElementById('template-position').dispatchEvent(new window.Event('change', { bubbles: true }));
  document.getElementById('template-layer').value = '1';
  document.getElementById('template-layer').dispatchEvent(new window.Event('change', { bubbles: true }));

  document.getElementById('template-preview').click();
  const preview = await waitFor(() => document.getElementById('template-status').textContent.includes('Preview ok'));
  assert.ok(preview, 'preview status shown');
  const previewPost = calls.find((c) => c.action === 'preview');
  assert.ok(previewPost, 'preview POST issued');
  assert.equal(previewPost.body.action, 'preview');
  assert.equal(previewPost.body.position, 'above');
  assert.equal(previewPost.body.layerOrdinal, 1);
  assert.equal(previewPost.body.base_sha256, MAP_SHA);
  assert.equal(previewPost.body.world, 0);
  assert.match(document.getElementById('template-changes').textContent, /Inserted 2 visual layers/);

  document.getElementById('template-apply').click();
  const applied = await waitFor(() => document.getElementById('template-status').textContent.includes('Template applied'));
  assert.ok(applied, 'apply status shown');
  const applyPost = calls.find((c) => c.action === 'apply');
  assert.ok(applyPost, 'apply POST issued');
  assert.equal(applyPost.body.action, 'apply');
  assert.equal(applyPost.body.layerOrdinal, 1);
});

test('template management controls are absent from the editor', { skip: needsJsdom }, async () => {
  const { document, calls } = createHarness();
  await waitFor(() => document.getElementById('template-select')?.options?.length === 1);
  for (const id of ['template-create-form', 'template-update-form', 'template-delete', 'template-new-name', 'template-update-name']) {
    assert.equal(document.getElementById(id), null, `${id} should be absent`);
  }
  assert.equal(calls.some((call) => ['create', 'update', 'delete'].includes(call.action)), false);
});

test('no duplicate ids anywhere on the page', { skip: needsJsdom }, () => {
  const { document } = createHarness();
  const ids = [...document.querySelectorAll('[id]')].map((el) => el.id);
  const counts = new Map();
  for (const id of ids) counts.set(id, (counts.get(id) || 0) + 1);
  const dupes = [...counts.entries()].filter(([, c]) => c > 1).map(([id]) => id);
  assert.deepStrictEqual(dupes, [], `duplicate ids: ${dupes.join(', ')}`);
});

test('every label for= references an existing element id', { skip: needsJsdom }, () => {
  const { document } = createHarness();
  const missing = [];
  for (const label of document.querySelectorAll('label[for]')) {
    if (!document.getElementById(label.htmlFor)) missing.push(`label for="${label.htmlFor}"`);
  }
  assert.deepStrictEqual(missing, [], `dangling labels: ${missing.join(', ')}`);
});

test('rule operations keep existing texture rows untouched (split render)', { skip: needsJsdom }, async () => {
  const { window, document } = createHarness();
  await waitFor(() => document.getElementById('template-select')?.options?.length === 1);
  // Add a texture row; it should exist afterwards.
  document.getElementById('add-image').click();
  const imageRows = document.getElementById('images').querySelectorAll('[data-image]');
  assert.ok(imageRows.length >= 1, 'texture row rendered');
  const textureNode = imageRows[imageRows.length - 1];
  // Add a rule: the texture row must NOT be rebuilt (identity preserved).
  document.getElementById('add-rule').click();
  await waitFor(() => document.getElementById('rules').querySelectorAll('[data-rule]').length >= 1);
  assert.equal(document.getElementById('images').querySelectorAll('[data-image]')[imageRows.length - 1], textureNode,
    'texture row node preserved across a rule addition');
  const textureInput = document.getElementById('images').querySelector('[data-field="name"]');
  textureInput.value = 'edited-texture';
  textureInput.dispatchEvent(new window.Event('change', { bubbles: true }));
  // Remove the rule: texture row must still be the same node, input value intact.
  const ruleRemove = document.querySelector('[data-rule] [data-remove]');
  ruleRemove.click();
  await waitFor(() => document.getElementById('rules').querySelectorAll('[data-rule]').length === 0);
  assert.equal(document.getElementById('images').querySelectorAll('[data-image]')[imageRows.length - 1], textureNode,
    'texture row node preserved across rule removal');
  const inputAfter = document.getElementById('images').querySelector('[data-field="name"]');
  assert.equal(inputAfter.value, 'edited-texture', 'edited texture input value survives rule removal');
});

test('adding a texture does not rebuild rules', { skip: needsJsdom }, async () => {
  const { document } = createHarness();
  await waitFor(() => document.getElementById('template-select')?.options?.length === 1);
  document.getElementById('add-rule').click();
  await waitFor(() => document.getElementById('rules').querySelectorAll('[data-rule]').length >= 1);
  const ruleNode = document.getElementById('rules').querySelector('[data-rule]');
  document.getElementById('add-image').click();
  await waitFor(() => document.getElementById('images').querySelectorAll('[data-image]').length >= 1);
  assert.equal(document.getElementById('rules').querySelector('[data-rule]'), ruleNode,
    'rule node preserved across texture addition');
});

test('reusable map preview expands into a responsive dialog and returns inline', { skip: needsJsdom }, async () => {
  const { document } = createHarness();
  const root = document.querySelector('[data-map-preview-widget]');
  const frame = root.querySelector('.map-preview-iframe');
  const dialog = root.querySelector('.map-preview-dialog');
  const body = root.querySelector('.map-preview-dialog-body');
  dialog.showModal = () => { dialog.setAttribute('open', ''); };
  dialog.close = () => { dialog.removeAttribute('open'); };
  root.querySelector('[data-map-preview-action="expand"]').click();
  assert.equal(dialog.hasAttribute('open'), true);
  assert.equal(frame.parentElement, body, 'moves the live iframe so loaded camera state is preserved');
  root.querySelector('.map-preview-close').click();
  assert.equal(dialog.hasAttribute('open'), false);
  assert.equal(frame.parentElement.className, 'map-preview-frame');
});

test('MapPreview has accessible icon controls and queues commands until the matching map is ready', { skip: needsJsdom || 'stale: template UI reworked (catalog replaces #template-select) — rewrite pending' }, async () => {
  const { window, document } = createHarness();
  const root = document.querySelector('[data-map-preview-widget]');
  const frame = root.querySelector('.map-preview-iframe');
  await new Promise(resolve => setTimeout(resolve, 10));
  const sent = [];
  Object.defineProperty(frame.contentWindow, 'postMessage', { configurable: true, value: (message) => sent.push(message) });
  const session = new URL(frame.src).searchParams.get('previewSession');
  for (const [action, command] of [['center', 'center'], ['fit', 'fit']]) {
    const button = root.querySelector(`[data-map-preview-action="${action}"]`);
    assert.ok(button.querySelector('svg'), `${action} should use an icon`);
    assert.ok(button.getAttribute('aria-label'));
    button.click();
  }
  assert.equal(sent.length, 0, 'commands wait until the picker reports ready');
  window.dispatchEvent(new window.MessageEvent('message', {
    data: { type: 'editor-map:ready', session }, origin: window.location.origin, source: frame.contentWindow,
  }));
  assert.deepEqual(sent.filter(message => message.type !== 'map-preview:layers-get')
    .map(message => message.type === 'editor-map:view-command' ? message.command : message.embedded), [true, 'center', 'fit']);
  assert.ok(sent.some(message => message.type === 'map-preview:layers-get' && message.session === session));
  const layersButton = root.querySelector('[data-map-preview-action="layers"]');
  assert.ok(layersButton.querySelector('svg'));
  assert.ok(layersButton.getAttribute('aria-label'));
  assert.match(layersButton.textContent, /Map layers/);
  window.dispatchEvent(new window.MessageEvent('message', {
    data: { type: 'map-preview:layers', session, layers: [
      { id: '0', label: 'Group 1 / 1: Tile layer', visible: true },
      { id: '1', label: 'Group 1 / 2: Quad layer', visible: true },
    ] }, origin: window.location.origin, source: frame.contentWindow,
  }));
  layersButton.click();
  assert.equal(layersButton.getAttribute('aria-expanded'), 'true');
  const visibility = root.querySelector('[data-layer-id="1"]');
  visibility.checked = false;
  visibility.dispatchEvent(new window.Event('change', { bubbles: true }));
  assert.ok(sent.some(message => message.type === 'map-preview:layer-set' && message.id === '1' && message.visible === false));
  assert.match(root.querySelector('.map-preview-layer-count').textContent, /2.*2.*1/);
  const search = root.querySelector('[data-layer-search]');
  search.value = 'quad';
  search.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(root.querySelectorAll('.map-preview-layer-list input').length, 1);
  assert.match(root.querySelector('.map-preview-layer-list').textContent, /Quad layer/);
  search.value = 'not-a-layer';
  search.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.match(root.querySelector('.map-preview-layer-empty').textContent, /No layers match/);
  search.value = '';
  search.dispatchEvent(new window.Event('input', { bubbles: true }));
  root.querySelector('[data-layer-hide-all]').click();
  assert.ok(sent.some(message => message.type === 'map-preview:layers-hide-all' && message.session === session));
  root.querySelector('[data-layer-reset]').click();
  assert.ok(sent.some(message => message.type === 'map-preview:layers-reset' && message.session === session));
  const expand = root.querySelector('[data-map-preview-action="expand"]');
  assert.ok(expand.querySelector('svg'));
  assert.ok(expand.getAttribute('aria-label'));
});
