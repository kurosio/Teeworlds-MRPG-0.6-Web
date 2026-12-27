'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');
let JSDOM = null;
try { ({ JSDOM } = require('jsdom')); } catch { /* optional */ }
const runtimes = new Set();
after(() => { for (const php of runtimes) { try { php.exit(0); } catch {} } });
let loadNodeRuntime = null, PHP = null;
try { ({ loadNodeRuntime } = require('@php-wasm/node')); ({ PHP } = require('@php-wasm/universal')); } catch { /* optional */ }

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(bytes) { let c = 0xffffffff; for (const byte of bytes) c = crcTable[(c ^ byte) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function u32(value) { const b = Buffer.alloc(4); b.writeUInt32LE(value >>> 0); return b; }
function i32(value) { const b = Buffer.alloc(4); b.writeInt32LE(value); return b; }
function chunk(type, data = Buffer.alloc(0)) { const t = Buffer.from(type); const size = Buffer.alloc(4); size.writeUInt32BE(data.length); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data]))); return Buffer.concat([size, t, data, crc]); }
function paeth(a, b, c) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
function filterRow(row, previous, bpp, filter) {
  const out = Buffer.alloc(row.length + 1); out[0] = filter;
  for (let i = 0; i < row.length; i++) { const a = i >= bpp ? row[i - bpp] : 0, b = previous?.[i] ?? 0, c = i >= bpp ? previous?.[i - bpp] ?? 0 : 0; const prediction = [0, a, b, Math.floor((a + b) / 2), paeth(a, b, c)][filter]; out[i + 1] = (row[i] - prediction) & 255; }
  return out;
}
function rgbaPixels(width, height) { const rgba = Buffer.alloc(width * height * 4); const alphas = [0, 1, 127, 128, 254, 255]; for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { const at = (y * width + x) * 4; rgba[at] = (x * 19 + y * 7) & 255; rgba[at + 1] = (x * 3 + y * 23) & 255; rgba[at + 2] = (x * 13 + y * 11) & 255; rgba[at + 3] = alphas[(x + y) % alphas.length]; } return rgba; }
const passes = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
function png({ width = 8, height = 6, rgba = rgbaPixels(width, height), color = 6, depth = 8, interlace = 0, filters = [0], metadata = '', palette = null, indices = null, animated = false, frames = 2 } = {}) {
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
  const bpp = Math.max(1, Math.ceil(channels * depth / 8));
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = depth; header[9] = color; header[10] = 0; header[11] = 0; header[12] = interlace;
  const chunks = [chunk('IHDR', header)];
  if (palette) chunks.push(chunk('PLTE', palette));
  if (animated) { const data = Buffer.alloc(8); data.writeUInt32BE(frames, 0); chunks.push(chunk('acTL', data)); }
  if (metadata) chunks.push(chunk('tEXt', Buffer.from(`Comment\0${metadata}`)));
  const rows = [];
  const patterns = interlace ? passes : [[0, 0, 1, 1]];
  for (const [sx, sy, dx, dy] of patterns) {
    if (sx >= width || sy >= height) continue;
    let previous = null, rowIndex = 0;
    for (let y = sy; y < height; y += dy) {
      const row = [];
      for (let x = sx; x < width; x += dx) {
        const pos = (y * width + x) * 4;
        if (color === 3) row.push(indices?.[y * width + x] ?? 0);
        else if (color === 0) { if (depth === 16) row.push(rgba[pos], rgba[pos + 1]); else row.push(rgba[pos]); }
        else if (color === 2) row.push(rgba[pos], rgba[pos + 1], rgba[pos + 2]);
        else if (color === 4) row.push(rgba[pos], rgba[pos + 3]);
        else row.push(rgba[pos], rgba[pos + 1], rgba[pos + 2], rgba[pos + 3]);
      }
      const bytes = Buffer.from(row);
      rows.push(filterRow(bytes, previous, bpp, filters[rowIndex++ % filters.length])); previous = bytes;
    }
  }
  const filtered = Buffer.concat(rows);
  const compressed = zlib.deflateSync(filtered, { level: 0 });
  const split = Math.max(1, Math.floor(compressed.length / 2));
  chunks.push(chunk('IDAT', compressed.subarray(0, split)), chunk('IDAT', compressed.subarray(split)), chunk('IEND'));
  return Buffer.concat([PNG_SIGNATURE, ...chunks]);
}

function image({ version = 2, width = 0, height = 0, external = true, name = 0, data = -1, format = 1, extra = null }) {
  const fields = [i32(version), i32(width), i32(height), i32(external ? 1 : 0), i32(name), i32(data)];
  if (version >= 2) fields.push(i32(format));
  if (extra !== null) fields.push(i32(extra));
  return Buffer.concat(fields);
}
function tileLayer({ game = true, data = 5, image = -1 } = {}) {
  return Buffer.concat([i32(0), i32(2), i32(0), i32(2), i32(2), i32(1), i32(game ? 1 : 0), i32(255), i32(255), i32(255), i32(255), i32(-1), i32(0), i32(image), i32(data), i32(-1), i32(-1), i32(-1), i32(-1), i32(-1)]);
}
function mapFixture({ emptyCompressed = false, external = true, externalOnly = false, optimalEmbedded = false, sharedEmbedded = false, protectedRaw = false, properLayer = false, pixel = 0x51, texture = null, textureWidth = 8, textureHeight = 6, textureFormat = 1, textureLevel = null } = {}) {
  const raw = [Buffer.from('grass_main\0'), Buffer.from('nested/asset name\0'), Buffer.from('inside\0'), Buffer.from('legacy\0'), texture || Buffer.alloc(4 * 8 * 6, pixel), Buffer.from([1, 0, 0, 0, 2, 0, 0, 0]), Buffer.alloc(0), Buffer.from([10, 20, 30, 255, 40, 50, 60, 128])];
  const types = [
    { type: 0, items: [{ id: 0, payload: i32(1) }] },
    { type: 2, items: [
      ...(external ? [{ id: 11, payload: image({ name: 0, data: protectedRaw ? 4 : -1, extra: 0x12345678 }) }, { id: 12, payload: image({ name: 0 }) }, { id: 13, payload: image({ version: 1, name: 1 }) }] : []),
      ...(!externalOnly ? [{ id: 14, payload: image({ width: textureWidth, height: textureHeight, format: textureFormat, external: false, name: 2, data: 4 }) }, { id: 15, payload: image({ version: 1, width: 2, height: 1, external: false, name: 3, data: 7 }) }] : []),
      ...(sharedEmbedded && !externalOnly ? [{ id: 16, payload: image({ width: textureWidth, height: textureHeight, format: textureFormat, external: false, name: 2, data: 4 }) }] : []),
    ] },
    { type: 5, items: properLayer ? [{ id: 77, payload: tileLayer() }, { id: 78, payload: tileLayer({ game: false, image: external ? 3 : 0 }) }] : [{ id: 77, payload: Buffer.concat([i32(3), i32(1), i32(2), i32(5)]) }] },
    { type: 0xffff, items: [{ id: 8, payload: Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]) }] },
  ];
  const itemOffsets = [], items = []; let itemCursor = 0, itemIndex = 0;
  const typeTable = [];
  for (const type of types) { typeTable.push(Buffer.concat([u32(type.type), u32(itemIndex), u32(type.items.length)])); for (const item of type.items) { itemOffsets.push(u32(itemCursor)); items.push(Buffer.concat([u32((type.type << 16) | item.id), u32(item.payload.length), item.payload])); itemCursor += 8 + item.payload.length; itemIndex++; } }
  const blobs = raw.map((plain, index) => emptyCompressed && index === 6 ? Buffer.alloc(0) : zlib.deflateSync(plain, { level: index === 4 && textureLevel !== null ? textureLevel : optimalEmbedded && (index === 4 || index === 7) ? 9 : index === 4 ? 0 : 6 }));
  const offsets = []; let cursor = 0; for (const blob of blobs) { offsets.push(u32(cursor)); cursor += blob.length; }
  const tables = Buffer.concat([...typeTable, ...itemOffsets, ...offsets, ...raw.map((plain) => u32(plain.length))]);
  const itemSection = Buffer.concat(items); const data = Buffer.concat(blobs); const swap = 36 + tables.length + itemSection.length; const fileSize = swap + data.length;
  return { bytes: Buffer.concat([Buffer.from('DATA'), Buffer.concat([u32(4), u32(fileSize - 16), u32(swap - 16), u32(types.length), u32(itemIndex), u32(raw.length), u32(itemSection.length), u32(data.length)]), tables, itemSection, data]), raw, blobs };
}

function phpString(buffer) { return `'${buffer.toString('base64')}'`; }
async function phpRuntime() {
  const runtime = await loadNodeRuntime('8.3', { emscriptenOptions: { processId: 1 } });
  const php = new PHP(runtime);
  runtimes.add(php);
  php.mkdir('/studio'); php.mkdir('/studio/api'); php.mkdir('/studio/data'); php.mkdir('/fixture');
  for (const name of ['store.php', 'db-core.php', 'map-datafile.php', 'map-shared.php', 'map-optimizer-core.php', 'map-optimizer-zlib.php', 'map-optimizer-color-modes.php', 'map-optimizer-color-palette.php', 'map-optimizer-colors.php', 'map-optimizer-png.php', 'map-optimizer-lib.php', 'map-optimizer-jobs.php', 'map-optimizer-structure.php', 'map-theme-lib.php', 'map-template-lib.php']) php.writeFile(`/studio/api/${name}`, read(`api/${name}`));
  return php;
}
function phpOutput(response) { assert.equal(response.exitCode, 0, `${response.text}\n${response.errors || ''}`); const marker = 'OPT_RESULT:'; const start = response.text.indexOf(marker); assert.ok(start >= 0, `${response.text}\n${response.errors || ''}`); return JSON.parse(response.text.slice(start + marker.length).trim()); }
function apiTestSource() {
  return read('api/map-optimizer.php')
    .replace('bootstrap_editor_api_roles([EDITOR_ROLE_ADMIN]);', '')
    .replace(/\$method = strtoupper\([\s\S]*$/, '')
    .replace(/function map_optimizer_api_worlds\(\): array\n\{[\s\S]*?\n\}/, "function map_optimizer_api_worlds(): array\n{\n    return $GLOBALS['optimizer_test_worlds'] ?? [['id' => 0, 'name' => 'Main', 'path' => 'main.map']];\n}");
}

function themeTestSource() {
  return read('api/map-theme.php')
    .replace('bootstrap_editor_api_roles([EDITOR_ROLE_ADMIN]);', '')
    .replace(/\$method = strtoupper\([\s\S]*$/, '')
    .replace(/function map_theme_http_fail\(string \$code, string \$message, int \$status\): never\n\{[\s\S]*?\n\}/, "function map_theme_http_fail(string $code, string $message, int $status): never\n{\n    throw new RuntimeException($code . ':' . $message);\n}")
    .replace(/function map_theme_world_map\(int \$worldId, bool \$requireWritable = true\): array\n\{[\s\S]*?\n\}/, "function map_theme_world_map(int $worldId, bool $requireWritable = true): array\n{\n    return ['worldId' => $worldId, 'path' => 'main.map', 'file' => '/fixture/main.map', 'relative' => 'main.map'];\n}")
    .replace('map_shared_worlds_for_ui(true)', "$GLOBALS['optimizer_test_worlds']");
}

// Always-on contracts; PHP runtime tests below are optional like the existing harness.
test('Map optimizer is registered as an administrator-only map editor and exposes its controls', () => {
  const manifest = read('studio.manifest.js');
  const context = { window: {} }; vm.runInNewContext(manifest, context);
  const group = context.window.STUDIO_MANIFEST.find((entry) => entry.id === 'map_editors');
  const item = group.items.find((entry) => entry.key === 'map_optimizer');
  assert.equal(item.title, 'Map optimizer'); assert.equal(item.adminOnly, true); assert.equal(item.src, 'map-optimizer-editor.html');
  const page = read('map-optimizer-editor.html');
  for (const id of ['world', 'map-size', 'optimize', 'progress', 'images', 'apply', 'cancel', 'refresh-theme', 'theme-refresh-prompt', 'result-before', 'result-after', 'result-structural', 'structural-cleanup', 'map-preview-host', 'preview-original', 'preview-optimized', 'upload-file', 'upload-current', 'compression-strength', 'strength-row', 'strength-value', 'download']) assert.match(page, new RegExp(`id="${id}"`));
  assert.match(page, /type="range"[^>]*id="compression-strength"|id="compression-strength"[^>]*type="range"/);
  assert.match(page, /value="custom"/);
  assert.match(read('api/map-optimizer.php'), /\$action === 'upload'/);
  assert.match(read('api/map-optimizer.php'), /\$action === 'download'/);
  assert.match(read('api/map-optimizer.php'), /\$action === 'source'/);
  assert.match(read('editor-core/maps/map-optimizer.js'), /action=download/);
  assert.match(page, /<progress[^>]*id="progress"[^>]*max="100"[^>]*aria-labelledby/);
  assert.match(page, /data-i18n="Optimize"/);
  assert.match(page, /data-i18n="Apply changes"/);
  assert.match(page, /data-i18n="Cancel optimization"/);
  assert.match(page, /data-i18n="Reload and update theme"/);
  assert.match(page, /base map only/);
  assert.match(page, /data-map-modules="map-preview\.js"/);
  assert.match(page, /editor-table-wrap map-optimizer-table-wrap/);
  assert.match(read('editor-core/shell/bootstrap.js'), /editorName === 'map-optimizer'/);
});

test('DDNet preview parser reads map images and valid zero-length raw blocks', () => {
  class PreviewDataView extends DataView {}
  const context = vm.createContext({ console, DataView: PreviewDataView, Uint8Array, ArrayBuffer });
  for (const name of ['dataviewext.js', 'zlib.min.js', 'twdatafile.js']) vm.runInContext(read(`vendor/ddnet-map/${name}`), context);
  for (const emptyCompressed of [false, true]) {
    const fixture = mapFixture({ emptyCompressed });
    const parser = new context.TwDataFile('', Uint8Array.from(fixture.bytes).buffer);
    assert.equal(parser.parse(), true);
    assert.equal(parser.getType(2).num, 5);
    assert.equal(new Uint8Array(parser.getData(4)).byteLength, 192);
    assert.equal(new Uint8Array(parser.getData(6)).byteLength, 0);
  }
});

test('API and jobs use origin protection, shared locks, backups, hashes and session-owned progress', () => {
  const api = read('api/map-optimizer.php'), jobs = read('api/map-optimizer-jobs.php'), lib = read('api/map-optimizer-lib.php');
  assert.match(api, /bootstrap_editor_api_roles\(\[EDITOR_ROLE_ADMIN\]\)/);
  assert.match(api, /require_same_origin_json_post\(\)/);
  assert.match(api, /min_range' => 0/);
  assert.match(api, /map_theme_lock\(\$data \. '\/map-locks'/);
  assert.match(api, /map_theme_backup\(\$data \. '\/map-backups'/);
  assert.match(api, /map_theme_atomic_replace\(\$file, \$out\)/);
  assert.match(api, /hash_equals\(\$expected, hash\('sha256', \$bytes\)\)/);
  assert.match(api, /hash_equals\(\$job\['base_sha256'\], hash\('sha256', \$current\)\)/);
  assert.match(api, /map_optimizer_preflight\(\$bytes, \$inspection, \$mode, static function/);
  assert.doesNotMatch(api, /map_optimizer_(?:external|api_asset)|mapres|action' => 'asset'/);
  assert.doesNotMatch(lib, /map_optimizer_(?:external|asset)|map-optimizer-png\.php/);
  assert.doesNotMatch(api, /map-optimizer-png\.php/);
  assert.match(api, /map_optimizer_api_theme_guard/);
  assert.match(api, /base_target' => \$base\['base_target'\]/);
  assert.match(api, /themeRefreshRequired.*true/);
  assert.match(api, /\$action === 'base'/);
  assert.match(read('api/map-theme.php'), /\$action === 'refresh'/);
  assert.match(read('api/map-theme.php'), /unset\(\$state\['worlds'\]\[\(string\)\$worldId\]\['themeRefreshRequired'/);
  assert.match(api, /map_shared_file_world_conflicts/);
  assert.match(api, /map_shared_file_has_hardlinks/);
  assert.match(read('api/map-theme.php'), /map_shared_file_has_hardlinks/);
  assert.match(read('api/map-shared.php'), /nlink/);
  assert.match(api, /strlen\(\$out\) < strlen\(\$bytes\)/);
  assert.match(api, /map_optimizer_patch\(\$bytes, \$inspection/);
  assert.match(api, /map_optimizer_job_candidate_write\(\$dir, \$out\)/);
  assert.match(api, /\$job\['status'\] = 'ready'/);
  assert.match(api, /\$action === 'preview'/);
  assert.match(api, /\$action === 'apply'/);
  assert.match(api, /Cache-Control: private, no-store/);
  assert.ok(api.indexOf('map_theme_atomic_replace($file, $out)') > api.indexOf('function map_optimizer_api_apply'));
  assert.ok(api.indexOf('map_theme_atomic_replace($file, $out)') > api.indexOf('function map_optimizer_api_finish'));
  assert.match(jobs, /hash_equals\(\(string\)\(\$job\['owner'\]/);
  assert.match(jobs, /session_id\(\)/);
  assert.match(lib, /map_optimizer_validate_raw\(\$bytes, \$header, \$raw, \$embedded\)/);
});

test('standalone lossless PNG filters, alpha, Adam7, palette and metadata are exact', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  const rgba = rgbaPixels(8, 6);
  const main = png({ rgba, filters: [0, 1, 2, 3, 4], metadata: 'x'.repeat(2048) });
  const adam = png({ rgba, interlace: 1, filters: [0, 1, 2, 3, 4] });
  const palette = Buffer.from([10, 20, 30, 40, 50, 60]);
  const indices = Array.from({ length: 48 }, (_, i) => i % 2);
  const indexed = png({ rgba, color: 3, palette, indices, filters: [1, 2] });
  const gray = png({ width: 2, height: 2, rgba: rgbaPixels(2, 2), color: 0, depth: 16, filters: [0] });
  const animated = png({ rgba, animated: true });
  const singleFrame = png({ rgba, animated: true, frames: 1 });
  const bad = Buffer.from(main); bad[bad.length - 1] ^= 1;
  const code = `<?php
require_once '/studio/api/db-core.php'; require_once '/studio/api/map-optimizer-png.php';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$rgba=base64_decode(${phpString(rgba)}); $main=base64_decode(${phpString(main)}); $adam=base64_decode(${phpString(adam)}); $indexed=base64_decode(${phpString(indexed)}); $gray=base64_decode(${phpString(gray)}); $animated=base64_decode(${phpString(animated)}); $singleFrame=base64_decode(${phpString(singleFrame)}); $bad=base64_decode(${phpString(bad)});
$opt=map_optimizer_png_optimize($main,['rgba'=>true]);
$check('smaller', $opt['changed'] && $opt['optimized_bytes'] < $opt['original_bytes']);
$check('exact rgba', hash('sha256',$opt['rgba'])===hash('sha256',$rgba));
$check('idempotent', !map_optimizer_png_optimize($opt['bytes'],['rgba'=>true])['changed']);
$check('metadata stripped', strpos($opt['bytes'],'tEXt')===false);
$keep=map_optimizer_png_optimize($main,['rgba'=>true,'keep_metadata'=>true]); $check('metadata kept', strpos($keep['bytes'],'tEXt')!==false);
$check('adam7 exact', hash('sha256',map_optimizer_png_decode_rgba($adam))===hash('sha256',$rgba));
$pal=map_optimizer_png_decode_rgba($indexed); $check('palette exact', ord($pal[0])===10 && ord($pal[1])===20 && ord($pal[2])===30 && ord($pal[3])===255 && ord($pal[4])===40 && ord($pal[5])===50 && ord($pal[6])===60);
$grayOpt=map_optimizer_png_optimize($gray); $check('16 bit standalone', $grayOpt['depth']===16 && $grayOpt['width']===2);
try { map_optimizer_png_decode_rgba($gray); $check('16 bit RGBA refused',false); } catch (MapOptimizerPngException $e) { $check('16 bit RGBA refused',str_contains($e->getMessage(),'16-bit')); }
$check('apng parsed',map_optimizer_png_parse($animated)['animated']);
$check('single frame apng parsed',map_optimizer_png_parse($singleFrame)['animated']);
try { map_optimizer_png_optimize($bad); $check('crc refused',false); } catch (MapOptimizerPngException $e) { $check('crc refused',str_contains($e->getMessage(),'checksum')); }
$check('PNG optimization exact',hash('sha256',map_optimizer_png_decode_rgba($opt['bytes']))===hash('sha256',$rgba)); $check('PNG saved',$opt['original_bytes']>$opt['optimized_bytes']);
echo 'OPT_RESULT:'.json_encode($checks);`;
  const result = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(result)) assert.equal(ok, true, name);
  assert.equal(Object.keys(result).length, 14);
});

test('DDNet surgical patch only shrinks embedded pixels and preserves all other bytes', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  const fixture = mapFixture({ sharedEmbedded: true });
  const emptyFixture = mapFixture({ emptyCompressed: true, sharedEmbedded: true });
  const emptyType = Buffer.from(fixture.bytes); emptyType.writeUInt32LE(0, 56);
  const code = `<?php
require_once '/studio/api/db-core.php'; require_once '/studio/api/map-optimizer-lib.php';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$map=base64_decode(${phpString(fixture.bytes)}); $emptyMap=base64_decode(${phpString(emptyFixture.bytes)}); $emptyType=base64_decode(${phpString(emptyType)});
$inspection=map_optimizer_inspect($map); $plan=map_optimizer_plan($inspection); $stages=[];
$check('image count',count($inspection['images'])===6); $check('only embedded and grouped',count($plan)===2 && $plan[0]['ordinals']===[3,5] && $plan[0]['kind']==='embedded' && $plan[1]['kind']==='embedded');
foreach ($plan as $index=>$step) { $stage=map_optimizer_embedded_step($map,$inspection,$step); $stage['done']=true; $stages[$index]=$stage; }
$out=map_optimizer_patch($map,$inspection,$plan,$stages); $after=map_optimizer_inspect($out);
$check('smaller',strlen($out)<strlen($map)); $check('same structure',$after['header']['num_data']===$inspection['header']['num_data'] && $after['header']['num_items']===$inspection['header']['num_items'] && $after['header']['item_size']===$inspection['header']['item_size']);
$check('all external unchanged',count(array_filter($after['images'],fn($i)=>$i['external']))===3 && $after['images'][0]['data_index']===-1 && $after['images'][1]['data_index']===-1 && $after['images'][2]['data_index']===-1);
$check('items byte-identical',substr($map,$inspection['header']['item_start'],$inspection['header']['item_size'])===substr($out,$after['header']['item_start'],$after['header']['item_size']));
$check('legacy payload preserved',$after['images'][2]['version']===1 && $after['images'][2]['payload_size']===24 && $after['images'][4]['version']===1 && $after['images'][4]['format']===1);
$check('unknown field preserved',ddnet_i32($out,$after['images'][0]['payload_offset']+28)===0x12345678);
$check('gameplay raw untouched',map_optimizer_raw_compressed($map,$inspection['header'],$inspection['raw'],5)===map_optimizer_raw_compressed($out,$after['header'],$after['raw'],5));
$check('empty raw untouched',$after['raw'][6]['size']===0 && $after['raw'][6]['compressed_size']===$inspection['raw'][6]['compressed_size']);
$check('embedded recompressed',$stages[0]['changed'] && $stages[0]['after']<$stages[0]['before']);
$check('legacy raw exact',ddnet_read_data_block($out,$after['header']['tables'],$after['images'][4]['data_index'],100)===base64_decode(${phpString(fixture.raw[7])}));
$rgb=pack('C6',10,20,30,40,50,60); $rgbStage=map_optimizer_embedded_compress(gzcompress($rgb),6,['variants'=>[['width'=>2,'height'=>1,'format'=>0]]]); $check('rgb embedded exact',gzuncompress($rgbStage['compressed'])===$rgb);
$check('no-op exact',map_optimizer_patch($map,$inspection,[],[])===$map);
$emptyInspection=map_optimizer_inspect($emptyMap); $emptyPlan=map_optimizer_plan($emptyInspection); $check('zero compressed empty preserved',map_optimizer_inspect(map_optimizer_patch($emptyMap,$emptyInspection,$emptyPlan,$stages))['raw'][6]['compressed_size']===0);
$emptyTypeInspection=map_optimizer_inspect($emptyType); $check('empty image type',count($emptyTypeInspection['images'])===0 && map_optimizer_patch($emptyType,$emptyTypeInspection,[],[])===$emptyType);
$again=map_optimizer_plan($after); $againStages=[]; foreach($again as $index=>$step) { $stage=map_optimizer_embedded_step($out,$after,$step); $stage['done']=true; $againStages[$index]=$stage; } $check('second pass stable',map_optimizer_patch($out,$after,$again,$againStages)===$out);
try { map_optimizer_patch($map,$inspection,$plan,[]); $check('missing stage refused',false); } catch (MapOptimizerException $e) { $check('missing stage refused',$e->codeName==='job_incomplete'); }
try { map_optimizer_inspect('bad'); $check('invalid header refused',false); } catch (MapOptimizerException $e) { $check('invalid header refused',$e->codeName==='map_invalid'); }
$public=map_optimizer_public_images($inspection); $check('public safe',!isset($public[0]['payload_offset']) && !isset($public[0]['data_index']));
$bad=$stages; $bad[0]['compressed']=gzcompress(str_repeat(chr(9),192)); $bad[0]['raw_sha256']=hash('sha256',str_repeat(chr(9),192)); try { map_optimizer_patch($map,$inspection,$plan,$bad); $check('different pixels refused',false); } catch (MapOptimizerException $e) { $check('different pixels refused',$e->codeName==='image_data'); }
$bad=$stages; $bad[0]['compressed']=str_repeat('x',($inspection['raw'][4]['compressed_size'] ?? 0)+300); try { map_optimizer_patch($map,$inspection,$plan,$bad); $check('growth refused',false); } catch (MapOptimizerException $e) { $check('growth refused',$e->codeName==='image_data'); }
$externalPlan=[['kind'=>'external','data_index'=>4,'ordinals'=>[0]]]; try { map_optimizer_patch($map,$inspection,$externalPlan,[['done'=>true]]); $check('external plan refused',false); } catch (MapOptimizerException $e) { $check('external plan refused',$e->codeName==='image_data'); }
echo 'OPT_RESULT:'.json_encode($checks);`;
  const result = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(result)) assert.equal(ok, true, name);
  assert.equal(Object.keys(result).length, 23);
});

test('preflight ignores external images and immediately rejects no safe embedded reduction', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  const fixture = mapFixture();
  const onlyExternal = mapFixture({ externalOnly: true });
  const optimal = mapFixture({ optimalEmbedded: true });
  const protectedFixture = mapFixture({ protectedRaw: true, optimalEmbedded: true });
  const emptyType = Buffer.from(fixture.bytes); emptyType.writeUInt32LE(0, 56);
  const code = `<?php
require_once '/studio/api/db-core.php'; require_once '/studio/api/map-optimizer-lib.php';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$map=base64_decode(${phpString(fixture.bytes)}); $onlyExternal=base64_decode(${phpString(onlyExternal.bytes)}); $optimal=base64_decode(${phpString(optimal.bytes)}); $protected=base64_decode(${phpString(protectedFixture.bytes)}); $empty=base64_decode(${phpString(emptyType)});
$inspection=map_optimizer_inspect($map); $steps=map_optimizer_preflight($map,$inspection); $plan=map_optimizer_plan($inspection); $stages=[]; foreach($plan as $i=>$step) { $stage=map_optimizer_embedded_step($map,$inspection,$step); $stage['done']=true; $stages[$i]=$stage; } $optimal=map_optimizer_patch($map,$inspection,$plan,$stages); $protected=$optimal; $p=map_optimizer_inspect($protected); map_optimizer_put_u32($protected,$p['images'][0]['payload_offset']+20,4); $check('embedded only',count($steps)===1 && $steps[0]['kind']==='embedded' && $steps[0]['data_index']===4); $check('pixel hash',strlen($steps[0]['preflight_raw_sha256'] ?? '')===64); $check('pixel dimensions',$steps[0]['width']===8 && $steps[0]['height']===6);
foreach (['external only'=>$onlyExternal,'optimal'=>$optimal,'protected'=>$protected,'empty'=>$empty] as $label=>$bytes) { try { map_optimizer_preflight($bytes,map_optimizer_inspect($bytes)); $check($label,false); } catch (MapOptimizerException $e) { $check($label,$e->codeName==='nothing_to_optimize'); } }
$bad=map_optimizer_inspect($map); $bad['images'][3]['width']=0; try { map_optimizer_preflight($map,$bad); $check('invalid dimensions refused',false); } catch (MapOptimizerException $e) { $check('invalid dimensions refused',$e->codeName==='image_dimensions'); }
$bad=map_optimizer_inspect($map); $bad['images'][3]['format']=2; try { map_optimizer_preflight($map,$bad); $check('invalid format refused',false); } catch (MapOptimizerException $e) { $check('invalid format refused',$e->codeName==='image_format'); }
$bad=map_optimizer_inspect($map); $bad['images'][3]['width']=1; try { map_optimizer_preflight($map,$bad); $check('wrong pixel size refused',false); } catch (MapOptimizerException $e) { $check('wrong pixel size refused',$e->codeName==='image_data'); }
$bad=map_optimizer_inspect($map); $bad['images'][3]['data_index']=999; try { map_optimizer_preflight($map,$bad); $check('missing embedded data refused',false); } catch (MapOptimizerException $e) { $check('missing embedded data refused',$e->codeName==='image_data'); }
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 11);
});

test('standalone PNG CLI parses flags after paths and never writes in check mode', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  php.mkdir('/studio/tools');
  php.writeFile('/studio/tools/optimize-png.php', read('tools/optimize-png.php'));
  php.writeFile('/fixture/source.png', png({ rgba: rgbaPixels(8, 6), metadata: 'x'.repeat(2048) }));
  php.writeFile('/fixture/cli.php', `<?php $original=file_get_contents('/fixture/source.png'); register_shutdown_function(static function() use ($original) { echo 'UNCHANGED:' . (hash('sha256',file_get_contents('/fixture/source.png'))===hash('sha256',$original)?'yes':'no'); }); $argv=['/studio/tools/optimize-png.php','/fixture/source.png','--check','--json']; $argc=count($argv); require '/studio/tools/optimize-png.php';`);
  const response = await php.cli(['php', '/fixture/cli.php']);
  const [stdout, stderr, exit] = await Promise.all([response.stdoutText, response.stderrText, response.exitCode]);
  assert.equal(exit, 0, stderr);
  const [line, marker] = stdout.trim().split('\n');
  const report = JSON.parse(line);
  assert.equal(report.files, 1); assert.equal(report.changed, 1); assert.ok(report.saved > 0); assert.equal(marker, 'UNCHANGED:yes');
});

test('job snapshots and staged data are session-owned, bounded and cleaned up', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  const fixture = mapFixture();
  const code = `<?php
require_once '/studio/api/db-core.php'; require_once '/studio/api/map-optimizer-jobs.php';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
putenv('EDITOR_STUDIO_TEST=1'); $_SESSION['editor_studio_user']='admin'; $root=map_optimizer_jobs_root(); $bytes=base64_decode(${phpString(fixture.bytes)}); $token=bin2hex(random_bytes(16)); $owner=map_optimizer_job_owner();
$job=['version'=>MAP_OPTIMIZER_JOB_VERSION,'token'=>$token,'owner'=>$owner,'world'=>0,'base_sha256'=>hash('sha256',$bytes),'status'=>'running','embedded'=>true,'steps'=>[['kind'=>'embedded','name'=>'inside','ordinals'=>[0],'status'=>'pending']],'created_at'=>time(),'updated_at'=>time()];
$dir=map_optimizer_job_create($root,$job,$bytes); $check('snapshot exact',map_optimizer_job_source($dir,hash('sha256',$bytes))===$bytes); $check('private directory',is_file($root.'/.htaccess'));
$check('read own',map_optimizer_job_read($root,$token,$owner)['token']===$token); try { map_optimizer_job_read($root,$token,hash('sha256','other')); $check('other session refused',false); } catch (MapOptimizerException $e) { $check('other session refused',$e->httpStatus===403); }
map_optimizer_stage_write($dir,0,'stage'); $check('stage exact',map_optimizer_stage_read($dir,0)==='stage'); map_optimizer_job_candidate_write($dir,$bytes); $check('candidate exact',map_optimizer_job_candidate($dir,hash('sha256',$bytes),strlen($bytes))===$bytes); $ready=$job; $ready['status']='ready'; $ready['result']=['sha256'=>hash('sha256',$bytes),'before'=>strlen($bytes)+1,'after'=>strlen($bytes)]; $check('candidate public',map_optimizer_job_public($ready)['preview']); map_optimizer_job_cleanup($dir); $check('cleanup',!is_file($dir.'/source.map') && !is_file($dir.'/stage-0.zlib') && !is_file($dir.'/candidate.map') && is_file($dir.'/job.json'));
$public=map_optimizer_job_public($job); $check('public',!isset($public['owner']) && $public['world']===0 && $public['total']===1);
map_optimizer_job_cleanup($dir,true); $check('removed',!is_dir($dir));
$queue=[]; $global=map_optimizer_jobs_lock($root); for($i=0;$i<MAP_OPTIMIZER_JOB_LIMIT;$i++){ $entry=$job; $entry['token']=bin2hex(random_bytes(16)); $queue[]=map_optimizer_job_create($root,$entry,$bytes); } $check('queue bounded',map_optimizer_jobs_prune($root)===MAP_OPTIMIZER_JOB_LIMIT); $done=$job; $done['token']=basename($queue[0]); $done['status']='done'; map_optimizer_job_write($queue[0],$done); $check('completed jobs pruned',map_optimizer_jobs_prune($root)===MAP_OPTIMIZER_JOB_LIMIT-1); foreach($queue as $entry) if(is_dir($entry)) map_optimizer_job_cleanup($entry,true); map_optimizer_job_unlock($global);
echo 'OPT_RESULT:'.json_encode($checks);`;
  const result = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(result)) assert.equal(ok, true, name);
  assert.equal(Object.keys(result).length, 12);
});

test('API stages a private preview, cancels without writes, and only explicit apply replaces the live map', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  php.mkdir('/fixture/nested');
  php.writeFile('/studio/api/map-optimizer-test.php', apiTestSource());
  const fixture = mapFixture();
  const grass = png({ rgba: rgbaPixels(8, 6), metadata: 'x'.repeat(2048) });
  const emptyType = Buffer.from(fixture.bytes); emptyType.writeUInt32LE(0, 56);
  const nested = png({ width: 2, height: 2, rgba: rgbaPixels(2, 2) });
  php.writeFile('/fixture/main.map', fixture.bytes);
  php.writeFile('/fixture/grass_main.png', grass);
  php.writeFile('/fixture/nested/asset name.png', nested);
  const code = `<?php
require_once '/studio/api/map-optimizer-test.php';
putenv('EDITOR_STUDIO_TEST=1'); putenv('EDITOR_MAPS_DIR=/fixture'); putenv('EDITOR_MAPRES_DIR=/fixture'); putenv('EDITOR_STUDIO_SQLITE=/studio/data/test.sqlite'); $_SESSION['editor_studio_user']='admin';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$path='/fixture/main.map'; $original=file_get_contents($path); $base=hash('sha256',$original); $root=map_optimizer_jobs_root();
$start=map_optimizer_api_start(0,$base); $check('start running',$start['status']==='running' && $start['total']===1 && !$start['preview']); $token=$start['token']; $dir=map_optimizer_job_dir($root,$token);
foreach($start['steps'] as $i=>$step) map_optimizer_api_step($token,$i);
$check('steps leave live',hash_file('sha256',$path)===$base && count(glob('/studio/data/map-backups/*.bak') ?: [])===0);
$ready=map_optimizer_api_finish($token); $check('finish stages only',$ready['status']==='ready' && $ready['preview'] && hash_file('sha256',$path)===$base && is_file($dir.'/candidate.map') && !is_file($dir.'/stage-0.zlib'));
$preview=map_optimizer_api_preview($token); $check('preview exact',hash('sha256',$preview['bytes'])===$ready['result']['sha256'] && strlen($preview['bytes'])===$ready['result']['after']); $check('no backup before apply',count(glob('/studio/data/map-backups/*.bak') ?: [])===0);
$cancel=map_optimizer_api_cancel($token); $check('cancel discards',$cancel['status']==='cancelled' && hash_file('sha256',$path)===$base && !is_file($dir.'/candidate.map') && !is_file($dir.'/source.map')); try { map_optimizer_api_preview($token); $check('cancel preview refused',false); } catch (MapOptimizerException $e) { $check('cancel preview refused',$e->codeName==='job_preview'); }
$start=map_optimizer_api_start(0,$base); $token=$start['token']; $dir=map_optimizer_job_dir($root,$token); foreach($start['steps'] as $i=>$step) map_optimizer_api_step($token,$i); $ready=map_optimizer_api_finish($token); $candidate=map_optimizer_api_preview($token)['bytes'];
$done=map_optimizer_api_apply($token); $backups=glob('/studio/data/map-backups/*.bak') ?: []; $check('apply writes once',$done['status']==='done' && hash_file('sha256',$path)===$ready['result']['sha256'] && file_get_contents($path)===$candidate && count($backups)===1 && file_get_contents($backups[0])===$original && !is_file($dir.'/candidate.map'));
$again=map_optimizer_api_apply($token); $check('apply idempotent',$again['status']==='done' && count(glob('/studio/data/map-backups/*.bak') ?: [])===1); try { map_optimizer_api_cancel($token); $check('applied cancel refused',false); } catch (MapOptimizerException $e) { $check('applied cancel refused',$e->codeName==='job_applied'); }
file_put_contents($path,$original); $start=map_optimizer_api_start(0,$base); $token=$start['token']; $dir=map_optimizer_job_dir($root,$token); foreach($start['steps'] as $i=>$step) map_optimizer_api_step($token,$i); map_optimizer_api_finish($token); file_put_contents($path,$original.'changed'); try { map_optimizer_api_apply($token); $check('conflict refused',false); } catch (MapOptimizerException $e) { $check('conflict refused',$e->codeName==='map_conflict' && file_get_contents($path)===$original.'changed' && is_file($dir.'/candidate.map')); } $check('conflict remains cancellable',map_optimizer_api_job($token)['status']==='ready' && map_optimizer_api_cancel($token)['status']==='cancelled');
file_put_contents($path,$original); @unlink('/fixture/grass_main.png'); @unlink('/fixture/nested/asset name.png'); $beforeJobs=count(glob($root.'/*',GLOB_ONLYDIR) ?: []); $start=map_optimizer_api_start(0,$base); $check('missing external ignored',$start['total']===1 && hash_file('sha256',$path)===$base); map_optimizer_api_cancel($start['token']); $beforeJobs=count(glob($root.'/*',GLOB_ONLYDIR) ?: []);
$empty=base64_decode(${phpString(emptyType)}); file_put_contents($path,$empty); try { map_optimizer_api_start(0,hash('sha256',$empty)); $check('no-op start cancelled',false); } catch (MapOptimizerException $e) { $check('no-op start cancelled',$e->codeName==='nothing_to_optimize' && file_get_contents($path)===$empty && count(glob($root.'/*',GLOB_ONLYDIR) ?: [])===$beforeJobs); }
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 14);
});

test('shared map aliases, active theme metadata and baseline conflicts are fail-closed', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  php.mkdir('/fixture/nested'); php.mkdir('/studio/data/map-themes'); php.mkdir('/studio/data/map-themes/baselines');
  php.writeFile('/studio/api/map-optimizer-test.php', apiTestSource());
  const fixture = mapFixture({ properLayer: true });
  const live = mapFixture({ properLayer: true, optimalEmbedded: true, pixel: 0x72 });
  php.writeFile('/fixture/main.map', live.bytes);
  php.writeFile('/fixture/nested/other.map', fixture.bytes);
  const code = `<?php
require_once '/studio/api/map-optimizer-test.php';
putenv('EDITOR_STUDIO_TEST=1'); putenv('EDITOR_MAPS_DIR=/fixture'); $_SESSION['editor_studio_user']='admin';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$path='/fixture/main.map'; $liveHash=hash_file('sha256',$path); $liveOriginal=file_get_contents($path); $original=base64_decode(${phpString(fixture.bytes)}); $base=hash('sha256',$original); $state='/studio/data/map-theme-state.json'; $baseline='/studio/data/map-themes/baselines/0.map';
$GLOBALS['optimizer_test_worlds']=[['id'=>0,'name'=>'Main','path'=>'main.map'],['id'=>2,'name'=>'Alias','path'=>'nested/other.map']];
$check('different file safe',map_shared_file_world_conflicts(0,$path,$GLOBALS['optimizer_test_worlds'])===[]);
$GLOBALS['optimizer_test_worlds'][1]['path']='nested/main.map'; symlink('/fixture/main.map','/fixture/nested/main.map'); $check('alias detected',map_shared_file_world_conflicts(0,$path,$GLOBALS['optimizer_test_worlds'])===[2]); $summary=map_optimizer_api_summary($GLOBALS['optimizer_test_worlds'][0]); $check('summary disabled',$summary['writable']===false && $summary['code']==='map_shared');
try { map_optimizer_api_start(0,$base); $check('alias blocks start',false); } catch (MapOptimizerException $e) { $check('alias blocks start',$e->codeName==='map_shared' && hash_file('sha256',$path)===$liveHash); }
unlink('/fixture/nested/main.map'); $GLOBALS['optimizer_test_worlds'][1]['path']='missing/main.map'; $check('basename fallback',map_shared_file_world_conflicts(0,$path,$GLOBALS['optimizer_test_worlds'])===[2]); $GLOBALS['optimizer_test_worlds'][1]['path']='nested/other.map';
$linked=@link($path,'/fixture/nested/hard.map'); $check('hardlink detected',$linked ? map_shared_file_has_hardlinks($path) : !map_shared_file_has_hardlinks($path)); if ($linked) { try { map_optimizer_api_start(0,$base); $check('hardlink blocks start',false); } catch (MapOptimizerException $e) { $check('hardlink blocks start',$e->codeName==='map_shared'); } @unlink('/fixture/nested/hard.map'); } else $check('hardlink unavailable in PHP WASM',true);
$entry=['theme'=>'forest','themeName'=>'Forest','baselineSha256'=>$base,'mapSha256'=>$liveHash,'exclusions'=>['groups'=>[2],'layers'=>[]]]; file_put_contents($state,json_encode(['worlds'=>['0'=>$entry,'2'=>['theme'=>'other']],'extra'=>'preserved']));
try { map_optimizer_api_start(0,$base); $check('missing baseline blocks',false); } catch (MapOptimizerException $e) { $check('missing baseline blocks',$e->codeName==='theme_baseline_missing' && hash_file('sha256',$path)===$liveHash); }
file_put_contents($baseline,$original); $map=map_optimizer_api_map(0); $check('base is inspected',$map['sha256']===$base && $map['liveSha256']===$liveHash && $map['baseTarget']==='baseline' && !$map['baseIsLive'] && $map['theme'] && $map['themeId']==='forest' && !$map['themeRefreshRequired'] && $map['size']===strlen($original));
try { map_optimizer_api_start(0,$liveHash); $check('live hash cannot start',false); } catch (MapOptimizerException $e) { $check('live hash cannot start',$e->codeName==='map_conflict' && hash_file('sha256',$path)===$liveHash); }
$start=map_optimizer_api_start(0,$base); $token=$start['token']; $check('active theme captured',$start['total']===1 && $start['baseTarget']==='baseline' && !$start['baseIsLive'] && $start['liveSha256']===$liveHash); $check('same owner resumes',map_optimizer_api_start(0,$base)['token']===$token);
$_SESSION['editor_studio_user']='other'; try { map_optimizer_api_start(0,$base); $check('another owner blocked',false); } catch (MapOptimizerException $e) { $check('another owner blocked',$e->codeName==='map_busy'); } $_SESSION['editor_studio_user']='admin';
foreach($start['steps'] as $i=>$step) map_optimizer_api_step($token,$i); $ready=map_optimizer_api_finish($token); $check('theme preview ready',$ready['preview'] && $ready['result']['after']<$ready['result']['before'] && hash('sha256',map_optimizer_api_preview($token)['bytes'])===$ready['result']['sha256'] && hash_file('sha256',$path)===$liveHash);
$entry['exclusions']['groups'][]=3; file_put_contents($state,json_encode(['worlds'=>['0'=>$entry,'2'=>['theme'=>'other']],'extra'=>'preserved'])); try { map_optimizer_api_apply($token); $check('theme change blocks',false); } catch (MapOptimizerException $e) { $check('theme change blocks',$e->codeName==='theme_conflict' && hash_file('sha256',$path)===$liveHash && hash_file('sha256',$baseline)===$base); }
$entry['exclusions']['groups']=[2]; file_put_contents($state,json_encode(['worlds'=>['0'=>$entry,'2'=>['theme'=>'other']],'extra'=>'preserved'])); $done=map_optimizer_api_apply($token); $stored=json_decode(file_get_contents($state),true); $check('state synchronized',$done['status']==='done' && $done['themeRefreshRequired'] && $stored['worlds']['0']['mapSha256']===$liveHash && $stored['worlds']['0']['baselineSha256']===$ready['result']['sha256'] && $stored['worlds']['0']['themeRefreshRequired']===true && $stored['worlds']['2']['theme']==='other' && $stored['extra']==='preserved'); $check('baseline optimized',hash_file('sha256',$baseline)===$ready['result']['sha256'] && filesize($baseline)<strlen($original)); $check('live untouched',file_get_contents($path)===$liveOriginal); $check('backup original baseline',count(glob('/studio/data/map-backups/*.bak') ?: [])===1 && file_get_contents(glob('/studio/data/map-backups/*.bak')[0])===$original);
$again=map_optimizer_api_apply($token); $check('theme apply retry',$again['status']==='done' && $again['themeRefreshRequired']); $map=map_optimizer_api_map(0); $check('persistent refresh flag',$map['themeRefreshRequired'] && $map['liveSha256']===$liveHash && $map['sha256']===$ready['result']['sha256']);
$old=map_optimizer_job_read(map_optimizer_jobs_root(),$token,map_optimizer_job_owner()); $old['version']=2; map_optimizer_job_write(map_optimizer_job_dir(map_optimizer_jobs_root(),$token),$old); try { map_optimizer_api_apply($token); $check('old job refused',false); } catch (MapOptimizerException $e) { $check('old job refused',$e->codeName==='job_version' && $e->httpStatus===410); }
file_put_contents($state,'broken'); try { map_shared_state_update($state,static function(array &$value):void {$value['worlds']['0']=[];},'состояние тем'); $check('malformed state refused',false); } catch (EditorUserError $e) { $check('malformed state refused',file_get_contents($state)==='broken'); }
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 23);
});

test('theme endpoint refuses aliases and baseline corruption, and revert preserves the pristine base', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  php.mkdir('/fixture/nested'); php.mkdir('/studio/data/map-themes'); php.mkdir('/studio/data/map-themes/baselines');
  php.writeFile('/studio/api/map-theme-test.php', themeTestSource());
  const base = mapFixture({ properLayer: true }); const current = mapFixture({ properLayer: true, optimalEmbedded: true });
  php.writeFile('/fixture/main.map', current.bytes); php.writeFile('/studio/data/map-themes/baselines/0.map', base.bytes);
  const code = `<?php
require_once '/studio/api/map-theme-test.php';
putenv('EDITOR_STUDIO_TEST=1'); putenv('EDITOR_MAPS_DIR=/fixture'); $_SESSION['editor_studio_user']='admin';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$path='/fixture/main.map'; $baseline='/studio/data/map-themes/baselines/0.map'; $state='/studio/data/map-theme-state.json'; $base=hash_file('sha256',$baseline); $current=hash_file('sha256',$path); $before=file_get_contents($path);
$GLOBALS['optimizer_test_worlds']=[['id'=>0,'name'=>'Main','path'=>'main.map'],['id'=>2,'name'=>'Alias','path'=>'nested/main.map']]; symlink($path,'/fixture/nested/main.map');
$entry=['theme'=>'forest','baselineSha256'=>$base,'mapSha256'=>$current,'exclusions'=>['groups'=>[],'layers'=>[]]]; file_put_contents($state,json_encode(['worlds'=>['0'=>$entry]]));
try { map_theme_world_action(0,null,$current,true); $check('theme alias refused',false); } catch (RuntimeException $e) { $check('theme alias refused',str_starts_with($e->getMessage(),'map_shared:') && hash_file('sha256',$path)===$current && hash_file('sha256',$baseline)===$base); }
unlink('/fixture/nested/main.map'); $GLOBALS['optimizer_test_worlds'][1]['path']='nested/other.map';
$entry['baselineSha256']=str_repeat('0',64); file_put_contents($state,json_encode(['worlds'=>['0'=>$entry]])); try { map_theme_world_action(0,null,$current,true); $check('baseline hash mismatch refused',false); } catch (RuntimeException $e) { $check('baseline hash mismatch refused',str_starts_with($e->getMessage(),'theme_conflict:') && hash_file('sha256',$path)===$current && hash_file('sha256',$baseline)===$base); }
$entry['baselineSha256']=$base; file_put_contents($state,json_encode(['worlds'=>['0'=>$entry]])); $result=map_theme_world_action(0,null,$current,true); $saved=json_decode(file_get_contents($state),true); $check('revert restores baseline',$result['changed'] && hash_file('sha256',$path)===$base && hash_file('sha256',$baseline)===$base); $check('revert clears only theme',!isset($saved['worlds']['0']['theme']) && isset($saved['worlds']['0']['exclusions'])); $check('backup original',count(glob('/studio/data/map-backups/*.bak') ?: [])===1 && file_get_contents(glob('/studio/data/map-backups/*.bak')[0])===$before);
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 5);
});

function uiHarness(responder) {
  const dom = new JSDOM(read('map-optimizer-editor.html'), { url: 'https://studio.test/editor-studio/map-optimizer-editor.html', runScripts: 'outside-only' });
  const w = dom.window; const calls = [], toasts = [];
  const translate = (key, args) => String(key).replace(/\{(\d+)\}/g, (_, n) => String(args?.[Number(n)] ?? ''));
  const api = async (endpoint, action, options = {}) => { const call = { endpoint, action, options }; calls.push(call); return responder(call); };
  w.EditorCore = { Page: { api, t: translate, locale: () => 'en-US', toast: (message, kind) => toasts.push({ message, kind }) }, theme: { get: () => 'dark' } };
  const context = vm.createContext({ window: w, document: w.document, console, sessionStorage: w.sessionStorage, setTimeout, clearTimeout, AbortController, Intl, URL: w.URL, EditorCore: w.EditorCore, File: w.File, FileReader: w.FileReader });
  vm.runInContext(read('editor-core/maps/map-preview.js'), context);
  vm.runInContext(read('editor-core/maps/map-optimizer.js'), context);
  w.EditorCore.MapOptimizer.init();
  return { dom, w, calls, toasts, close: () => w.close() };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
const world = (id = 0, fileName = 'main.map', size = 2048) => ({ id, name: id === 0 ? 'Main' : 'Forest', path: fileName, fileName, size, writable: true, source: 'local', code: null });
const map = (worldId = 0) => ({ ...world(worldId), worldId, sha256: 'a'.repeat(64), liveSha256: 'a'.repeat(64), baseTarget: 'world', baseIsLive: true, theme: false, themeRefreshRequired: false, external: 1, embedded: 1, images: [{ ordinal: 0, name: 'grass', width: 0, height: 0, external: true, validName: true }, { ordinal: 1, name: 'inside', width: 8, height: 8, external: false, compressedBytes: 128 }] });
const result = { changed: true, before: 2048, after: 1800, saved: 248, sha256: 'b'.repeat(64), embedded: 1 };
const job = (status = 'running', completed = 0) => ({ token: 'a'.repeat(32), world: 0, baseSha256: 'a'.repeat(64), status, embedded: true, baseTarget: 'world', baseIsLive: true, theme: false, themeRefreshRequired: false, preview: status === 'ready', completed, total: 1, steps: [{ index: 0, kind: 'embedded', name: 'inside', ordinals: [1], status: completed ? 'done' : 'pending', compressedBefore: 128, compressedBytes: completed ? 80 : 128, changed: completed ? true : null }], ...(['ready', 'done', 'cancelled'].includes(status) ? { result } : {}) });

test('UI selects world zero, previews the map and stages real progress before explicit apply', { skip: !JSDOM ? 'jsdom not installed' : false }, async () => {
  let releaseStep, applied = false; const pending = new Promise((resolve) => { releaseStep = resolve; });
  const ui = uiHarness(({ action, options }) => {
    if (action === 'list') return { ok: true, data: { worlds: [world(), world(2, 'forest.map', 4096)] } };
    if (action === 'map') return { ok: true, data: applied ? { ...map(options.query.world), sha256: result.sha256, size: result.after } : map(options.query.world) };
    if (action === 'start') return { ok: true, data: { job: job() } };
    if (action === 'step') return pending;
    if (action === 'finish') return { ok: true, data: { job: job('ready', 1) } };
    if (action === 'apply') { applied = true; return { ok: true, data: { job: job('done', 1) } }; }
    return { ok: true, data: {} };
  });
  try {
    await settle(); await settle();
    assert.equal(ui.w.document.getElementById('world').value, '0');
    assert.equal(ui.w.document.getElementById('map-size').textContent, '2 KiB');
    assert.equal(ui.w.document.getElementById('optimize').disabled, false);
    const frame = () => ui.w.document.querySelector('#map-preview-host iframe');
    assert.equal(new URL(frame().src).searchParams.get('map'), `../../api/map.php?action=file&world=0&v=${'a'.repeat(64)}`);
    ui.w.document.getElementById('optimize').click(); await settle(); await settle();
    assert.equal(ui.w.document.getElementById('optimize').disabled, true);
    assert.equal(ui.w.document.getElementById('progress').getAttribute('data-busy'), 'true');
    assert.equal(ui.w.document.getElementById('progress').value, 5);
    assert.deepEqual(JSON.parse(JSON.stringify(ui.calls.find((call) => call.action === 'start').options.body)), { world: 0, base_sha256: 'a'.repeat(64), mode: 'lossless', cleanup: false });
    assert.equal(ui.calls.find((call) => call.action === 'step').options.body.index, 0);
    releaseStep({ ok: true, data: { job: job('running', 1) } }); await settle(); await settle(); await settle();
    assert.equal(ui.w.document.getElementById('progress').value, 100);
    assert.match(ui.w.document.getElementById('result-map').textContent, /Saved 248 B/);
    assert.equal(ui.w.document.getElementById('result-png'), null);
    assert.equal(ui.w.document.getElementById('result-before').textContent, '2 KiB');
    assert.equal(ui.w.document.getElementById('result-after-exact').textContent, '1,800 bytes');
    assert.equal(ui.w.document.getElementById('apply').disabled, false);
    assert.equal(ui.w.document.getElementById('cancel').disabled, false);
    assert.equal(ui.calls.filter((call) => call.action === 'finish').length, 1);
    assert.equal(ui.calls.some((call) => call.action === 'apply'), false);
    assert.equal(new URL(frame().src).searchParams.get('map'), `../../api/map-optimizer.php?action=preview&token=${'a'.repeat(32)}`);
    ui.w.document.getElementById('preview-original').click();
    assert.equal(new URL(frame().src).searchParams.get('map'), `../../api/map.php?action=file&world=0&v=${'a'.repeat(64)}`);
    ui.w.document.getElementById('preview-optimized').click();
    assert.equal(new URL(frame().src).searchParams.get('map'), `../../api/map-optimizer.php?action=preview&token=${'a'.repeat(32)}`);
    ui.w.document.getElementById('apply').click(); await settle(); await settle(); await settle();
    assert.equal(ui.calls.filter((call) => call.action === 'apply').length, 1);
    assert.equal(ui.calls.find((call) => call.action === 'apply').options.body.token, 'a'.repeat(32));
    assert.equal(ui.w.document.getElementById('decision').hidden, true);
    assert.match(ui.w.document.getElementById('status').textContent, /Changes applied/);
    assert.equal(new URL(frame().src).searchParams.get('map'), `../../api/map.php?action=file&world=0&v=${'b'.repeat(64)}`);
  } finally { ui.close(); }
});

test('UI can cancel a staged result without applying it and restores the original preview', { skip: !JSDOM ? 'jsdom not installed' : false }, async () => {
  const ui = uiHarness(({ action }) => {
    if (action === 'list') return { ok: true, data: { worlds: [world()] } };
    if (action === 'map') return { ok: true, data: map() };
    if (action === 'start') return { ok: true, data: { job: job() } };
    if (action === 'step') return { ok: true, data: { job: job('running', 1) } };
    if (action === 'finish') return { ok: true, data: { job: job('ready', 1) } };
    if (action === 'cancel') return { ok: true, data: { job: job('cancelled', 1) } };
    return { ok: true, data: {} };
  });
  try {
    await settle(); await settle(); ui.w.document.getElementById('optimize').click(); await settle(); await settle(); await settle();
    assert.equal(ui.w.document.getElementById('apply').disabled, false);
    ui.w.document.getElementById('cancel').click(); await settle(); await settle();
    assert.equal(ui.calls.filter((call) => call.action === 'cancel').length, 1);
    assert.equal(ui.calls.some((call) => call.action === 'apply'), false);
    assert.match(ui.w.document.getElementById('status').textContent, /Optimization cancelled\. The base map was not changed/);
    assert.equal(ui.w.document.getElementById('decision').hidden, true);
    assert.equal(new URL(ui.w.document.querySelector('#map-preview-host iframe').src).searchParams.get('map'), `../../api/map.php?action=file&world=0&v=${'a'.repeat(64)}`);
  } finally { ui.close(); }
});

test('UI notifies and stops immediately when preflight finds no safe image', { skip: !JSDOM ? 'jsdom not installed' : false }, async () => {
  const ui = uiHarness(({ action }) => {
    if (action === 'list') return { ok: true, data: { worlds: [world()] } };
    if (action === 'map') return { ok: true, data: map() };
    if (action === 'start') return { ok: false, status: 400, code: 'nothing_to_optimize', cancelled: true, error: 'No images can be optimized safely. The map was not changed.' };
    return { ok: true, data: {} };
  });
  try {
    await settle(); await settle(); ui.w.document.getElementById('optimize').click(); await settle(); await settle();
    assert.match(ui.w.document.getElementById('status').textContent, /Optimization cancelled before it started/);
    assert.match(ui.w.document.getElementById('status').textContent, /No images can be optimized safely/);
    assert.equal(ui.toasts.length, 1);
    assert.equal(ui.calls.some((call) => ['step', 'finish', 'apply', 'cancel'].includes(call.action)), false);
    assert.equal(ui.w.document.getElementById('optimize').disabled, false);
  } finally { ui.close(); }
});

test('UI resumes a staged job and ignores a late step after explicit cancellation', { skip: !JSDOM ? 'jsdom not installed' : false }, async () => {
  let releaseStep; const pending = new Promise((resolve) => { releaseStep = resolve; });
  const ui = uiHarness(({ action }) => {
    if (action === 'list') return { ok: true, data: { worlds: [world()] } };
    if (action === 'map') return { ok: true, data: map() };
    if (action === 'status') return { ok: true, data: { job: job('ready', 1) } };
    if (action === 'start') return { ok: true, data: { job: job() } };
    if (action === 'step') return pending;
    if (action === 'cancel') return { ok: true, data: { job: job('cancelled', 1) } };
    return { ok: true, data: {} };
  });
  try {
    await settle(); await settle(); ui.w.sessionStorage.setItem('map-optimizer:job:0', 'a'.repeat(32));
    ui.w.document.getElementById('refresh').click(); await settle(); await settle(); await settle();
    assert.equal(ui.w.document.getElementById('apply').disabled, false);
    assert.equal(new URL(ui.w.document.querySelector('#map-preview-host iframe').src).searchParams.get('map'), `../../api/map-optimizer.php?action=preview&token=${'a'.repeat(32)}`);
    ui.w.document.getElementById('cancel').click(); await settle(); await settle();
    assert.equal(ui.w.document.getElementById('decision').hidden, true);
    ui.w.document.getElementById('optimize').click(); await settle(); await settle();
    ui.w.document.getElementById('cancel').click(); await settle(); await settle();
    releaseStep({ ok: true, data: { job: job('running', 1) } }); await settle(); await settle();
    assert.equal(ui.calls.some((call) => call.action === 'finish'), false);
    assert.equal(ui.calls.some((call) => call.action === 'apply'), false);
    assert.match(ui.w.document.getElementById('status').textContent, /Optimization cancelled/);
  } finally { ui.close(); }
});

test('UI reports a failed texture without calling finish or claiming success', { skip: !JSDOM ? 'jsdom not installed' : false }, async () => {
  const failed = { ...job('failed'), error: 'Broken embedded texture', steps: [{ ...job().steps[0], status: 'failed', error: 'Broken embedded texture' }] };
  const ui = uiHarness(({ action }) => {
    if (action === 'list') return { ok: true, data: { worlds: [world()] } };
    if (action === 'map') return { ok: true, data: map() };
    if (action === 'start') return { ok: true, data: { job: job() } };
    if (action === 'step') return { ok: false, status: 400, code: 'image_data', error: 'Broken embedded texture' };
    if (action === 'status') return { ok: true, data: { job: failed } };
    return { ok: true, data: {} };
  });
  try {
    await settle(); await settle(); ui.w.document.getElementById('optimize').click(); await settle(); await settle(); await settle();
    assert.match(ui.w.document.getElementById('status').textContent, /Broken embedded texture/);
    assert.ok(ui.w.document.getElementById('progress').value < 100);
    assert.equal(ui.calls.some((call) => call.action === 'finish'), false);
    assert.equal(ui.w.document.getElementById('optimize').disabled, false);
    assert.equal(ui.w.document.getElementById('optimize-label').textContent, 'Retry optimization');
  } finally { ui.close(); }
});

test('installed theme refresh rebuilds from the optimized base, retains gameplay and clears the pending flag', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  php.writeFile('/studio/api/map-optimizer-test.php', apiTestSource());
  php.writeFile('/studio/api/map-theme-test.php', themeTestSource());
  const fixture = mapFixture({ properLayer: true });
  const themePng = png({ width: 2, height: 2, rgba: rgbaPixels(2, 2) });
  php.writeFile('/fixture/main.map', fixture.bytes);
  const code = `<?php
require_once '/studio/api/map-optimizer-test.php'; require_once '/studio/api/map-theme-test.php';
putenv('EDITOR_STUDIO_TEST=1'); putenv('EDITOR_MAPS_DIR=/fixture'); $_SESSION['editor_studio_user']='admin';
$GLOBALS['optimizer_test_worlds']=[['id'=>0,'name'=>'Main','path'=>'main.map']];
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$path='/fixture/main.map'; $baseline='/studio/data/map-themes/baselines/0.map'; $state='/studio/data/map-theme-state.json'; $original=file_get_contents($path); $base=hash('sha256',$original);
$theme=['id'=>'forest','name'=>'Forest','images'=>[['name'=>'themeonly','file'=>'themeonly.png','data'=>'data:image/png;base64,${themePng.toString('base64')}']],'rules'=>[['type'=>'tiles','layerOrdinal'=>1,'color'=>[12,34,56,255]]]];
map_theme_save(map_theme_world_themes_dir(0),$theme); $initial=map_theme_world_action(0,'forest',$base,false); $check('theme installed',$initial['changed'] && $initial['theme']==='forest' && hash_file('sha256',$baseline)===$base);
$model=map_theme_model_read(file_get_contents($path)); $play=str_repeat(chr(7),8); map_theme_raw_set($model,5,$play); file_put_contents($path,map_theme_model_write($model)); $liveHash=hash_file('sha256',$path); $live=file_get_contents($path);
$map=map_optimizer_api_map(0); $check('only base images',$map['sha256']===$base && $map['liveSha256']===$liveHash && $map['baseTarget']==='baseline' && !$map['baseIsLive'] && !$map['themeRefreshRequired'] && count($map['images'])===5 && !in_array('themeonly',array_column($map['images'],'name'),true));
$start=map_optimizer_api_start(0,$base); $token=$start['token']; foreach($start['steps'] as $i=>$step) map_optimizer_api_step($token,$i); $ready=map_optimizer_api_finish($token); $candidate=map_optimizer_api_preview($token)['bytes']; $check('candidate base only',$ready['result']['after']<$ready['result']['before'] && !in_array('themeonly',array_column(map_optimizer_public_images(map_optimizer_inspect($candidate)),'name'),true) && file_get_contents($path)===$live);
$done=map_optimizer_api_apply($token); $entry=json_decode(file_get_contents($state),true)['worlds']['0']; $check('pending without live write',$done['themeRefreshRequired'] && $entry['themeRefreshRequired']===true && $entry['baselineSha256']===$ready['result']['sha256'] && $entry['mapSha256']===$initial['sha256'] && file_get_contents($path)===$live && hash_file('sha256',$baseline)===$ready['result']['sha256']);
try { map_theme_world_action(0,'other',$liveHash,false,[],[],true); $check('wrong theme refused',false); } catch (RuntimeException $e) { $check('wrong theme refused',str_starts_with($e->getMessage(),'theme_conflict:') && file_get_contents($path)===$live); }
$refreshed=map_theme_world_action(0,'forest',$liveHash,false,[],[],true); $entry=json_decode(file_get_contents($state),true)['worlds']['0']; $model=map_theme_model_read(file_get_contents($path)); $desc=map_theme_describe_map($model); $check('refresh rebuilds theme',$refreshed['changed'] && $refreshed['theme']==='forest' && !$refreshed['themeRefreshRequired'] && $desc['layers'][1]['color']===[12,34,56,255] && in_array('themeonly',array_column($desc['images'],'name'),true)); $check('gameplay preserved',map_theme_raw_plain($model,5)===$play && $refreshed['gameplay_changed']); $check('flag cleared',$entry['mapSha256']===$refreshed['sha256'] && $entry['baselineSha256']===$ready['result']['sha256'] && !isset($entry['themeRefreshRequired']) && hash_file('sha256',$baseline)===$ready['result']['sha256']);
$backups=count(glob('/studio/data/map-backups/*.bak') ?: []); $again=map_theme_world_action(0,'forest',$refreshed['sha256'],false,[],[],true); $check('refresh idempotent',!$again['changed'] && count(glob('/studio/data/map-backups/*.bak') ?: [])===$backups && !map_optimizer_api_map(0)['themeRefreshRequired'] && !map_optimizer_api_job($token)['themeRefreshRequired']);
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 9);
});

test('inactive stored baseline is authoritative and only synchronizes a byte-identical live base', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  php.mkdir('/studio/data/map-themes'); php.mkdir('/studio/data/map-themes/baselines');
  php.writeFile('/studio/api/map-optimizer-test.php', apiTestSource());
  const fixture = mapFixture({ properLayer: true });
  const distinct = mapFixture({ properLayer: true, optimalEmbedded: true, pixel: 0x72 });
  php.writeFile('/fixture/main.map', fixture.bytes); php.writeFile('/studio/data/map-themes/baselines/0.map', fixture.bytes);
  const code = `<?php
require_once '/studio/api/map-optimizer-test.php'; putenv('EDITOR_STUDIO_TEST=1'); putenv('EDITOR_MAPS_DIR=/fixture'); $_SESSION['editor_studio_user']='admin';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$path='/fixture/main.map'; $baseline='/studio/data/map-themes/baselines/0.map'; $state='/studio/data/map-theme-state.json'; $original=file_get_contents($baseline); $base=hash('sha256',$original); file_put_contents($state,json_encode(['worlds'=>['0'=>['exclusions'=>['groups'=>[],'layers'=>[]]]]]));
$map=map_optimizer_api_map(0); $check('same base identified',$map['baseTarget']==='baseline' && $map['baseIsLive'] && !$map['theme']); $start=map_optimizer_api_start(0,$base); foreach($start['steps'] as $i=>$step) map_optimizer_api_step($start['token'],$i); $ready=map_optimizer_api_finish($start['token']); $done=map_optimizer_api_apply($start['token']); $check('identical copies synchronized',$done['status']==='done' && !$done['themeRefreshRequired'] && hash_file('sha256',$path)===$ready['result']['sha256'] && hash_file('sha256',$baseline)===$ready['result']['sha256']); $check('one backup for identical copies',count(glob('/studio/data/map-backups/*.bak') ?: [])===1 && file_get_contents(glob('/studio/data/map-backups/*.bak')[0])===$original);
file_put_contents($baseline,$original); $distinct=base64_decode(${phpString(distinct.bytes)}); file_put_contents($path,$distinct); $liveHash=hash('sha256',$distinct); $map=map_optimizer_api_map(0); $check('distinct live not base',$map['sha256']===$base && $map['liveSha256']===$liveHash && !$map['baseIsLive']); $start=map_optimizer_api_start(0,$base); foreach($start['steps'] as $i=>$step) map_optimizer_api_step($start['token'],$i); $ready=map_optimizer_api_finish($start['token']); $done=map_optimizer_api_apply($start['token']); $check('distinct live untouched',$done['status']==='done' && !$done['themeRefreshRequired'] && file_get_contents($path)===$distinct && hash_file('sha256',$baseline)===$ready['result']['sha256']); $saved=json_decode(file_get_contents($state),true); $check('no theme prompt',$saved['worlds']['0']['exclusions']['groups']===[] && !isset($saved['worlds']['0']['themeRefreshRequired']));
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 6);
});

test('UI previews only the base and explicitly prompts to reload an installed theme after apply', { skip: !JSDOM ? 'jsdom not installed' : false }, async () => {
  let applied = false, refreshed = false;
  const activeMap = () => ({ ...map(), baseTarget: 'baseline', baseIsLive: false, theme: true, themeId: 'forest', themeName: 'Forest', liveSha256: 'c'.repeat(64), themeRefreshRequired: applied && !refreshed, ...(applied ? { sha256: result.sha256, size: result.after } : {}) });
  const activeJob = (status = 'running', completed = 0) => ({ ...job(status, completed), baseTarget: 'baseline', baseIsLive: false, theme: true, themeId: 'forest', themeName: 'Forest', liveSha256: 'c'.repeat(64), themeRefreshRequired: status === 'done' && !refreshed });
  const ui = uiHarness(({ endpoint, action }) => {
    if (action === 'list') return { ok: true, data: { worlds: [world()] } };
    if (action === 'map') return { ok: true, data: activeMap() };
    if (action === 'start') return { ok: true, data: { job: activeJob() } };
    if (action === 'step') return { ok: true, data: { job: activeJob('running', 1) } };
    if (action === 'finish') return { ok: true, data: { job: activeJob('ready', 1) } };
    if (action === 'apply') { applied = true; return { ok: true, data: { job: activeJob('done', 1) } }; }
    if (endpoint === 'api/map-theme.php' && action === 'refresh') { refreshed = true; return { ok: true, data: { sha256: 'd'.repeat(64), theme: 'forest', themeRefreshRequired: false } }; }
    return { ok: true, data: {} };
  });
  try {
    await settle(); await settle();
    const frame = () => ui.w.document.querySelector('#map-preview-host iframe');
    const prompt = ui.w.document.getElementById('theme-refresh-prompt');
    assert.equal(new URL(frame().src).searchParams.get('map'), `../../api/map-optimizer.php?action=base&world=0&v=${'a'.repeat(64)}`);
    assert.equal(prompt.hidden, true);
    ui.w.document.getElementById('optimize').click(); await settle(); await settle(); await settle();
    assert.equal(new URL(frame().src).searchParams.get('map'), `../../api/map-optimizer.php?action=preview&token=${'a'.repeat(32)}`);
    assert.equal(ui.calls.some((call) => call.action === 'refresh'), false);
    ui.w.document.getElementById('apply').click(); await settle(); await settle(); await settle();
    assert.equal(prompt.hidden, false);
    assert.equal(ui.w.document.getElementById('refresh-theme').disabled, false);
    assert.equal(ui.calls.some((call) => call.action === 'refresh'), false);
    assert.match(ui.w.document.getElementById('status').textContent, /reload and update the installed theme/);
    assert.equal(new URL(frame().src).searchParams.get('map'), `../../api/map-optimizer.php?action=base&world=0&v=${'b'.repeat(64)}`);
    ui.w.document.getElementById('refresh-theme').click(); await settle(); await settle(); await settle();
    const refresh = ui.calls.find((call) => call.action === 'refresh');
    assert.equal(refresh.endpoint, 'api/map-theme.php');
    assert.deepEqual(JSON.parse(JSON.stringify(refresh.options.body)), { action: 'refresh', world: 0, theme: 'forest', base_sha256: 'c'.repeat(64) });
    assert.equal(prompt.hidden, true);
    assert.match(ui.w.document.getElementById('status').textContent, /Theme reloaded and updated/);
  } finally { ui.close(); }
});

test('UI restores the persistent installed-theme prompt after a page reload', { skip: !JSDOM ? 'jsdom not installed' : false }, async () => {
  const ui = uiHarness(({ action }) => {
    if (action === 'list') return { ok: true, data: { worlds: [world()] } };
    if (action === 'map') return { ok: true, data: { ...map(), baseTarget: 'baseline', baseIsLive: false, theme: true, themeId: 'forest', themeName: 'Forest', liveSha256: 'c'.repeat(64), themeRefreshRequired: true } };
    return { ok: true, data: {} };
  });
  try {
    await settle(); await settle();
    assert.equal(ui.w.document.getElementById('theme-refresh-prompt').hidden, false);
    assert.equal(ui.w.document.getElementById('refresh-theme').disabled, false);
    assert.equal(ui.calls.some((call) => call.action === 'refresh'), false);
    assert.match(ui.w.document.getElementById('status').textContent, /Reload and update the installed theme/);
  } finally { ui.close(); }
});

test('baseline and synchronized live copies roll back when theme-state persistence fails', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  php.mkdir('/studio/data/map-themes'); php.mkdir('/studio/data/map-themes/baselines');
  const failingApi = apiTestSource().replace("            }, 'состояние тем');", "                throw new EditorUserError('simulated state failure');\n            }, 'состояние тем');");
  assert.notEqual(failingApi, apiTestSource());
  php.writeFile('/studio/api/map-optimizer-test.php', failingApi);
  const fixture = mapFixture({ properLayer: true });
  const distinct = mapFixture({ properLayer: true, optimalEmbedded: true, pixel: 0x72 });
  php.writeFile('/fixture/main.map', fixture.bytes); php.writeFile('/studio/data/map-themes/baselines/0.map', fixture.bytes);
  const code = `<?php
require_once '/studio/api/map-optimizer-test.php'; putenv('EDITOR_STUDIO_TEST=1'); putenv('EDITOR_MAPS_DIR=/fixture'); $_SESSION['editor_studio_user']='admin';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$path='/fixture/main.map'; $baseline='/studio/data/map-themes/baselines/0.map'; $state='/studio/data/map-theme-state.json'; $original=file_get_contents($baseline); $base=hash('sha256',$original); $start=map_optimizer_api_start(0,$base); foreach($start['steps'] as $i=>$step) map_optimizer_api_step($start['token'],$i); map_optimizer_api_finish($start['token']);
try { map_optimizer_api_apply($start['token']); $check('state failure refused',false); } catch (EditorUserError $e) { $check('state failure refused',str_contains($e->getMessage(),'simulated')); } $check('identical copies rolled back',file_get_contents($path)===$original && file_get_contents($baseline)===$original && !is_file($state)); $check('candidate remains cancellable',map_optimizer_api_cancel($start['token'])['status']==='cancelled');
$distinct=base64_decode(${phpString(distinct.bytes)}); file_put_contents($path,$distinct); $liveHash=hash('sha256',$distinct); $entry=['theme'=>'forest','baselineSha256'=>$base,'mapSha256'=>$liveHash]; $saved=['worlds'=>['0'=>$entry]]; file_put_contents($state,json_encode($saved)); $start=map_optimizer_api_start(0,$base); foreach($start['steps'] as $i=>$step) map_optimizer_api_step($start['token'],$i); map_optimizer_api_finish($start['token']);
try { map_optimizer_api_apply($start['token']); $check('active state failure refused',false); } catch (EditorUserError $e) { $check('active state failure refused',str_contains($e->getMessage(),'simulated')); } $check('active baseline rolled back',file_get_contents($baseline)===$original && file_get_contents($path)===$distinct && json_decode(file_get_contents($state),true)===$saved); $check('active candidate remains',map_optimizer_api_job($start['token'])['status']==='ready');
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 6);
});

test('an optimizable themed live map cannot bypass a no-op base', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  php.mkdir('/studio/data/map-themes'); php.mkdir('/studio/data/map-themes/baselines');
  php.writeFile('/studio/api/map-optimizer-test.php', apiTestSource());
  const baseline = mapFixture({ properLayer: true });
  const live = mapFixture({ properLayer: true, pixel: 0x72 });
  php.writeFile('/fixture/main.map', live.bytes); php.writeFile('/studio/data/map-themes/baselines/0.map', baseline.bytes);
  const code = `<?php
require_once '/studio/api/map-optimizer-test.php'; putenv('EDITOR_STUDIO_TEST=1'); putenv('EDITOR_MAPS_DIR=/fixture'); $_SESSION['editor_studio_user']='admin';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$path='/fixture/main.map'; $baseline='/studio/data/map-themes/baselines/0.map'; $bytes=file_get_contents($baseline); $inspection=map_optimizer_inspect($bytes); $plan=map_optimizer_plan($inspection); $stages=[]; foreach($plan as $i=>$step) { $stage=map_optimizer_embedded_step($bytes,$inspection,$step); $stage['done']=true; $stages[$i]=$stage; } file_put_contents($baseline,map_optimizer_patch($bytes,$inspection,$plan,$stages)); $base=hash_file('sha256',$baseline); $live=hash_file('sha256',$path); $state='/studio/data/map-theme-state.json'; file_put_contents($state,json_encode(['worlds'=>['0'=>['theme'=>'forest','baselineSha256'=>$base,'mapSha256'=>$live]]]));
$map=map_optimizer_api_map(0); $check('base reported',$map['sha256']===$base && $map['liveSha256']===$live && $map['embedded']===2); try { map_optimizer_api_start(0,$base); $check('no-op base refused',false); } catch (MapOptimizerException $e) { $check('no-op base refused',$e->codeName==='nothing_to_optimize' && hash_file('sha256',$path)===$live && hash_file('sha256',$baseline)===$base && count(glob(map_optimizer_jobs_root().'/*',GLOB_ONLYDIR) ?: [])===0); }
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 2);
});

test('a competing theme-state change rolls back a refresh before it changes the live map', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  php.writeFile('/studio/api/map-optimizer-test.php', apiTestSource());
  const original = themeTestSource();
  const competing = original.replace('            map_shared_state_update(map_theme_state_path(), static function', "            if ($refreshOnly) { $competing = $stateBefore; $competing['worlds'][(string)$worldId]['exclusions']['groups'] = [99]; file_put_contents(map_theme_state_path(), json_encode($competing)); }\n            map_shared_state_update(map_theme_state_path(), static function");
  assert.notEqual(competing, original);
  assert.match(read('api/map-theme.php'), /throw new MapThemeHttpException\(\$code, \$message, \$status\)/);
  php.writeFile('/studio/api/map-theme-test.php', competing);
  php.writeFile('/fixture/main.map', mapFixture({ properLayer: true }).bytes);
  const code = `<?php
require_once '/studio/api/map-optimizer-test.php'; require_once '/studio/api/map-theme-test.php'; putenv('EDITOR_STUDIO_TEST=1'); putenv('EDITOR_MAPS_DIR=/fixture'); $_SESSION['editor_studio_user']='admin'; $GLOBALS['optimizer_test_worlds']=[['id'=>0,'name'=>'Main','path'=>'main.map']];
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$path='/fixture/main.map'; $baseline='/studio/data/map-themes/baselines/0.map'; $state='/studio/data/map-theme-state.json'; $base=hash_file('sha256',$path); map_theme_save(map_theme_world_themes_dir(0),['id'=>'forest','name'=>'Forest','rules'=>[['type'=>'tiles','layerOrdinal'=>1,'color'=>[12,34,56,255]]]]); map_theme_world_action(0,'forest',$base,false); $live=file_get_contents($path); $liveHash=hash('sha256',$live); $start=map_optimizer_api_start(0,$base); foreach($start['steps'] as $i=>$step) map_optimizer_api_step($start['token'],$i); $ready=map_optimizer_api_finish($start['token']); map_optimizer_api_apply($start['token']);
try { map_theme_world_action(0,'forest',$liveHash,false,[],[],true); $check('conflict refused',false); } catch (RuntimeException $e) { $check('conflict refused',str_starts_with($e->getMessage(),'theme_conflict:')); }
$entry=json_decode(file_get_contents($state),true)['worlds']['0']; $check('live rollback',file_get_contents($path)===$live && hash_file('sha256',$baseline)===$ready['result']['sha256']); $check('competing settings retained',$entry['exclusions']['groups']===[99] && $entry['themeRefreshRequired']===true && $entry['mapSha256']===hash('sha256',$live));
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 3);
});

function artTexture(width = 64, height = 64, channels = 4, alphaPattern = false) {
  const palette = [[36, 65, 91], [66, 108, 134], [102, 147, 159], [164, 182, 153], [211, 164, 99], [137, 85, 71], [79, 113, 74], [190, 128, 160]];
  const raw = Buffer.alloc(width * height * channels);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const at = (y * width + x) * channels;
    const base = palette[((x >> 3) + (y >> 3) * 3) % palette.length];
    const noise = (salt) => ((Math.imul(x + 17, 1103515245) ^ Math.imul(y + salt, 12345) ^ Math.imul(x * y + salt, 2654435761)) >>> 0) % 7 - 3;
    raw[at] = base[0] + noise(1); raw[at + 1] = base[1] + noise(7); raw[at + 2] = base[2] + noise(13);
    if (channels === 4) raw[at + 3] = alphaPattern ? [0, 1, 64, 128, 254, 255][(x + y) % 6] : 255;
    if (channels === 4 && alphaPattern && raw[at + 3] === 0) { raw[at] = (x * 11) & 255; raw[at + 1] = (y * 17) & 255; raw[at + 2] = (x + y * 13) & 255; }
  }
  return raw;
}

test('color modes preserve alpha, bound distortion and keep lossless pixels exact', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  const texture = artTexture(64, 64, 4, true);
  const rgb = artTexture(32, 32, 3);
  const code = `<?php
require_once '/studio/api/db-core.php'; require_once '/studio/api/map-optimizer-lib.php';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$raw=base64_decode(${phpString(texture)}); $rgb=base64_decode(${phpString(rgb)}); $step=['variants'=>[['width'=>64,'height'=>64,'format'=>1]]]; $original=gzcompress($raw,9);
$lossless=map_optimizer_embedded_compress($original,strlen($raw),$step); $check('lossless exact',gzuncompress($lossless['compressed'])===$raw && $lossless['original_raw_sha256']===$lossless['raw_sha256'] && !$lossless['visualChanged'] && $lossless['method']==='zlib');
foreach (['high'=>8,'balanced'=>14,'maximum'=>24] as $mode=>$limit) { $stage=map_optimizer_embedded_compress($original,strlen($raw),$step,$mode); $output=gzuncompress($stage['compressed']); $alpha=true; for($i=3;$i<strlen($raw);$i+=4) if($raw[$i]!==$output[$i]) $alpha=false; $check($mode.' alpha',$alpha && $stage['alphaPreserved'] && $stage['maxError']<=$limit); $check($mode.' bounded',map_optimizer_color_validate($raw,$output,4,$mode)['maxError']<=$limit && $stage['changed'] && $stage['visualChanged']); $check($mode.' colors',$stage['colorsAfter']<=$stage['paletteTarget'] && $stage['colorsBefore']>$stage['colorsAfter']); $again=map_optimizer_embedded_compress($stage['compressed'],strlen($raw),$step,$mode); $check($mode.' stable',!$again['changed'] && gzuncompress($again['compressed'])===$output); }
$rgbStep=['variants'=>[['width'=>32,'height'=>32,'format'=>0]]]; $rgbStage=map_optimizer_embedded_compress(gzcompress($rgb,9),strlen($rgb),$rgbStep,'high'); $check('RGB format exact structure',strlen(gzuncompress($rgbStage['compressed']))===strlen($rgb) && map_optimizer_color_validate($rgb,gzuncompress($rgbStage['compressed']),3,'high')['alphaPreserved']);
$legacy=['variants'=>[['width'=>32,'height'=>32,'format'=>1]]]; $legacyStage=map_optimizer_embedded_compress(gzcompress($rgb,9),strlen($rgb),$legacy,'high'); $check('legacy RGB supported',strlen(gzuncompress($legacyStage['compressed']))===strlen($rgb));
$bad=$raw; $bad[3]=chr(42); try { map_optimizer_color_validate($raw,$bad,4,'high'); $check('alpha tamper refused',false); } catch (MapOptimizerException $e) { $check('alpha tamper refused',$e->codeName==='image_data'); }
$bad=$raw; $bad[4]=chr((ord($raw[4])+80)%256); try { map_optimizer_color_validate($raw,$bad,4,'high'); $check('excessive error refused',false); } catch (MapOptimizerException $e) { $check('excessive error refused',$e->codeName==='image_data'); }
try { map_optimizer_mode('invalid'); $check('invalid mode refused',false); } catch (MapOptimizerException $e) { $check('invalid mode refused',$e->codeName==='bad_options'); }
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 18);
});

test('adaptive palette beats lossless zlib by several times on textured pixel art', { skip: !PHP ? '@php-wasm/node not installed' : false }, async (t) => {
  const php = await phpRuntime();
  const texture = artTexture(128, 128, 4);
  const fixture = mapFixture({ texture, textureWidth: 128, textureHeight: 128, textureLevel: 9, properLayer: true });
  const code = `<?php
require_once '/studio/api/db-core.php'; require_once '/studio/api/map-optimizer-lib.php';
$map=base64_decode(${phpString(fixture.bytes)}); $inspection=map_optimizer_inspect($map); $raw=map_optimizer_raw_compressed($map,$inspection['header'],$inspection['raw'],4); $out=[]; foreach(['lossless','high','balanced','maximum'] as $mode) { $modePlan=map_optimizer_plan($inspection,$mode); $step=$modePlan[0]; $stage=map_optimizer_embedded_compress($raw,$inspection['raw'][4]['size'],$step,$mode); $stages=[]; foreach($modePlan as $i=>$entry) { $stages[$i]=map_optimizer_embedded_step($map,$inspection,$entry,$mode); $stages[$i]['done']=true; } $patched=map_optimizer_patch($map,$inspection,$modePlan,$stages); $out[$mode]=['before'=>$stage['before'],'after'=>$stage['after'],'mapBefore'=>strlen($map),'mapAfter'=>strlen($patched),'colorsBefore'=>$stage['colorsBefore'],'colorsAfter'=>$stage['colorsAfter'],'method'=>$stage['method'],'visualChanged'=>$stage['visualChanged'],'maxError'=>$stage['maxError'],'rmse'=>$stage['rmse']]; }
echo 'OPT_RESULT:'.json_encode($out);`;
  const report = phpOutput(await php.run({ code }));
  const ratio = report.lossless.after / report.high.after;
  t.diagnostic(`128×128 pixel art: lossless texture ${report.lossless.after} B; high ${report.high.after} B (${ratio.toFixed(1)}×); map ${report.high.mapBefore} → ${report.high.mapAfter} B (${(report.high.mapBefore / report.high.mapAfter).toFixed(1)}×); balanced ${report.balanced.after} B; maximum ${report.maximum.after} B; colors ${report.high.colorsBefore} → ${report.high.colorsAfter}`);
  assert.ok(ratio >= 3, `high mode should be at least 3× smaller than lossless, got ${ratio}`);
  assert.ok(report.high.mapBefore / report.high.mapAfter >= 10, 'whole map should shrink by at least 10× on this fixture');
  assert.equal(report.high.method, 'palette');
  assert.ok(report.high.colorsAfter <= 256);
  assert.ok(report.high.maxError <= 8);
  assert.ok(report.maximum.after <= report.high.after);
});

test('lossy jobs validate staged pixels and preserve mode through preview and apply', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  php.writeFile('/studio/api/map-optimizer-test.php', apiTestSource());
  const texture = artTexture(64, 64, 4, true);
  const fixture = mapFixture({ texture, textureWidth: 64, textureHeight: 64, textureLevel: 9, properLayer: true });
  php.writeFile('/fixture/main.map', fixture.bytes);
  const code = `<?php
require_once '/studio/api/map-optimizer-test.php'; putenv('EDITOR_STUDIO_TEST=1'); putenv('EDITOR_MAPS_DIR=/fixture'); $_SESSION['editor_studio_user']='admin';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$path='/fixture/main.map'; $original=file_get_contents($path); $base=hash('sha256',$original); $job=map_optimizer_api_start(0,$base,true,'high'); $token=$job['token']; $check('mode stored',$job['mode']==='high'); try { map_optimizer_api_start(0,$base,true,'maximum'); $check('mode conflict refused',false); } catch (MapOptimizerException $e) { $check('mode conflict refused',$e->codeName==='job_mode_conflict'); } try { map_optimizer_api_start(0,$base,true,'lossless'); $check('lossless conflict refused',false); } catch (MapOptimizerException $e) { $check('lossless conflict refused',$e->codeName==='job_mode_conflict'); }
foreach($job['steps'] as $i=>$step) $job=map_optimizer_api_step($token,$i); $check('step quality',$job['steps'][0]['visualChanged'] && $job['steps'][0]['colorsAfter']<=$job['steps'][0]['colorsBefore']); $ready=map_optimizer_api_finish($token); $candidate=map_optimizer_api_preview($token)['bytes']; $check('private candidate',$ready['mode']==='high' && $ready['result']['visualChanged'] && $ready['result']['maxError']<=8 && file_get_contents($path)===$original && strlen($candidate)<strlen($original));
$before=map_optimizer_inspect($original); $after=map_optimizer_inspect($candidate); $check('structure preserved',substr($original,$before['header']['item_start'],$before['header']['item_size'])===substr($candidate,$after['header']['item_start'],$after['header']['item_size']) && map_optimizer_raw_compressed($original,$before['header'],$before['raw'],5)===map_optimizer_raw_compressed($candidate,$after['header'],$after['raw'],5));
$done=map_optimizer_api_apply($token); $check('explicit apply',$done['status']==='done' && $done['mode']==='high' && file_get_contents($path)===$candidate && map_optimizer_api_apply($token)['status']==='done');
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 7);
});

test('UI exposes modes, reports color quality and confirms visible color reduction before apply', { skip: !JSDOM ? 'jsdom not installed' : false }, async () => {
  let confirm = false, confirmations = 0;
  const highJob = (status = 'running', completed = 0) => {
    const base = job(status, completed);
    return { ...base, mode: 'high', steps: [{ ...base.steps[0], method: 'palette', colorsBefore: 1000, colorsAfter: 8, visualChanged: !!completed, maxError: 6, rmse: 2.1 }], ...(base.result ? { result: { ...base.result, mode: 'high', visualChanged: true, quantized: 1, maxError: 6, rmse: 2.1 } } : {}) };
  };
  const ui = uiHarness(({ action }) => {
    if (action === 'list') return { ok: true, data: { worlds: [world()] } };
    if (action === 'map') return { ok: true, data: map() };
    if (action === 'start') return { ok: true, data: { job: highJob() } };
    if (action === 'step') return { ok: true, data: { job: highJob('running', 1) } };
    if (action === 'finish') return { ok: true, data: { job: highJob('ready', 1) } };
    if (action === 'apply') return { ok: true, data: { job: highJob('done', 1) } };
    return { ok: true, data: {} };
  });
  ui.w.EditorCore.Page.confirm = async () => { confirmations++; return confirm; };
  try {
    await settle(); await settle();
    const select = ui.w.document.getElementById('compression-mode');
    assert.deepEqual([...select.options].map((option) => option.value), ['lossless', 'high', 'balanced', 'maximum', 'custom']);
    assert.equal(select.value, 'lossless');
    assert.equal(ui.w.document.getElementById('mode-warning').hidden, true);
    select.value = 'high'; select.dispatchEvent(new ui.w.Event('change'));
    assert.equal(ui.w.document.getElementById('mode-warning').hidden, false);
    assert.equal(ui.w.sessionStorage.getItem('map-optimizer:mode:0'), 'high');
    ui.w.document.getElementById('optimize').click(); await settle(); await settle(); await settle();
    assert.equal(ui.calls.find((call) => call.action === 'start').options.body.mode, 'high');
    assert.equal(select.disabled, true);
    assert.match(ui.w.document.getElementById('result-quality').textContent, /Maximum RGB difference: 6\/255/);
    assert.match(ui.w.document.getElementById('images').textContent, /Palette reduced/);
    ui.w.document.getElementById('apply').click(); await settle();
    assert.equal(confirmations, 1);
    assert.equal(ui.calls.some((call) => call.action === 'apply'), false);
    confirm = true; ui.w.document.getElementById('apply').click(); await settle(); await settle(); await settle();
    assert.equal(confirmations, 2);
    assert.equal(ui.calls.filter((call) => call.action === 'apply').length, 1);
  } finally { ui.close(); }
});

test('UI includes the compression degree in a custom-mode world start', { skip: !JSDOM ? 'jsdom not installed' : false }, async () => {
  const ui = uiHarness(({ action }) => {
    if (action === 'list') return { ok: true, data: { worlds: [world()] } };
    if (action === 'map') return { ok: true, data: map() };
    if (action === 'start') return { ok: true, data: { job: { ...job(), mode: 'custom', strength: 70 } } };
    if (action === 'step') return { ok: true, data: { job: job('running', 1) } };
    if (action === 'finish') return { ok: true, data: { job: job('ready', 1) } };
    return { ok: true, data: {} };
  });
  try {
    await settle(); await settle();
    const doc = ui.w.document;
    assert.equal(doc.getElementById('strength-row').hidden, true);
    const select = doc.getElementById('compression-mode');
    select.value = 'custom'; select.dispatchEvent(new ui.w.Event('change'));
    assert.equal(doc.getElementById('strength-row').hidden, false);
    const strength = doc.getElementById('compression-strength');
    strength.value = '70'; strength.dispatchEvent(new ui.w.Event('input')); strength.dispatchEvent(new ui.w.Event('change'));
    assert.equal(doc.getElementById('strength-value').textContent, '70 %');
    assert.equal(ui.w.sessionStorage.getItem('map-optimizer:strength'), '70');
    doc.getElementById('optimize').click(); await settle(); await settle();
    const body = ui.calls.find((call) => call.action === 'start').options.body;
    assert.deepEqual(JSON.parse(JSON.stringify(body)), { world: 0, base_sha256: 'a'.repeat(64), mode: 'custom', cleanup: false, strength: 70 });
  } finally { ui.close(); }
});

test('UI uploads a chosen .map, streams it and offers download instead of apply', { skip: !JSDOM ? 'jsdom not installed' : false }, async () => {
  const base = { token: 'b'.repeat(32), world: null, upload: true, fileName: 'mymap.map', sourceBytes: 12, baseSha256: 'c'.repeat(64), embedded: true, baseTarget: 'upload', baseIsLive: false, liveSha256: null, theme: false, themeId: '', themeName: '', themeRefreshRequired: false, preview: false, completed: 0, total: 1, steps: [{ index: 0, kind: 'embedded', name: 'tex', ordinals: [0], status: 'pending', compressedBefore: 128, compressedBytes: 128, changed: null }] };
  const uploadJob = (status = 'running', completed = 0) => ({ ...base, status, completed, steps: [{ ...base.steps[0], status: completed ? 'done' : 'pending', compressedBytes: completed ? 80 : 128, changed: completed ? true : null }], ...(status === 'ready' ? { result: { ...result, sha256: 'd'.repeat(64) } } : {}) });
  const ui = uiHarness(({ action, options }) => {
    if (action === 'list') return { ok: true, data: { worlds: [world()] } };
    if (action === 'map') return { ok: true, data: map() };
    if (action === 'upload') return { ok: true, data: { job: { ...uploadJob(), mode: options.body.mode, strength: options.body.strength ?? null, cleanup: !!options.body.cleanup }, map: { worldId: null, sha256: 'c'.repeat(64), size: 12, images: [{ ordinal: 0, name: 'tex', external: false, compressedBytes: 128 }], external: 0, embedded: 1, writable: false, source: 'upload', baseTarget: 'upload', baseIsLive: false, liveSha256: null, fileName: 'mymap.map', theme: false, themeId: '', themeName: '', themeRefreshRequired: false, themeError: null, themeMessage: null } } };
    if (action === 'step') return { ok: true, data: { job: uploadJob('running', 1) } };
    if (action === 'finish') return { ok: true, data: { job: uploadJob('ready', 1) } };
    if (action === 'cancel') return { ok: true, data: { job: uploadJob('cancelled', 1) } };
    return { ok: true, data: {} };
  });
  try {
    await settle(); await settle();
    const doc = ui.w.document;
    assert.equal(doc.getElementById('strength-row').hidden, true);
    const select = doc.getElementById('compression-mode');
    select.value = 'custom'; select.dispatchEvent(new ui.w.Event('change'));
    const strength = doc.getElementById('compression-strength');
    strength.value = '65'; strength.dispatchEvent(new ui.w.Event('input')); strength.dispatchEvent(new ui.w.Event('change'));
    assert.equal(doc.getElementById('strength-value').textContent, '65 %');
    const fileInput = doc.getElementById('upload-file');
    const file = new ui.w.File(['placeholder'], 'mymap.map', { type: 'application/octet-stream' });
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [file] });
    fileInput.dispatchEvent(new ui.w.Event('change'));
    await settle(); await settle();
    assert.match(doc.getElementById('upload-current').textContent, /^mymap\.map · /);
    assert.equal(doc.getElementById('optimize').disabled, false);
    doc.getElementById('optimize').click();
    for (let i = 0; i < 8; i++) await settle();
    await new Promise((resolve) => setTimeout(resolve, 10));
    for (let i = 0; i < 8; i++) await settle();
    const call = ui.calls.find((entry) => entry.action === 'upload');
    assert.ok(call, 'upload POST issued');
    assert.equal(call.options.body.name, 'mymap.map');
    assert.equal(call.options.body.mode, 'custom');
    assert.equal(call.options.body.strength, 65);
    assert.equal(typeof call.options.body.data, 'string');
    assert.ok(call.options.body.data.length > 0);
    assert.equal(doc.getElementById('apply').hidden, true);
    const download = doc.getElementById('download');
    assert.equal(download.hidden, false);
    assert.match(download.getAttribute('href'), new RegExp(`action=download&token=${'b'.repeat(32)}`));
    assert.match(doc.getElementById('decision-help').textContent, /download it/);
    const frame = () => doc.querySelector('#map-preview-host iframe');
    assert.match(new URL(frame().src).searchParams.get('map') || '', /action=source&token=/);
    assert.equal(doc.getElementById('cancel').disabled, false);
    doc.getElementById('cancel').click(); await settle(); await settle();
    assert.equal(ui.calls.filter((entry) => entry.action === 'cancel').length, 1);
    assert.equal(doc.getElementById('decision').hidden, true);
    assert.equal(doc.getElementById('download').hidden, true);
    assert.match(ui.w.sessionStorage.getItem('map-optimizer:upload') || '', /^$/);
  } finally { ui.close(); }
});

function noisyTexture(width = 64, height = 64) {
  const raw = Buffer.alloc(width * height * 4); let seed = 0x12345678;
  for (let i = 0; i < raw.length; i += 4) {
    for (let c = 0; c < 3; c++) { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; raw[i + c] = seed & 255; }
    raw[i + 3] = 255;
  }
  return raw;
}

test('noisy textures fall back to bounded bit-depth reduction when a small palette is unsafe', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  const texture = noisyTexture();
  const code = `<?php
require_once '/studio/api/db-core.php'; require_once '/studio/api/map-optimizer-lib.php';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$raw=base64_decode(${phpString(texture)}); $step=['variants'=>[['width'=>64,'height'=>64,'format'=>1]]]; $original=gzcompress($raw,9); $lossless=map_optimizer_embedded_compress($original,strlen($raw),$step); $high=map_optimizer_embedded_compress($original,strlen($raw),$step,'high'); $maximum=map_optimizer_embedded_compress($original,strlen($raw),$step,'maximum');
$check('high fallback',$high['method']==='quantized' && in_array($high['bits'],[6,5],true) && $high['changed'] && $high['after']<$lossless['after'] && $high['maxError']<=4 && $high['colorsAfter']<$high['colorsBefore']); $check('maximum stronger',$maximum['method']==='quantized' && $maximum['after']<=$high['after'] && $maximum['maxError']<=16); $check('alpha exact',gzuncompress($high['compressed'])[3]===chr(255) && gzuncompress($maximum['compressed'])[3]===chr(255)); $highAgain=map_optimizer_embedded_compress($high['compressed'],strlen($raw),$step,'high'); $maxAgain=map_optimizer_embedded_compress($maximum['compressed'],strlen($raw),$step,'maximum'); $check('fixed stable',!$highAgain['changed'] && !$maxAgain['changed'] && gzuncompress($highAgain['compressed'])===gzuncompress($high['compressed']) && gzuncompress($maxAgain['compressed'])===gzuncompress($maximum['compressed']));
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 4);
});

test('custom compression degree derives bounded gates, pixelates blocks and stays stable', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  const texture = artTexture(64, 64, 4);
  const code = `<?php
require_once '/studio/api/db-core.php'; require_once '/studio/api/map-optimizer-lib.php';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$c0=map_optimizer_color_strength_config(0); $c40=map_optimizer_color_strength_config(40); $c100=map_optimizer_color_strength_config(100);
$check('degree zero skips color reduction',$c0['palette']===null && $c0['bits']===[] && $c0['pixel']===1 && $c0['paletteSweep']===[]);
$check('palette shrinks as the degree grows',$c40['palette']<256 && $c40['palette']>16 && $c100['palette']===16 && max($c40['paletteSweep'])<=$c40['palette'] && max($c100['paletteSweep'])<=$c100['palette']);
$check('gates and pixel blocks grow',$c40['maxError']>$c0['maxError'] && $c100['maxError']>$c40['maxError'] && $c100['rmse']>$c40['rmse'] && $c100['boxRange']>$c40['boxRange'] && $c40['pixel']===2 && $c100['pixel']===8);
$check('bit depths deepen',$c40['bits']===[6,5,4,3] && end($c100['bits'])===3);
$check('degree is bounded',map_optimizer_color_strength(0)===0 && map_optimizer_color_strength(100)===100);
$bad=0; foreach ([-1,101,'x',40.5,null] as $v) { try { map_optimizer_color_strength($v); } catch (MapOptimizerException $e) { if ($e->codeName==='bad_options') $bad++; } }
$check('bad degrees refused',$bad===5);
$mk=static fn(int $r,int $g,int $b,int $a): string => chr($r).chr($g).chr($b).chr($a);
$raw=''; for($y=0;$y<4;$y++) for($x=0;$x<4;$x++) $raw.=($x===0&&$y===0)?$mk(7,7,7,0):($x<2?$mk(200,50,50,255):$mk(50,200,50,255));
$px=map_optimizer_color_pixelate($raw,4,2,4,4);
$alphaOk=true; for($i=3;$i<strlen($raw);$i+=4) $alphaOk=$alphaOk && $px[$i]===$raw[$i];
$check('pixelate keeps alpha byte-exact',$alphaOk && $px!==$raw);
$check('pixelate zeroes hidden rgb',$px[0]==="\0" && $px[1]==="\0" && $px[2]==="\0" && $px[3]==="\0");
$check('pixelate averages visible blocks',substr($px,4,4)===$mk(200,50,50,255) && substr($px,8,4)===$mk(50,200,50,255) && substr($px,16,4)===$mk(200,50,50,255) && substr($px,32,4)===$mk(200,50,50,255));
$check('pixelate is idempotent',map_optimizer_color_pixelate($px,4,2,4,4)===$px);
$check('dims guard returns input',map_optimizer_color_pixelate($raw,4,2,8,4)===$raw);
$raw64=base64_decode(${phpString(texture)});
$step=['strength'=>60,'variants'=>[['width'=>64,'height'=>64,'format'=>1]]];
$original=gzcompress($raw64,9);
$custom=map_optimizer_embedded_compress($original,strlen($raw64),$step,'custom',60);
$check('custom compress runs',$custom['mode']==='custom' && $custom['strength']===60 && in_array($custom['method'],['zlib','transparent','palette','quantized','pixelated'],true) && $custom['after']>0);
$check('custom respects its gates',$custom['maxError']<=8+round(60*0.24) && $custom['rmse']<=2.5+60*0.075+0.001);
$again=map_optimizer_embedded_compress($custom['compressed'],strlen($raw64),$step,'custom',60);
$check('custom repeat is a no-op',!$again['changed'] && gzuncompress($again['compressed'])===gzuncompress($custom['compressed']));
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 14);
});

test('uploaded maps run a private job that downloads the candidate and refuses apply', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  php.writeFile('/studio/api/map-optimizer-test.php', apiTestSource());
  const fixture = mapFixture({ properLayer: true });
  const code = `<?php
require_once '/studio/api/map-optimizer-test.php'; putenv('EDITOR_STUDIO_TEST=1'); putenv('EDITOR_MAPS_DIR=/fixture'); $_SESSION['editor_studio_user']='admin';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$map=base64_decode(${phpString(fixture.bytes)}); $b64=base64_encode($map);
$up=map_optimizer_api_upload('my map.map',$b64,'lossless'); $job=$up['job'];
$check('running without a world',$job['status']==='running' && $job['world']===null && $job['upload']===true && $job['fileName']==='my map.map' && $job['sourceBytes']===strlen($map) && $job['baseTarget']==='upload');
$check('upload summary',$up['map']['source']==='upload' && $up['map']['writable']===false && is_array($up['map']['images']) && count($up['map']['images'])>0 && $up['map']['theme']===false && $up['map']['fileName']==='my map.map');
$check('original stays readable',map_optimizer_api_source($job['token'])['bytes']===$map);
foreach ($job['steps'] as $i=>$step) map_optimizer_api_step($job['token'],$i);
$ready=map_optimizer_api_finish($job['token']);
$check('finished',$ready['status']==='ready' && !empty($ready['result']['changed']) && $ready['world']===null && !is_file('/fixture/main.map'));
$dl=map_optimizer_api_download($job['token']);
$check('download carries the candidate',hash('sha256',$dl['bytes'])===$ready['result']['sha256'] && $dl['name']==='my map.map' && $dl['ascii']==='my_map.map' && strlen($dl['bytes'])>0);
try { map_optimizer_api_apply($job['token']); $check('apply refused',false); } catch (MapOptimizerException $e) { $check('apply refused',$e->codeName==='job_upload'); }
map_optimizer_api_cancel($job['token']);
try { map_optimizer_api_download($job['token']); $check('download gone after cancel',false); } catch (MapOptimizerException $e) { $check('download gone after cancel',$e->codeName==='job_preview'); }
try { map_optimizer_api_source($job['token']); $check('source gone after cancel',false); } catch (MapOptimizerException $e) { $check('source gone after cancel',$e->codeName==='job_preview'); }
$conflicts=0; foreach ([['high',40],['lossless',0],['custom',null],['custom',150],['custom','x']] as $pair) { try { map_optimizer_api_mode_strength($pair[0],$pair[1]); } catch (MapOptimizerException $e) { if ($e->codeName==='bad_options') $conflicts++; } }
$check('strength conflicts refused',$conflicts===5 && map_optimizer_api_mode_strength('custom',60)===60 && map_optimizer_api_mode_strength('lossless',null)===null);
$up2=map_optimizer_api_upload('custom.map',$b64,'custom',70);
$check('custom upload carries degree',$up2['job']['strength']===70 && $up2['job']['mode']==='custom');
foreach ($up2['job']['steps'] as $i=>$step) map_optimizer_api_step($up2['job']['token'],$i);
$check('custom upload finishes',map_optimizer_api_finish($up2['job']['token'])['status']==='ready');
try { map_optimizer_api_upload('bad.map',$b64,'custom'); $check('missing degree refused',false); } catch (MapOptimizerException $e) { $check('missing degree refused',$e->codeName==='bad_options'); }
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 12);
});

test('color modes never optimize a raw block referenced by an external image', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  const texture = artTexture(64, 64, 4);
  const fixture = mapFixture({ texture, textureWidth: 64, textureHeight: 64, textureLevel: 9, optimalEmbedded: true, protectedRaw: true });
  const code = `<?php
require_once '/studio/api/db-core.php'; require_once '/studio/api/map-optimizer-lib.php'; $map=base64_decode(${phpString(fixture.bytes)}); $inspection=map_optimizer_inspect($map); $steps=map_optimizer_plan($inspection); $checks=['protected'=>isset($inspection['protected'][4]) && !in_array(4,array_column($steps,'data_index'),true)]; try { map_optimizer_preflight($map,$inspection,'maximum'); $checks['no-op']=false; } catch (MapOptimizerException $e) { $checks['no-op']=$e->codeName==='nothing_to_optimize'; } echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  assert.equal(checks.protected, true); assert.equal(checks['no-op'], true);
});

test('close colors are merged even below the target and shared RGB/RGBA interpretations are protected', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  const width = 48, height = 48, raw = Buffer.alloc(width * height * 4);
  const colors = [[35, 65, 95], [95, 130, 165], [155, 100, 70], [215, 180, 130]];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4, base = colors[((x >> 3) + (y >> 3)) % colors.length];
    for (let c = 0; c < 3; c++) raw[i + c] = base[c] + ((x * (c + 3) + y * (c + 7)) % 5) - 2;
    raw[i + 3] = 255;
  }
  const fixture = mapFixture({ texture: raw, textureWidth: width, textureHeight: height, textureLevel: 9, sharedEmbedded: true });
  const code = `<?php
require_once '/studio/api/db-core.php'; require_once '/studio/api/map-optimizer-lib.php'; $checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$raw=base64_decode(${phpString(raw)}); $step=['variants'=>[['width'=>48,'height'=>48,'format'=>1]]]; $original=gzcompress($raw,9); $stage=map_optimizer_embedded_compress($original,strlen($raw),$step,'high'); $check('below target merged',$stage['colorsBefore']>4 && $stage['colorsBefore']<=256 && $stage['colorsAfter']===4 && $stage['method']==='palette' && $stage['changed'] && $stage['maxError']<=3);
$map=base64_decode(${phpString(fixture.bytes)}); $inspection=map_optimizer_inspect($map); $steps=map_optimizer_plan($inspection,'high'); $check('compatible shared grouped',count($steps)===2 && count($steps[0]['variants'])===2); $bad=$inspection; $bad['images'][5]['width']=64; $bad['images'][5]['height']=48; $bad['images'][5]['format']=0; $check('conflicting shared skipped',!in_array(4,array_column(map_optimizer_plan($bad,'high'),'data_index'),true));
$unsafe=['variants'=>[['width'=>4,'height'=>1,'format'=>0],['width'=>3,'height'=>1,'format'=>1]]]; try { map_optimizer_embedded_validate(gzcompress(str_repeat(chr(1),12)),12,$unsafe); $check('direct conflict refused',false); } catch (MapOptimizerException $e) { $check('direct conflict refused',$e->codeName==='image_data'); }
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 4);
});

function gradientTexture(width = 128, height = 128) {
  const raw = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4;
    raw[i] = Math.round(x * 255 / (width - 1)); raw[i + 1] = Math.round(y * 255 / (height - 1)); raw[i + 2] = Math.round((x + y) * 255 / (width + height - 2)); raw[i + 3] = 255;
  }
  return raw;
}

test('gradient modes trade bounded color error for smaller sizes without changing alpha', { skip: !PHP ? '@php-wasm/node not installed' : false }, async (t) => {
  const php = await phpRuntime();
  const raw = gradientTexture();
  const code = `<?php
require_once '/studio/api/db-core.php'; require_once '/studio/api/map-optimizer-lib.php'; $raw=base64_decode(${phpString(raw)}); $step=['variants'=>[['width'=>128,'height'=>128,'format'=>1]]]; $original=gzcompress($raw,9); $out=[]; foreach(['lossless','high','balanced','maximum'] as $mode) { $stage=map_optimizer_embedded_compress($original,strlen($raw),$step,$mode); $plain=gzuncompress($stage['compressed']); $alpha=true; for($i=3;$i<strlen($raw);$i+=4) if($raw[$i]!==$plain[$i]) $alpha=false; $again=map_optimizer_embedded_compress($stage['compressed'],strlen($raw),$step,$mode); $out[$mode]=['after'=>$stage['after'],'before'=>$stage['before'],'method'=>$stage['method'],'colorsBefore'=>$stage['colorsBefore'],'colorsAfter'=>$stage['colorsAfter'],'maxError'=>$stage['maxError'],'rmse'=>$stage['rmse'],'alpha'=>$alpha,'stable'=>!$again['changed'] && gzuncompress($again['compressed'])===$plain]; } echo 'OPT_RESULT:'.json_encode($out);`;
  const report = phpOutput(await php.run({ code }));
  t.diagnostic(`128×128 gradient: lossless ${report.lossless.after} B; high ${report.high.after} B (max ${report.high.maxError}, RMS ${report.high.rmse}); balanced ${report.balanced.after} B (max ${report.balanced.maxError}, RMS ${report.balanced.rmse}); maximum ${report.maximum.after} B (max ${report.maximum.maxError}, RMS ${report.maximum.rmse})`);
  assert.ok(report.high.after < report.lossless.after);
  assert.ok(report.maximum.after <= report.high.after);
  assert.ok(report.high.maxError <= 8 && report.high.rmse <= 2.5);
  assert.ok(report.balanced.maxError <= 14 && report.balanced.rmse <= 5);
  assert.ok(report.maximum.maxError <= 24 && report.maximum.rmse <= 9);
  for (const mode of Object.values(report)) { assert.equal(mode.alpha, true); assert.equal(mode.stable, true); }
});

test('invisible RGB cleanup is opt-in, lossless visually and preserves every alpha byte', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  const raw = Buffer.alloc(64 * 64 * 4);
  for (let i = 0; i < raw.length; i += 4) { raw[i] = (i * 17 + 1) & 255; raw[i + 1] = (i * 31 + 2) & 255; raw[i + 2] = (i * 13 + 3) & 255; raw[i + 3] = 0; }
  const code = `<?php
require_once '/studio/api/db-core.php'; require_once '/studio/api/map-optimizer-lib.php'; $checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$raw=base64_decode(${phpString(raw)}); $step=['variants'=>[['width'=>64,'height'=>64,'format'=>1]]]; $original=gzcompress($raw,9); $lossless=map_optimizer_embedded_compress($original,strlen($raw),$step); $high=map_optimizer_embedded_compress($original,strlen($raw),$step,'high'); $plain=gzuncompress($high['compressed']); $alpha=true; $zero=true; for($i=0;$i<strlen($raw);$i+=4) { if($raw[$i+3]!==$plain[$i+3]) $alpha=false; if($plain[$i]!=="\0" || $plain[$i+1]!=="\0" || $plain[$i+2]!=="\0") $zero=false; } $check('lossless hidden exact',gzuncompress($lossless['compressed'])===$raw); $check('cleanup method',$high['method']==='transparent'); $check('cleanup changed',$high['changed']); $check('visible loss zero',!$high['visualChanged'] && $high['maxError']===0); $check('hidden pixel count',$high['hiddenPixelsChanged']===4096); $check('alpha and cleanup',$alpha && $zero && $high['after']<$lossless['after']); echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 6);
});

test('preflight spools candidates once, step verifies hashes, and legacy jobs can still resume', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  php.writeFile('/studio/api/map-optimizer-test.php', apiTestSource());
  const fixture = mapFixture();
  const emptyType = Buffer.from(fixture.bytes); emptyType.writeUInt32LE(0, 56);
  php.writeFile('/fixture/main.map', fixture.bytes);
  const code = `<?php
require_once '/studio/api/map-optimizer-test.php';
putenv('EDITOR_STUDIO_TEST=1'); putenv('EDITOR_MAPS_DIR=/fixture'); $_SESSION['editor_studio_user']='admin';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$path='/fixture/main.map'; $base=hash_file('sha256',$path); $root=map_optimizer_jobs_root(); $start=map_optimizer_api_start(0,$base); $token=$start['token']; $dir=map_optimizer_job_dir($root,$token); $private=map_optimizer_job_read($root,$token,map_optimizer_job_owner()); $step=$private['steps'][0]; $blob=map_optimizer_stage_read($dir,0);
$check('spooled at start',$start['steps'][0]['status']==='pending' && !isset($start['steps'][0]['preflight_metrics']) && $start['steps'][0]['method']===null && $start['steps'][0]['changed']===null && is_file($dir.'/stage-0.zlib') && hash('sha256',$blob)===$step['preflight_output_compressed_sha256']);
$check('workspace published',count(glob($root.'/.preflight-*') ?: [])===0);
$done=map_optimizer_api_step($token,0); $check('step reuses exact blob',$done['steps'][0]['status']==='done' && hash('sha256',map_optimizer_stage_read($dir,0))===hash('sha256',$blob) && $done['steps'][0]['compressedBytes']===strlen($blob));
$ready=map_optimizer_api_finish($token); $check('cached candidate ready',$ready['status']==='ready' && $ready['result']['after']<$ready['result']['before'] && hash_file('sha256',$path)===$base && !is_file($dir.'/stage-0.zlib')); map_optimizer_api_cancel($token);
$start=map_optimizer_api_start(0,$base); $token=$start['token']; $dir=map_optimizer_job_dir($root,$token); $private=map_optimizer_job_read($root,$token,map_optimizer_job_owner()); unset($private['steps'][0]['preflight_output_compressed_sha256'],$private['steps'][0]['preflight_compressed_sha256'],$private['steps'][0]['preflight_metrics']); map_optimizer_job_write($dir,$private); unlink($dir.'/stage-0.zlib'); $legacy=map_optimizer_api_step($token,0); $check('legacy recomputes safely',$legacy['steps'][0]['status']==='done' && is_file($dir.'/stage-0.zlib') && hash_file('sha256',$path)===$base); map_optimizer_api_cancel($token);
$start=map_optimizer_api_start(0,$base); $token=$start['token']; $dir=map_optimizer_job_dir($root,$token); $blob=map_optimizer_stage_read($dir,0); $blob[0]=chr(ord($blob[0])^1); file_put_contents($dir.'/stage-0.zlib',$blob); try { map_optimizer_api_step($token,0); $check('corrupt spool refused',false); } catch (MapOptimizerException $e) { $check('corrupt spool refused',$e->codeName==='job_stage' && hash_file('sha256',$path)===$base && !is_file($dir.'/stage-0.zlib')); }
$start=map_optimizer_api_start(0,$base); $token=$start['token']; $dir=map_optimizer_job_dir($root,$token); $private=map_optimizer_job_read($root,$token,map_optimizer_job_owner()); $snapshot=file_get_contents($dir.'/source.map'); $at=$private['steps'][0]['data_start']+$private['steps'][0]['raw_offset']; $snapshot[$at]=chr(ord($snapshot[$at])^1); file_put_contents($dir.'/source.map',$snapshot); try { map_optimizer_api_step($token,0); $check('changed snapshot refused',false); } catch (MapOptimizerException $e) { $check('changed snapshot refused',$e->codeName==='image_data' && hash_file('sha256',$path)===$base); }
$empty=base64_decode(${phpString(emptyType)}); file_put_contents($path,$empty); try { map_optimizer_api_start(0,hash('sha256',$empty)); $check('no-op cleanup',false); } catch (MapOptimizerException $e) { $check('no-op cleanup',$e->codeName==='nothing_to_optimize' && count(glob($root.'/.preflight-*') ?: [])===0); }
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 8);
});

test('embedded inflate validates multi-chunk zlib once and rejects trailing or truncated data', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  const raw = noisyTexture(128, 128);
  const fixture = mapFixture({ texture: raw, textureWidth: 128, textureHeight: 128, textureLevel: 0 });
  const code = `<?php
require_once '/studio/api/db-core.php'; require_once '/studio/api/map-optimizer-lib.php';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$raw=base64_decode(${phpString(raw)}); $map=base64_decode(${phpString(fixture.bytes)}); $step=['variants'=>[['width'=>128,'height'=>128,'format'=>1]]]; $blob=gzcompress($raw,0); $inspection=map_optimizer_inspect($map);
$check('multi-chunk exact',strlen($blob)>8192 && map_optimizer_embedded_validate($blob,strlen($raw),$step)===$raw); $check('map slice exact',map_optimizer_embedded_validate_raw($map,$inspection['header'],$inspection['raw'],4,$step)===$raw);
foreach (['trailing'=>$blob.'tail','early trailing'=>$blob.str_repeat('x',9000),'truncated'=>substr($blob,0,-1)] as $label=>$bad) { try { map_optimizer_embedded_validate($bad,strlen($raw),$step); $check($label,false); } catch (MapOptimizerException $e) { $check($label,$e->codeName==='image_data'); } }
try { map_optimizer_embedded_validate($blob,strlen($raw),['variants'=>[]]); $check('empty variants',false); } catch (MapOptimizerException $e) { $check('empty variants',$e->codeName==='image_data'); }
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 6);
});

test('spatial palette merging matches deterministic global search and stale workspaces are pruned', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  const code = `<?php
require_once '/studio/api/db-core.php'; require_once '/studio/api/map-optimizer-jobs.php';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$palette=[]; $weights=[]; for($i=0;$i<80;$i++) { $color=[($i*37)%256,($i*61)%256,($i*97)%256]; $key=map_optimizer_color_key(...$color); $palette[$key]=$color; $weights[$key]=1+$i%7; if($i%4===0) { $near=[min(255,$color[0]+1),min(255,$color[1]+1),min(255,$color[2]+1)]; $key=map_optimizer_color_key(...$near); $palette[$key]=$near; $weights[$key]=2+$i%5; } } ksort($palette); $palette=array_values($palette);
$naive=static function(array $palette,array $weights,int $range):array { $clusters=[]; foreach($palette as $color) $clusters[]=['color'=>$color,'weight'=>$weights[map_optimizer_color_key(...$color)],'min'=>$color,'max'=>$color]; while(count($clusters)>1) { $best=null; $score=PHP_INT_MAX; foreach($clusters as $i=>$a) for($j=$i+1;$j<count($clusters);$j++) { $b=$clusters[$j]; $distance=0; $allowed=true; for($c=0;$c<3;$c++) { $distance=max($distance,abs($a['color'][$c]-$b['color'][$c])); if(max($a['max'][$c],$b['max'][$c])-min($a['min'][$c],$b['min'][$c])>$range) {$allowed=false; break;} } if(!$allowed || $distance>$range) continue; $weighted=map_optimizer_color_distance($a['color'][0],$a['color'][1],$a['color'][2],$b['color']); if($weighted<$score) {$score=$weighted; $best=[$i,$j];} } if($best===null) break; [$i,$j]=$best; $a=$clusters[$i]; $b=$clusters[$j]; $weight=$a['weight']+$b['weight']; $color=[]; $min=[]; $max=[]; for($c=0;$c<3;$c++) { $color[]=intdiv($a['color'][$c]*$a['weight']+$b['color'][$c]*$b['weight']+intdiv($weight,2),$weight); $min[]=min($a['min'][$c],$b['min'][$c]); $max[]=max($a['max'][$c],$b['max'][$c]); } $clusters[$i]=['color'=>$color,'weight'=>$weight,'min'=>$min,'max'=>$max]; unset($clusters[$j]); $clusters=array_values($clusters); } $out=array_column($clusters,'color'); usort($out,static fn($a,$b)=>map_optimizer_color_key(...$a)<=>map_optimizer_color_key(...$b)); return $out; };
foreach([6,10,16] as $range) { $actual=map_optimizer_color_merge_close($palette,$weights,$range); $check('same as global '.$range,$actual===$naive($palette,$weights,$range) && $actual===map_optimizer_color_merge_close($palette,$weights,$range)); }
$root=map_optimizer_jobs_root(); $token=bin2hex(random_bytes(16)); $workspace=map_optimizer_job_workspace($root,$token); map_optimizer_stage_write($workspace,0,'stage'); $check('fresh spool retained',map_optimizer_jobs_prune($root)===0 && map_optimizer_jobs_workspace_count($root)===1 && is_file($workspace.'/stage-0.zlib')); $lock=map_optimizer_job_lock($workspace); touch($workspace,time()-MAP_OPTIMIZER_PREFLIGHT_TTL-10); clearstatcache(true,$workspace); $check('current spool protected',map_optimizer_jobs_prune($root,$workspace)===0 && is_dir($workspace)); $check('locked spool protected',is_file($workspace.'/job.lock') && is_file($workspace.'/stage-0.zlib')); map_optimizer_job_unlock($lock); $check('stale spool pruned',map_optimizer_jobs_prune($root)===0 && map_optimizer_jobs_workspace_count($root)===0 && !is_dir($workspace));
$workspace=map_optimizer_job_workspace($root,bin2hex(random_bytes(16))); file_put_contents('/fixture/lock-target','safe'); symlink('/fixture/lock-target',$workspace.'/job.lock'); touch($workspace,time()-MAP_OPTIMIZER_PREFLIGHT_TTL-10); clearstatcache(true,$workspace); try { map_optimizer_job_lock($workspace); $check('symlink lock refused',false); } catch (MapOptimizerException $e) { $check('symlink lock refused',$e->codeName==='job_storage' && map_optimizer_jobs_prune($root)===0 && file_get_contents('/fixture/lock-target')==='safe' && is_link($workspace.'/job.lock')); } unlink($workspace.'/job.lock'); map_optimizer_job_cleanup($workspace,true);
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 8);
});

test('unsafe below-target palettes fall back safely without accepting negligible gains', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  const raw = Buffer.alloc(128 * 128 * 4); let seed = 1234567;
  for (let p = 0; p < 128 * 128; p++) {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    const i = (seed >>> 8) % 64, pair = (seed >>> 16) & 1, at = p * 4;
    raw[at] = (i % 8) * 32 + 1 + pair * 6; raw[at + 1] = Math.floor(i / 8) * 32 + 1 + pair * 6; raw[at + 2] = ((i * 5) % 8) * 32 + 1 + pair * 6; raw[at + 3] = 255;
  }
  const code = `<?php
require_once '/studio/api/db-core.php'; require_once '/studio/api/map-optimizer-lib.php'; $raw=base64_decode(${phpString(raw)}); $step=['variants'=>[['width'=>128,'height'=>128,'format'=>1]]]; $original=gzcompress($raw,9); $info=map_optimizer_color_info($raw,4); $palette=map_optimizer_color_palette($info['histogram'],256,6); $candidate=map_optimizer_color_transform($raw,4,$palette,null,8,2.5); $stage=map_optimizer_embedded_compress($original,strlen($raw),$step,'high'); $fixed=map_optimizer_color_transform($raw,4,null,6,8,2.5); $fixedBlob=map_optimizer_zlib_best($fixed['plain'],$original); echo 'OPT_RESULT:'.json_encode(['colors'=>$info['colors'],'paletteSafe'=>$candidate!==null,'method'=>$stage['method'],'changed'=>$stage['changed'],'before'=>$stage['before'],'after'=>$stage['after'],'fixed'=>strlen($fixedBlob),'fixedChanged'=>$fixed['changedPixels'],'fixedMax'=>$fixed['maxError'],'fixedRms'=>$fixed['rmse'],'visual'=>$stage['visualChanged'],'max'=>$stage['maxError'],'rms'=>$stage['rmse']]);`;
  const report = phpOutput(await php.run({ code }));
  assert.equal(report.colors, 128); assert.equal(report.paletteSafe, false); assert.ok(report.fixedChanged > 0 && report.fixedMax <= 8 && report.fixedRms <= 2.5); assert.equal(report.method, 'zlib'); assert.equal(report.visual, false); assert.ok(report.after < report.before && report.fixed <= report.after && report.after - report.fixed < 8);
});

// ── Stronger candidates: sweep + refined palettes and deeper bits win bytes ──

test('stronger candidates shrink textures well beyond the old search with the same gates', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  const gradient = Buffer.alloc(128 * 128 * 4);
  for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) {
    const at = (y * 128 + x) * 4;
    gradient[at] = Math.round(x * 255 / 127);
    gradient[at + 1] = Math.round(y * 255 / 127);
    gradient[at + 2] = Math.round((x + y) * 255 / 254);
    gradient[at + 3] = 255;
  }
  const clusters = Buffer.alloc(96 * 96 * 4);
  for (let y = 0; y < 96; y++) for (let x = 0; x < 96; x++) {
    const at = (y * 96 + x) * 4;
    const id = ((x >> 2) + (y >> 2) * 24) % 400;
    const n = ((Math.imul(x + id, 2654435761) >>> 0) % 5) - 2;
    clusters[at] = Math.max(0, Math.min(255, (id * 37) % 256 + n));
    clusters[at + 1] = Math.max(0, Math.min(255, (id * 61) % 256 + n));
    clusters[at + 2] = Math.max(0, Math.min(255, (id * 97) % 256 + n));
    clusters[at + 3] = 255;
  }
  const code = `<?php
require_once '/studio/api/db-core.php'; require_once '/studio/api/map-optimizer-lib.php';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$gradient=base64_decode(${phpString(gradient)}); $clusters=base64_decode(${phpString(clusters)});
$gStep=['variants'=>[['width'=>128,'height'=>128,'format'=>1]]];
$cStep=['variants'=>[['width'=>96,'height'=>96,'format'=>1]]];
$gOriginal=gzcompress($gradient,9); $cOriginal=gzcompress($clusters,9);
$lossless=map_optimizer_embedded_compress($gOriginal,strlen($gradient),$gStep);
$high=map_optimizer_embedded_compress($gOriginal,strlen($gradient),$gStep,'high');
$gOut=gzuncompress($high['compressed']);
$alpha=true; for($i=3;$i<strlen($gradient);$i+=4) if($gradient[$i]!==$gOut[$i]) $alpha=false;
$check('gradient high wins on deeper bits',$high['method']==='quantized' && $high['bits']===5 && $high['after']<8000 && $high['after']<$lossless['after'] && $high['paletteTarget']===256);
$check('gradient high keeps the gates',$high['maxError']<=8 && $high['rmse']<=2.5 && $high['visualChanged'] && $alpha && $high['alphaPreserved']);
$balanced=map_optimizer_embedded_compress($gOriginal,strlen($gradient),$gStep,'balanced');
$bOut=gzuncompress($balanced['compressed']);
$bAlpha=true; for($i=3;$i<strlen($gradient);$i+=4) if($gradient[$i]!==$bOut[$i]) $bAlpha=false;
$check('gradient balanced wins on deeper bits',$balanced['method']==='quantized' && $balanced['bits']===4 && $balanced['after']<4000 && $balanced['maxError']<=14 && $balanced['rmse']<=5.0 && $bAlpha && $balanced['paletteTarget']===128);
$maximum=map_optimizer_embedded_compress($gOriginal,strlen($gradient),$gStep,'maximum');
$check('gradient maximum keeps palette gates',$maximum['method']==='palette' && $maximum['colorsAfter']<=$maximum['paletteTarget'] && $maximum['maxError']<=24 && $maximum['rmse']<=9.0 && $maximum['after']<$balanced['after']);
$again=map_optimizer_embedded_compress($high['compressed'],strlen($gradient),$gStep,'high');
$check('gradient high rerun is a no-op',!$again['changed'] && gzuncompress($again['compressed'])===$gOut);
$paletteStage=map_optimizer_embedded_compress($cOriginal,strlen($clusters),$cStep,'high');
$pOut=gzuncompress($paletteStage['compressed']);
$pAlpha=true; for($i=3;$i<strlen($clusters);$i+=4) if($clusters[$i]!==$pOut[$i]) $pAlpha=false;
$check('refined palette beats the old fallback',$paletteStage['method']==='palette' && $paletteStage['colorsAfter']<=256 && $paletteStage['after']<1800 && $paletteStage['paletteTarget']===256);
$check('refined palette keeps the gates',$paletteStage['maxError']<=8 && $paletteStage['rmse']<=2.5 && $paletteStage['visualChanged'] && $pAlpha && $paletteStage['alphaPreserved']);
$pAgain=map_optimizer_embedded_compress($paletteStage['compressed'],strlen($clusters),$cStep,'high');
$check('palette rerun is a no-op',!$pAgain['changed'] && gzuncompress($pAgain['compressed'])===$pOut);
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 8);
});

// ── Structural cleanup: animation-aware quad culling (opt-in toggle) ────────

function structureQuad(corners, pivot, { posEnv = -1, colorEnv = -1 } = {}) {
  const quad = Buffer.alloc(152);
  [...corners, pivot].forEach(([x, y], index) => {
    quad.writeInt32LE(Math.round(x * 1024), index * 8);
    quad.writeInt32LE(Math.round(y * 1024), index * 8 + 4);
  });
  quad.writeInt32LE(posEnv, 136);
  quad.writeInt32LE(0, 140);
  quad.writeInt32LE(colorEnv, 144);
  quad.writeInt32LE(0, 148);
  return quad;
}

function structureQuadsLayer({ numQuads, data, image = -1 }) {
  const payload = Buffer.alloc(40);
  payload.writeUInt32LE(1, 0);
  payload.writeUInt32LE(3, 4);
  payload.writeUInt32LE(0, 8);
  payload.writeUInt32LE(2, 12);
  payload.writeUInt32LE(numQuads, 16);
  payload.writeInt32LE(data, 20);
  payload.writeInt32LE(image, 24);
  return payload;
}

function structureGameLayer(data) {
  const payload = Buffer.alloc(80);
  payload.writeInt32LE(0, 0);
  payload.writeInt32LE(2, 4);
  payload.writeInt32LE(0, 8);
  payload.writeInt32LE(2, 12);
  payload.writeInt32LE(2, 16); // width → zone 2 tiles
  payload.writeInt32LE(1, 20); // height → zone 1 tile
  payload.writeInt32LE(1, 24); // flags: game
  for (let i = 0; i < 4; i++) payload.writeInt32LE(255, 28 + i * 4);
  payload.writeInt32LE(3, 44); // colour envelope → the "tile" envelope
  payload.writeInt32LE(0, 48);
  payload.writeInt32LE(-1, 52);
  payload.writeInt32LE(data, 56);
  for (let offset = 60; offset < 80; offset += 4) payload.writeInt32LE(-1, offset);
  return payload;
}

function structureGroup(numLayers, { start = 0, parallaxX = 100, parallaxY = 100 } = {}) {
  const payload = Buffer.alloc(28);
  payload.writeUInt32LE(2, 0);
  payload.writeInt32LE(0, 4);
  payload.writeInt32LE(0, 8);
  payload.writeInt32LE(parallaxX, 12);
  payload.writeInt32LE(parallaxY, 16);
  payload.writeUInt32LE(start, 20);
  payload.writeUInt32LE(numLayers, 24);
  return payload;
}

function structureEnvelope({ channels = 4, start, num }) {
  const payload = Buffer.alloc(52);
  payload.writeUInt32LE(2, 0);
  payload.writeInt32LE(channels, 4);
  payload.writeInt32LE(start, 8);
  payload.writeInt32LE(num, 12);
  return payload;
}

function structurePoint(time, curve, values) {
  const payload = Buffer.alloc(24);
  payload.writeInt32LE(time, 0);
  payload.writeInt32LE(curve, 4);
  values.forEach((value, index) => payload.writeInt32LE(Math.round(value * 1024), 8 + index * 4));
  return payload;
}

/**
 * A base map whose game zone is 2×1 tiles at the origin ([0,0]..[64,32] in
 * world units). A p=100 layer's visibility window spans [-3584,3648] ×
 * [-3584,3616] (camera margin 1024 + view half-extent 2560), so decoration
 * beyond that range is culled; a p=30 group narrows its window to [-2867,2886]
 * on X. Layer order: mixed quad layer (behind game), doomed quad layer
 * (behind game), game layer, front quad layer, then a p=30 layer in its own
 * group — plus five envelopes: orphan (referenced only by a culled quad),
 * keep (animation travel pulls a far quad into the window), bezier (bezier
 * curve, must be kept unread), tile (game colour env), rot (rotation circle
 * reaches the window while the static quad does not).
 */
function structureFixture() {
  const box = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x0, y1], [x1, y1]];
  const mixed = Buffer.concat([
    structureQuad(box(0, 0, 32, 32), [16, 16], { colorEnv: 1 }), // inside → kept
    structureQuad(box(5000, 0, 5040, 40), [5020, 20], { posEnv: 0 }), // animation never reaches the window → culled
    structureQuad(box(4000, 0, 4040, 40), [4020, 20], { posEnv: 1 }), // animation enters the window → kept
    structureQuad(box(6000, 0, 6040, 40), [6020, 20], { posEnv: 2 }), // bezier → kept unread
    structureQuad(box(-6000, 0, -5960, 40), [-5980, 20]), // static outside the window → culled
    structureQuad(box(-3840, 16, -3700, 156), [-3700, 16], { posEnv: 4 }), // rotation circle enters the window → kept
    structureQuad(box(3000, 0, 3040, 40), [3020, 20]), // static inside the p=100 window → kept
  ]);
  const doomed = Buffer.concat([
    structureQuad(box(6500, 0, 6540, 40), [6520, 20]),
    structureQuad(box(9000, 0, 9040, 40), [9020, 20]),
    structureQuad(box(-7000, 0, -6960, 40), [-6980, 20]),
  ]);
  const front = Buffer.concat([
    structureQuad(box(7000, 0, 7040, 40), [7020, 20]),
    structureQuad(box(-7500, 0, -7460, 40), [-7480, 20]),
  ]);
  // The p=30 group's window ends at x≈2886: this quad is culled there while
  // the identical quad survives in the mixed p=100 layer above.
  const parallax = Buffer.concat([
    structureQuad(box(3000, 0, 3040, 40), [3020, 20]),
    structureQuad(box(1000, 0, 1040, 40), [1020, 20]),
  ]);
  const points = Buffer.concat([
    structurePoint(0, 1, [0, 0, 0, 0]), structurePoint(1000, 1, [10, 0, 0, 0]), // orphan travel +0..+10
    structurePoint(0, 1, [-4000, 0, 0, 0]), structurePoint(1000, 1, [-3900, 0, 0, 0]), // keep travel -4000..-3900 pulls 4000 into the window
    structurePoint(0, 5, [50, 0, 0, 0]), structurePoint(1000, 1, [60, 0, 0, 0]), // bezier curve
    structurePoint(0, 1, [0, 0, 0, 0]), structurePoint(1000, 1, [255, 0, 0, 0]), // tile colour
    structurePoint(0, 1, [0, 0, 100, 0]), structurePoint(1000, 1, [0, 0, -100, 0]), // rotation channel
  ]);
  const raws = [mixed, doomed, Buffer.alloc(8), front, parallax];
  const types = [
    { type: 0, items: [{ id: 0, payload: i32(1) }] },
    { type: 4, items: [{ id: 0, payload: structureGroup(4) }, { id: 1, payload: structureGroup(1, { start: 4, parallaxX: 30 }) }] },
    { type: 5, items: [
      { id: 0, payload: structureQuadsLayer({ numQuads: 7, data: 0 }) },
      { id: 1, payload: structureQuadsLayer({ numQuads: 3, data: 1 }) },
      { id: 2, payload: structureGameLayer(2) },
      { id: 3, payload: structureQuadsLayer({ numQuads: 2, data: 3 }) },
      { id: 4, payload: structureQuadsLayer({ numQuads: 2, data: 4 }) },
    ] },
    { type: 3, items: [
      { id: 0, payload: structureEnvelope({ start: 0, num: 2 }) },
      { id: 1, payload: structureEnvelope({ start: 2, num: 2 }) },
      { id: 2, payload: structureEnvelope({ start: 4, num: 2 }) },
      { id: 3, payload: structureEnvelope({ start: 6, num: 2 }) },
      { id: 4, payload: structureEnvelope({ start: 8, num: 2 }) },
    ] },
    { type: 6, items: [{ id: 0, payload: points }] },
  ];
  const itemOffsets = [], items = [];
  let itemCursor = 0, itemIndex = 0;
  const typeTable = [];
  for (const type of types) {
    typeTable.push(Buffer.concat([u32(type.type), u32(itemIndex), u32(type.items.length)]));
    for (const item of type.items) {
      itemOffsets.push(u32(itemCursor));
      items.push(Buffer.concat([u32((type.type << 16) | item.id), u32(item.payload.length), item.payload]));
      itemCursor += 8 + item.payload.length;
      itemIndex++;
    }
  }
  const blobs = raws.map((plain) => zlib.deflateSync(plain, { level: 6 }));
  const offsets = [];
  let cursor = 0;
  for (const blob of blobs) { offsets.push(u32(cursor)); cursor += blob.length; }
  const tables = Buffer.concat([...typeTable, ...itemOffsets, ...offsets, ...raws.map((plain) => u32(plain.length))]);
  const itemSection = Buffer.concat(items);
  const data = Buffer.concat(blobs);
  const swap = 36 + tables.length + itemSection.length;
  const fileSize = swap + data.length;
  return Buffer.concat([
    Buffer.from('DATA'),
    Buffer.concat([u32(4), u32(fileSize - 16), u32(swap - 16), u32(types.length), u32(itemIndex), u32(raws.length), u32(itemSection.length), u32(data.length)]),
    tables, itemSection, data,
  ]);
}

test('Structural cleanup is an opt-in optimizer feature with explicit safety guards', () => {
  const structure = read('api/map-optimizer-structure.php');
  assert.match(structure, /bezier/);
  assert.match(structure, /game zone/);
  assert.match(structure, /parallax/);
  assert.match(structure, /map_optimizer_structural_envelopes/);
  // The visibility model: window = camera range scaled by parallax, offset
  // and the view half-extent, exactly as DDNet's MapScreenToWorld lays it out.
  assert.match(structure, /MAP_OPTIMIZER_VIEW_HALF_EXTENT/);
  assert.match(structure, /MAP_OPTIMIZER_CAMERA_MARGIN/);
  assert.match(structure, /MapScreenToWorld/);
  const themeApi = read('api/map-theme.php');
  assert.match(themeApi, /map_theme_structural_clean/);
  assert.match(themeApi, /'base_size' => strlen\(\$bytes\)/);
  const templateApi = read('api/map-template.php');
  assert.match(templateApi, /map_optimizer_structural_cleanup/);
  const themePage = read('map-themes-editor.html');
  assert.match(themePage, /id="preview-sizes"/);
  assert.match(themePage, /Base map: \{0\} · Current edit: \{1\}/);
  const api = read('api/map-optimizer.php');
  assert.match(api, /map_optimizer_structural_cleanup/);
  assert.match(api, /bool \$cleanup = false/);
  assert.match(api, /\$cleanup = \$body\['cleanup'\] \?\? false;/);
  assert.match(api, /'cleanup' => \(bool\)\$cleanup/);
  const lib = read('api/map-optimizer-lib.php');
  assert.match(lib, /allowEmptySteps/);
  const page = read('map-optimizer-editor.html');
  assert.match(page, /id="structural-cleanup"/);
  assert.match(page, /id="result-structural"/);
  const js = read('editor-core/maps/map-optimizer.js');
  assert.match(js, /cleanup: state\.cleanup/);
  assert.match(js, /storedCleanup/);
  const ru = read('localization/lang_ru.js');
  assert.match(ru, /"Remove quads outside the game zone":/);
  assert.match(ru, /"Base map: \{0\} · Current edit: \{1\}":/);
});

test('Theme apply and preview share the structural cleanup helper', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  php.writeFile('/studio/api/map-theme-test.php', themeTestSource());
  const fixture = structureFixture();
  const tileOnly = mapFixture({ properLayer: true });
  const code = `<?php
require_once '/studio/api/map-theme-test.php';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$fixture=base64_decode(${phpString(fixture)});
$clean=map_theme_structural_clean($fixture);
$check('helper shrinks the fixture', strlen($clean) < strlen($fixture));
$check('helper is idempotent', map_theme_structural_clean($clean) === $clean);
$check('helper reports a real cleanup', map_optimizer_structural_cleanup($fixture)['changed'] === true);
$tile=base64_decode(${phpString(tileOnly.bytes)});
$check('tile-only map untouched', map_theme_structural_clean($tile) === $tile);
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 4);
});

test('Structural cleanup culls animation-aware invisible quads, empty layers and orphaned envelopes', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  const fixture = structureFixture();
  const code = `<?php
require_once '/studio/api/db-core.php'; require_once '/studio/api/map-shared.php'; require_once '/studio/api/map-optimizer-structure.php';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$fixture=base64_decode(${phpString(fixture)});
$run=map_optimizer_structural_cleanup($fixture);
$check('changed',$run['changed']===true);
$check('stats',$run['stats']['quads']===8 && $run['stats']['layers']===1 && $run['stats']['envelopes']===1 && $run['stats']['points']===2);
$check('smaller',strlen($run['bytes'])<strlen($fixture));
$model=map_theme_model_read($run['bytes']); $desc=map_theme_describe_map($model);
$layers=$desc['layers'];
$check('four layers left',count($layers)===4);
$check('mixed layer kept',isset($layers[0]) && $layers[0]['kind']==='quads' && $layers[0]['numQuads']===5);
$check('game layer moved up',isset($layers[1]) && $layers[1]['role']==='game' && $layers[1]['width']===2 && $layers[1]['height']===1);
$check('front layer emptied',isset($layers[2]) && $layers[2]['kind']==='quads' && $layers[2]['numQuads']===0);
$check('parallax layer culled by window',isset($layers[3]) && $layers[3]['kind']==='quads' && $layers[3]['numQuads']===1);
$parallaxPlain=map_theme_raw_plain($model,$desc['layers'][3]['dataIndex']);
$check('parallax kept the near quad',ddnet_i32($parallaxPlain,0)===1000*1024 && ddnet_i32($parallaxPlain,136)===-1);
$envType=map_theme_type_index($model,3);
$check('orphan envelope removed',count($model['types'][$envType]['items'])===4);
$starts=[]; foreach($model['types'][$envType]['items'] as $item) $starts[]=ddnet_i32($item['payload'],8);
$check('points repacked',$starts===[0,2,4,6]);
$ptType=map_theme_type_index($model,6);
$pts=$model['types'][$ptType]['items'];
$check('eight points left',count($pts)===1 && strlen($pts[0]['payload'])===8*24 && ddnet_i32($pts[0]['payload'],8)===-4096000);
$gamePayload=(string)$model['types'][map_theme_type_index($model,5)]['items'][1]['payload'];
$check('tile colour env remapped',ddnet_i32($gamePayload,44)===2);
$plain=map_theme_raw_plain($model,$desc['layers'][0]['dataIndex']);
$check('quad raw compacted',strlen($plain)===5*152);
$check('inside quad untouched',ddnet_i32($plain,136)===-1 && ddnet_i32($plain,144)===0);
$check('animated quad env remapped',ddnet_i32($plain,152+136)===0);
$check('bezier quad kept',ddnet_i32($plain,304+136)===1);
$check('rotation quad kept',ddnet_i32($plain,456+136)===3);
$check('static quad inside window kept',ddnet_i32($plain,608+136)===-1 && ddnet_i32($plain,608)===3000*1024);
$again=map_optimizer_structural_cleanup($run['bytes']);
$check('idempotent',$again['changed']===false && $again['stats']['quads']===0);
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 20);
});

test('Cleanup toggle gates the whole job: off rejects, on runs a zero-image job to apply', { skip: !PHP ? '@php-wasm/node not installed' : false }, async () => {
  const php = await phpRuntime();
  php.mkdir('/studio/data/map-themes'); php.mkdir('/studio/data/map-themes/baselines');
  php.writeFile('/studio/api/map-optimizer-test.php', apiTestSource());
  php.writeFile('/studio/data/map-theme-state.json', JSON.stringify({ worlds: { 0: { exclusions: { groups: [], layers: [] } } } }));
  const fixture = structureFixture();
  php.mkdir('/fixture/baseline');
  php.writeFile('/fixture/main.map', fixture);
  php.writeFile('/fixture/baseline/main.map', fixture);
  const code = `<?php
require_once '/studio/api/map-optimizer-test.php'; putenv('EDITOR_STUDIO_TEST=1'); putenv('EDITOR_MAPS_DIR=/fixture'); $_SESSION['editor_studio_user']='admin';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$path='/fixture/main.map'; $original=file_get_contents($path); $base=hash('sha256',$original);
$map=map_optimizer_api_map(0);
$check('no embedded images',$map['embedded']===0 && count($map['images'])===0);
try { map_optimizer_api_start(0,$base,true,'lossless',false); $check('toggle off rejects',false); }
catch (MapOptimizerException $e) { $check('toggle off rejects',$e->codeName==='nothing_to_optimize'); }
$start=map_optimizer_api_start(0,$base,true,'lossless',true);
$check('toggle on starts',$start['status']==='running' && $start['steps']===[] && $start['total']===0 && !empty($start['cleanup']));
$ready=map_optimizer_api_finish($start['token']);
$s=$ready['result']['structural'] ?? null;
$check('finish ready',$ready['status']==='ready' && !empty($ready['result']['changed']) && is_array($s));
$check('structural stats',$s['quads']===8 && $s['layers']===1 && $s['envelopes']===1 && $s['points']===2);
$check('map shrank',$ready['result']['after']<$ready['result']['before'] && $ready['result']['saved']>0 && $ready['result']['embedded']===0);
$done=map_optimizer_api_apply($start['token']);
$check('applied',$done['status']==='done' && hash_file('sha256',$path)===$ready['result']['sha256']);
$desc=map_theme_describe_map(map_theme_model_read(file_get_contents($path)));
$check('applied structure',count($desc['layers'])===4 && $desc['layers'][1]['role']==='game' && $desc['layers'][2]['numQuads']===0 && $desc['layers'][3]['numQuads']===1);
$again=map_optimizer_structural_cleanup(file_get_contents($path));
$check('idempotent on disk',$again['changed']===false);
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 9);
});

