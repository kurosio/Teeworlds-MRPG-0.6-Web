const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const page = fs.readFileSync(path.join(root, 'map-themes-editor.html'), 'utf8');
const endpoint = fs.readFileSync(path.join(root, 'api/map-template.php'), 'utf8');
const mergeLib = fs.readFileSync(path.join(root, 'api/map-template-lib.php'), 'utf8');
const modelSource = fs.readFileSync(path.join(root, 'editor-core/maps/map-templates.js'), 'utf8');
const styles = fs.readFileSync(path.join(root, 'editor-core/theme/editor-template.css'), 'utf8');

function loadModel() {
  const context = vm.createContext({ window: {} });
  vm.runInContext(modelSource, context);
  return context.window.EditorCore.MapTemplates;
}

// ── Model ──────────────────────────────────────────────────────────────────

test('model: normalizeTemplate clamps strings and stats, keeps source info', () => {
  const T = loadModel();
  const t = T.normalizeTemplate({
    id: 'rain_alley',
    name: 'Rainy alley',
    description: 'x'.repeat(600),
    sourceWorldId: 3,
    sourceMap: 'ctf1.map',
    createdAt: '2026-12-14T00:00:00+00:00',
    updatedAt: '2026-12-14T01:00:00+00:00',
    thumbnail: true,
    stats: { layers: 4, visualLayers: 2, groups: 1, embeddedImages: 1, envelopes: 1, points: 3, sounds: 2, extendedItems: 0, rawBlocks: 8 },
  });
  assert.equal(t.id, 'rain_alley');
  assert.equal(t.name, 'Rainy alley');
  assert.equal(t.description.length, 500);
  assert.equal(t.sourceWorldId, 3);
  assert.equal(t.sourceMap, 'ctf1.map');
  assert.equal(t.thumbnail, true);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t.stats)), {
    images: 0, embeddedImages: 1, layers: 4, visualLayers: 2,
    groups: 1, envelopes: 1, envpointsItems: 0, points: 3, sounds: 2,
    extendedItems: 0, rawBlocks: 8,
  });
});

test('model: normalizeTemplate tolerates garbage input', () => {
  const T = loadModel();
  const t = T.normalizeTemplate(null);
  assert.equal(t.id, ''); assert.equal(t.name, ''); assert.equal(t.description, '');
  assert.equal(t.stats, null); assert.equal(t.thumbnail, false);
  const t2 = T.normalizeTemplate({ id: 'x', name: 'n', stats: { visualLayers: 'NaN' } });
  assert.equal(t2.stats.visualLayers, 0);
});

test('model: positions and anchors', () => {
  const T = loadModel();
  assert.deepStrictEqual(Array.from(T.POSITIONS), ['top', 'bottom', 'above', 'below']);
  assert.equal(T.needsLayer('top'), false);
  assert.equal(T.needsLayer('bottom'), false);
  assert.equal(T.needsLayer('above'), true);
  assert.equal(T.needsLayer('below'), true);
  assert.equal(T.positionLabel('above', (v) => v), 'Above a selected layer');
  assert.equal(T.positionLabel('bottom', (v) => v), 'Bottom of the layer stack');
});

test('model: layerLabel marks kind and ordinal, flags non-visual', () => {
  const T = loadModel();
  const visual = T.layerLabel({ ordinal: 0, kind: 'tiles', name: 'game', isVisual: true }, 0, (v) => v);
  assert.equal(visual, 'L1 · tiles — game');
  const hidden = T.layerLabel({ ordinal: 2, kind: 'quads', name: '', isVisual: false }, 2, (v) => v);
  assert.match(hidden, /L3 · quads/);
  assert.match(hidden, /not visual/);
});

test('model: insertionDescription and statsText', () => {
  const T = loadModel();
  assert.equal(T.insertionDescription('top', null, (v) => v), 'New layers on top of the stack');
  assert.equal(T.insertionDescription('bottom', null, (v) => v), 'New layers below the stack');
  assert.equal(T.insertionDescription('above', { ordinal: 1, kind: 'tiles', name: '', isVisual: true }, (v) => v), 'Above L2 · tiles');
  assert.equal(T.insertionDescription('below', { ordinal: 0, kind: 'quads', name: 'bg', isVisual: true }, (v) => v), 'Below L1 · quads — bg');
  const stats = T.statsText({ visualLayers: 2, groups: 1, embeddedImages: 3, envelopes: 1, points: 4, sounds: 0, extendedItems: 0 }, (v, args) => (args ? `${v.replace(/\{0\}/g, args[0])}` : v));
  assert.match(stats, /2 visual layers/);
  assert.match(stats, /1 groups/);
  assert.match(stats, /3 textures/);
  assert.match(stats, /1 animations/);
  assert.match(stats, /4 points/);
});

test('model: isViewable requires id and name', () => {
  const T = loadModel();
  assert.equal(T.isViewable({ id: 'a', name: 'n' }), true);
  assert.equal(T.isViewable({ id: '', name: 'n' }), false);
  assert.equal(T.isViewable({ id: 'a', name: '' }), false);
  assert.equal(T.isViewable(null), false);
});

// ── Page wiring ────────────────────────────────────────────────────────────

test('template card is wired into the themes page', () => {
  assert.match(page, /id="map-template-card"/);
  assert.match(page, /id="template-catalog"/);
  assert.match(page, /id="template-position"/);
  assert.match(page, /id="template-layer"/);
  assert.match(page, /id="template-add-plugin"/);
  assert.doesNotMatch(page, /id="template-preview"|id="template-apply"/);
  assert.doesNotMatch(page, /template-create-form|template-update-form|id="template-delete"/);
  assert.match(page, /data\/templates/);
  assert.match(page, /editor-core\/(?:[a-z]+\/)?map-templates\.js/);
  assert.match(page, /EditorCore\.MapTemplates/);
});

test('template append merges images, sounds and animations by name without duplicate items', () => {
  // Images dedupe on the content signature behind the same-name lookup.
  assert.match(mergeLib, /\$imageOrdinalMap\[\$ordinal\]/);
  assert.match(mergeLib, /\$targetSignature = \$imageSignature\(/);
  assert.match(mergeLib, /replacementImageItems\[\$mappedOrdinal\]/);
  assert.match(mergeLib, /soundNameToOrdinal\[\$name\]/);
  // Animations: every same-named baseline candidate is considered, and each
  // template envelope resolves through the total templateEnvelopeMap.
  assert.match(mergeLib, /targetEnvelopeByName\[\$name\]/);
  assert.match(mergeLib, /templateEnvelopeMap\[\$ordinal\]/);
  // CQuad::m_PosEnv@136 / m_ColorEnv@144 on 152-byte DDNet quads, rewritten
  // through the shared remap helper that reads the layout constants.
  assert.match(mergeLib, /map_theme_remap_quad_envelopes\(/);
  assert.doesNotMatch(mergeLib, /Чтобы добавить шаблон с анимациями, выберите карту без собственных конвертов/);
});

test('templates are loaded from the server and inserted relative to layers', () => {
  assert.match(page, /action=list&world=\$\{id\}/);
  assert.match(page, /action=map&world=\$\{id\}/);
  assert.match(page, /data-template-id="\$\{Page\.esc\(item\.id\)\}"/);
  assert.match(page, /current\.plugins = \[\.\.\.\(current\.plugins \|\| \[\]\)/);
  assert.match(page, /action=thumb&id=/);
});

test('templates are selectable as cards and only apply through the selected theme', () => {
  assert.match(page, /class="map-template-choice \$\{selected \? 'is-selected' : ''\}"/);
  assert.match(page, /theme-plugins/);
  assert.match(page, /\$\('apply'\)\.addEventListener\('click',\(\)=>operate\('apply'\)\)/);
  assert.doesNotMatch(page, /applyTemplate\(|template-apply|template-preview/);
});

test('layer exclusion groups and long template catalogs scroll independently', () => {
  assert.match(styles, /\.map-theme-exclusions\{max-height:520px;overflow:auto/);
  assert.doesNotMatch(styles, /\.map-theme-exclusion-group\{[^}]*overflow:auto/);
  assert.doesNotMatch(styles, /\.map-theme-exclusion-group\{[^}]*max-height/);
  assert.match(styles, /\.map-template-catalog\{display:grid;[\s\S]*?max-height:390px;overflow:auto/);
  assert.match(styles, /\.map-theme-plugin-card/);
});

test('editor is read-only for template management and retains local placement preferences', () => {
  assert.doesNotMatch(page, /action: '(?:create|update|delete)'/);
  assert.doesNotMatch(page, /thumbData|template-create-form|template-update-form|id="template-delete"/);
  assert.match(page, /base_sha256/);
  assert.match(page, /data\/templates/);
});

test('endpoint serves only template read/preview/apply actions and uses the unified catalog', () => {
  for (const act of ['list', 'thumb', 'map', 'preview', 'apply']) {
    assert.ok(endpoint.includes(`action === '${act}'`), `endpoint must handle ${act}`);
  }
  for (const act of ['create', 'update', 'delete', 'save-placement']) {
    assert.ok(!endpoint.includes(`action === '${act}'`), `endpoint must not handle ${act}`);
  }
  assert.match(endpoint, /dataDir \. '\/templates'/);
  assert.match(endpoint, /map-template\.php \(administrator only\)/);
});

test('external template images import as external mapres references', () => {
  // A layer over an external image is importable once the image item maps.
  assert.doesNotMatch(mergeLib, /\|\| \$image\['external'\]/);
  assert.match(mergeLib, /if \(\$image === null\) \{/);
  assert.doesNotMatch(mergeLib, /\$skippedExternalImages/);
  assert.match(mergeLib, /\/\/ External \(mapres\) images carry no pixels/);
  assert.match(mergeLib, /\/\/ Same mapres name on both sides resolves to the same file/);
  // The preview counts every image the merge will actually insert.
  assert.match(modelSource, /Number\(stats\.images\) \|\| Number\(stats\.embeddedImages\)/);
});
