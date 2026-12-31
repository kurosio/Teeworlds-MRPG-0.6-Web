#!/usr/bin/env node
/**
 * tests/map-placement-accuracy.mjs — behavioural check of the visual-aware
 * placement model in wasm PHP.
 *
 *   npm install --no-save @php-wasm/node @php-wasm/universal
 *   node tests/map-placement-accuracy.mjs
 *
 * The fixture (tests/fixtures/map-placement-fixture.php) builds a synthetic shop
 * interior: free collision, a 2x2 crate stack in the FRONT layer and a foreground
 * visual layer. It asserts the same rules the API exposes:
 *   - a point behind front-layer decor is NOT `safe_for_placement`;
 *   - point_check/placement_check return ranked clean `candidates`/`alternatives`;
 *   - a plain floor tile stays valid with a high score;
 *   - air without floor and walls are `invalid`.
 *
 * Exit code 0 = ok (also when the optional packages are missing), 1 = failure.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── Minimal DDNet v4 map writer (same format as tests/map-template-merge.test.cjs) ──

const loadZlib = () => {
  const context = vm.createContext({ console });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'vendor/ddnet-map/zlib.min.js'), 'utf8'), context);
  return context.Zlib;
};
const Zlib = loadZlib();
const deflate = (buf) => Buffer.from(Zlib.Deflate.compress(Buffer.from(buf)));
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
};

function buildMap({ types, raw }) {
  let numItems = 0;
  let itemSize = 0;
  for (const t of types) {
    for (const item of t.items) {
      numItems++;
      itemSize += 8 + item.payload.length;
    }
  }
  const blobs = raw.map((entry) => deflate(entry.payload));
  const offsets = [];
  const sizes = [];
  let dataOffset = 0;
  raw.forEach((entry, index) => {
    offsets.push(dataOffset);
    sizes.push(entry.payload.length);
    dataOffset += blobs[index].length;
  });
  const dataSize = dataOffset;
  const tablesSize = types.length * 12 + numItems * 4 + raw.length * 8;
  const swapSize = 36 + tablesSize + itemSize;

  const header = Buffer.alloc(36);
  header.write('DATA', 0, 'ascii');
  header.writeUInt32LE(4, 4);
  header.writeUInt32LE(swapSize + dataSize - 16, 8);
  header.writeUInt32LE(swapSize - 16, 12);
  header.writeUInt32LE(types.length, 16);
  header.writeUInt32LE(numItems, 20);
  header.writeUInt32LE(raw.length, 24);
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
  const itemOffsets = [];
  for (const t of types) {
    for (const item of t.items) {
      itemOffsets.push(itemOffset);
      itemOffset += 8 + item.payload.length;
    }
  }
  for (const off of itemOffsets) out.push(u32(off));
  for (const off of offsets) out.push(u32(off));
  for (const size of sizes) out.push(u32(size));
  for (const t of types) {
    for (const item of t.items) {
      const block = Buffer.alloc(8);
      block.writeUInt32LE((((t.type & 0xffff) << 16) | (item.id & 0xffff)) >>> 0, 0);
      block.writeUInt32LE(item.payload.length, 4);
      out.push(block, item.payload);
    }
  }
  for (const blob of blobs) out.push(blob);
  return Buffer.concat(out);
}

function tilesLayerPayload({ type = 2, tileVersion = 2, width, height, tileFlags = 0, image = -1, data = -1, ext = [-1, -1, -1, -1, -1] }) {
  const payload = Buffer.alloc(80);
  payload.writeUInt32LE(2, 0);
  payload.writeUInt32LE(type, 4);
  payload.writeUInt32LE(0, 8);
  payload.writeUInt32LE(tileVersion, 12);
  payload.writeInt32LE(width, 16);
  payload.writeInt32LE(height, 20);
  payload.writeUInt32LE(tileFlags >>> 0, 24);
  for (let i = 0; i < 4; i++) payload.writeUInt32LE(255, 28 + i * 4);
  payload.writeInt32LE(-1, 44);
  payload.writeInt32LE(0, 48);
  payload.writeInt32LE(image, 52);
  payload.writeInt32LE(data, 56);
  for (let i = 0; i < 5; i++) payload.writeInt32LE(ext[i], 60 + i * 4);
  return payload;
}

function groupPayload({ offsetX = 0, offsetY = 0, parallaxX = 100, parallaxY = 100, start = 0, num = 2 }) {
  const payload = Buffer.alloc(28);
  payload.writeUInt32LE(2, 0);
  payload.writeInt32LE(offsetX, 4);
  payload.writeInt32LE(offsetY, 8);
  payload.writeInt32LE(parallaxX, 12);
  payload.writeInt32LE(parallaxY, 16);
  payload.writeInt32LE(start, 20);
  payload.writeInt32LE(num, 24);
  return payload;
}

function imagePayload({ width = 16, height = 16, external = 0, nameIdx = 0, dataIdx = 1 }) {
  const payload = Buffer.alloc(24);
  payload.writeUInt32LE(1, 0);
  payload.writeInt32LE(width, 4);
  payload.writeInt32LE(height, 8);
  payload.writeUInt32LE(external >>> 0, 12);
  payload.writeInt32LE(nameIdx, 16);
  payload.writeInt32LE(dataIdx, 20);
  return payload;
}

/**
 * A shop-like interior: solid border + floor row 12, a 2x2 crate stack in the
 * FRONT layer standing on that floor. Everything else is free air.
 *
 * `frontImage` mirrors how MRPG maps store the front layer: `image = -1` is a
 * collision-only copy the game never draws (all shipped maps), `image = 0` is a
 * rendered decoration layer.
 * `fgLayer` adds a world-aligned visual layer after the game layer (drawn over
 * characters) named like either architecture (`city_main`) or doodads (`grass_doodads`).
 */
function makeShopMap({ width = 24, height = 14, frontImage = 0, fgLayer = null } = {}) {
  const cells = width * height;
  const game = Buffer.alloc(cells * 4, 0);
  const front = Buffer.alloc(cells * 4, 0);
  const art = Buffer.alloc(cells * 4, 0);
  const setTile = (buf, x, y, id) => buf.writeUInt8(id, (y * width + x) * 4);
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1 || y === 12) setTile(game, x, y, 1);
    }
  }
  for (const [x, y] of [[4, 11], [5, 11], [4, 10], [5, 10]]) setTile(front, x, y, 14);
  // Foreground art over an open floor cell (the "NPC behind the counter" case).
  for (const [x, y] of [[12, 11], [12, 10]]) setTile(art, x, y, 1);

  const groundName = Buffer.from('grass\x00');
  const groundPixels = Buffer.alloc(16 * 16 * 4, 0x80);
  const artName = Buffer.from((fgLayer === 'doodads' ? 'grass_doodads' : 'city_main') + '\x00');
  const artPixels = Buffer.alloc(16 * 16 * 4, 0x80);
  const layers = [
    { id: 0, payload: tilesLayerPayload({ width, height, tileFlags: 1, image: -1, data: 2 }) },
    { id: 1, payload: tilesLayerPayload({ width, height, tileFlags: 8, image: frontImage, data: 3, ext: [-1, -1, 3, -1, -1] }) },
  ];
  const raw = [
    { payload: groundName },
    { payload: groundPixels },
    { payload: game },
    { payload: front },
    { payload: artName },
    { payload: artPixels },
    { payload: art },
  ];
  if (fgLayer) layers.push({ id: 2, payload: tilesLayerPayload({ width, height, tileFlags: 0, image: 1, data: 6 }) });

  const images = [{ id: 0, payload: imagePayload({ nameIdx: 0, dataIdx: 1 }) }];
  if (fgLayer) images.push({ id: 1, payload: imagePayload({ nameIdx: 4, dataIdx: 5 }) });

  const types = [
    { type: 0, items: [{ id: 0, payload: u32(2) }] },
    { type: 2, items: images },
    { type: 4, items: [{ id: 0, payload: groupPayload({ start: 0, num: layers.length }) }] },
    { type: 5, items: layers },
  ];
  return buildMap({ types, raw });
}

let loadNodeRuntime = null;
let PHP = null;
try {
  ({ loadNodeRuntime } = await import('@php-wasm/node'));
  ({ PHP } = await import('@php-wasm/universal'));
} catch {
  console.log('skip: @php-wasm/node is not installed (npm install --no-save @php-wasm/node @php-wasm/universal)');
  process.exit(0);
}

const failures = [];
const check = (label, condition, detail = '') => {
  if (!condition) failures.push(`${label}${detail ? ` — ${detail}` : ''}`);
};

// The runtime resolves its wasm binary relative to the process cwd.
const wasmCwd = path.join(ROOT, 'node_modules/@php-wasm/node-8-3/asyncify');
const startedIn = process.cwd();
if (fs.existsSync(path.join(wasmCwd, '8_3_33'))) process.chdir(wasmCwd);

const runtime = await loadNodeRuntime('8.3', { emscriptenOptions: { processId: 1 } });
const php = new PHP(runtime);
php.mkdir('/studio');
php.mkdir('/studio/api');
for (const name of fs.readdirSync(path.join(ROOT, 'api'))) {
  if (!name.endsWith('.php')) continue;
  php.writeFile(`/studio/api/${name}`, fs.readFileSync(path.join(ROOT, 'api', name), 'utf8'));
}
php.mkdir('/studio/data');
for (const name of fs.readdirSync(path.join(ROOT, 'data'))) {
  const file = path.join(ROOT, 'data', name);
  if (fs.existsSync(file) && fs.statSync(file).isFile()) {
    php.writeFile(`/studio/data/${name}`, fs.readFileSync(file, 'utf8'));
  }
}
php.mkdir('/studio/tests');
php.mkdir('/studio/tests/fixtures');
for (const name of fs.readdirSync(path.join(ROOT, 'tests/fixtures'))) {
  if (!name.endsWith('.php')) continue;
  php.writeFile(`/studio/tests/fixtures/${name}`, fs.readFileSync(path.join(ROOT, 'tests/fixtures', name), 'utf8'));
}
process.chdir(startedIn);

const res = await php.run({
  code: `<?php
    require_once '/studio/tests/fixtures/map-placement-fixture.php';
    echo json_encode(ai_map_placement_fixture_run(), JSON_UNESCAPED_UNICODE);
  `,
});
if (res.exitCode !== 0) {
  console.error(`placement fixture failed: ${res.errors || res.text}`);
  process.exit(1);
}
const raw = res.text;
const data = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));

// ── End-to-end: the same rules on a real DDNet v4 map (parser -> decor -> point_check) ──
const mapBytes = makeShopMap();
// Same geometry, different layer setups — the map is the only thing that differs.
const variants = [
  { label: 'rendered_front', map: makeShopMap({ frontImage: 0 }), tx: 5, ty: 11 },
  { label: 'unrendered_front', map: makeShopMap({ frontImage: -1 }), tx: 5, ty: 11 },
  { label: 'fg_architecture', map: makeShopMap({ fgLayer: 'architecture' }), tx: 12, ty: 11 },
  { label: 'fg_doodads', map: makeShopMap({ fgLayer: 'doodads' }), tx: 12, ty: 11 },
];
const variantJson = JSON.stringify(variants.map((v) => ({ label: v.label, b64: v.map.toString('base64'), tx: v.tx, ty: v.ty })));
const e2e = await php.run({
  code: `<?php
    require_once '/studio/api/ai-schema.php';
    require_once '/studio/api/game-rules.php';
    require_once '/studio/api/map-analysis.php';
    $bytes = base64_decode('${mapBytes.toString('base64')}');
    $inside = ai_map_analyze_full($bytes, null, null, 'admin', null, ['x' => 5 * 32 + 16, 'y' => 11 * 32 + 16, 'kind' => 'npc']);
    $clear = ai_map_analyze_full($bytes, null, null, 'admin', null, ['x' => 15 * 32 + 16, 'y' => 11 * 32 + 16, 'kind' => 'npc']);
    $variants = [];
    foreach (json_decode('${variantJson}', true) as $v) {
      $res = ai_map_analyze_full(base64_decode($v['b64']), null, null, 'admin', null, [
        'x' => $v['tx'] * 32 + 16, 'y' => $v['ty'] * 32 + 16, 'kind' => 'npc',
      ]);
      $pc = $res['point_check'];
      $variants[$v['label']] = [
        'front_rendered' => $res['placement_layer']['front_layer_rendered'] ?? null,
        'front_tile_cells' => $res['placement_layer']['front_tile_cells'] ?? null,
        'sparse_cells' => $res['placement_layer']['sparse_doodad_cells'] ?? null,
        'safe_for_placement' => $pc['safe_for_placement'] ?? null,
        'verdict' => $pc['placement']['verdict'] ?? null,
        'visual_visibility' => $pc['visual_visibility'] ?? null,
        'codes' => array_values(array_unique(array_map(
          static fn(array $i): string => (string)($i['code'] ?? ''), $pc['placement']['issues'] ?? []
        ))),
        'candidates' => count($pc['placement']['candidates'] ?? []),
      ];
    }
    echo json_encode([
      'placement_layer' => $inside['placement_layer'] ?? null,
      'covered' => [
        'front_tile' => $inside['point_check']['front_tile'] ?? null,
        'collision_safe' => $inside['point_check']['collision_safe'] ?? null,
        'safe_for_placement' => $inside['point_check']['safe_for_placement'] ?? null,
        'visual_visibility' => $inside['point_check']['visual_visibility'] ?? null,
        'verdict' => $inside['point_check']['placement']['verdict'] ?? null,
        'candidates' => array_map(
          static fn(array $c): array => [$c['tile_x'], $c['tile_y'], $c['verdict'], $c['coverage']['clear']],
          $inside['point_check']['placement']['candidates'] ?? []
        ),
        'nearest' => $inside['point_check']['terrain_context']['nearest_standable_point'] ?? null,
      ],
      'clear' => [
        'front_tile' => $clear['point_check']['front_tile'] ?? null,
        'safe_for_placement' => $clear['point_check']['safe_for_placement'] ?? null,
        'verdict' => $clear['point_check']['placement']['verdict'] ?? null,
        'visual_visibility' => $clear['point_check']['visual_visibility'] ?? null,
      ],
      'variants' => $variants,
    ], JSON_UNESCAPED_UNICODE);
  `,
});
if (e2e.exitCode !== 0) {
  console.error(`map end-to-end failed: ${e2e.errors || e2e.text}`);
  process.exit(1);
}
const mapResult = JSON.parse(e2e.text.slice(e2e.text.indexOf('{'), e2e.text.lastIndexOf('}') + 1));

check('map parses the front layer', mapResult.placement_layer && mapResult.placement_layer.front_tile_cells === 4,
  JSON.stringify(mapResult.placement_layer));
check('map point over crates keeps collision free', mapResult.covered.collision_safe === true);
check('map point over crates is not safe_for_placement', mapResult.covered.safe_for_placement === false);
check('map point over crates verdict', mapResult.covered.verdict === 'hidden', String(mapResult.covered.verdict));
check('map point over crates visibility', mapResult.covered.visual_visibility === 'behind_front_layer', String(mapResult.covered.visual_visibility));
check('map point over crates candidates', (mapResult.covered.candidates || []).length > 0);
for (const [tx, ty, verdict, clear] of mapResult.covered.candidates || []) {
  check(`map candidate ${tx},${ty} clear`, clear === true);
  check(`map candidate ${tx},${ty} verdict`, ['ideal', 'good'].includes(verdict), String(verdict));
}
check('map nearest spot is not the crate tile', mapResult.covered.nearest
  && !(mapResult.covered.nearest.tile_x === 5 && mapResult.covered.nearest.tile_y === 11));
// Layer setup decides the verdict: same geometry, different drawable layers.
const layerVariants = mapResult.variants || {};
const v = (label) => layerVariants[label] || {};
check('rendered front layer hides the entity', v('rendered_front').front_rendered === true
  && v('rendered_front').verdict === 'hidden', JSON.stringify(v('rendered_front')));
check('front layer without tileset is ignored', v('unrendered_front').front_rendered === false
  && v('unrendered_front').front_tile_cells === 0
  && v('unrendered_front').safe_for_placement === true
  && v('unrendered_front').verdict === 'ideal', JSON.stringify(v('unrendered_front')));
check('foreground architecture art hides the entity', v('fg_architecture').safe_for_placement === false
  && v('fg_architecture').verdict === 'hidden'
  && v('fg_architecture').visual_visibility === 'under_foreground_decor', JSON.stringify(v('fg_architecture')));
check('foreground doodads stay decoration', v('fg_doodads').safe_for_placement === true
  && v('fg_doodads').verdict === 'ideal'
  && v('fg_doodads').sparse_cells === 2
  && (v('fg_doodads').codes || []).includes('placement_sparse_decor'), JSON.stringify(v('fg_doodads')));

check('map clean point is safe', mapResult.clear.safe_for_placement === true);
check('map clean point visibility', mapResult.clear.visual_visibility === 'clear', String(mapResult.clear.visual_visibility));
check('map clean point verdict', ['ideal', 'good'].includes(mapResult.clear.verdict), String(mapResult.clear.verdict));

// Decor bits.
check('front layer bit', data.decor.crate_bit === 1, `got ${data.decor.crate_bit}`);
check('foreground layer bit', data.decor.fg_bit === 2, `got ${data.decor.fg_bit}`);
check('background layer bit', data.decor.bg_bit === 4, `got ${data.decor.bg_bit}`);
check('front tile cells', data.decor.front_tile_cells === 5, `got ${data.decor.front_tile_cells}`);

// Point behind the crates.
const behind = data.behind_crates;
check('collision of the covered point is free', behind.collision_safe === true);
check('covered point is not safe_for_placement', behind.safe_for_placement === false);
check('covered point verdict', behind.verdict === 'hidden', `got ${behind.verdict}`);
check('covered point visibility', behind.visual_visibility === 'behind_front_layer', `got ${behind.visual_visibility}`);
check('covered point issue code', behind.codes.includes('placement_covered_by_front_layer'), behind.codes.join(','));
check('body covered in 2 cells', behind.front_cells === 2, `got ${behind.front_cells}`);
check('nearest clean spot differs', behind.nearest && (behind.nearest.tile_x !== 5 || behind.nearest.tile_y !== 11));
check('nearest clean spot is clear', behind.nearest && behind.nearest.visual_clear === true);
check('candidates offered', behind.candidates.length > 0);
for (const candidate of behind.candidates) {
  check(`candidate ${candidate.tile_x},${candidate.tile_y} is clear`, candidate.coverage.clear === true);
  check(`candidate ${candidate.tile_x},${candidate.tile_y} verdict`, ['ideal', 'good'].includes(candidate.verdict), candidate.verdict);
}

// Foreground decor hides a character too.
check('foreground covered not safe', data.under_foreground.safe_for_placement === false);
check('foreground visibility', data.under_foreground.visual_visibility === 'under_foreground_decor', data.under_foreground.visual_visibility);
check('foreground issue code', data.under_foreground.codes.includes('placement_foreground_decor_cover'), data.under_foreground.codes.join(','));

// Decor on the feet cell only: visible body, slight penalty, never `hidden`.
const feet = data.feet_decor;
check('feet decor keeps the spot usable', feet.safe_for_placement === true);
check('feet decor verdict', ['ideal', 'good'].includes(feet.verdict), feet.verdict);
check('feet decor is not body cover', feet.body_cells === 0, `got ${feet.body_cells}`);
check('feet decor visibility', feet.visual_visibility === 'feet_decor', String(feet.visual_visibility));
check('feet decor code', feet.codes.includes('placement_front_decor_at_feet'), feet.codes.join(','));
check('feet decor costs score', feet.score < 100, `got ${feet.score}`);

// Foreground doodads (grass/leaves) never make a spot unusable.
const sparse = data.sparse_body;
check('sparse doodads are not body cover', sparse.verdict !== 'hidden', String(sparse.verdict));
check('sparse doodads keep the spot usable', sparse.safe_for_placement === true);
check('sparse doodads stay visually clear', sparse.clear === true);
check('sparse doodads have their own code', sparse.codes.includes('placement_sparse_decor'), sparse.codes.join(','));
check('sparse doodads cover both cells', sparse.sparse_cells === 2, `got ${sparse.sparse_cells}`);
check('sparse decor bit', data.decor.sparse_bit === 8, `got ${data.decor.sparse_bit}`);
check('sparse cells counted', data.decor.sparse_tile_cells === 2, `got ${data.decor.sparse_tile_cells}`);

// A front tile layer only covers anything when the game can actually draw it.
const frontRule = data.front_layer_rule;
check('front layer with tileset is rendered', frontRule.rendered_when_has_image === true);
check('front layer without tileset is not rendered', frontRule.not_rendered_without_image === false);
check('map without front layer', frontRule.no_front_layer === false);

// Plain floor tile.
check('clean floor is safe', data.clean_floor.safe_for_placement === true);
check('clean floor verdict', ['ideal', 'good'].includes(data.clean_floor.verdict), data.clean_floor.verdict);
check('clean floor score', data.clean_floor.score >= 75, `got ${data.clean_floor.score}`);
check('clean floor standable_clear', data.clean_floor.standable_clear === true);

// Invalid cases.
check('mid air invalid', data.mid_air.verdict === 'invalid', data.mid_air.verdict);
check('mid air no floor code', data.mid_air.codes.includes('placement_no_floor'), data.mid_air.codes.join(','));
check('wall invalid', data.in_wall.verdict === 'invalid', data.in_wall.verdict);
check('wall blocked code', data.in_wall.codes.includes('placement_blocked'), data.in_wall.codes.join(','));

// Deterministic ranked search.
check('search completes', data.search.complete === true);
check('search returns spots', data.search.count > 0);
check('search spots are clear', data.search.all_clear === true);
check('search order', JSON.stringify(data.search.tiles) === JSON.stringify([[2, 11], [3, 11], [6, 11], [7, 11], [8, 11]]), JSON.stringify(data.search.tiles));

// placement_check wiring.
check('placement_check warns', data.placement_check.covered.verdict === 'warn', data.placement_check.covered.verdict);
check('placement_check visibility', data.placement_check.covered.visibility === 'behind_front_layer', data.placement_check.covered.visibility);
check('placement_check issue code', data.placement_check.covered.codes.includes('placement_covered_by_front_layer'), data.placement_check.covered.codes.join(','));
check('placement_check alternatives', data.placement_check.covered.alternatives.length > 0);
for (const [, , verdict, clear] of data.placement_check.covered.alternatives) {
  check('alternative is clear', clear === true);
  check('alternative verdict', verdict === 'ideal', verdict);
}
check('feet decor check is info, not a warning', data.placement_check.feet_decor.verdict === 'info', data.placement_check.feet_decor.verdict);
check('feet decor check visibility', data.placement_check.feet_decor.visibility === 'feet_decor', String(data.placement_check.feet_decor.visibility));
check('feet decor check code', data.placement_check.feet_decor.codes.includes('placement_front_decor_at_feet'), data.placement_check.feet_decor.codes.join(','));
check('feet decor does not raise the blocker', !data.placement_check.feet_decor.codes.includes('placement_covered_by_front_layer'), data.placement_check.feet_decor.codes.join(','));
check('clean check ok', data.placement_check.clean.verdict === 'ok', data.placement_check.clean.verdict);
check('clean check visibility', data.placement_check.clean.visibility === 'clear', data.placement_check.clean.visibility);

if (failures.length > 0) {
  console.error(`map placement accuracy: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(` - ${failure}`);
  process.exit(1);
}
console.log('map placement accuracy: ok');
process.exit(0);
