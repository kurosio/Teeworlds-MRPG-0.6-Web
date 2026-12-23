'use strict';

/**
 * tests/map-template-merge.test.cjs — end-to-end verification of the map
 * template merge (api/map-template-lib.php) running in the PHP wasm harness:
 *   - images, visual tiles/quads layers, groups, envelopes and points are
 *     merged into a target map,
 *   - the gameplay layer and its raw data block are preserved byte-for-byte,
 *   - groups are shifted / split at the insertion point,
 *   - the merged file parses (every raw block decompresses).
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

let loadNodeRuntime = null;
let PHP = null;
try {
  ({ loadNodeRuntime } = require('@php-wasm/node'));
  ({ PHP } = require('@php-wasm/universal'));
} catch {
  // Optional dependencies; the merge test skips without them.
}

// ── Fixtures: hand-built DDNet v4 .map files (mirror of map_theme_model_write)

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

/**
 * Build a DDNet v4 .map file.
 * @param {{types:Array<{type:number, items:Array<{id:number, payload:Buffer}>}>, raw:Array<{c:Buffer|null, usize:number, p:Buffer|null, dirty:boolean}>}>}} spec
 */
function buildMap(spec) {
  const types = spec.types;
  const raw = spec.raw;
  const numTypes = types.length;
  let numItems = 0, itemSize = 0;
  for (const t of types) {
    for (const item of t.items) { numItems++; itemSize += 8 + item.payload.length; }
  }
  const numData = raw.length;
  const blobs = raw.map((e) => (e.dirty ? gzCompress(e.p) : e.c));
  const offsets = [], sizes = [];
  let dataOffset = 0;
  for (let i = 0; i < raw.length; i++) {
    offsets.push(dataOffset); sizes.push(raw[i].usize); dataOffset += blobs[i].length;
  }
  const dataSize = dataOffset;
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
  // types
  let itemCursor = 0;
  for (const t of types) {
    const block = Buffer.alloc(12);
    block.writeUInt32LE(t.type, 0);
    block.writeUInt32LE(itemCursor, 4);
    block.writeUInt32LE(t.items.length, 8);
    out.push(block);
    itemCursor += t.items.length;
  }
  // item offsets
  const itemOffsets = [];
  let itemOffset = 0;
  for (const t of types) {
    for (const item of t.items) {
      itemOffsets.push(itemOffset);
      itemOffset += 8 + item.payload.length;
    }
  }
  for (const off of itemOffsets) out.push(u32(off));
  for (const off of offsets) out.push(u32(off));
  for (const size of sizes) out.push(u32(size));
  // items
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

function tilesLayerPayload({ itemVersion = 2, type = 2, tileVersion = 2, width = 2, height = 2,
  tileFlags = 0, color = [255, 255, 255, 255], colorEnv = -1, colorEnvOffset = 0,
  image = -1, data = -1, ext = [-1, -1, -1, -1, -1] }) {
  const payload = Buffer.alloc(80);
  payload.writeUInt32LE(itemVersion, 0);
  payload.writeUInt32LE(type, 4);
  payload.writeUInt32LE(0, 8);
  payload.writeUInt32LE(tileVersion, 12);
  payload.writeInt32LE(width, 16);
  payload.writeInt32LE(height, 20);
  payload.writeUInt32LE(tileFlags >>> 0, 24);
  for (let i = 0; i < 4; i++) payload.writeUInt32LE(color[i] >>> 0, 28 + i * 4);
  payload.writeInt32LE(colorEnv, 44);
  payload.writeInt32LE(colorEnvOffset, 48);
  payload.writeInt32LE(image, 52);
  payload.writeInt32LE(data, 56);
  for (let i = 0; i < 5; i++) payload.writeInt32LE(ext[i], 60 + i * 4);
  return payload;
}

function quadsLayerPayload({ itemVersion = 2, type = 3, quadVersion = 2, numQuads = 1, data = -1, image = -1 }) {
  const payload = Buffer.alloc(40);
  payload.writeUInt32LE(itemVersion, 0);
  payload.writeUInt32LE(type, 4);
  payload.writeUInt32LE(0, 8);
  payload.writeUInt32LE(quadVersion, 12);
  payload.writeUInt32LE(numQuads, 16);
  payload.writeInt32LE(data, 20);
  payload.writeInt32LE(image, 24);
  // name [3] left as zeros (0-length name is valid)
  return payload;
}

function groupPayload({ version = 2, offsetX = 0, offsetY = 0, parallaxX = 100, parallaxY = 100, start = 0, num = 1 }) {
  const payload = Buffer.alloc(28);
  payload.writeUInt32LE(version, 0);
  payload.writeInt32LE(offsetX, 4);
  payload.writeInt32LE(offsetY, 8);
  payload.writeInt32LE(parallaxX, 12);
  payload.writeInt32LE(parallaxY, 16);
  payload.writeInt32LE(start, 20);
  payload.writeInt32LE(num, 24);
  return payload;
}

function imagePayload({ version = 1, width = 16, height = 16, external = 0, nameIdx = -1, dataIdx = -1 }) {
  const payload = Buffer.alloc(24);
  payload.writeUInt32LE(version, 0);
  payload.writeInt32LE(width, 4);
  payload.writeInt32LE(height, 8);
  payload.writeUInt32LE(external >>> 0, 12);
  payload.writeInt32LE(nameIdx, 16);
  payload.writeInt32LE(dataIdx, 20);
  return payload;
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

function envelopePayload({ version = 2, channels = 4, start = 0, num = 2, name = '' }) {
  const payload = Buffer.alloc(52);
  payload.writeUInt32LE(version, 0);
  payload.writeInt32LE(channels, 4);
  payload.writeInt32LE(start, 8);
  payload.writeInt32LE(num, 12);
  encodeDdnetName(payload, 16, name);
  payload.writeInt32LE(0, 48); // synchronized (v2)
  return payload;
}

function pointPayload(time, curve, values = [0, 0, 0, 0]) {
  const payload = Buffer.alloc(24);
  payload.writeInt32LE(time, 0);
  payload.writeInt32LE(curve, 4);
  for (let i = 0; i < 4; i++) payload.writeInt32LE(values[i] | 0, 8 + i * 4);
  return payload;
}

/** Parse a base64 map returned by the PHP harness into its file reader. */
const caseMap = (b64) => parseMap(Buffer.from(b64, 'base64')).file;

function uuidRecordPayload(marker = 0x22222222) {
  // CItemEx — the datafile's UUID registration for an extended item type.
  const payload = Buffer.alloc(16);
  payload.writeInt32LE(marker, 0);
  payload.writeInt32LE(0x33333333, 4);
  payload.writeInt32LE(0x44444444, 8);
  payload.writeInt32LE(0x55555555, 12);
  return payload;
}

function makeTarget({ groups = 'two', withEnvelopes = false, withBaseQuad = false, noGroups = false, imageName = 'target.png', imageExternal = 0, imageDataIdx = 1, bezierPoints = false, withBezier = false } = {}) {
  const gameData = Buffer.alloc(16, 0x01);
  const visualData = withBaseQuad ? Buffer.alloc(152, 0) : Buffer.alloc(16, 0x02);
  if (withBaseQuad) {
    for (let i = 0; i < 4; i++) visualData.writeInt32LE([60, 90, 140, 255][i], 40 + i * 4);
    visualData.writeInt32LE(-1, 136);
    visualData.writeInt32LE(0, 144); // target quad references envelope 0
  }
  const rgba = Buffer.alloc(16 * 16 * 4, 0x03);
  const name = Buffer.from(`${imageName}\x00`);
  const layers = [
    { id: 0, payload: tilesLayerPayload({ tileFlags: 1, image: -1, data: 2 }) },
    { id: 1, payload: withBaseQuad
      ? quadsLayerPayload({ numQuads: 1, data: 3, image: -1 })
      : tilesLayerPayload({ tileFlags: 0, image: 0, data: 3 }) },
  ];
  const groupItems = groups === 'one'
    ? [{ id: 0, payload: groupPayload({ start: 0, num: 2 }) }]
    : [{ id: 0, payload: groupPayload({ start: 0, num: 1 }) },
       { id: 1, payload: groupPayload({ start: 1, num: 1 }) }];
  const types = [
    { type: 0, items: [{ id: 0, payload: u32(2) }] },
    { type: 2, items: [{ id: 0, payload: imagePayload({ width: 16, height: 16, external: imageExternal, nameIdx: 0, dataIdx: imageDataIdx }) }] },
  ];
  if (withEnvelopes) {
    // Bezier fixtures mark one point CURVETYPE_BEZIER (5); `withBezier` also
    // ships the tangent block DDNet would have saved alongside it.
    const curve = (bezierPoints || withBezier) ? 5 : 0;
    types.push({ type: 3, items: [{ id: 0, payload: envelopePayload({ num: 2, name: 'walk' }) }] });
    // DDNet keeps every envelope point in ONE type-6 item (map_io.cpp).
    types.push({ type: 6, items: [{ id: 0, payload: Buffer.concat([
      pointPayload(0, 0, [0, 0, 0, 0]),
      pointPayload(500, curve, [1024, 2048, 4096, 8192]),
    ]) }] });
    if (withBezier) {
      const block = Buffer.alloc(64 * 2);
      block.fill(0x0a, 0, 64);
      block.fill(0x0b, 64, 128);
      types.push({ type: 0xfffe, items: [{ id: 0, payload: block }] });
      types.push({ type: 0xffff, items: [{ id: 0xfffe, payload: uuidRecordPayload(0x11111111) }] });
    }
  }
  if (!noGroups) {
    types.push({ type: 4, items: groupItems });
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

// Minimal map for theme resource exclusions: three animations (walk, jump,
// cloud), one quad layer (PosEnv -> cloud, ColorEnv -> walk) and one tile
// layer whose colour envelope points at jump. Excluding jump must shift the
// remaining ordinals in every reference.
// ── Embedded sounds: CMapItemSound (Version@0, External@4, SoundName@8,───────
// SoundData@12, DataSize@16) and LAYERTYPE_SOUNDS=9 layers (m_Sound@24).
function soundPayload({ version = 1, external = 0, nameIdx = -1, dataIdx = -1, dataSize = 0 } = {}) {
  const payload = Buffer.alloc(20, 0);
  payload.writeInt32LE(version, 0);
  payload.writeInt32LE(external, 4);
  payload.writeInt32LE(nameIdx, 8);
  payload.writeInt32LE(dataIdx, 12);
  payload.writeInt32LE(dataSize, 16);
  return payload;
}

function soundLayerPayload({ headerVersion = 0, version = 2, sound = -1, data = -1, numSources = 0 } = {}) {
  const payload = Buffer.alloc(40, 0);
  payload.writeInt32LE(headerVersion, 0);
  payload.writeInt32LE(9, 4);
  payload.writeInt32LE(0, 8);
  payload.writeInt32LE(version, 12);
  payload.writeInt32LE(numSources, 16);
  payload.writeInt32LE(data, 20);
  payload.writeInt32LE(sound, 24);
  return payload; // m_aName[3] stays zero-filled
}

// Minimal map carrying embedded sounds; templates optionally get one group.
function makeSoundMap({ sounds = [], withGroup = false, gameplay = false } = {}) {
  const raw = [];
  const layers = [];
  // Targets need a gameplay tiles layer; templates must not carry one.
  if (gameplay) {
    const gameData = Buffer.alloc(16, 0x06);
    raw.push({ c: null, usize: 16, p: gameData, dirty: true });
    layers.push({ id: 0, payload: tilesLayerPayload({ tileFlags: 1, image: -1, data: 0 }) });
  }
  const quadsPlain = Buffer.alloc(152, 0); // one zeroed quad block
  quadsPlain.writeInt32LE(-1, 136); // m_PosEnv -> none
  quadsPlain.writeInt32LE(-1, 144); // m_ColorEnv -> none
  const quadsDataIdx = raw.length;
  raw.push({ c: null, usize: 152, p: quadsPlain, dirty: true });
  const soundItems = sounds.map((spec, i) => {
    const nameBuf = Buffer.alloc(Buffer.byteLength(spec.name) + 1, 0);
    Buffer.from(spec.name, 'utf8').copy(nameBuf, 0);
    const nameIdx = raw.length;
    raw.push({ c: null, usize: nameBuf.length, p: nameBuf, dirty: true });
    let dataIdx = -1;
    if (!spec.external) {
      dataIdx = raw.length;
      const dataBuf = Buffer.from(spec.data);
      raw.push({ c: null, usize: dataBuf.length, p: dataBuf, dirty: true });
    }
    return {
      id: i,
      payload: soundPayload({
        external: spec.external ? 1 : 0,
        nameIdx,
        dataIdx,
        dataSize: spec.external ? 0 : Buffer.byteLength(spec.data),
      }),
    };
  });
  // Quads layers are always visual, so the template passes the importable-layer
  // check without dragging an image into the fixture.
  layers.push({ id: layers.length, payload: quadsLayerPayload({ numQuads: 1, data: quadsDataIdx, image: -1 }) });
  const types = [
    { type: 0, items: [{ id: 0, payload: u32(2) }] },
    { type: 5, items: layers },
  ];
  if (soundItems.length > 0) types.push({ type: 7, items: soundItems });
  if (withGroup) types.push({ type: 4, items: [{ id: 0, payload: groupPayload({ start: 0, num: 1 }) }] });
  return buildMap({ types, raw });
}

// Decode embedded sounds from a written file: the name lives at m_SoundName@8.
function readSounds(file) {
  const t = file.getType(7);
  if (!t) return [];
  const out = [];
  for (let i = 0; i < t.num; i++) {
    const item = file.getItem(t.start + i);
    const p = Buffer.from(item.data instanceof ArrayBuffer ? new Uint8Array(item.data) : item.data);
    const nameIdx = p.readInt32LE(8);
    const dataIdx = p.readInt32LE(12);
    const name = nameIdx >= 0 ? readRawPlain(file, nameIdx).toString('utf8').replace(/\0+$/, '') : '';
    const data = dataIdx >= 0 ? readRawPlain(file, dataIdx) : null;
    out.push({ name, data });
  }
  return out;
}

// Template whose only visual layer sits on an EXTERNAL (mapres) image: the
// merge must import the image item with External=1 and no data block instead
// of rejecting the template as having no importable visual layers.
function makeExternalImageTemplate({ imageName = 'grass' } = {}) {
  const name = Buffer.from(`${imageName}\x00`);
  const quadsPlain = Buffer.alloc(152, 0); // one zeroed quad block
  quadsPlain.writeInt32LE(-1, 136); // m_PosEnv -> none
  quadsPlain.writeInt32LE(-1, 144); // m_ColorEnv -> none
  const types = [
    { type: 0, items: [{ id: 0, payload: u32(2) }] },
    { type: 2, items: [{ id: 0, payload: imagePayload({ width: 16, height: 16, external: 1, nameIdx: 0, dataIdx: -1 }) }] },
    { type: 4, items: [{ id: 0, payload: groupPayload({ start: 0, num: 1 }) }] },
    { type: 5, items: [{ id: 0, payload: quadsLayerPayload({ numQuads: 1, data: 1, image: 0 }) }] },
  ];
  return buildMap({
    types,
    raw: [
      { c: gzCompress(name), usize: name.length, dirty: false },
      { c: gzCompress(quadsPlain), usize: quadsPlain.length, dirty: false },
    ],
  });
}

function makeExclusionTarget() {
  const quadsPlain = Buffer.alloc(152, 0);
  for (let i = 0; i < 4; i++) quadsPlain.writeInt32LE([0, 0, 0, 255][i], 40 + i * 4);
  quadsPlain.writeInt32LE(2, 136); // m_PosEnv -> cloud (kept, shifts 2 -> 1)
  quadsPlain.writeInt32LE(0, 144); // m_ColorEnv -> walk (kept, stays 0)
  const tileData = Buffer.alloc(16, 0); // 2x2 tiles
  const envelopes = [
    { id: 0, payload: envelopePayload({ start: 0, num: 2, name: 'walk' }) },
    { id: 1, payload: envelopePayload({ start: 2, num: 2, name: 'jump' }) },
    { id: 2, payload: envelopePayload({ start: 4, num: 2, name: 'cloud' }) },
  ];
  const points = [
    { id: 0, payload: pointPayload(0, 0, [0, 0, 0, 0]) },
    { id: 1, payload: pointPayload(500, 0, [1024, 0, 0, 0]) },
    { id: 2, payload: pointPayload(0, 0, [0, 0, 0, 0]) },
    { id: 3, payload: pointPayload(500, 0, [2048, 0, 0, 0]) },
    { id: 4, payload: pointPayload(0, 0, [0, 0, 0, 0]) },
    { id: 5, payload: pointPayload(500, 0, [4096, 0, 0, 0]) },
  ];
  // Three embedded sounds after the two map blocks; the sound layer below
  // references cloud-sfx (ordinal 2), which shifts to 1 when jump-sfx is cut.
  const soundSpecs = [
    { name: 'walk-sfx', data: Buffer.from('walk-sfx-bytes') },
    { name: 'jump-sfx', data: Buffer.from('jump-sfx-bytes') },
    { name: 'cloud-sfx', data: Buffer.from('cloud-sfx-bytes') },
  ];
  const soundItems = soundSpecs.map((spec, i) => ({
    id: i,
    payload: soundPayload({ nameIdx: 2 + i * 2, dataIdx: 3 + i * 2, dataSize: spec.data.length }),
  }));
  const raw = [
    { c: null, usize: quadsPlain.length, p: quadsPlain, dirty: true },
    { c: null, usize: tileData.length, p: tileData, dirty: true },
  ];
  for (const spec of soundSpecs) {
    const nameBuf = Buffer.alloc(Buffer.byteLength(spec.name) + 1, 0);
    Buffer.from(spec.name, 'utf8').copy(nameBuf, 0);
    raw.push({ c: null, usize: nameBuf.length, p: nameBuf, dirty: true });
    raw.push({ c: null, usize: spec.data.length, p: spec.data, dirty: true });
  }
  const layers = [
    { id: 0, payload: tilesLayerPayload({ tileFlags: 1, image: -1, data: 1, colorEnv: 1 }) },
    { id: 1, payload: quadsLayerPayload({ numQuads: 1, data: 0, image: -1 }) },
    { id: 2, payload: soundLayerPayload({ sound: 2 }) }, // m_Sound -> cloud-sfx
  ];
  return buildMap({
    types: [
      { type: 0, items: [{ id: 0, payload: u32(2) }] },
      { type: 3, items: envelopes },
      { type: 6, items: points },
      { type: 7, items: soundItems },
      { type: 5, items: layers },
    ],
    raw,
  });
}

function makeGameTemplate() {
  const gameData = Buffer.alloc(16, 0x06);
  return buildMap({
    types: [
      { type: 0, items: [{ id: 0, payload: u32(2) }] },
      { type: 5, items: [{ id: 0, payload: tilesLayerPayload({ tileFlags: 1, image: -1, data: 0 }) }] },
    ],
    raw: [
      { c: gzCompress(gameData), usize: gameData.length, dirty: false },
    ],
  });
}

function makeTargetOneGroup() { return makeTarget({ groups: 'one' }); }

function makeTemplate({ imageName = 'template.png', animationName = 'jump', animatedValue = 1024, duplicateNamedImage = false, bezierPoints = false, bezier = false, prefixEnvelope = false, invalidAnimationRange = false, nonOrdinalEnvelopeId = false } = {}) {
  const rgba = Buffer.alloc(32 * 32 * 4, 0x07);
  const name = Buffer.from(`${imageName}\x00`);
  const tilesData = Buffer.alloc(16, 0x04);
  const quadsData = Buffer.alloc(304, 0x05);
  const templateEnvelopeOrdinal = prefixEnvelope ? 1 : 0;
  const templateEnvelopeRef = nonOrdinalEnvelopeId ? 9 : templateEnvelopeOrdinal;
  for (const base of [0, 152]) {
    quadsData.writeInt32LE(templateEnvelopeRef, base + 136); // m_PosEnv
    quadsData.writeInt32LE(templateEnvelopeRef, base + 144); // m_ColorEnv
  }
  const curve = (bezier || bezierPoints) ? 5 : 0;
  const envpoints = prefixEnvelope ? [
    pointPayload(0, 0, [0, 0, 0, 0]),
    pointPayload(500, 0, [512, 0, 0, 0]),
    pointPayload(0, 0, [0, 0, 0, 0]),
    pointPayload(500, 0, [animatedValue, 2048, 4096, 8192]),
  ] : [
    pointPayload(0, 0, [0, 0, 0, 0]),
    pointPayload(500, curve, [animatedValue, 2048, 4096, 8192]),
  ];
  // An invalid range must still merge: DDNet keeps the source envelope and
  // the quads that reference it (unusual start/num and all), so the merge
  // appends it instead of rejecting the whole template.
  const envelopeItem = envelopePayload({ start: invalidAnimationRange ? 99 : 0, num: 2, name: animationName });
  const types = [
    { type: 0, items: [{ id: 0, payload: u32(2) }] },
    { type: 2, items: [{ id: 0, payload: imagePayload({ width: 32, height: 32, nameIdx: 0, dataIdx: 1 }) }] },
    { type: 4, items: [{ id: 0, payload: groupPayload({ start: 0, num: 2 }) }] },
    { type: 5, items: [
      { id: 0, payload: tilesLayerPayload({ tileFlags: 0, width: 2, height: 2, colorEnv: templateEnvelopeRef, image: 0, data: 2 }) },
      { id: 1, payload: quadsLayerPayload({ numQuads: 2, data: 3, image: 0 }) },
    ] },
    { type: 3, items: prefixEnvelope
      ? [
          { id: 0, payload: envelopePayload({ start: 0, num: 2, name: 'walk' }) },
          { id: 1, payload: envelopePayload({ start: 2, num: 2, name: animationName }) },
        ]
      : [{ id: nonOrdinalEnvelopeId ? 9 : 0, payload: envelopeItem }] },
    { type: 6, items: [{ id: 0, payload: Buffer.concat(envpoints) }] },
  ];
  if (bezier) {
    // Non-zero tangents: identical point bytes must NOT be shared with a
    // baseline whose rendered curve differs (no block / other tangents).
    const block = Buffer.alloc(64 * 2);
    block.fill(0x7e, 0, 64);
    block.fill(0x7f, 64, 128);
    types.push({ type: 0xfffe, items: [{ id: 0, payload: block }] });
    types.push({ type: 0xffff, items: [{ id: 0xfffe, payload: uuidRecordPayload(0x66666666) }] });
  }
  return buildMap({
    types,
    raw: [
      { c: gzCompress(name), usize: name.length, dirty: false },
      { c: gzCompress(rgba), usize: rgba.length, dirty: false },
      { c: gzCompress(tilesData), usize: tilesData.length, dirty: false },
      { c: gzCompress(quadsData), usize: quadsData.length, dirty: false },
    ],
  });
}

// ── Parse a merged .map through the repo's own reader (Zlib in vm) ─────────────

function loadReader() {
  const context = vm.createContext({
    console, DataView, Uint8Array, Uint16Array, Uint32Array, Int32Array,
    TwDataFile: null,
  });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'vendor/ddnet-map/zlib.min.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'vendor/ddnet-map/dataviewext.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'vendor/ddnet-map/twdatafile.js'), 'utf8'), context);
  return { context, TwDataFile: context.TwDataFile };
}

function parseMap(buf) {
  const { context, TwDataFile } = loadReader();
  const data = new Uint8Array(buf).buffer;
  const file = new TwDataFile('test', data);
  if (!file.parse()) throw new Error('merged map did not parse');
  return { file, context };
}

function readRawPlain(file, index) {
  const plain = file.getData(index);
  if (plain == null) throw new Error('raw block ' + index + ' missing');
  return Buffer.from(plain instanceof ArrayBuffer ? new Uint8Array(plain) : plain);
}

// ── PHP wasm harness ───────────────────────────────────────────────────────────

test('fixture invariants: hand-built DDNet fixtures parse with the repo reader', () => {
  const cases = [
    ['target', makeTarget()],
    ['target one-group', makeTargetOneGroup()],
    ['target no groups', makeTarget({ noGroups: true })],
    ['target with envelopes', makeTarget({ withEnvelopes: true })],
    ['template', makeTemplate()],
    ['game-only template', makeGameTemplate()],
  ];
  for (const [label, bytes] of cases) {
    const { file } = parseMap(bytes);
    const layers = file.getType(5);
    assert.ok(layers && layers.num === 2 || (label === 'game-only template' && layers.num === 1), `${label}: layer table present`);
    const images = file.getType(2);
    if (label !== 'game-only template') {
      assert.ok(images && images.num === 1, `${label}: one image`);
    }
    const rawCount = file.numRawData;
    assert.ok(rawCount > 0, `${label}: raw table non-empty`);
    // Every raw block decompresses to the buffer it was built from.
    for (let i = 0; i < rawCount; i++) {
      assert.ok(readRawPlain(file, i).length > 0, `${label}: raw block ${i} decompresses`);
    }
  }
  const { file: tpl } = parseMap(makeTemplate());
  // Template: image width/height 32, 2 layers (tiles + quads), 1 group, 1 envelope + 1 points item.
  const tplImage = tpl.getItem(tpl.getType(2).start + 0);
  assert.equal(Buffer.from(tplImage.data instanceof ArrayBuffer ? new Uint8Array(tplImage.data) : tplImage.data).readInt32LE(4), 32);
  const tplGroups = tpl.getType(4);
  const tplGroup = tpl.getItem(tplGroups.start + 0);
  const tplGroupPayload = Buffer.from(tplGroup.data instanceof ArrayBuffer ? new Uint8Array(tplGroup.data) : tplGroup.data);
  assert.equal(tplGroupPayload.readInt32LE(20), 0, 'template group starts at layer 0');
  assert.equal(tplGroupPayload.readInt32LE(24), 2, 'template group covers two layers');
  const tplEnvelopes = tpl.getType(3);
  assert.ok(tplEnvelopes && tplEnvelopes.num === 1, 'template has one envelope');
  const tplPoints = tpl.getType(6);
  assert.ok(tplPoints && tplPoints.num === 1, 'template packs envelope points into one type-6 item');
  assert.equal(tpl.getItem(tplPoints.start).size, 48, 'the packed item holds both 24-byte points');
});

test('map template merge runs in the PHP wasm harness', { skip: !PHP ? '@php-wasm/node не установлен' : false }, async (t) => {
  const target = makeTarget();
  const targetOneGroup = makeTargetOneGroup();
  const template = makeTemplate();
  const collidingAnimationTemplate = makeTemplate({ animationName: 'walk', animatedValue: 8192 });
  const lowerPriorityAnimationTemplate = makeTemplate({ animationName: 'walk', animatedValue: 4096 });
  const identicalAnimationTemplate = makeTemplate({ animationName: 'walk', animatedValue: 1024 });
  const offsetAnimationTemplate = makeTemplate({ animationName: 'sleigh', animatedValue: 8192, prefixEnvelope: true });
  const unusualRangeTemplate = makeTemplate({ animationName: 'odd-range', invalidAnimationRange: true });
  const nonOrdinalIdTemplate = makeTemplate({ animationName: 'id-ref', nonOrdinalEnvelopeId: true });
  const collidingImageTemplate = makeTemplate({ imageName: 'target.png' });
  const noGroups = makeTarget({ noGroups: true });
  const envelopeTarget = makeTarget({ withEnvelopes: true, withBaseQuad: true });
  const externalTarget = makeTarget({ imageName: 'template.png', imageExternal: 1, imageDataIdx: -1 });
  const gameTemplate = makeGameTemplate();
  const sharedTemplate = makeTemplate({ animationName: 'walk' });
  const exclusionTarget = makeExclusionTarget();
  const soundTarget = makeSoundMap({
    sounds: [
      { name: 'click', data: 'AAAA' },
      { name: 'music', data: 'BBBB' },
    ],
    gameplay: true,
  });
  const soundTemplate = makeSoundMap({
    sounds: [
      { name: 'click', data: 'AAAA' }, // byte-identical base sound -> shared
      { name: 'shoot', data: 'CCCC' }, // new -> appended
      { name: 'music', data: 'DDDD' }, // same name, different audio -> appended
      { name: 'opus', external: true }, // external -> skipped
    ],
    withGroup: true,
  });
  // Build-path plugins: the low-priority one appends 'shoot' v1 first, then
  // the high-priority one (replaceNamedAssets) must overwrite it with v2.
  const soundTemplateHigh = makeSoundMap({ sounds: [{ name: 'shoot', data: 'shoot-v2' }], withGroup: true });
  const soundTemplateLow = makeSoundMap({ sounds: [{ name: 'shoot', data: 'shoot-v1' }], withGroup: true });
  const externalImageTemplate = makeExternalImageTemplate();
  // Target whose own base image is the same external mapres reference.
  const grassExternalTarget = makeTarget({ imageName: 'grass', imageExternal: 1, imageDataIdx: -1 });
  const bezierTemplate = makeTemplate({ bezier: true });
  const bezierPointsTemplate = makeTemplate({ bezierPoints: true });
  const bezierTarget = makeTarget({ withEnvelopes: true, withBaseQuad: true, withBezier: true });
  const bezierPointsTarget = makeTarget({ withEnvelopes: true, withBaseQuad: true, bezierPoints: true });

  const runtime = await loadNodeRuntime('8.3', { emscriptenOptions: { processId: 1 } });
  const php = new PHP(runtime);
  t.after(() => { try { php.exit(); } catch {} });
  php.mkdir('/studio');
  php.mkdir('/studio/api');
  php.mkdir('/studio/fixtures');
  for (const file of ['map-datafile.php', 'map-theme-lib.php', 'map-template-lib.php']) {
    php.writeFile(`/studio/api/${file}`, fs.readFileSync(path.join(ROOT, 'api', file), 'utf8'));
  }
  php.writeFile('/studio/fixtures/target.map', target);
  php.writeFile('/studio/fixtures/one.map', targetOneGroup);
  php.writeFile('/studio/fixtures/template.map', template);
  php.writeFile('/studio/fixtures/colliding_animation_template.map', collidingAnimationTemplate);
  php.writeFile('/studio/fixtures/lower_priority_animation_template.map', lowerPriorityAnimationTemplate);
  php.writeFile('/studio/fixtures/identical_animation_template.map', identicalAnimationTemplate);
  php.writeFile('/studio/fixtures/offset_animation_template.map', offsetAnimationTemplate);
  php.writeFile('/studio/fixtures/unusual_range_template.map', unusualRangeTemplate);
  php.writeFile('/studio/fixtures/non_ordinal_id_template.map', nonOrdinalIdTemplate);
  php.writeFile('/studio/fixtures/colliding_image_template.map', collidingImageTemplate);
  php.writeFile('/studio/fixtures/no_groups.map', noGroups);
  php.writeFile('/studio/fixtures/envelope_target.map', envelopeTarget);
  php.writeFile('/studio/fixtures/external_target.map', externalTarget);
  php.writeFile('/studio/fixtures/game_template.map', gameTemplate);
  php.writeFile('/studio/fixtures/shared_template.map', sharedTemplate);
  php.writeFile('/studio/fixtures/bezier_template.map', bezierTemplate);
  php.writeFile('/studio/fixtures/bezier_points_template.map', bezierPointsTemplate);
  php.writeFile('/studio/fixtures/bezier_target.map', bezierTarget);
  php.writeFile('/studio/fixtures/bezier_points_target.map', bezierPointsTarget);
  php.writeFile('/studio/fixtures/exclusion_target.map', exclusionTarget);
  php.writeFile('/studio/fixtures/sound_target.map', soundTarget);
  php.writeFile('/studio/fixtures/sound_template.map', soundTemplate);
  php.writeFile('/studio/fixtures/sound_template_high.map', soundTemplateHigh);
  php.writeFile('/studio/fixtures/sound_template_low.map', soundTemplateLow);
  php.writeFile('/studio/fixtures/external_image_template.map', externalImageTemplate);
  php.writeFile('/studio/fixtures/grass_external_target.map', grassExternalTarget);

  const { text } = await php.run({
    code: `<?php
      class EditorUserError extends RuntimeException {}
      require_once '/studio/api/map-template-lib.php';
      $target = file_get_contents('/studio/fixtures/target.map');
      $one = file_get_contents('/studio/fixtures/one.map');
      $template = file_get_contents('/studio/fixtures/template.map');
      $collidingAnimationTemplate = file_get_contents('/studio/fixtures/colliding_animation_template.map');
      $lowerPriorityAnimationTemplate = file_get_contents('/studio/fixtures/lower_priority_animation_template.map');
      $identicalAnimationTemplate = file_get_contents('/studio/fixtures/identical_animation_template.map');
      $offsetAnimationTemplate = file_get_contents('/studio/fixtures/offset_animation_template.map');
      $unusualRangeTemplate = file_get_contents('/studio/fixtures/unusual_range_template.map');
      $nonOrdinalIdTemplate = file_get_contents('/studio/fixtures/non_ordinal_id_template.map');
      $collidingImageTemplate = file_get_contents('/studio/fixtures/colliding_image_template.map');
      $noGroups = file_get_contents('/studio/fixtures/no_groups.map');
      $envelopeTarget = file_get_contents('/studio/fixtures/envelope_target.map');
      $externalTarget = file_get_contents('/studio/fixtures/external_target.map');
      $gameTemplate = file_get_contents('/studio/fixtures/game_template.map');
      $sharedTemplate = file_get_contents('/studio/fixtures/shared_template.map');
      $bezierTemplate = file_get_contents('/studio/fixtures/bezier_template.map');
      $bezierPointsTemplate = file_get_contents('/studio/fixtures/bezier_points_template.map');
      $bezierTarget = file_get_contents('/studio/fixtures/bezier_target.map');
      $bezierPointsTarget = file_get_contents('/studio/fixtures/bezier_points_target.map');
      $exclusionTarget = file_get_contents('/studio/fixtures/exclusion_target.map');
      $soundTarget = file_get_contents('/studio/fixtures/sound_target.map');
      $soundTemplate = file_get_contents('/studio/fixtures/sound_template.map');
      $soundTemplateHigh = file_get_contents('/studio/fixtures/sound_template_high.map');
      $soundTemplateLow = file_get_contents('/studio/fixtures/sound_template_low.map');
      $externalImageTemplate = file_get_contents('/studio/fixtures/external_image_template.map');
      $grassExternalTarget = file_get_contents('/studio/fixtures/grass_external_target.map');
      $cases = [];
      $errors = [];
      function try_case($name, callable $fn) {
          global $cases, $errors;
          try {
              $cases[$name] = $fn();
          } catch (Throwable $e) {
              $errors[$name] = $e->getMessage();
          }
      }
      try_case('bottom', function () use ($target, $template) { $r = map_template_apply_bytes($target, $template, 'bottom', null); return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']]; });
      try_case('clean_revert', function () use ($target, $template) {
          $current = map_template_apply_bytes($target, $template, 'bottom', null)['bytes'];
          $r = map_theme_build($current, $target, null, static fn(string $file): array => ['width' => 1, 'height' => 1, 'rgba' => str_repeat("\\0", 4)]);
          return ['bytes' => base64_encode($r['bytes']), 'baseline_bytes' => base64_encode($r['baseline_bytes'])];
      });
      try_case('top', function () use ($target, $template) { $r = map_template_apply_bytes($target, $template, 'top', null); return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']]; });
      try_case('above', function () use ($target, $template) { $r = map_template_apply_bytes($target, $template, 'above', 0); return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']]; });
      try_case('below0', function () use ($target, $template) { $r = map_template_apply_bytes($target, $template, 'below', 1); return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']]; });
      try_case('straddle', function () use ($one, $template) { $r = map_template_apply_bytes($one, $template, 'above', 0); return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']]; });
      try_case('no_groups', function () use ($noGroups, $template) { $r = map_template_apply_bytes($noGroups, $template, 'bottom', null); return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']]; });
      try_case('err_ordinal_range', function () use ($target, $template) { $r = map_template_apply_bytes($target, $template, 'above', 5); return $r; });
      try_case('err_ordinal_negative', function () use ($target, $template) { $r = map_template_apply_bytes($target, $template, 'below', -1); return $r; });
      try_case('err_position', function () use ($target, $template) { $r = map_template_apply_bytes($target, $template, 'anywhere', null); return $r; });
      try_case('animated_target', function () use ($envelopeTarget, $template) { $r = map_template_apply_bytes($envelopeTarget, $template, 'bottom', null); return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']]; });
      try_case('animation_collision', function () use ($envelopeTarget, $collidingAnimationTemplate) { $r = map_template_apply_bytes($envelopeTarget, $collidingAnimationTemplate, 'bottom', null); return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']]; });
      try_case('animation_identical', function () use ($envelopeTarget, $identicalAnimationTemplate) { $r = map_template_apply_bytes($envelopeTarget, $identicalAnimationTemplate, 'bottom', null); return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']]; });
      try_case('animation_nonzero_source_ordinal', function () use ($envelopeTarget, $offsetAnimationTemplate) { $r = map_template_apply_bytes($envelopeTarget, $offsetAnimationTemplate, 'bottom', null); return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']]; });
      try_case('animation_unusual_range', function () use ($envelopeTarget, $unusualRangeTemplate) { $r = map_template_apply_bytes($envelopeTarget, $unusualRangeTemplate, 'bottom', null); return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']]; });
      try_case('animation_non_ordinal_id', function () use ($envelopeTarget, $nonOrdinalIdTemplate) { $r = map_template_apply_bytes($envelopeTarget, $nonOrdinalIdTemplate, 'bottom', null); return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']]; });
      try_case('animation_priority_replace', function () use ($envelopeTarget, $lowerPriorityAnimationTemplate, $collidingAnimationTemplate) {
          $first = map_template_apply_bytes($envelopeTarget, $lowerPriorityAnimationTemplate, 'bottom', null, false, null, 1);
          $r = map_template_apply_bytes($first['bytes'], $collidingAnimationTemplate, 'top', null, true, null, 1);
          return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']];
      });
      try_case('animation_priority_keep', function () use ($envelopeTarget, $lowerPriorityAnimationTemplate, $collidingAnimationTemplate) {
          $first = map_template_apply_bytes($envelopeTarget, $lowerPriorityAnimationTemplate, 'bottom', null, false, null, 1);
          $r = map_template_apply_bytes($first['bytes'], $collidingAnimationTemplate, 'top', null, false, null, 1);
          return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']];
      });
      try_case('theme_animation_priority', function () use ($envelopeTarget, $lowerPriorityAnimationTemplate, $collidingAnimationTemplate) {
          $plugins = [
              ['id' => 'high', 'position' => 'top', 'layerOrdinal' => null, 'sourceBytes' => $collidingAnimationTemplate],
              ['id' => 'low', 'position' => 'bottom', 'layerOrdinal' => null, 'sourceBytes' => $lowerPriorityAnimationTemplate],
          ];
          $r = map_theme_build($envelopeTarget, $envelopeTarget, ['images' => [], 'rules' => []], static fn(string $file): array => ['width' => 1, 'height' => 1, 'rgba' => str_repeat("\\0", 4)], [], [], $plugins);
          return ['bytes' => base64_encode($r['bytes'])];
      });
      try_case('sound_merge', function () use ($soundTarget, $soundTemplate) {
          $r = map_template_apply_bytes($soundTarget, $soundTemplate, 'bottom', null);
          return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']];
      });
      try_case('theme_sound_plugins', function () use ($soundTarget, $soundTemplateHigh, $soundTemplateLow) {
          $plugins = [
              ['id' => 'high', 'position' => 'bottom', 'layerOrdinal' => null, 'sourceBytes' => $soundTemplateHigh],
              ['id' => 'low', 'position' => 'bottom', 'layerOrdinal' => null, 'sourceBytes' => $soundTemplateLow],
          ];
          $r = map_theme_build($soundTarget, $soundTarget, ['images' => [], 'rules' => []], static fn(string $file): array => ['width' => 1, 'height' => 1, 'rgba' => str_repeat(chr(0), 4)], [], [], $plugins);
          return ['bytes' => base64_encode($r['bytes'])];
      });
      try_case('external_only_image', function () use ($target, $externalImageTemplate) {
          $r = map_template_apply_bytes($target, $externalImageTemplate, 'bottom', null);
          return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']];
      });
      try_case('external_image_shared', function () use ($grassExternalTarget, $externalImageTemplate) {
          $r = map_template_apply_bytes($grassExternalTarget, $externalImageTemplate, 'bottom', null);
          return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']];
      });
      try_case('theme_external_image_plugin', function () use ($target, $externalImageTemplate) {
          $plugins = [
              ['id' => 'ext', 'position' => 'bottom', 'layerOrdinal' => null, 'sourceBytes' => $externalImageTemplate],
          ];
          $r = map_theme_build($target, $target, ['images' => [], 'rules' => []], static fn(string $file): array => ['width' => 1, 'height' => 1, 'rgba' => str_repeat(chr(0), 4)], [], [], $plugins);
          return ['bytes' => base64_encode($r['bytes'])];
      });
      try_case('shared_animation', function () use ($envelopeTarget, $sharedTemplate) { $r = map_template_apply_bytes($envelopeTarget, $sharedTemplate, 'bottom', null); return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']]; });
      try_case('bezier_appended', function () use ($envelopeTarget, $bezierTemplate) { $r = map_template_apply_bytes($envelopeTarget, $bezierTemplate, 'bottom', null); return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']]; });
      try_case('bezier_baseline_guard', function () use ($bezierTarget, $bezierPointsTemplate) { $r = map_template_apply_bytes($bezierTarget, $bezierPointsTemplate, 'bottom', null); return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']]; });
      try_case('bezier_template_only', function () use ($bezierPointsTarget, $bezierTemplate) { $r = map_template_apply_bytes($bezierPointsTarget, $bezierTemplate, 'bottom', null); return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']]; });
      try_case('image_collision', function () use ($target, $collidingImageTemplate) { $r = map_template_apply_bytes($target, $collidingImageTemplate, 'bottom', null); return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']]; });
      try_case('animation_names', function () use ($template) { $model = map_theme_model_read($template); $desc = map_theme_describe_map($model); return array_column($desc['animations'], 'name'); });
      try_case('theme_exclusion_remap', function () use ($exclusionTarget) {
          $model = map_theme_model_read($exclusionTarget);
          $beforeDesc = map_theme_describe_map($model);
          $beforeSounds = array_column($beforeDesc['sounds'], 'name');
          $soundLayerKind = '';
          foreach ($beforeDesc['layers'] as $beforeLayer) {
              if (($beforeLayer['layerType'] ?? -1) === 9 || ($beforeLayer['layerType'] ?? -1) === 8) { $soundLayerKind = (string)($beforeLayer['kind'] ?? ''); break; }
          }
          $counts = map_theme_remove_resource_exclusions($model, [], ['1'], ['1']);
          $result = map_theme_model_read(map_theme_model_write($model));
          $envIdx = map_theme_type_index($result, 3);
          $envNames = []; $envStarts = [];
          foreach ($result['types'][$envIdx]['items'] as $item) {
              $envNames[] = map_theme_envelope_name((string)$item['payload']);
              $envStarts[] = [ddnet_i32($item['payload'], 8), ddnet_i32($item['payload'], 12)];
          }
          $quadPlain = map_theme_raw_plain($result, 0);
          $quadRefs = [ddnet_i32($quadPlain, 136), ddnet_i32($quadPlain, 144)];
          $tileColor = null;
          $soundRef = null;
          $layerIdx = map_theme_type_index($result, 5);
          foreach ($result['types'][$layerIdx]['items'] as $layerItem) {
              $payload = (string)$layerItem['payload'];
              if ($tileColor === null && strlen($payload) >= 52 && ddnet_i32($payload, 4) === 2) { $tileColor = ddnet_i32($payload, 44); }
              if ($soundRef === null && strlen($payload) >= 28 && (ddnet_i32($payload, 4) === 9 || ddnet_i32($payload, 4) === 8)) { $soundRef = ddnet_i32($payload, 24); }
          }
          $afterSounds = array_column(map_theme_describe_map($result)['sounds'], 'name');
          return ['counts' => $counts, 'envNames' => $envNames, 'envStarts' => $envStarts, 'quadRefs' => $quadRefs, 'tileColor' => $tileColor, 'beforeSounds' => $beforeSounds, 'afterSounds' => $afterSounds, 'soundLayerKind' => $soundLayerKind, 'soundRef' => $soundRef];
      });
      try_case('external_image_replaced', function () use ($externalTarget, $template) { $r = map_template_apply_bytes($externalTarget, $template, 'bottom', null); return ['bytes' => base64_encode($r['bytes']), 'info' => $r['info']]; });
      try_case('err_no_visual', function () use ($target, $gameTemplate) { $r = map_template_apply_bytes($target, $gameTemplate, 'bottom', null); return $r; });
      echo json_encode(['cases' => $cases, 'errors' => $errors], JSON_UNESCAPED_UNICODE);
      `,
  });

  assert.ok(text.trim() !== '', 'PHP harness produced no output');
  const { cases, errors } = JSON.parse(text);
  for (const name of ['bottom', 'top', 'above', 'below0', 'straddle', 'no_groups']) {
    assert.equal(errors[name] ?? null, null, `case ${name}: ${errors[name] ?? ''}`);
    assert.ok(cases[name] && cases[name].bytes, `case ${name}: missing result`);
  }

  // ── Bottom: layers inserted at position 0 ─────────────────────────────────
  {
    const file = caseMap(cases.bottom.bytes);
    const layers = file.getType(5);
    const images = file.getType(2);
    const groups = file.getType(4);
    const envelopes = file.getType(3);
    const points = file.getType(6);
    assert.equal(layers.num, 4, 'bottom: 2 target + 2 template layers');
    assert.equal(images.num, 2, 'bottom: target + template image');
    assert.equal(groups.num, 3, 'bottom: 2 target groups (shifted) + 1 template group');
    assert.equal(envelopes.num, 1, 'bottom: template envelope copied');
    assert.equal(points.num, 1, 'bottom: template envelope points copied as one packed item');
    assert.equal(file.getItem(points.start).size, 48, 'bottom: both template points present in the packed item');
    assert.equal(cases.bottom.info.layers_inserted, 2);
    assert.equal(cases.bottom.info.groups_inserted, 1);
    assert.equal(cases.bottom.info.envelopes_inserted, 1);
    assert.equal(cases.bottom.info.insert_at, 0);
    // The merged file keeps the target's game raw block at index 2.
    assert.equal(readRawPlain(file, 2).equals(Buffer.alloc(16, 0x01)), true, 'game tiles raw block preserved');
    // New layers reference image ordinal 1 (target image is 0, template is 1).
    const newPayload = firstLayerPayload(file, 5, 0);
    assert.equal(newPayload.readInt32LE(52), 1, 'bottom: first new layer uses the appended template image');
    assert.equal(newPayload.readInt32LE(44), 0, 'bottom: tile layer animation is installed at the new envelope ordinal');
    const importedQuadLayer = firstLayerPayload(file, 5, 1);
    const importedQuadData = readRawPlain(file, importedQuadLayer.readInt32LE(20));
    assert.equal(importedQuadData.readInt32LE(136), 0, 'bottom: quad position animation points to the new envelope');
    assert.equal(importedQuadData.readInt32LE(144), 0, 'bottom: quad color animation points to the new envelope');
    assert.equal(firstLayerPayload(file, 3, 0).readInt32LE(8), 0, 'bottom: new envelope points start at the existing point-array end');
    // Target groups shifted below the insertion: start=2 and start=3.
    const gT = groupPayloadFromItem(file, groups, 0);
    const g0 = groupPayloadFromItem(file, groups, 1);
    const g1 = groupPayloadFromItem(file, groups, 2);
    assert.equal(gT.start, 0, 'bottom: template group is first in DDNet draw order');
    assert.equal(gT.num, 2);
    assert.equal(g0.start, 2, 'bottom: game group shifted after template');
    assert.equal(g1.start, 3, 'bottom: visual group shifted after template');
  }

  // ── Top: template appended at the end ─────────────────────────────────────
  {
    const file = caseMap(cases.top.bytes);
    const layers = file.getType(5);
    const groups = file.getType(4);
    assert.equal(layers.num, 4, 'top: 2 target + 2 template layers');
    assert.equal(groups.num, 3, 'top: 2 target groups + 1 template group');
    // Target groups unchanged positions.
    const g0 = groupPayloadFromItem(file, groups, 0);
    const g1 = groupPayloadFromItem(file, groups, 1);
    assert.equal(g0.start, 0);
    assert.equal(g1.start, 1);
    // Template group inserted at position 2.
    const gT = groupPayloadFromItem(file, groups, 2);
    assert.equal(gT.start, 2, 'top: template group at the end');
    assert.equal(gT.num, 2);
    assert.equal(cases.top.info.insert_at, 2);
  }

  // ── Above the game layer (anchor 0): insert at 1 ──────────────────────────
  {
    const file = caseMap(cases.above.bytes);
    const layers = file.getType(5);
    const groups = file.getType(4);
    assert.equal(layers.num, 4);
    assert.equal(groups.num, 3, 'above: 2 target groups + 1 template group');
    const g0 = groupPayloadFromItem(file, groups, 0);
    const gT = groupPayloadFromItem(file, groups, 1);
    const g1 = groupPayloadFromItem(file, groups, 2);
    assert.equal(g0.start, 0, 'above: game group kept first');
    assert.equal(gT.start, 1, 'above: template group follows the game layer');
    assert.equal(gT.num, 2);
    assert.equal(g1.start, 3, 'above: visual group shifted past insertion');
    assert.equal(cases.above.info.insert_at, 1);
    assert.equal(cases.above.info.layerOrdinal, 0);
  }

  // ── Below the visual layer (anchor 1): insert before it ────────────────────
  {
    const file = caseMap(cases.below0.bytes);
    const layers = file.getType(5);
    const groups = file.getType(4);
    assert.equal(layers.num, 4);
    assert.equal(groups.num, 3, 'below0: 2 target groups + 1 template group');
    const g0 = groupPayloadFromItem(file, groups, 0);
    const gT = groupPayloadFromItem(file, groups, 1);
    const g1 = groupPayloadFromItem(file, groups, 2);
    assert.equal(g0.start, 0, 'below0: game group kept');
    assert.equal(gT.start, 1, 'below0: template group inserted before the visual layer');
    assert.equal(g1.start, 3, 'below0: visual group shifted after inserted template');
    assert.equal(cases.below0.info.position, 'below');
    assert.equal(cases.below0.info.layerOrdinal, 1);
    assert.equal(cases.below0.info.insert_at, 1);
  }

  // ── Straddle: one group spanning both target layers is split at 1 ─────────
  {
    const file = caseMap(cases.straddle.bytes);
    const layers = file.getType(5);
    const groups = file.getType(4);
    assert.equal(layers.num, 4, 'straddle: 2 target + 2 template layers');
    // Groups follow their final layer ranges: left, template, right.
    assert.equal(groups.num, 3, 'straddle: original group split + 1 template group');
    const left = groupPayloadFromItem(file, groups, 0);
    const tpl = groupPayloadFromItem(file, groups, 1);
    const right = groupPayloadFromItem(file, groups, 2);
    assert.equal(left.start, 0);
    assert.equal(left.num, 1, 'straddle: left piece is game layer');
    assert.equal(tpl.start, 1);
    assert.equal(tpl.num, 2);
    assert.equal(right.start, 3);
    assert.equal(right.num, 1, 'straddle: right piece is visual layer');
  }

  // ── No-groups target: template's groups insert cleanly ────────────────────
  {
    const file = caseMap(cases.no_groups.bytes);
    const layers = file.getType(5);
    const groups = file.getType(4);
    const images = file.getType(2);
    assert.equal(layers.num, 4, 'no_groups: 2 target + 2 template layers');
    assert.equal(groups.num, 1, 'no_groups: template group (no target groups to shift)');
    const gT = groupPayloadFromItem(file, groups, 0);
    assert.equal(gT.start, 0, 'no_groups: template group covers new layers');
    assert.equal(gT.num, 2);
    assert.equal(images.num, 2, 'no_groups: target + template image');
    assert.equal(cases.no_groups.info.insert_at, 0);
    assert.equal(cases.no_groups.info.layers_inserted, 2);
  }

  // ── Bytes-level invariant: target gameplay raw block content preserved ─────
  // Every merged case must keep the target's game (0x01) and visual (0x02)
  // tiles raw blocks and the target's image bytes unchanged.
  // Target layer slots in the merged file: bottom/no_groups insert at the
  // very start (game at 2, visual at 3), top inserts at the very end (game at
  // 0, visual at 1), other insertion cases land the template in the middle
  // (game at 0, visual at 3).
  const targetGameOffset = { bottom: 2, no_groups: 2, top: 0, above: 0, below0: 0, straddle: 0 };
  const targetVisualOffset = { bottom: 3, no_groups: 3, top: 1, above: 3, below0: 3, straddle: 3 };
  for (const name of ['bottom', 'top', 'above', 'below0', 'straddle', 'no_groups']) {
    const file = caseMap(cases[name].bytes);
    const raw = readRawPlain(file, 2);
    assert.equal(raw.equals(Buffer.alloc(16, 0x01)), true, `${name}: game raw block byte-identical`);
    const raw3 = readRawPlain(file, 3);
    assert.equal(raw3.equals(Buffer.alloc(16, 0x02)), true, `${name}: visual raw block byte-identical`);
    // target image data unchanged at raw index 1
    const imgRaw = readRawPlain(file, 1);
    assert.equal(imgRaw.equals(Buffer.alloc(16 * 16 * 4, 0x03)), true, `${name}: target image raw byte-identical`);
    // The target's game layer keeps whatever image it had (no image) and the
    // visual layer keeps referencing the target image (ordinal 0).
    const gamePayload = firstLayerPayload(file, 5, targetGameOffset[name]);
    assert.equal(gamePayload.readInt32LE(52), -1, `${name}: game layer keeps no image`);
    const visualPayload = firstLayerPayload(file, 5, targetVisualOffset[name]);
    assert.equal(visualPayload.readInt32LE(52), 0, `${name}: visual layer references target image`);
  }

  // ── Template raw blocks appended verbatim (byte-identical to template fixture) ──
  for (const name of ['bottom', 'top', 'above', 'below0', 'straddle', 'no_groups']) {
    const file = caseMap(cases[name].bytes);
    // target raw: 0 name, 1 rgba, 2 game, 3 visual → template raw appended at 4..7
    const tplName = readRawPlain(file, 4);
    assert.equal(tplName.equals(Buffer.from('template.png\x00')), true, `${name}: template name raw block appended verbatim`);
    const tplImagesRgba = readRawPlain(file, 5);
    assert.equal(tplImagesRgba.equals(Buffer.alloc(32 * 32 * 4, 0x07)), true, `${name}: template image raw byte-identical`);
    const tplTiles = readRawPlain(file, 6);
    assert.equal(tplTiles.equals(Buffer.alloc(16, 0x04)), true, `${name}: template tiles data raw block appended verbatim`);
    const tplQuads = readRawPlain(file, 7);
    const expectedTplQuads = Buffer.alloc(304, 0x05);
    for (const base of [0, 152]) {
      expectedTplQuads.writeInt32LE(0, base + 136);
      expectedTplQuads.writeInt32LE(0, base + 144);
    }
    assert.equal(tplQuads.equals(expectedTplQuads), true, `${name}: template quads preserve both 152-byte CQuad records`);
  }

  // ── Insertion-point + raw-block invariant: template image raw stays ordinal 1 ──
  for (const name of ['bottom', 'top', 'above', 'below0', 'straddle', 'no_groups']) {
    const file = caseMap(cases[name].bytes);
    const images = file.getType(2);
    const newImage = file.getItem(images.start + 1);
    const newImageData = Buffer.from(newImage.data instanceof ArrayBuffer ? new Uint8Array(newImage.data) : newImage.data);
    // imagePayload: version@0, width@4, height@8, external@12, nameIdx@16, dataIdx@20
    assert.equal(newImageData.readInt32LE(4), 32, `${name}: template image width preserved`);
    assert.equal(newImageData.readInt32LE(8), 32, `${name}: template image height preserved`);
  }

  // ── Error-path errors ──────────────────────────────────────────────────────
  assert.equal(errors.err_ordinal_range ?? null, 'Слой для позиционирования не найден.', 'above with ordinal 5 must be rejected');
  assert.equal(errors.err_ordinal_negative ?? null, 'Слой для позиционирования не найден.', 'below with ordinal -1 must be rejected');
  assert.equal(errors.err_position ?? null, 'Некорректная позиция слоёв.', 'unknown position must be rejected');
  assert.equal(errors.animated_target ?? null, null, 'target maps with existing animations must accept template animations');
  assert.ok(cases.animated_target?.bytes, 'existing-animation merge must return a map');
  assert.deepEqual(cases.animation_names, ['jump'], 'DDNet IntsToStr animation names are decoded correctly');
  assert.equal(errors.theme_exclusion_remap ?? null, null, `theme exclusion must succeed: ${errors.theme_exclusion_remap ?? ''}`);
  {
    const ex = cases.theme_exclusion_remap;
    assert.deepEqual(ex.envNames, ['walk', 'cloud'], 'excluding an animation removes it and keeps the rest in order');
    assert.deepEqual(ex.envStarts, [[0, 2], [2, 2]], 'kept envelopes rebuild their packed point ranges without gaps');
    assert.deepEqual(ex.quadRefs, [1, 0], 'quad PosEnv follows the shifted ordinal and ColorEnv stays on the kept envelope');
    assert.equal(ex.tileColor, -1, 'tile colour envelope pointing at the removed animation is cleared, not left stale');
    assert.equal(ex.counts.animations, 1, 'one animation counted as removed');
    assert.deepEqual(ex.counts.animation_names, ['jump'], 'removed animation is named in the change log');
    assert.equal(ex.counts.color_env_cleared, 1, 'one colour binding cleared (the tile layer)');
    assert.deepEqual(ex.beforeSounds, ['walk-sfx', 'jump-sfx', 'cloud-sfx'], 'sound names decode from m_SoundName@8, not the audio block');
    assert.equal(ex.soundLayerKind, 'sounds', 'describe recognizes DDNet sound layers');
    assert.equal(ex.counts.sounds, 1, 'the excluded sound item is removed');
    assert.deepEqual(ex.afterSounds, ['walk-sfx', 'cloud-sfx'], 'the remaining sounds keep their names after renumbering');
    assert.equal(ex.soundRef, 1, 'the sound layer reference follows the shifted ordinal (cloud-sfx moved 2 -> 1)');
  }
  const animatedMerged = caseMap(cases.animated_target.bytes);
  assert.equal(animatedMerged.getType(3).num, 2, 'different animation names remain separate after template merge');
  assert.equal(firstLayerPayload(animatedMerged, 5, cases.animated_target.info.insert_at).readInt32LE(44), 1, 'imported tile color animation reference is remapped from the template ordinal');
  const animatedQuadData = readRawPlain(animatedMerged, 7);
  for (const base of [0, 152]) {
    assert.equal(animatedQuadData.readInt32LE(base + 136), 1, 'quad position animation reference is remapped at CQuad::m_PosEnv');
    assert.equal(animatedQuadData.readInt32LE(base + 144), 1, 'quad color animation reference is remapped at CQuad::m_ColorEnv');
    assert.equal(animatedQuadData.readInt32LE(base + 88), 0x05050505, 'quad texture coordinates are never overwritten by animation remapping');
    assert.equal(animatedQuadData.readInt32LE(base + 96), 0x05050505, 'quad texture coordinates are never overwritten by animation remapping');
    assert.equal(animatedQuadData.subarray(base + 40, base + 104).equals(Buffer.alloc(64, 0x05)), true, 'quad RGBA colors are copied unchanged from the template');
  }
  assert.equal(errors.animation_collision ?? null, null, 'same-named but different animation curves must not overwrite target animations');
  const collisionMap = caseMap(cases.animation_collision.bytes);
  assert.equal(collisionMap.getType(3).num, 2, 'a colliding template animation gets its own envelope');
  const originalEnvelope = firstLayerPayload(collisionMap, 3, 0);
  const templateEnvelope = firstLayerPayload(collisionMap, 3, 1);
  assert.equal(originalEnvelope.readInt32LE(8), 0, 'target animation keeps its original point range');
  assert.equal(templateEnvelope.readInt32LE(8), 2, 'template animation points are appended separately');
  assert.equal(packedPoint(collisionMap, 1).readInt32LE(8), 1024, 'target animation point data is unchanged');
  assert.equal(packedPoint(collisionMap, 3).readInt32LE(8), 8192, 'template animation keeps its source curve');
  const targetBaseQuad = readRawPlain(collisionMap, 3);
  assert.deepEqual([0, 1, 2, 3].map(i => targetBaseQuad.readInt32LE(40 + i * 4)), [60, 90, 140, 255], 'base quad RGBA bytes are unchanged');
  assert.equal(targetBaseQuad.readInt32LE(144), 0, 'base quad remains bound to its original envelope');
  const collisionQuad = readRawPlain(collisionMap, 7);
  assert.equal(collisionQuad.readInt32LE(136), 1, 'template quad points to its isolated animation');
  assert.equal(firstLayerPayload(collisionMap, 5, cases.animation_collision.info.insert_at).readInt32LE(44), 1, 'template tile color animation also points to its isolated envelope');
  assert.equal(cases.animation_collision.info.envelopes_added, 1, 'a differing curve is counted as added');
  assert.equal(cases.animation_collision.info.envelopes_shared, 0, 'a differing curve is never counted as shared');

  // ── REPLACED: byte-identical curve is shared, nothing is appended ────────
  {
    assert.equal(errors.shared_animation ?? null, null, `shared animation merge must succeed: ${errors.shared_animation ?? ''}`);
    const info = cases.shared_animation.info;
    assert.equal(info.envelopes_shared, 1, 'identical animation counted as shared');
    assert.equal(info.envelopes_added, 0, 'nothing appended for an identical animation');
    assert.equal(info.envelopes_inserted, 0, 'inserted counts appends only');
    assert.equal(info.points_copied, 2, 'append-all semantics copy the shared template points as an orphan block');
    const sharedMap = caseMap(cases.shared_animation.bytes);
    assert.equal(sharedMap.getType(3).num, 1, 'baseline envelope list stays unchanged');
    const sharedQuadData = readRawPlain(sharedMap, 7);
    for (const base of [0, 152]) {
      assert.equal(sharedQuadData.readInt32LE(base + 136), 0, `shared PosEnv stays on the baseline animation (${base})`);
      assert.equal(sharedQuadData.readInt32LE(base + 144), 0, `shared ColorEnv stays on the baseline animation (${base})`);
    }
    const sharedBaseQuad = readRawPlain(sharedMap, 3);
    assert.equal(sharedBaseQuad.readInt32LE(144), 0, 'baseline quad binding untouched by a shared animation');
  }

  // ── ADDED + Bezier: template tangents re-indexed to the new point slots ──
  {
    assert.equal(errors.bezier_appended ?? null, null, `bezier merge must succeed: ${errors.bezier_appended ?? ''}`);
    const info = cases.bezier_appended.info;
    assert.equal(info.envelopes_added, 1, 'bezier animation counted as added');
    assert.equal(info.envelopes_shared, 0, 'bezier animation not shared');
    const bezierMap = caseMap(cases.bezier_appended.bytes);
    assert.equal(bezierMap.getType(3).num, 2, 'baseline + template animation both present');
    const block = firstLayerPayload(bezierMap, 0xfffe, 0);
    assert.equal(block.length, 64 * 4, 'rebuilt block covers all four merged points');
    const originalBlock = firstLayerPayload(parseMap(makeTemplate({ bezier: true })).file, 0xfffe, 0);
    for (let i = 0; i < 128; i++) {
      assert.equal(block[i], 0, `baseline point slots are zeroed (${i})`);
    }
    for (let i = 0; i < 128; i++) {
      assert.equal(block[128 + i], originalBlock[i], `template tangent byte ${i} lands at its new point index`);
    }
    const ex = firstLayerPayload(bezierMap, 0xffff, 0);
    assert.equal(ex.readInt32LE(0), 0x66666666, 'template UUID record still resolves the bezier block');
    const bezierQuadData = readRawPlain(bezierMap, 7);
    for (const base of [0, 152]) {
      assert.equal(bezierQuadData.readInt32LE(base + 136), 1, `PosEnv binds the appended animation (${base})`);
      assert.equal(bezierQuadData.readInt32LE(base + 144), 1, `ColorEnv binds the appended animation (${base})`);
    }
  }

  // ── Tangent presence differs → no false share; baseline block grows ──────
  {
    assert.equal(errors.bezier_baseline_guard ?? null, null, `bezier baseline guard must succeed: ${errors.bezier_baseline_guard ?? ''}`);
    const info = cases.bezier_baseline_guard.info;
    assert.equal(info.envelopes_shared, 0, 'identical points without identical tangents are not shared');
    assert.equal(info.envelopes_added, 1, 'template animation appended instead');
    const guardMap = caseMap(cases.bezier_baseline_guard.bytes);
    assert.equal(guardMap.getType(3).num, 2, 'both animations preserved');
    const targetBlock = firstLayerPayload(parseMap(makeTarget({ withEnvelopes: true, withBaseQuad: true, withBezier: true })).file, 0xfffe, 0);
    const guardBlock = firstLayerPayload(guardMap, 0xfffe, 0);
    assert.equal(guardBlock.length, 64 * 4, 'baseline block extended to cover appended points');
    for (let i = 0; i < 128; i++) {
      assert.equal(guardBlock[i], targetBlock[i], `baseline tangents preserved (${i})`);
    }
    for (let i = 128; i < 256; i++) {
      assert.equal(guardBlock[i], 0, `appended points get zero tangents (${i})`);
    }
    const baseQuad = readRawPlain(guardMap, 3);
    assert.equal(baseQuad.readInt32LE(144), 0, 'baseline quad keeps its animation');
    const guardQuadData = readRawPlain(guardMap, 7);
    for (const base of [0, 152]) {
      assert.equal(guardQuadData.readInt32LE(base + 144), 1, `template quad binds its own animation (${base})`);
    }
  }

  // ── Template-only tangents: rebuilt block on a tangent-less baseline ─────
  {
    assert.equal(errors.bezier_template_only ?? null, null, `bezier template merge must succeed: ${errors.bezier_template_only ?? ''}`);
    assert.equal(cases.bezier_template_only.info.envelopes_added, 1, 'appended as a new animation');
    const onlyMap = caseMap(cases.bezier_template_only.bytes);
    assert.equal(onlyMap.getType(3).num, 2, 'both animations present');
    const block = firstLayerPayload(onlyMap, 0xfffe, 0);
    const originalBlock = firstLayerPayload(parseMap(makeTemplate({ bezier: true })).file, 0xfffe, 0);
    assert.equal(block.length, 64 * 4, 'rebuilt block covers every point');
    for (let i = 0; i < 128; i++) assert.equal(block[i], 0, `baseline slots zeroed (${i})`);
    for (let i = 0; i < 128; i++) {
      assert.equal(block[128 + i], originalBlock[i], `template tangent byte ${i} preserved at its new index`);
    }
    const onlyQuadData = readRawPlain(onlyMap, 7);
    for (const base of [0, 152]) {
      assert.equal(onlyQuadData.readInt32LE(base + 144), 1, `template quad binds its appended animation (${base})`);
    }
  }

  assert.equal(errors.animation_identical ?? null, null, 'identical named animation curves may safely share the baseline envelope');
  const identicalAnimationMap = caseMap(cases.animation_identical.bytes);
  assert.equal(identicalAnimationMap.getType(3).num, 1, 'identical animation is shared rather than duplicated');
  assert.equal(readRawPlain(identicalAnimationMap, 7).readInt32LE(136), 0, 'template quads reuse the identical baseline animation');
  assert.equal(firstLayerPayload(identicalAnimationMap, 5, cases.animation_identical.info.insert_at).readInt32LE(44), 0, 'template tile layer reuses the identical baseline animation');

  assert.equal(errors.animation_nonzero_source_ordinal ?? null, null, 'template references to nonzero source animation ordinals must merge');
  const nonzeroAnimationMap = caseMap(cases.animation_nonzero_source_ordinal.bytes);
  assert.equal(nonzeroAnimationMap.getType(3).num, 3, 'both source template envelopes are retained alongside the baseline');
  assert.equal(nonzeroAnimationMap.getType(6).num, 1, 'merged points are packed into a single type-6 item');
  assert.equal(nonzeroAnimationMap.getItem(nonzeroAnimationMap.getType(6).start).size, 144, 'the complete template point array is appended once after target points (6 x 24 B)');
  assert.equal(packedPoint(nonzeroAnimationMap, 3).readInt32LE(8), 512, 'the appended point block preserves source point order and values');
  assert.equal(readRawPlain(nonzeroAnimationMap, 7).readInt32LE(136), 2, 'quad position envelope maps the source ordinal 1 to the correct target ordinal');
  assert.equal(readRawPlain(nonzeroAnimationMap, 7).readInt32LE(144), 2, 'quad color envelope maps the source ordinal 1 to the correct target ordinal');
  assert.equal(firstLayerPayload(nonzeroAnimationMap, 3, 1).readInt32LE(8), 2, 'conflicting first template envelope starts after baseline points');
  assert.equal(firstLayerPayload(nonzeroAnimationMap, 3, 2).readInt32LE(8), 4, 'referenced second template envelope starts after baseline and earlier imported points');
  assert.equal(packedPoint(nonzeroAnimationMap, 5).readInt32LE(8), 8192, 'second envelope values are stored at their computed point range');
  assert.equal(firstLayerPayload(nonzeroAnimationMap, 5, cases.animation_nonzero_source_ordinal.info.insert_at).readInt32LE(44), 2, 'tile color envelope maps the source ordinal 1 to the correct target ordinal');

  assert.equal(errors.animation_unusual_range ?? null, null, 'an unusual source point range must not prevent transferring the envelope ordinal');
  const unusualRangeMap = caseMap(cases.animation_unusual_range.bytes);
  assert.equal(readRawPlain(unusualRangeMap, 7).readInt32LE(136), 1, 'quad still maps to its appended envelope when source range is unusual');
  assert.equal(firstLayerPayload(unusualRangeMap, 3, 1).readInt32LE(8), 101, 'source point start is shifted by the target point count without rebuilding');

  assert.equal(errors.animation_non_ordinal_id ?? null, null, 'DDNet item-id animation references are resolved when they differ from source ordinals');
  const nonOrdinalIdMap = caseMap(cases.animation_non_ordinal_id.bytes);
  assert.equal(readRawPlain(nonOrdinalIdMap, 7).readInt32LE(136), 1, 'quad reference by source item ID maps to appended ordinal');
  assert.equal(firstLayerPayload(nonOrdinalIdMap, 5, cases.animation_non_ordinal_id.info.insert_at).readInt32LE(44), 1, 'tile-layer reference by source item ID maps to appended ordinal');

  assert.equal(errors.animation_priority_replace ?? null, null,  'higher-priority plugin animation replacement must merge');
  const priorityReplaceMap = caseMap(cases.animation_priority_replace.bytes);
  assert.equal(priorityReplaceMap.getType(3).num, 2, 'higher-priority animation replaces the imported envelope instead of appending a duplicate');
  assert.equal(firstLayerPayload(priorityReplaceMap, 3, 0).readInt32LE(8), 0, 'baseline animation point range stays intact');
  assert.equal(packedPoint(priorityReplaceMap, 1).readInt32LE(8), 1024, 'baseline animation values stay intact');
  assert.equal(firstLayerPayload(priorityReplaceMap, 3, 1).readInt32LE(8), 4, 'replacement animation gets a new point range on the imported ordinal');
  assert.equal(packedPoint(priorityReplaceMap, 5).readInt32LE(8), 8192, 'higher-priority replacement values are used');
  assert.equal(readRawPlain(priorityReplaceMap, 3).readInt32LE(144), 0, 'replacing an imported animation never redirects the baseline quad');

  assert.equal(errors.animation_priority_keep ?? null, null, 'non-replacing plugin animation merge must succeed');
  const priorityKeepMap = caseMap(cases.animation_priority_keep.bytes);
  assert.equal(priorityKeepMap.getType(3).num, 2, 'non-replacing plugin reuses the imported ordinal');
  assert.equal(firstLayerPayload(priorityKeepMap, 3, 1).readInt32LE(8), 2, 'non-replacing plugin leaves the earlier point range unchanged');
  assert.equal(packedPoint(priorityKeepMap, 3).readInt32LE(8), 4096, 'non-replacing plugin preserves the earlier animation values');

  assert.equal(errors.theme_animation_priority ?? null, null, 'theme composition forwards baseline protection and plugin replacement priority');
  const themeAnimationMap = caseMap(cases.theme_animation_priority.bytes);
  assert.equal(themeAnimationMap.getType(3).num, 2, 'theme composition preserves baseline animation and one winning plugin animation');
  assert.equal(packedPoint(themeAnimationMap, 5).readInt32LE(8), 8192, 'theme composition selects the higher-priority plugin curve');
  assert.equal(readRawPlain(themeAnimationMap, 3).readInt32LE(144), 0, 'theme plugin replacement leaves the baseline quad animation unchanged');

  // ── Sounds merge exactly like images ──────────────────────────────────────
  assert.equal(errors.sound_merge ?? null, null, `sound merge must not fail: ${errors.sound_merge ?? ''}`);
  {
    const sm = caseMap(cases.sound_merge.bytes);
    const smSounds = readSounds(sm);
    assert.deepEqual(smSounds.map((x) => x.name), ['click', 'music', 'shoot', 'music'], 'identical base sound is shared, new and differing sounds are appended, external skipped');
    assert.equal(smSounds[0].data.toString('utf8'), 'AAAA', 'the shared click sound keeps the target audio block');
    assert.equal(smSounds[1].data.toString('utf8'), 'BBBB', 'the baseline music stays untouched');
    assert.equal(smSounds[2].data.toString('utf8'), 'CCCC', 'the appended shoot sound carries the template audio');
    assert.equal(smSounds[3].data.toString('utf8'), 'DDDD', 'the differing music is appended with the template audio');
    assert.equal(cases.sound_merge.info.sounds_merged, 2, 'two template sounds are appended');
    assert.equal(cases.sound_merge.info.sounds_skipped, 1, 'the external sound is skipped');
    assert.equal(cases.sound_merge.info.sounds_skipped_missing ?? 0, 0, 'no sound is dropped for missing name or data');
    assert.equal(cases.sound_merge.info.layers_skipped, 0, 'the template tiles layer is imported');
  }
  assert.equal(errors.theme_sound_plugins ?? null, null, `build with sound plugins must succeed: ${errors.theme_sound_plugins ?? ''}`);
  {
    const tp = caseMap(cases.theme_sound_plugins.bytes);
    const tpSounds = readSounds(tp);
    assert.deepEqual(tpSounds.map((x) => x.name), ['click', 'music', 'shoot'], 'build appends the plugin sound without disturbing the baseline sounds');
    assert.equal(tpSounds[2].data.toString('utf8'), 'shoot-v2', 'the higher-priority plugin replaces the imported sound');
  }

  // ── External (mapres) images import as external ──────────────────────────
  assert.equal(errors.external_only_image ?? null, null, `external-only template must merge: ${errors.external_only_image ?? ''}`);
  {
    const em = caseMap(cases.external_only_image.bytes);
    const emImages = em.getType(2);
    assert.equal(emImages.num, 2, 'the external template image is appended to the target');
    const baseImage = Buffer.from(em.getItem(emImages.start).data);
    const externalImage = Buffer.from(em.getItem(emImages.start + 1).data);
    assert.equal(baseImage.readInt32LE(12), 0, 'the target base image stays embedded');
    assert.equal(externalImage.readInt32LE(12), 1, 'the appended image keeps External=1');
    assert.equal(externalImage.readInt32LE(20), -1, 'the external image carries no data block');
    assert.equal(readRawPlain(em, externalImage.readInt32LE(16)).toString('utf8').replace(/\0+$/, ''), 'grass', 'the external image keeps its mapres name');
    assert.equal(firstLayerPayload(em, 5, cases.external_only_image.info.insert_at).readInt32LE(24), 1, 'the inserted quads layer points at the appended external image');
    assert.equal(cases.external_only_image.info.images_inserted, 1, 'one image reported as inserted');
  }
  assert.equal(errors.external_image_shared ?? null, null, `same-name external image must share: ${errors.external_image_shared ?? ''}`);
  {
    const sh = caseMap(cases.external_image_shared.bytes);
    assert.equal(sh.getType(2).num, 1, 'same-name external images are shared, not duplicated');
    assert.equal(firstLayerPayload(sh, 5, cases.external_image_shared.info.insert_at).readInt32LE(24), 0, 'the layer reuses the target external image ordinal');
    assert.equal(cases.external_image_shared.info.images_inserted, 0, 'nothing to insert when the mapres reference already exists');
  }
  assert.equal(errors.theme_external_image_plugin ?? null, null, `build with an external-image plugin must succeed: ${errors.theme_external_image_plugin ?? ''}`);
  {
    const bp = caseMap(cases.theme_external_image_plugin.bytes);
    const bpImages = bp.getType(2);
    assert.equal(bpImages.num, 2, 'build keeps the plugin-added external image');
    assert.equal(Buffer.from(bp.getItem(bpImages.start + 1).data).readInt32LE(12), 1, 'build output marks the added image external');
  }
  assert.equal(Buffer.from(cases.clean_revert.bytes, 'base64').compare(target), 0, 'clean revert restores the immutable baseline byte-for-byte');
  assert.equal(Buffer.from(cases.clean_revert.baseline_bytes, 'base64').compare(target), 0, 'theme build returns the original baseline without mutating it');
  assert.equal(errors.image_collision ?? null, null, 'same-named different textures are imported without rewriting the target image');
  const imageCollisionMap = caseMap(cases.image_collision.bytes);
  const collisionImageType = imageCollisionMap.getType(2);
  assert.equal(collisionImageType.num, 2, 'same-named template texture receives a separate image ordinal');
  const baseImage = Buffer.from(imageCollisionMap.getItem(collisionImageType.start).data);
  const templateImage = Buffer.from(imageCollisionMap.getItem(collisionImageType.start + 1).data);
  assert.equal(readRawPlain(imageCollisionMap, baseImage.readInt32LE(20))[0], 0x03, 'target texture bytes remain unchanged');
  assert.equal(readRawPlain(imageCollisionMap, templateImage.readInt32LE(20))[0], 0x07, 'template layer uses the template texture bytes');
  assert.equal(firstLayerPayload(imageCollisionMap, 5, 0).readInt32LE(52), 1, 'imported template layer references its isolated texture');

  assert.equal(errors.external_image_replaced ?? null, null, 'an embedded template image does not overwrite an external target image');
  const externalImageMap = caseMap(cases.external_image_replaced.bytes);
  const externalImageType = externalImageMap.getType(2);
  const originalExternalImage = Buffer.from(externalImageMap.getItem(externalImageType.start).data);
  const appendedImage = Buffer.from(externalImageMap.getItem(externalImageType.start + 1).data);
  assert.equal(externalImageType.num, 2, 'external target image and imported texture remain separate');
  assert.equal(originalExternalImage.readInt32LE(12), 1, 'external flag on the base image is preserved');
  assert.equal(originalExternalImage.readInt32LE(20), -1, 'external base image keeps no embedded data');
  assert.equal(appendedImage.readInt32LE(12), 0, 'template texture is embedded separately');
  assert.equal(readRawPlain(externalImageMap, appendedImage.readInt32LE(20))[0], 0x07, 'template layer references its own embedded data');
  assert.equal(firstLayerPayload(externalImageMap, 5, 0).readInt32LE(52), 1, 'template layer refers to appended image ordinal');
  assert.ok((errors.err_no_visual ?? '').toLowerCase().includes('visual') || (errors.err_no_visual ?? '').toLowerCase().includes('визуальных'), 'template with no visual layers must be rejected');
  assert.equal(cases.err_ordinal_range ?? null, null, 'error cases must not produce bytes');
  assert.equal(cases.err_ordinal_negative ?? null, null, 'error cases must not produce bytes');
  assert.equal(cases.err_position ?? null, null, 'error cases must not produce bytes');
  assert.equal(cases.err_no_visual ?? null, null, 'error cases must not produce bytes');
});

// Merged files keep all envelope points in ONE packed type-6 item; index into
// it the way DDNet and the game client do (flat point index × 24 bytes).
function packedPoint(file, index) {
  const t = file.getType(6);
  const item = file.getItem(t.start);
  const buf = Buffer.from(item.data instanceof ArrayBuffer ? new Uint8Array(item.data) : item.data);
  return buf.subarray(index * 24, index * 24 + 24);
}

function firstLayerPayload(file, type, offset) {
  const t = file.getType(type);
  const item = file.getItem(t.start + offset);
  return Buffer.from(item.data instanceof ArrayBuffer ? new Uint8Array(item.data) : item.data);
}

function groupPayloadFromItem(file, groupsType, ordinal) {
  const item = file.getItem(groupsType.start + ordinal);
  const payload = Buffer.from(item.data instanceof ArrayBuffer ? new Uint8Array(item.data) : item.data);
  return { start: payload.readInt32LE(20), num: payload.readInt32LE(24) };
}
