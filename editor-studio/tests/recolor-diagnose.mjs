// recolor-diagnose.mjs — reproduces every code path that can change quad /
// texture colors when a map template or a theme (with template plugins) is
// applied. Run: node tests/recolor-diagnose.mjs
//
// Vectors:
//   V1  theme rule quadColors + quadColorsMode='replace' -> overwrites all
//       4 vertex colors of EVERY quad layer (no group/layer filter). The
//       editor's vertex pickers now label file vertices 2/3 as bottom-LEFT /
//       bottom-RIGHT, matching DDNet's storage order.
//   V1c theme rule quadColors without a mode -> multiplies each vertex by
//       the chosen colour (default mode 'tint'), shading kept.
//   V1b theme rule `color` on quads -> multiplies vertex colors (shading kept).
//   V2  template apply: same-named images are matched by content signature,
//       so a differing template texture is imported as its own image and the
//       target's pixels stay untouched.
//   V3  theme exclude_assets.animations -> color/pos envelopes are deleted and
//       every quad's m_ColorEnv/m_PosEnv is rewritten (-1 or renumbered):
//       envelope-driven colors disappear.

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let loadNodeRuntime = null;
let PHP = null;
try {
  ({ loadNodeRuntime } = await import('@php-wasm/node'));
  ({ PHP } = await import('@php-wasm/universal'));
} catch {
  console.error('skip: npm install --no-save @php-wasm/node @php-wasm/universal');
  process.exit(0);
}

// ── Fixture builders (copied from map-template-merge.test.cjs) ───────────────

function loadZlib() {
  const context = vm.createContext({ console });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'vendor/ddnet-map/zlib.min.js'), 'utf8'), context);
  return context.Zlib;
}
const Zlib = loadZlib();
function gzCompress(buf) {
  return Buffer.from(Zlib.Deflate.compress(Buffer.from(buf)));
}
function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
}
function buildMap(spec) {
  const { types, raw } = spec;
  let numItems = 0, itemSize = 0;
  for (const t of types) for (const it of t.items) { numItems++; itemSize += 8 + it.payload.length; }
  const blobs = raw.map((e) => (e.dirty ? gzCompress(e.p) : e.c));
  const offsets = [], sizes = [];
  let dataOffset = 0;
  for (let i = 0; i < raw.length; i++) { offsets.push(dataOffset); sizes.push(raw[i].usize); dataOffset += blobs[i].length; }
  const numTypes = types.length, numData = raw.length, dataSize = dataOffset;
  const tablesSize = numTypes * 12 + numItems * 4 + numData * 8;
  const swapSize = 36 + tablesSize + itemSize;
  const fileSize = swapSize + dataSize;
  const header = Buffer.alloc(36);
  header.write('DATA', 0, 'ascii');
  header.writeUInt32LE(4, 4);
  header.writeUInt32LE(fileSize - 16, 8);
  header.writeUInt32LE(swapSize - 16, 12);
  header.writeUInt32LE(numTypes, 16);
  header.writeUInt32LE(numItems, 20);
  header.writeUInt32LE(numData, 24);
  header.writeUInt32LE(itemSize, 28);
  header.writeUInt32LE(dataSize, 32);
  const out = [header];
  let itemCursor = 0;
  for (const t of types) {
    const block = Buffer.alloc(12);
    block.writeUInt32LE(t.type, 0);
    block.writeUInt32LE(itemCursor, 4);
    block.writeUInt32LE(t.items.length, 8);
    out.push(block);
    itemCursor += t.items.length;
  }
  let itemOffset = 0;
  for (const t of types) for (const it of t.items) {
    const off = Buffer.alloc(4);
    off.writeUInt32LE(itemOffset, 0);
    out.push(off);
    itemOffset += 8 + it.payload.length;
  }
  for (const off of offsets) out.push(u32(off));
  for (const size of sizes) out.push(u32(size));
  for (const t of types) for (const it of t.items) {
    const block = Buffer.alloc(8);
    block.writeUInt32LE(((t.type & 0xffff) << 16) | (it.id & 0xffff), 0);
    block.writeUInt32LE(it.payload.length, 4);
    out.push(block, it.payload);
  }
  for (const blob of blobs) out.push(blob);
  return Buffer.concat(out);
}
function tilesLayerPayload({ itemVersion = 2, type = 2, tileVersion = 2, width = 2, height = 2,
  tileFlags = 0, color = [255, 255, 255, 255], colorEnv = -1, colorEnvOffset = 0,
  image = -1, data = -1, ext = [-1, -1, -1, -1, -1] } = {}) {
  const p = Buffer.alloc(80);
  p.writeUInt32LE(itemVersion, 0); p.writeUInt32LE(type, 4); p.writeUInt32LE(0, 8);
  p.writeUInt32LE(tileVersion, 12); p.writeInt32LE(width, 16); p.writeInt32LE(height, 20);
  p.writeUInt32LE(tileFlags >>> 0, 24);
  for (let i = 0; i < 4; i++) p.writeUInt32LE(color[i] >>> 0, 28 + i * 4);
  p.writeInt32LE(colorEnv, 44); p.writeInt32LE(colorEnvOffset, 48);
  p.writeInt32LE(image, 52); p.writeInt32LE(data, 56);
  for (let i = 0; i < 5; i++) p.writeInt32LE(ext[i], 60 + i * 4);
  return p;
}
function quadsLayerPayload({ itemVersion = 2, type = 3, quadVersion = 2, numQuads = 1, data = -1, image = -1 } = {}) {
  const p = Buffer.alloc(40);
  p.writeUInt32LE(itemVersion, 0); p.writeUInt32LE(type, 4); p.writeUInt32LE(0, 8);
  p.writeUInt32LE(quadVersion, 12); p.writeUInt32LE(numQuads, 16);
  p.writeInt32LE(data, 20); p.writeInt32LE(image, 24);
  return p;
}
function groupPayload({ version = 2, offsetX = 0, offsetY = 0, parallaxX = 100, parallaxY = 100, start = 0, num = 1 } = {}) {
  const p = Buffer.alloc(28);
  p.writeUInt32LE(version, 0); p.writeInt32LE(offsetX, 4); p.writeInt32LE(offsetY, 8);
  p.writeInt32LE(parallaxX, 12); p.writeInt32LE(parallaxY, 16);
  p.writeInt32LE(start, 20); p.writeInt32LE(num, 24);
  return p;
}
function imagePayload({ version = 1, width = 16, height = 16, external = 0, nameIdx = -1, dataIdx = -1 } = {}) {
  const p = Buffer.alloc(24);
  p.writeUInt32LE(version, 0); p.writeInt32LE(width, 4); p.writeInt32LE(height, 8);
  p.writeUInt32LE(external >>> 0, 12); p.writeInt32LE(nameIdx, 16); p.writeInt32LE(dataIdx, 20);
  return p;
}
function encodeDdnetName(payload, offset, value) {
  const bytes = Buffer.alloc(32);
  Buffer.from(value, 'utf8').copy(bytes, 0, 0, 32);
  for (let i = 0; i < 8; i++) {
    const at = i * 4;
    const word = (((bytes[at] + 128) << 24) | ((bytes[at + 1] + 128) << 16)
      | ((bytes[at + 2] + 128) << 8) | (bytes[at + 3] + 128)) >>> 0;
    payload.writeUInt32LE(word, offset + at);
  }
}
function envelopePayload({ version = 2, channels = 4, start = 0, num = 2, name = '' } = {}) {
  const p = Buffer.alloc(52);
  p.writeUInt32LE(version, 0); p.writeInt32LE(channels, 4);
  p.writeInt32LE(start, 8); p.writeInt32LE(num, 12);
  encodeDdnetName(p, 16, name);
  p.writeInt32LE(0, 48);
  return p;
}
function pointPayload(time, curve, values = [0, 0, 0, 0]) {
  const p = Buffer.alloc(24);
  p.writeInt32LE(time, 0); p.writeInt32LE(curve, 4);
  for (let i = 0; i < 4; i++) p.writeInt32LE(values[i] | 0, 8 + i * 4);
  return p;
}

/** 4 distinct corner colors so vertex-order bugs are visible. */
const CORNERS = [
  [255, 0, 0, 255],   // file v0 = top-left
  [0, 255, 0, 255],   // file v1 = top-right
  [0, 0, 255, 255],   // file v2 = bottom-LEFT  (picker label "Bottom left")
  [255, 255, 0, 255], // file v3 = bottom-RIGHT (picker label "Bottom right")
];

function makeTarget({ withEnvelopes = false, withBaseQuad = false, quadCorners = null, imageName = 'target.png' } = {}) {
  const gameData = Buffer.alloc(16, 0x01);
  let visualData = Buffer.alloc(16, 0x02);
  if (withBaseQuad || quadCorners) {
    visualData = Buffer.alloc(152, 0);
    const colors = quadCorners || CORNERS;
    for (let v = 0; v < 4; v++) for (let k = 0; k < 4; k++) {
      visualData.writeInt32LE(colors[v][k], 40 + v * 16 + k * 4);
    }
    visualData.writeInt32LE(-1, 136);
    visualData.writeInt32LE(withEnvelopes ? 0 : -1, 144);
  }
  const rgba = Buffer.alloc(16 * 16 * 4, 0x03);
  const name = Buffer.from(`${imageName}\x00`);
  const layers = [
    { id: 0, payload: tilesLayerPayload({ tileFlags: 1, image: -1, data: 2 }) },
    { id: 1, payload: (withBaseQuad || quadCorners)
      ? quadsLayerPayload({ numQuads: 1, data: 3, image: -1 })
      : tilesLayerPayload({ tileFlags: 0, image: 0, data: 3 }) },
  ];
  const types = [
    { type: 0, items: [{ id: 0, payload: u32(2) }] },
    { type: 2, items: [{ id: 0, payload: imagePayload({ width: 16, height: 16, nameIdx: 0, dataIdx: 1 }) }] },
    { type: 4, items: [
      { id: 0, payload: groupPayload({ start: 0, num: 1 }) },
      { id: 1, payload: groupPayload({ start: 1, num: 1 }) },
    ] },
  ];
  if (withEnvelopes) {
    types.push({ type: 3, items: [{ id: 0, payload: envelopePayload({ num: 2, name: 'walk' }) }] });
    types.push({ type: 6, items: [
      { id: 0, payload: pointPayload(0, 0, [0, 0, 0, 0]) },
      { id: 1, payload: pointPayload(500, 0, [1024, 2048, 4096, 8192]) },
    ] });
  }
  types.push({ type: 5, items: layers });
  return buildMap({
    types,
    raw: [
      { c: gzCompress(name), usize: name.length, dirty: false },
      { c: gzCompress(rgba), usize: rgba.length, dirty: false },
      { c: gzCompress(gameData), usize: gameData.length, dirty: false },
      { c: gzCompress(visualData), usize: visualData.length, dirty: false },
    ],
  });
}

function makeTemplate({ imageName = 'target.png' } = {}) {
  const rgba = Buffer.alloc(32 * 32 * 4, 0x07); // different pixels than target's 0x03
  const name = Buffer.from(`${imageName}\x00`);
  const tilesData = Buffer.alloc(16, 0x04);
  const quadsData = Buffer.alloc(304, 0x05);
  for (const base of [0, 152]) {
    quadsData.writeInt32LE(0, base + 136);
    quadsData.writeInt32LE(0, base + 144);
  }
  return buildMap({
    types: [
      { type: 0, items: [{ id: 0, payload: u32(2) }] },
      { type: 2, items: [{ id: 0, payload: imagePayload({ width: 32, height: 32, nameIdx: 0, dataIdx: 1 }) }] },
      { type: 4, items: [{ id: 0, payload: groupPayload({ start: 0, num: 2 }) }] },
      { type: 5, items: [
        { id: 0, payload: tilesLayerPayload({ tileFlags: 0, width: 2, height: 2, image: 0, data: 2 }) },
        { id: 1, payload: quadsLayerPayload({ numQuads: 2, data: 3, image: 0 }) },
      ] },
      { type: 3, items: [{ id: 0, payload: envelopePayload({ num: 2, name: 'jump' }) }] },
      { type: 6, items: [
        { id: 0, payload: pointPayload(0, 0, [0, 0, 0, 0]) },
        { id: 1, payload: pointPayload(500, 0, [1024, 2048, 4096, 8192]) },
      ] },
    ],
    raw: [
      { c: gzCompress(name), usize: name.length, dirty: false },
      { c: gzCompress(rgba), usize: rgba.length, dirty: false },
      { c: gzCompress(tilesData), usize: tilesData.length, dirty: false },
      { c: gzCompress(quadsData), usize: quadsData.length, dirty: false },
    ],
  });
}

// ── PHP wasm harness ─────────────────────────────────────────────────────────

const runtime = await loadNodeRuntime('8.3', { emscriptenOptions: { processId: 1 } });
const php = new PHP(runtime);
php.mkdir('/studio');
php.mkdir('/studio/api');
php.mkdir('/studio/fixtures');
for (const file of ['map-datafile.php', 'map-theme-lib.php', 'map-template-lib.php']) {
  php.writeFile(`/studio/api/${file}`, fs.readFileSync(path.join(ROOT, 'api', file), 'utf8'));
}
php.writeFile('/studio/fixtures/corners.map', makeTarget({ quadCorners: CORNERS }));
php.writeFile('/studio/fixtures/plain.map', makeTarget());
php.writeFile('/studio/fixtures/env.map', makeTarget({ withEnvelopes: true, withBaseQuad: true }));
php.writeFile('/studio/fixtures/template.map', makeTemplate({ imageName: 'target.png' }));

const code = `<?php
class EditorUserError extends RuntimeException {}
require_once '/studio/api/map-template-lib.php';

$report = [];

function quad_colors(string $bytes): array {
    $m = map_theme_model_read($bytes);
    $d = map_theme_describe_map($m);
    $out = [];
    foreach ($d['layers'] as $layer) {
        if (($layer['kind'] ?? '') !== 'quads') continue;
        $plain = map_theme_raw_plain($m, (int)$layer['dataIndex']);
        for ($q = 0; $q < (int)$layer['numQuads']; $q++) {
            $base = $q * 152;
            $colors = [];
            for ($c = 0; $c < 4; $c++) {
                $comp = [];
                for ($k = 0; $k < 4; $k++) $comp[] = ddnet_u32($plain, $base + 40 + $c * 16 + $k * 4) & 0xff;
                $colors[] = $comp;
            }
            $out[] = [
                'layer_ordinal' => (int)$layer['ordinal'],
                'quad' => $q,
                'colors' => $colors,
                'posEnv' => ddnet_i32($plain, $base + 136),
                'colorEnv' => ddnet_i32($plain, $base + 144),
            ];
        }
    }
    return $out;
}

function image_infos(string $bytes): array {
    $m = map_theme_model_read($bytes);
    $d = map_theme_describe_map($m);
    $out = [];
    foreach ($d['images'] as $img) {
        $dataIdx = (int)$img['imageDataIndex'];
        $first = null;
        if ($dataIdx >= 0) {
            try { $plain = map_theme_raw_plain($m, $dataIdx); $first = $plain === '' ? null : ord($plain[0]); }
            catch (Throwable) { $first = 'ERR'; }
        }
        $out[] = [
            'name' => (string)$img['name'],
            'width' => (int)$img['width'],
            'height' => (int)$img['height'],
            'external' => (bool)$img['external'],
            'dataIdx' => $dataIdx,
            'data_first_byte' => $first,
        ];
    }
    return $out;
}

$pngStub = static fn(string $file): array => ['width' => 1, 'height' => 1, 'rgba' => str_repeat("\\0", 4)];

// ── V1: theme rule quadColors on type=quads, no group/layer filter ──────────
$cornerTarget = file_get_contents('/studio/fixtures/corners.map');
$themeV1 = [
    'images' => [],
    'plugins' => [],
    'rules' => [[
        'name' => 'restyle all quads',
        'type' => 'quads',
        'quadColors' => [[10, 20, 30, 255], [40, 50, 60, 255], [70, 80, 90, 255], [100, 110, 120, 255]],
        'quadColorsMode' => 'replace',
    ]],
];
try {
    $r = map_theme_build($cornerTarget, $cornerTarget, $themeV1, $pngStub, [], [], [], []);
    $report['v1'] = [
        'before' => quad_colors($cornerTarget),
        'after' => quad_colors($r['bytes']),
        'changes' => array_map(fn($c) => $c['kind'] . (isset($c['layer']) ? ':' . $c['layer'] : ''), $r['changes']),
    ];
} catch (Throwable $e) { $report['v1'] = ['error' => $e->getMessage()]; }

// ── V1c: quadColors without a mode -> default 'tint' multiplies ─────────────
$themeV1c = [
    'images' => [],
    'plugins' => [],
    'rules' => [[
        'name' => 'tint all quads',
        'type' => 'quads',
        'quadColors' => [[128, 128, 128, 255], [128, 128, 128, 255], [128, 128, 128, 255], [128, 128, 128, 255]],
    ]],
];
try {
    $r = map_theme_build($cornerTarget, $cornerTarget, $themeV1c, $pngStub, [], [], [], []);
    $report['v1c'] = [
        'before' => quad_colors($cornerTarget),
        'after' => quad_colors($r['bytes']),
        'changes' => array_map(fn($c) => $c['kind'] . (isset($c['layer']) ? ':' . $c['layer'] : ''), $r['changes']),
    ];
} catch (Throwable $e) { $report['v1c'] = ['error' => $e->getMessage()]; }

// ── V1b: theme rule uniform color (type unset) on quads -> multiply ─────────
$themeV1b = [
    'images' => [],
    'plugins' => [],
    'rules' => [['name' => 'dim', 'color' => [128, 128, 128, 255]]],
];
try {
    $r = map_theme_build($cornerTarget, $cornerTarget, $themeV1b, $pngStub, [], [], [], []);
    $report['v1b'] = [
        'before' => quad_colors($cornerTarget),
        'after' => quad_colors($r['bytes']),
        'changes' => array_map(fn($c) => $c['kind'] . (isset($c['layer']) ? ':' . $c['layer'] : ''), $r['changes']),
    ];
} catch (Throwable $e) { $report['v1b'] = ['error' => $e->getMessage()]; }

// ── V2: template apply replaces same-named embedded image ───────────────────
$plain = file_get_contents('/studio/fixtures/plain.map');
$template = file_get_contents('/studio/fixtures/template.map');
try {
    $withReplace = map_template_apply_bytes($plain, $template, 'bottom', null);
    $noReplace = map_template_apply_bytes($plain, $template, 'bottom', null, false);
    $report['v2'] = [
        'before' => image_infos($plain),
        'after_replaceNamedAssets_true' => image_infos($withReplace['bytes']),
        'after_replaceNamedAssets_false' => image_infos($noReplace['bytes']),
        'info' => $withReplace['info'],
    ];
} catch (Throwable $e) { $report['v2'] = ['error' => $e->getMessage()]; }

// ── V3: exclude_assets.animations strips ColorEnv from base quads ───────────
$envTarget = file_get_contents('/studio/fixtures/env.map');
$themeV3 = ['images' => [], 'plugins' => [], 'rules' => []];
try {
    $r = map_theme_build($envTarget, $envTarget, $themeV3, $pngStub, [], [], [], ['animations' => ['0']]);
    $report['v3'] = [
        'before' => quad_colors($envTarget),
        'after' => quad_colors($r['bytes']),
        'changes' => array_map(fn($c) => $c['kind'] . (isset($c['count']) ? ':' . $c['count'] : ''), $r['changes']),
        'excluded_assets' => $r['excluded_assets_removed'],
    ];
} catch (Throwable $e) { $report['v3'] = ['error' => $e->getMessage()]; }

echo json_encode($report, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);
`;

const { text, exitCode } = await php.run({ code });
if (exitCode !== 0) {
  console.error(text);
  process.exit(1);
}
const report = JSON.parse(text);

// ── Report ───────────────────────────────────────────────────────────────────

const label = [
  'v0 top-left (file)',
  'v1 top-right (file)',
  'v2 bottom-LEFT (file) — picker label "Bottom left"',
  'v3 bottom-RIGHT (file) — picker label "Bottom right"',
];
function showQuadColors(before, after) {
  const b = before[0], a = after[0];
  if (!b || !a) return console.log('   (no quads found)');
  for (let c = 0; c < 4; c++) {
    console.log(`   ${label[c]}: [${b.colors[c].join(',')}] -> [${a.colors[c].join(',')}]`);
  }
  console.log(`   m_ColorEnv: ${b.colorEnv} -> ${a.colorEnv}   m_PosEnv: ${b.posEnv} -> ${a.posEnv}`);
}

console.log('=== V1: theme rule {type:quads, quadColors, quadColorsMode:replace} ===');
if (report.v1.error) console.log('   ERROR:', report.v1.error);
else {
  showQuadColors(report.v1.before, report.v1.after);
  console.log('   changes:', report.v1.changes.join(', '));
}

console.log('\\n=== V1c: theme rule {type:quads, quadColors} default mode (tint) ===');
if (report.v1c.error) console.log('   ERROR:', report.v1c.error);
else {
  showQuadColors(report.v1c.before, report.v1c.after);
  console.log('   changes:', report.v1c.changes.join(', '));
}

console.log('\n=== V1b: theme rule {color:[128,128,128,255]} (type unset) on quads ===');
if (report.v1b.error) console.log('   ERROR:', report.v1b.error);
else {
  showQuadColors(report.v1b.before, report.v1b.after);
  console.log('   changes:', report.v1b.changes.join(', '));
}

console.log('\n=== V2: template apply, image "target.png" exists in both maps ===');
if (report.v2.error) console.log('   ERROR:', report.v2.error);
else {
  const fmt = (list) => list.map((i) => `${i.name} ${i.width}x${i.height} ext=${i.external ? 1 : 0} data#${i.dataIdx} first=0x${i.data_first_byte === null ? '--' : Number(i.data_first_byte).toString(16).padStart(2, '0')}`).join(' | ');
  console.log('   before            :', fmt(report.v2.before));
  console.log('   after (default, replaceNamedAssets=true):', fmt(report.v2.after_replaceNamedAssets_true));
  console.log('   after (replaceNamedAssets=false)        :', fmt(report.v2.after_replaceNamedAssets_false));
}

console.log('\n=== V3: theme exclude_assets.animations = [0] (color envelope "walk") ===');
if (report.v3.error) console.log('   ERROR:', report.v3.error);
else {
  showQuadColors(report.v3.before, report.v3.after);
  console.log('   changes:', report.v3.changes.join(', '));
  console.log('   excluded assets:', JSON.stringify(report.v3.excluded_assets));
}

try { php.exit(); } catch {}
process.exit(0);
