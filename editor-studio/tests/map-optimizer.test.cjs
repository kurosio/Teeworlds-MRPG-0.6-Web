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
function mapFixture({ emptyCompressed = false, external = true, externalOnly = false, optimalEmbedded = false, sharedEmbedded = false, protectedRaw = false, properLayer = false, pixel = 0x51 } = {}) {
  const raw = [Buffer.from('grass_main\0'), Buffer.from('nested/asset name\0'), Buffer.from('inside\0'), Buffer.from('legacy\0'), Buffer.alloc(4 * 8 * 6, pixel), Buffer.from([1, 0, 0, 0, 2, 0, 0, 0]), Buffer.alloc(0), Buffer.from([10, 20, 30, 255, 40, 50, 60, 128])];
  const types = [
    { type: 0, items: [{ id: 0, payload: i32(1) }] },
    { type: 2, items: [
      ...(external ? [{ id: 11, payload: image({ name: 0, data: protectedRaw ? 4 : -1, extra: 0x12345678 }) }, { id: 12, payload: image({ name: 0 }) }, { id: 13, payload: image({ version: 1, name: 1 }) }] : []),
      ...(!externalOnly ? [{ id: 14, payload: image({ width: 8, height: 6, external: false, name: 2, data: 4 }) }, { id: 15, payload: image({ version: 1, width: 2, height: 1, external: false, name: 3, data: 7 }) }] : []),
      ...(sharedEmbedded && !externalOnly ? [{ id: 16, payload: image({ width: 8, height: 6, external: false, name: 2, data: 4 }) }] : []),
    ] },
    { type: 5, items: properLayer ? [{ id: 77, payload: tileLayer() }, { id: 78, payload: tileLayer({ game: false, image: external ? 3 : 0 }) }] : [{ id: 77, payload: Buffer.concat([i32(3), i32(1), i32(2), i32(5)]) }] },
    { type: 0xffff, items: [{ id: 8, payload: Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]) }] },
  ];
  const itemOffsets = [], items = []; let itemCursor = 0, itemIndex = 0;
  const typeTable = [];
  for (const type of types) { typeTable.push(Buffer.concat([u32(type.type), u32(itemIndex), u32(type.items.length)])); for (const item of type.items) { itemOffsets.push(u32(itemCursor)); items.push(Buffer.concat([u32((type.type << 16) | item.id), u32(item.payload.length), item.payload])); itemCursor += 8 + item.payload.length; itemIndex++; } }
  const blobs = raw.map((plain, index) => emptyCompressed && index === 6 ? Buffer.alloc(0) : zlib.deflateSync(plain, { level: optimalEmbedded && (index === 4 || index === 7) ? 9 : index === 4 ? 0 : 6 }));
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
  for (const name of ['store.php', 'db-core.php', 'map-datafile.php', 'map-shared.php', 'map-optimizer-zlib.php', 'map-optimizer-png.php', 'map-optimizer-lib.php', 'map-optimizer-jobs.php', 'map-theme-lib.php', 'map-template-lib.php']) php.writeFile(`/studio/api/${name}`, read(`api/${name}`));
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
  for (const id of ['world', 'map-size', 'optimize', 'progress', 'images', 'apply', 'cancel', 'result-before', 'result-after', 'map-preview-host', 'preview-original', 'preview-optimized']) assert.match(page, new RegExp(`id="${id}"`));
  assert.match(page, /<progress[^>]*id="progress"[^>]*max="100"[^>]*aria-labelledby/);
  assert.match(page, /data-i18n="Optimize"/);
  assert.match(page, /data-i18n="Apply changes"/);
  assert.match(page, /data-i18n="Cancel optimization"/);
  assert.match(page, /data-map-modules="map-preview\.js"/);
  assert.match(page, /editor-table-wrap map-optimizer-table-wrap/);
  assert.match(read('editor-core/bootstrap.js'), /editorName === 'map-optimizer'/);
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
  assert.match(api, /map_optimizer_preflight\(\$bytes, \$inspection\)/);
  assert.doesNotMatch(api, /map_optimizer_(?:external|api_asset)|mapres|action' => 'asset'/);
  assert.doesNotMatch(lib, /map_optimizer_(?:external|asset)|map-optimizer-png\.php/);
  assert.doesNotMatch(api, /map-optimizer-png\.php/);
  assert.match(api, /map_optimizer_api_theme_guard/);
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
  assert.match(lib, /map_optimizer_validate_raw\(\$bytes, \$header, \$raw\)/);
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
$inspection=map_optimizer_inspect($map); $steps=map_optimizer_preflight($map,$inspection); $plan=map_optimizer_plan($inspection); $stages=[]; foreach($plan as $i=>$step) { $stage=map_optimizer_embedded_step($map,$inspection,$step); $stage['done']=true; $stages[$i]=$stage; } $optimal=map_optimizer_patch($map,$inspection,$plan,$stages); $protected=$optimal; $p=map_optimizer_inspect($protected); map_optimizer_put_u32($protected,$p['images'][0]['payload_offset']+20,4); $check('embedded only',count($steps)===1 && $steps[0]['kind']==='embedded' && $steps[0]['data_index']===4); $check('pixel hash',strlen($steps[0]['preflight_raw_sha256'])===64 && $steps[0]['width']===8 && $steps[0]['height']===6);
foreach (['external only'=>$onlyExternal,'optimal'=>$optimal,'protected'=>$protected,'empty'=>$empty] as $label=>$bytes) { try { map_optimizer_preflight($bytes,map_optimizer_inspect($bytes)); $check($label,false); } catch (MapOptimizerException $e) { $check($label,$e->codeName==='nothing_to_optimize'); } }
$bad=map_optimizer_inspect($map); $bad['images'][3]['width']=0; try { map_optimizer_preflight($map,$bad); $check('invalid dimensions refused',false); } catch (MapOptimizerException $e) { $check('invalid dimensions refused',$e->codeName==='image_dimensions'); }
$bad=map_optimizer_inspect($map); $bad['images'][3]['format']=2; try { map_optimizer_preflight($map,$bad); $check('invalid format refused',false); } catch (MapOptimizerException $e) { $check('invalid format refused',$e->codeName==='image_format'); }
$bad=map_optimizer_inspect($map); $bad['images'][3]['width']=1; try { map_optimizer_preflight($map,$bad); $check('wrong pixel size refused',false); } catch (MapOptimizerException $e) { $check('wrong pixel size refused',$e->codeName==='image_data'); }
$bad=map_optimizer_inspect($map); $bad['images'][3]['data_index']=999; try { map_optimizer_preflight($map,$bad); $check('missing embedded data refused',false); } catch (MapOptimizerException $e) { $check('missing embedded data refused',$e->codeName==='image_data'); }
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 10);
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
  php.writeFile('/fixture/main.map', fixture.bytes);
  php.writeFile('/fixture/nested/other.map', fixture.bytes);
  const code = `<?php
require_once '/studio/api/map-optimizer-test.php';
putenv('EDITOR_STUDIO_TEST=1'); putenv('EDITOR_MAPS_DIR=/fixture'); $_SESSION['editor_studio_user']='admin';
$checks=[]; $check=static function($name,$ok) use (&$checks) { $checks[$name]=(bool)$ok; };
$path='/fixture/main.map'; $base=hash_file('sha256',$path); $original=file_get_contents($path); $state='/studio/data/map-theme-state.json'; $baseline='/studio/data/map-themes/baselines/0.map';
$GLOBALS['optimizer_test_worlds']=[['id'=>0,'name'=>'Main','path'=>'main.map'],['id'=>2,'name'=>'Alias','path'=>'nested/other.map']];
$check('different file safe',map_shared_file_world_conflicts(0,$path,$GLOBALS['optimizer_test_worlds'])===[]);
$GLOBALS['optimizer_test_worlds'][1]['path']='nested/main.map'; symlink('/fixture/main.map','/fixture/nested/main.map'); $check('alias detected',map_shared_file_world_conflicts(0,$path,$GLOBALS['optimizer_test_worlds'])===[2]); $summary=map_optimizer_api_summary($GLOBALS['optimizer_test_worlds'][0]); $check('summary disabled',$summary['writable']===false && $summary['code']==='map_shared');
try { map_optimizer_api_start(0,$base); $check('alias blocks start',false); } catch (MapOptimizerException $e) { $check('alias blocks start',$e->codeName==='map_shared' && hash_file('sha256',$path)===$base); }
unlink('/fixture/nested/main.map'); $GLOBALS['optimizer_test_worlds'][1]['path']='missing/main.map'; $check('basename fallback',map_shared_file_world_conflicts(0,$path,$GLOBALS['optimizer_test_worlds'])===[2]); $GLOBALS['optimizer_test_worlds'][1]['path']='nested/other.map';
$linked=@link($path,'/fixture/nested/hard.map'); $check('hardlink detected',$linked ? map_shared_file_has_hardlinks($path) : !map_shared_file_has_hardlinks($path)); if ($linked) { try { map_optimizer_api_start(0,$base); $check('hardlink blocks start',false); } catch (MapOptimizerException $e) { $check('hardlink blocks start',$e->codeName==='map_shared'); } @unlink('/fixture/nested/hard.map'); } else $check('hardlink unavailable in PHP WASM',true);
$entry=['theme'=>'forest','themeName'=>'Forest','baselineSha256'=>$base,'mapSha256'=>$base,'exclusions'=>['groups'=>[2],'layers'=>[]]]; file_put_contents($state,json_encode(['worlds'=>['0'=>$entry,'2'=>['theme'=>'other']],'extra'=>'preserved']));
try { map_optimizer_api_start(0,$base); $check('missing baseline blocks',false); } catch (MapOptimizerException $e) { $check('missing baseline blocks',$e->codeName==='theme_baseline_missing' && hash_file('sha256',$path)===$base); }
file_put_contents($baseline,$original); $start=map_optimizer_api_start(0,$base); $token=$start['token']; $check('active theme captured',$start['total']===1); $check('same owner resumes',map_optimizer_api_start(0,$base)['token']===$token);
$_SESSION['editor_studio_user']='other'; try { map_optimizer_api_start(0,$base); $check('another owner blocked',false); } catch (MapOptimizerException $e) { $check('another owner blocked',$e->codeName==='map_busy'); } $_SESSION['editor_studio_user']='admin';
foreach($start['steps'] as $i=>$step) map_optimizer_api_step($token,$i); $ready=map_optimizer_api_finish($token); $check('theme preview ready',$ready['preview'] && $ready['result']['after']<$ready['result']['before']);
$entry['exclusions']['groups'][]=3; file_put_contents($state,json_encode(['worlds'=>['0'=>$entry,'2'=>['theme'=>'other']],'extra'=>'preserved'])); try { map_optimizer_api_apply($token); $check('theme change blocks',false); } catch (MapOptimizerException $e) { $check('theme change blocks',$e->codeName==='theme_conflict' && hash_file('sha256',$path)===$base && hash_file('sha256',$baseline)===$base); }
$entry['exclusions']['groups']=[2]; file_put_contents($state,json_encode(['worlds'=>['0'=>$entry,'2'=>['theme'=>'other']],'extra'=>'preserved'])); $done=map_optimizer_api_apply($token); $stored=json_decode(file_get_contents($state),true); $check('state synchronized',$done['status']==='done' && $stored['worlds']['0']['mapSha256']===$ready['result']['sha256'] && $stored['worlds']['0']['baselineSha256']===$base && $stored['worlds']['2']['theme']==='other' && $stored['extra']==='preserved'); $check('baseline untouched',hash_file('sha256',$baseline)===$base && file_get_contents($baseline)===$original); $check('live strictly smaller',filesize($path)<strlen($original));
$again=map_optimizer_api_apply($token); $check('theme apply retry',$again['status']==='done');
$old=map_optimizer_job_read(map_optimizer_jobs_root(),$token,map_optimizer_job_owner()); $old['version']=1; map_optimizer_job_write(map_optimizer_job_dir(map_optimizer_jobs_root(),$token),$old); try { map_optimizer_api_apply($token); $check('old job refused',false); } catch (MapOptimizerException $e) { $check('old job refused',$e->codeName==='job_version' && $e->httpStatus===410); }
file_put_contents($state,'broken'); try { map_shared_state_update($state,static function(array &$value):void {$value['worlds']['0']=[];},'состояние тем'); $check('malformed state refused',false); } catch (EditorUserError $e) { $check('malformed state refused',file_get_contents($state)==='broken'); }
echo 'OPT_RESULT:'.json_encode($checks);`;
  const checks = phpOutput(await php.run({ code }));
  for (const [name, ok] of Object.entries(checks)) assert.equal(ok, true, name);
  assert.equal(Object.keys(checks).length, 19);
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
  const context = vm.createContext({ window: w, document: w.document, console, sessionStorage: w.sessionStorage, setTimeout, clearTimeout, AbortController, Intl, URL: w.URL, EditorCore: w.EditorCore });
  vm.runInContext(read('editor-core/map-preview.js'), context);
  vm.runInContext(read('editor-core/map-optimizer.js'), context);
  w.EditorCore.MapOptimizer.init();
  return { dom, w, calls, toasts, close: () => w.close() };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
const world = (id = 0, fileName = 'main.map', size = 2048) => ({ id, name: id === 0 ? 'Main' : 'Forest', path: fileName, fileName, size, writable: true, source: 'local', code: null });
const map = (worldId = 0) => ({ ...world(worldId), worldId, sha256: 'a'.repeat(64), external: 1, embedded: 1, images: [{ ordinal: 0, name: 'grass', width: 0, height: 0, external: true, validName: true }, { ordinal: 1, name: 'inside', width: 8, height: 8, external: false, compressedBytes: 128 }] });
const result = { changed: true, before: 2048, after: 1800, saved: 248, sha256: 'b'.repeat(64), embedded: 1 };
const job = (status = 'running', completed = 0) => ({ token: 'a'.repeat(32), world: 0, baseSha256: 'a'.repeat(64), status, embedded: true, preview: status === 'ready', completed, total: 1, steps: [{ index: 0, kind: 'embedded', name: 'inside', ordinals: [1], status: completed ? 'done' : 'pending', compressedBefore: 128, compressedBytes: completed ? 80 : 128, changed: completed ? true : null }], ...(['ready', 'done', 'cancelled'].includes(status) ? { result } : {}) });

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
    assert.deepEqual(JSON.parse(JSON.stringify(ui.calls.find((call) => call.action === 'start').options.body)), { world: 0, base_sha256: 'a'.repeat(64) });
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
    assert.match(ui.w.document.getElementById('status').textContent, /Optimization cancelled\. The live map was not changed/);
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
