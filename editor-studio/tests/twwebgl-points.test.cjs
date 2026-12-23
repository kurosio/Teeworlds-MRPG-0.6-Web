'use strict';
/**
 * tests/twwebgl-points.test.cjs — the renderer must read envelope points from
 * BOTH type-6 layouts: the canonical DDNet/TW0.6 single packed item and the
 * legacy per-point item list older editor files were written with.
 */
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const ROOT = path.join(__dirname, '..');

const src = fs.readFileSync(path.join(ROOT, 'tests/map-template-merge.test.cjs'), 'utf8');
const helpersSrc = src.slice(0, src.indexOf('\ntest('));
const H = new Function('require', 'module', '__dirname', helpersSrc +
  '\nreturn { buildMap, gzCompress, envelopePayload, pointPayload, u32, imagePayload, groupPayload, tilesLayerPayload, quadsLayerPayload };'
)(require, { exports: {} }, path.join(ROOT, 'tests'));

function group48(start, num) {
  // CMapItemGroup v2: 48 bytes incl. clipping fields (twwebgl.parseMapGroup).
  const b = Buffer.alloc(48);
  b.writeUInt32LE(2, 0);
  b.writeUInt32LE(start, 20);
  b.writeUInt32LE(num, 24);
  return b;
}

function makeMap(type6Items) {
  const rgba = Buffer.alloc(16 * 16 * 4, 3);
  const name = Buffer.from('t.png\x00');
  const quads = Buffer.alloc(152, 5);
  quads.writeInt32LE(0, 136); quads.writeInt32LE(0, 144);
  return H.buildMap({
    types: [
      { type: 0, items: [{ id: 0, payload: H.u32(2) }] },
      { type: 2, items: [{ id: 0, payload: H.imagePayload({ width: 16, height: 16, nameIdx: 0, dataIdx: 1 }) }] },
      { type: 4, items: [{ id: 0, payload: group48(0, 2) }] },
      { type: 5, items: [
        { id: 0, payload: H.tilesLayerPayload({ tileFlags: 1, image: -1, data: 2 }) },
        { id: 1, payload: H.quadsLayerPayload({ numQuads: 1, data: 3, image: -1 }) },
      ] },
      { type: 3, items: [{ id: 0, payload: H.envelopePayload({ start: 0, num: 2, name: 'walk' }) }] },
      { type: 6, items: type6Items },
    ],
    raw: [
      { c: H.gzCompress(name), usize: name.length, dirty: false },
      { c: H.gzCompress(rgba), usize: rgba.length, dirty: false },
      { c: H.gzCompress(Buffer.alloc(16, 4)), usize: 16, dirty: false },
      { c: H.gzCompress(quads), usize: quads.length, dirty: false },
    ],
  });
}

const p0 = H.pointPayload(0, 0, [1, 2, 3, 4]);
const p1 = H.pointPayload(500, 0, [5, 6, 7, 8]);

function loadTw() {
  const context = vm.createContext({
    console, DataView, Uint8Array, Uint16Array, Uint32Array, Int32Array, Float32Array,
    ArrayBuffer, Math, Error, window: { addEventListener() {}, twConfig: {} },
  });
  for (const f of ['zlib.min.js', 'dataviewext.js', 'twdatafile.js', 'twwebgl.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'vendor/ddnet-map', f), 'utf8'), context, { filename: f });
  }
  return context;
}

function runSmoke() {
const ctx = loadTw();
// No WebGL in node: stub GL entry points; parsing must not need a context.
ctx.tw.loadTexture = function () { return {}; };
ctx.tw.gl = new Proxy({}, { get: () => () => ({}) });
const toBuffer = (buf) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
// 1) canonical packed layout (one item with both points)
const packed = new ctx.tw.Map(toBuffer(makeMap([{ id: 0, payload: Buffer.concat([p0, p1]) }])));
assert.equal(packed.envelopePoints.length, 2, 'packed layout: both points parsed');
assert.equal(packed.envelopes.length, 1, 'one envelope');
const res = [1, 1, 1, 1];
ctx.tw.evalEnvelope(packed, 0, 0, res);
assert.equal(res[0], 1 / 1024, 'envelope evaluates the first point value');
// 2) legacy per-item layout (one item per point)
const legacy = new ctx.tw.Map(toBuffer(makeMap([{ id: 0, payload: p0 }, { id: 1, payload: p1 }])));
assert.equal(legacy.envelopePoints.length, 2, 'legacy per-item layout: items concatenated');
console.log('twwebgl points smoke: OK (packed + legacy)');
}

test('twwebgl reads envelope points from packed and legacy type-6 layouts', () => runSmoke());
