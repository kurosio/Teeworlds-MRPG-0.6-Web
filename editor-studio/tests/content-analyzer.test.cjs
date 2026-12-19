'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
let analyzer;
const loadAnalyzer = async () => {
  analyzer ||= await import(path.join(ROOT, 'tools/content-analyzer.mjs'));
  return analyzer;
};

const u32 = (value) => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value >>> 0);
  return buffer;
};
const i32 = (value) => u32(value);
const join = (...parts) => Buffer.concat(parts);

/** Build a small, valid DDNet v4 datafile at test runtime (no map fixture). */
function makeMap({ width = 5, height = 4, gameTiles = [], visualTiles = [], switchTiles = [], withQuad = true, withSwitch = true } = {}) {
  const game = Buffer.alloc(width * height * 4);
  const visual = Buffer.alloc(width * height * 4);
  const putTile = (buffer, x, y, index) => {
    const offset = (y * width + x) * 4;
    buffer[offset] = index;
    buffer[offset + 1] = 0;
    buffer[offset + 2] = 0;
    buffer[offset + 3] = 0;
  };
  for (const [x, y, index] of gameTiles) putTile(game, x, y, index);
  for (const [x, y, index] of visualTiles) putTile(visual, x, y, index);
  // Version 4 uses one four-byte RLE run per cell. skip=0 means one cell.
  const encodeRle = (raw) => {
    const output = Buffer.alloc(raw.length);
    for (let cell = 0; cell < width * height; cell += 1) {
      output[cell * 4] = raw[cell * 4];
      output[cell * 4 + 1] = raw[cell * 4 + 1];
      output[cell * 4 + 2] = 0;
      output[cell * 4 + 3] = 0;
    }
    return output;
  };
  const rawData = [encodeRle(game), encodeRle(visual)];
  let switchDataIndex = -1;
  if (withSwitch) {
    const switchRaw = Buffer.alloc(width * height * 4);
    for (const [x, y, number, type] of switchTiles) {
      const at = (y * width + x) * 4;
      switchRaw[at] = number; switchRaw[at + 1] = type;
    }
    switchDataIndex = rawData.length;
    rawData.push(switchRaw);
  }
  const quadDataIndex = withQuad ? rawData.length : -1;
  if (withQuad) {
    const quad = Buffer.alloc(152);
    // Five points, four colors, four texture coordinates, four envelope ints.
    for (let point = 0; point < 5; point += 1) {
      quad.writeInt32LE((point % 2) * 32, point * 8);
      quad.writeInt32LE(Math.floor(point / 2) * 32, point * 8 + 4);
    }
    rawData.push(quad);
  }
  const layerCount = 2 + (withSwitch ? 1 : 0) + (withQuad ? 1 : 0);

  const group = Buffer.alloc(48);
  let offset = 0;
  const groupInt = (value) => { group.writeInt32LE(value, offset); offset += 4; };
  groupInt(2); groupInt(0); groupInt(0); groupInt(0); groupInt(0);
  groupInt(0); groupInt(layerCount); groupInt(0); groupInt(0); groupInt(0); groupInt(0); groupInt(0);

  const tileLayer = (flags, image, data, switchData = -1) => {
    const layer = Buffer.alloc(92);
    let at = 0;
    const write = (value) => { layer.writeInt32LE(value, at); at += 4; };
    write(4); write(2); write(flags); // common layer header
    write(4); write(width); write(height); write(flags);
    for (let color = 0; color < 4; color += 1) write(-1);
    write(-1); write(-1); write(image); write(data);
    // name[3], tele, speedup, front, switch, tune
    at = 72;
    write(0); write(0); write(0); write(switchData); write(0);
    return layer;
  };
  const quadLayer = Buffer.alloc(32);
  let quadAt = 0;
  const writeQuad = (value) => { quadLayer.writeInt32LE(value, quadAt); quadAt += 4; };
  writeQuad(4); writeQuad(3); writeQuad(0); writeQuad(4); writeQuad(1); writeQuad(quadDataIndex); writeQuad(-1);
  const layerPayloads = [tileLayer(1, -1, 0), tileLayer(0, 0, 1)];
  if (withSwitch) layerPayloads.push(tileLayer(16, -1, 0, switchDataIndex));
  if (withQuad) layerPayloads.push(quadLayer);

  const items = [ { type: 4, id: 0, payload: group } ];
  layerPayloads.forEach((payload, index) => items.push({ type: 5, id: index, payload }));
  const itemBuffers = items.map((item) => join(u32((item.type << 16) | item.id), u32(item.payload.length), item.payload));
  const itemOffsets = [];
  let itemSize = 0;
  for (const item of itemBuffers) { itemOffsets.push(itemSize); itemSize += item.length; }
  const compressed = rawData.map((raw) => zlib.deflateSync(raw));
  const rawOffsets = [];
  let dataSize = 0;
  for (const raw of compressed) { rawOffsets.push(dataSize); dataSize += raw.length; }
  const itemTypes = join(
    u32(4), u32(0), u32(1),
    u32(5), u32(1), u32(layerCount),
  );
  const header = join(
    u32(0x41544144), u32(4), u32(0), u32(0), u32(2), u32(items.length),
    u32(rawData.length), u32(itemSize), u32(dataSize),
  );
  const itemOffsetsBuffer = join(...itemOffsets.map(u32));
  const rawOffsetsBuffer = join(...rawOffsets.map(u32));
  const rawSizesBuffer = join(...rawData.map((raw) => u32(raw.length)));
  const itemStart = header.length + itemTypes.length + itemOffsetsBuffer.length + rawOffsetsBuffer.length + rawSizesBuffer.length;
  const size = itemStart + itemSize + dataSize;
  header.writeUInt32LE(size, 8);
  return join(header, itemTypes, itemOffsetsBuffer, rawOffsetsBuffer, rawSizesBuffer, ...itemBuffers, ...compressed);
}

test('dynamic analyzer discovers arbitrary records, references, coordinates and DDNet content', async () => {
  const { analyzeContent, formatTextReport } = await loadAnalyzer();
  const mapName = 'runtime-generated.map';
  const mapBytes = makeMap({
    gameTiles: [[2, 1, 250], [0, 0, 208], [4, 3, 251]],
    visualTiles: [[3, 2, 7]],
    switchTiles: [[1, 2, 7, 252]],
  });
  const input = {
    Resources: [
      { ID: 501, Name: 'first', BotID: 502, WorldID: 900, PosX: 2 * 32 + 16, PosY: 1 * 32 + 16 },
      { ID: 502, Name: 'second', PositionX: 3 * 32 + 16, PositionY: 2 * 32 + 16, WorldID: 900 },
      { ID: 900, Name: 'runtime world', Path: mapName },
    ],
    Maps: [{ id: 900, name: mapName, data: mapBytes.toString('base64') }],
  };
  const report = analyzeContent(input);
  assert.equal(report.summary.resources, 3);
  assert.equal(report.summary.maps, 1);
  assert.equal(report.maps[0].format, 'DDNet v4');
  assert.ok(report.maps[0].entities.some((entity) => entity.kind === 'tile_250' && entity.tile_x === 2 && entity.tile_y === 1));
  assert.ok(report.maps[0].entities.some((entity) => entity.kind === 'spawn'));
  assert.ok(report.maps[0].entities.some((entity) => entity.kind === 'switch' && entity.switch_type === 252));
  assert.ok(report.maps[0].entities.some((entity) => entity.kind === 'tile_251'));
  assert.equal(report.maps[0].visualTiles[0].tile, 7);
  assert.equal(report.maps[0].quads.length, 1);
  assert.ok(report.relationships.some((relationship) => relationship.type === 'references' && relationship.value === '502'));
  assert.ok(report.relationships.some((relationship) => relationship.type === 'co_located' && relationship.from_id === '501'));
  assert.equal(report.problems.filter((problem) => problem.code === 'unresolved_reference').length, 0);
  const text = formatTextReport(report);
  assert.match(text, /first/);
  assert.match(text, /tile_250/);
  assert.match(text, /runtime-generated\.map/);
});

test('nested map objects are discovered without a root maps collection', async () => {
  const { analyzeContent } = await loadAnalyzer();
  const report = analyzeContent({ resources: [{
    ID: 61, Name: 'holder', PosX: 16, PosY: 16,
    map: { name: 'nested-runtime.map', data: makeMap({ gameTiles: [[0, 0, 250]], withSwitch: false, withQuad: false }).toString('base64') },
  }] });
  assert.equal(report.summary.maps, 1);
  assert.equal(report.maps[0].name, 'nested-runtime.map');
  assert.ok(report.relationships.some((relationship) => relationship.type === 'located_on' && relationship.from_id === '61'));
  assert.equal(report.problems.filter((problem) => problem.code === 'map_unavailable').length, 0);
});

test('database Path discovers an arbitrary map file and resolves its world relationship', async () => {
  const { analyzeContent } = await loadAnalyzer();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'content-map-'));
  const mapName = 'database-supplied.map';
  try {
    fs.writeFileSync(path.join(directory, mapName), makeMap({ gameTiles: [[1, 1, 250]], withSwitch: false }));
    const report = analyzeContent({ resources: [{ ID: 8, Name: 'database world', Path: mapName }] }, { baseDir: directory });
    assert.equal(report.summary.maps, 1);
    assert.equal(report.maps[0].name, mapName);
    assert.ok(report.maps[0].entities.some((entity) => entity.kind === 'tile_250'));
    assert.ok(report.relationships.some((relationship) => relationship.type === 'located_on' && relationship.from_id === '8'));
    assert.equal(report.problems.filter((problem) => problem.code === 'map_unavailable').length, 0);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('dynamic analyzer reports malformed input and unresolved references without fixed cases', async () => {
  const { analyzeContent } = await loadAnalyzer();
  const report = analyzeContent({
    resources: [{ ID: 71, Name: 'broken', WorldID: 999, PosX: 'not-a-number', PosY: 4 }],
    maps: [{ id: 71, name: 'broken.map', data: 'not valid base64!' }],
  });
  assert.ok(report.problems.some((problem) => problem.code === 'map_unavailable'));
  assert.ok(report.problems.some((problem) => problem.code === 'invalid_coordinate'));
  assert.ok(report.problems.some((problem) => problem.code === 'unresolved_reference'));
  assert.equal(report.verdict, 'error');
  const malformedMap = analyzeContent({ maps: [{ name: 'broken.map', data: Buffer.from('not a DDNet map').toString('base64') }] });
  assert.ok(malformedMap.problems.some((problem) => problem.code === 'map_parse_error'));
  assert.equal(malformedMap.verdict, 'error');
});

test('arbitrary dictionaries and nested records are discovered by shape', async () => {
  const { analyzeContent } = await loadAnalyzer();
  const report = analyzeContent({ things: {
    alpha: { Name: 'alpha', position: { x: 12, y: 34 } },
    beta: { Name: 'beta', target_id: 'alpha' },
  } });
  assert.deepEqual(report.resources.map((resource) => resource.id).sort(), ['alpha', 'beta']);
  assert.equal(report.resources.length, 2);
  assert.ok(report.relationships.some((relationship) => relationship.type === 'references' && relationship.value === 'alpha'));
});

test('different maps with the same supplied ID are both retained', async () => {
  const { analyzeContent } = await loadAnalyzer();
  const options = { withSwitch: false, withQuad: false };
  const report = analyzeContent({ maps: [
    { id: 44, name: 'first-runtime.map', data: makeMap({ ...options, gameTiles: [[0, 0, 250]] }).toString('base64') },
    { id: 44, name: 'second-runtime.map', data: { type: 'Buffer', data: [...makeMap({ ...options, gameTiles: [[1, 1, 251]] })] } },
  ] });
  assert.equal(report.summary.maps, 2);
  assert.equal(new Set(report.maps.map((map) => map.id)).size, 2);
  assert.ok(report.problems.some((problem) => problem.code === 'duplicate_map_id'));
});

test('JSON database columns are decoded for coordinates and references', async () => {
  const { analyzeContent } = await loadAnalyzer();
  const report = analyzeContent({ records: [
    { ID: 1, Name: 'parent', Data: JSON.stringify({ TargetID: 2, Position: { x: 12, y: 34 } }) },
    { ID: 2, Name: 'target' },
  ] });
  const parent = report.resources.find((resource) => resource.id === '1');
  assert.equal(parent.coordinates.length, 1);
  assert.deepEqual(parent.coordinates[0].px, [12, 34]);
  assert.ok(parent.record.Data.TargetID === 2);
  assert.ok(report.relationships.some((relationship) => relationship.type === 'references' && relationship.value === '2'));
  const world = analyzeContent({ resources: [{ ID: 3, Name: 'world', Path: 'missing.map', Data: '{"x":1}' }] });
  assert.deepEqual(world.resources[0].record.Data, { x: 1 });
});

test('CLI recursively discovers maps supplied by directory', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'content-map-dir-'));
  const nested = path.join(directory, 'nested');
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(nested, 'arbitrary.map'), makeMap({ withSwitch: false, withQuad: false }));
  try {
    const result = spawnSync(process.execPath, [path.join(ROOT, 'tools/content-analyzer.mjs'), '--maps-dir', directory, '--format', 'json'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.summary.maps, 1);
    assert.equal(report.maps[0].name, 'arbitrary.map');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('CLI displays a JSON report for an arbitrary stdin export', async () => {
  const { spawnSync: run } = require('node:child_process');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'content-analyzer-'));
  const input = path.join(directory, 'input.json');
  fs.writeFileSync(input, JSON.stringify({ records: [{ ID: 'dynamic-id', Name: 'dynamic label', value: 17 }] }));
  try {
    const result = run(process.execPath, [path.join(ROOT, 'tools/content-analyzer.mjs'), '--input', input, '--format', 'json'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.resources[0].id, 'dynamic-id');
    assert.equal(report.resources[0].record.value, 17);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
