#!/usr/bin/env node
/**
 * Dynamic content analyzer for bot/database JSON exports and DDNet maps.
 *
 * There is deliberately no list of shops, maps, bots or coordinates here.  The
 * input itself is the catalogue: records are discovered by their shape, map
 * files are discovered from map/path fields (or --map/--maps-dir), and all
 * relationships are derived from the supplied IDs and coordinates.
 *
 * CLI:
 *   node tools/content-analyzer.mjs --input content.json --format text
 *   node tools/content-analyzer.mjs --input - --map another.map --format json
 *   node tools/content-analyzer.mjs --maps-dir /path/to/maps --format json
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TILE_PX = 32;
const TILE_CENTER_PX = 16;
const DEFAULT_MAX_MAP_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_MAP_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_TILE_CELLS = 100_000_000;

// These are engine tile semantics, not content cases. Unknown tile numbers are
// retained and displayed as tile_<number>, so new engine tiles are not lost.
const ENGINE_TILES = Object.freeze({
  1: 'solid', 2: 'death', 3: 'unhookable', 4: 'fixed_camera',
  5: 'fixed_camera_smooth', 6: 'water', 8: 'player_house',
  11: 'destroyer_projectile', 14: 'world_swapper', 15: 'jail_zone',
  16: 'guild_house', 17: 'auction', 21: 'quest_board', 22: 'swZone',
  23: 'swText', 24: 'swHouseZone', 25: 'swActionZone', 26: 'tele_from',
  27: 'tele_out', 28: 'aether_teleport', 29: 'shop_zone', 30: 'craft_zone',
  32: 'guild_chair', 33: 'chair_lv1', 34: 'chair_lv2', 35: 'chair_lv3',
  38: 'bank_manager', 39: 'fishing_mode', 40: 'casino_action',
  60: 'stop_all', 61: 'stop_single', 62: 'stop_both',
  192: 'armor', 193: 'health', 194: 'shotgun', 195: 'grenade', 196: 'laser',
  197: 'npcWall', 198: 'mobWall', 199: 'plant', 200: 'ore', 201: 'fish',
  208: 'spawn', 209: 'spawnMobs', 210: 'spawnUnknown', 211: 'spawnPrison',
  241: 'rhythm', 242: 'casinoDice', 243: 'casinoRoulette',
});

const MAP_ITEM_TYPE = { GROUP: 4, LAYER: 5, IMAGE: 2 };
const LAYER_TYPE_TILES = 2;
const LAYER_TYPE_QUADS = 3;
const TILESLAYERFLAG_GAME = 1;
const TILESLAYERFLAG_SWITCH = 16;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isBufferJson = (value) => isObject(value) && value.type === 'Buffer' && Array.isArray(value.data);
const isBytes = (value) => Buffer.isBuffer(value) || value instanceof Uint8Array || value instanceof ArrayBuffer || isBufferJson(value);
const toBuffer = (value) => isBufferJson(value) ? Buffer.from(value.data) : Buffer.from(value instanceof ArrayBuffer ? new Uint8Array(value) : value);
const byteLength = (value) => isBufferJson(value) ? value.data.length : (value?.byteLength ?? value?.length ?? 0);
const normKey = (key) => String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
const looksLikeJsonContainer = (value) => typeof value === 'string' && value.length < 2_000_000 && /^\s*[{\[]/.test(value);
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const finiteNumber = (value) => {
  if (value === null || value === undefined || typeof value === 'boolean' || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }
  return null;
};
const scalarId = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  return null;
};
const asArrayBuffer = (value) => {
  if (value instanceof ArrayBuffer) return value;
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
};
const bytesFromBase64 = (value) => {
  if (typeof value !== 'string' || value.trim() === '') throw new Error('Map base64 data is empty');
  const clean = value.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) {
    throw new Error('Map base64 data is invalid');
  }
  const padded = clean + '='.repeat((4 - clean.length % 4) % 4);
  return Buffer.from(padded, 'base64');
};
const mapNameFrom = (value) => {
  if (typeof value !== 'string') return null;
  const clean = value.trim();
  return /\.map$/i.test(clean) ? clean : null;
};
function objectMapReference(source) {
  if (!isObject(source)) return null;
  const entry = Object.entries(source).find(([key, value]) => ['path', 'file', 'filename', 'map', 'mappath', 'mapfile'].includes(normKey(key)) && typeof value === 'string' && value.trim());
  return entry?.[1]?.trim() || null;
}
const tileLabel = (tile) => ENGINE_TILES[tile] || `tile_${tile}`;
const issue = (code, message, severity = 'warn', extra = {}) => ({
  code, message, severity, ...extra,
});

let ddnetRuntime = null;
function getDdnetRuntime() {
  if (ddnetRuntime) return ddnetRuntime;
  const window = {
    twConfig: {}, requestAnimationFrame: () => 0, innerWidth: 800, innerHeight: 600,
    location: { href: 'http://content-analyzer.local/', origin: 'http://content-analyzer.local' },
  };
  const context = vm.createContext({
    window, location: window.location, document: {}, URL,
    console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout,
    Zlib: {
      Inflate: function (compressed) {
        this.decompress = () => new Uint8Array(zlib.inflateSync(Buffer.from(compressed)));
      },
      Deflate: { compress: (plain) => new Uint8Array(zlib.deflateSync(Buffer.from(plain))) },
    },
  });
  for (const file of ['dataviewext.js', 'twdatafile.js', 'twwebgl.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'vendor/ddnet-map', file), 'utf8'), context, { filename: file });
  }
  ddnetRuntime = context;
  return context;
}

function readMapSource(source, options = {}) {
  const baseDir = options.baseDir || process.cwd();
  const maxBytes = options.maxMapBytes || DEFAULT_MAX_MAP_BYTES;
  let bytes;
  let sourcePath = null;
  let label = null;
  if (isBytes(source)) {
    bytes = toBuffer(source);
    label = options.name || 'inline.map';
  } else if (typeof source === 'string') {
    const reference = source.trim();
    sourcePath = path.resolve(baseDir, reference);
    label = path.basename(reference);
  } else if (isObject(source)) {
    label = scalarId(source.name || source.label || source.id) || null;
    const inline = source.base64 ?? (source.encoding === 'base64' ? source.data : null);
    if (inline !== undefined && inline !== null) {
      bytes = bytesFromBase64(inline);
    } else if (isBytes(source.data) || isBytes(source.buffer) || isBytes(source.bytes)) {
      bytes = toBuffer(source.data ?? source.buffer ?? source.bytes);
    } else {
      const reference = objectMapReference(source);
      const mapReference = mapNameFrom(reference) || (typeof reference === 'string' && /\.map$/i.test(reference) ? reference : null);
      if (!mapReference && typeof source.data === 'string' && /\.map$/i.test(source.data.trim())) {
        const dataPath = source.data.trim();
        sourcePath = path.resolve(baseDir, dataPath);
        label = path.basename(dataPath);
      } else if (mapReference) {
        sourcePath = path.resolve(baseDir, mapReference);
        // A database world row may have its own display name; the map's file
        // name is the stable reference used by other records.
        label = path.basename(mapReference);
      } else if (typeof source.data === 'string') {
        bytes = bytesFromBase64(source.data);
      } else {
        const namedReference = mapNameFrom(source.name) || mapNameFrom(source.label) || mapNameFrom(source.id);
        if (!namedReference) throw new Error('Map source has no path or byte data');
        sourcePath = path.resolve(baseDir, namedReference);
        label = path.basename(namedReference);
      }
    }
  } else {
    throw new Error('Map source must be a path, bytes, or an object');
  }
  if (sourcePath) {
    const originalReference = (typeof source === 'string' ? source : String(objectMapReference(source) || '')).trim();
    if (/^https?:\/\//i.test(originalReference)) throw new Error('Remote map URLs are not read by the local analyzer');
    const stat = fs.statSync(sourcePath);
    if (!stat.isFile()) throw new Error(`Map path is not a file: ${sourcePath}`);
    if (stat.size > maxBytes) throw new Error(`Map exceeds the ${maxBytes}-byte limit: ${sourcePath}`);
    bytes = fs.readFileSync(sourcePath);
    label ||= path.basename(sourcePath);
  }
  if (!bytes || bytes.length === 0) throw new Error('Map data is empty');
  if (bytes.length > maxBytes) throw new Error(`Map exceeds the ${maxBytes}-byte limit`);
  const id = scalarId(source?.id) || label || `map-${bytes.length}`;
  return { id, label: label || id, bytes, sourcePath };
}

function decodeTileStream(data, width, height, version, onTile, maxCells = DEFAULT_MAX_TILE_CELLS) {
  const count = width * height;
  if (!Number.isSafeInteger(count) || count < 0 || count > maxCells) {
    throw new RangeError('Invalid or excessive tile-layer dimensions');
  }
  if (!data || data.byteLength < 4 && count > 0) throw new RangeError('Tile data is missing');
  const bytes = new Uint8Array(data);
  if (version >= 4) {
    let source = 0;
    let destination = 0;
    const runs = Math.floor(bytes.byteLength / 4);
    while (destination < count && source < runs) {
      const base = source * 4;
      const index = bytes[base];
      const flags = bytes[base + 1];
      const skip = bytes[base + 2];
      for (let repeat = 0; repeat <= skip && destination < count; repeat += 1) {
        const x = destination % width;
        const y = Math.floor(destination / width);
        onTile({ index, flags, x, y, cell: destination });
        destination += 1;
      }
      source += 1;
    }
    if (destination < count) throw new RangeError('Truncated DDNet RLE tile data');
    return;
  }
  const available = Math.floor(bytes.byteLength / 4);
  if (available < count) throw new RangeError('Truncated tile data');
  for (let cell = 0; cell < count; cell += 1) {
    const base = cell * 4;
    onTile({ index: bytes[base], flags: bytes[base + 1], x: cell % width, y: Math.floor(cell / width), cell });
  }
}

function decodeSwitchTiles(data, width, height, onTile, maxCells = DEFAULT_MAX_TILE_CELLS) {
  const count = width * height;
  if (!Number.isSafeInteger(count) || count < 0 || count > maxCells) {
    throw new RangeError('Invalid or excessive switch-layer dimensions');
  }
  if (!data || data.byteLength < count * 4) throw new RangeError('Truncated switch tile data');
  const bytes = new Uint8Array(data);
  for (let cell = 0; cell < count; cell += 1) {
    const base = cell * 4;
    onTile({ number: bytes[base], type: bytes[base + 1], flags: bytes[base + 2], delay: bytes[base + 3], x: cell % width, y: Math.floor(cell / width), cell });
  }
}

function validateDatafileHeader(bytes, maxUncompressedBytes = DEFAULT_MAX_MAP_UNCOMPRESSED_BYTES) {
  if (bytes.byteLength < 36) throw new RangeError('DDNet header is truncated');
  const view = new DataView(asArrayBuffer(bytes));
  const signature = view.getUint32(0, true);
  if (signature !== 0x41544144 && signature !== 0x44415441) throw new RangeError('Invalid DDNet signature');
  if (view.getUint32(4, true) !== 4) throw new RangeError('Only DDNet datafile v4 is supported');
  const itemTypes = view.getUint32(16, true);
  const items = view.getUint32(20, true);
  const rawData = view.getUint32(24, true);
  const available = bytes.byteLength - 36;
  for (const [count, minimumSize, label] of [[itemTypes, 12, 'item types'], [items, 4, 'items'], [rawData, 8, 'raw data']]) {
    if (!Number.isSafeInteger(count) || count > Math.floor(available / minimumSize)) throw new RangeError(`Invalid ${label} count`);
  }
  const headerEnd = 36 + itemTypes * 12 + items * 4 + rawData * 8;
  const itemSize = view.getUint32(28, true);
  const dataSize = view.getUint32(32, true);
  if (!Number.isSafeInteger(headerEnd) || headerEnd > bytes.byteLength || itemSize > bytes.byteLength || dataSize > bytes.byteLength) {
    throw new RangeError('Invalid DDNet table sizes');
  }
  if (headerEnd + itemSize + dataSize > bytes.byteLength) throw new RangeError('DDNet data extends beyond the file');
  const dataOffsetsStart = 36 + itemTypes * 12 + items * 4;
  const dataSizesStart = dataOffsetsStart + rawData * 4;
  const dataStart = headerEnd + itemSize;
  let uncompressedBytes = 0;
  for (let index = 0; index < rawData; index += 1) {
    const offset = view.getUint32(dataOffsetsStart + index * 4, true);
    const nextOffset = index + 1 < rawData ? view.getUint32(dataOffsetsStart + (index + 1) * 4, true) : dataSize;
    const uncompressedSize = view.getUint32(dataSizesStart + index * 4, true);
    if (offset > dataSize || nextOffset < offset || dataStart + nextOffset > bytes.byteLength) {
      throw new RangeError('Invalid DDNet raw-data bounds');
    }
    if (uncompressedSize > maxUncompressedBytes - uncompressedBytes) throw new RangeError('DDNet uncompressed data exceeds the limit');
    uncompressedBytes += uncompressedSize;
  }
}

/** Parse a DDNet v4 map without creating WebGL textures or GPU buffers. */
export function analyzeMapBuffer(input, source = {}) {
  const runtime = getDdnetRuntime();
  const loaded = isBytes(input) ? { bytes: toBuffer(input), ...source } : readMapSource(input, source);
  const maxTileCells = source.maxTileCells || DEFAULT_MAX_TILE_CELLS;
  const label = loaded.label || loaded.name || loaded.id || 'inline.map';
  const id = loaded.id || label;
  const result = {
    id, name: label, source: loaded.sourcePath ? path.relative(process.cwd(), loaded.sourcePath) : null,
    format: 'DDNet v4', bytes: loaded.bytes.length,
    sha256: (sha256(loaded.bytes)),
    groups: [], layers: [], entities: [], quads: [], images: [], visualTiles: [],
    width_tiles: 0, height_tiles: 0, bounds: null, problems: [],
  };
  let dataFile;
  try {
    validateDatafileHeader(loaded.bytes, source.maxMapUncompressedBytes || DEFAULT_MAX_MAP_UNCOMPRESSED_BYTES);
    dataFile = new runtime.TwDataFile(label, asArrayBuffer(loaded.bytes));
    if (!dataFile.parse()) throw new Error('Invalid DDNet datafile');
  } catch (error) {
    result.problems.push(issue('map_parse_error', `Cannot parse ${label}: ${error.message}`, 'error', { map: id }));
    result.format = 'invalid';
    return result;
  }
  result.format = `DDNet v${dataFile.version}`;
  const itemList = (type) => {
    try {
      const info = dataFile.getType(type);
      if (!info) return [];
      if (!Number.isSafeInteger(dataFile.numItems) || dataFile.numItems < 0 || !Number.isSafeInteger(info.num) || info.num < 0 || info.num > dataFile.numItems || info.start + info.num > dataFile.numItems) {
        throw new RangeError('Invalid item table range');
      }
      return Array.from({ length: info.num }, (_, index) => dataFile.getItem(info.start + index));
    } catch (error) {
      result.problems.push(issue('map_item_error', `Cannot read map item type ${type}: ${error.message}`, 'error', { map: id }));
      return [];
    }
  };
  const groups = itemList(MAP_ITEM_TYPE.GROUP);
  const layers = itemList(MAP_ITEM_TYPE.LAYER);
  const visual = new Map();
  const bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  const addBounds = (layer, group) => {
    const offsetX = Number(group.offsX) || 0;
    const offsetY = Number(group.offsY) || 0;
    bounds.minX = Math.min(bounds.minX, offsetX);
    bounds.minY = Math.min(bounds.minY, offsetY);
    bounds.maxX = Math.max(bounds.maxX, offsetX + layer.width * TILE_PX);
    bounds.maxY = Math.max(bounds.maxY, offsetY + layer.height * TILE_PX);
  };
  const addEntity = (mapLayer, group, tile, x, y, kind, extra = {}) => {
    const pixelX = x * TILE_PX + TILE_CENTER_PX + (Number(group.offsX) || 0);
    const pixelY = y * TILE_PX + TILE_CENTER_PX + (Number(group.offsY) || 0);
    const entity = {
      id: `${id}:layer:${mapLayer.index}:cell:${x},${y}:${kind}`,
      kind, tile, tile_x: x, tile_y: y,
      position: { x: pixelX, y: pixelY }, px: [pixelX, pixelY],
      group: group.index, layer: mapLayer.index, layer_kind: kind === 'switch' ? 'switch' : (mapLayer.type === 'game' ? 'game' : 'entity'),
      ...extra,
    };
    result.entities.push(entity);
  };
  const addVisual = (layer, group, tile, x, y) => {
    const key = String(tile);
    if (!visual.has(key)) visual.set(key, { tile, kind: tileLabel(tile), count: 0, samples: [], min_x: x, max_x: x, min_y: y, max_y: y });
    const entry = visual.get(key);
    entry.count += 1;
    entry.min_x = Math.min(entry.min_x, x); entry.max_x = Math.max(entry.max_x, x);
    entry.min_y = Math.min(entry.min_y, y); entry.max_y = Math.max(entry.max_y, y);
    if (entry.samples.length < 16) entry.samples.push({ x, y, px: [x * TILE_PX + TILE_CENTER_PX + (Number(group.offsX) || 0), y * TILE_PX + TILE_CENTER_PX + (Number(group.offsY) || 0)] });
  };

  groups.forEach((groupItem, groupIndex) => {
    let group;
    try { group = runtime.tw.parseMapGroup(groupItem.data); } catch (error) {
      result.problems.push(issue('map_group_error', `Group ${groupIndex}: ${error.message}`, 'error', { map: id, group: groupIndex }));
      return;
    }
    const groupView = { index: groupIndex, id: groupItem.id, ...group };
    result.groups.push(groupView);
    const groupLayers = layers.slice(Number(group.startLayer) || 0, (Number(group.startLayer) || 0) + (Number(group.numLayers) || 0));
    groupLayers.forEach((layerItem, localIndex) => {
      const layerIndex = (Number(group.startLayer) || 0) + localIndex;
      let common;
      try { common = runtime.tw.parseMapLayer(layerItem.data); } catch (error) {
        result.problems.push(issue('map_layer_error', `Layer ${layerIndex}: ${error.message}`, 'error', { map: id, layer: layerIndex }));
        return;
      }
      if (common.type !== LAYER_TYPE_TILES && common.type !== LAYER_TYPE_QUADS) {
        result.layers.push({ index: layerIndex, group: groupIndex, type: common.type, ignored: true });
        return;
      }
      if (common.type === LAYER_TYPE_QUADS) {
        try {
          const info = runtime.tw.parseMapLayerQuads(layerItem.data);
          const raw = dataFile.getData(info.data);
          const quads = raw ? runtime.tw.parseLayerQuads(raw, info.numQuads) : [];
          const layerView = { index: layerIndex, group: groupIndex, type: 'quads', count: quads.length, image: info.image };
          result.layers.push(layerView);
          quads.forEach((quad, quadIndex) => {
            const points = quad.points.map((point) => ({ x: point.x + (Number(group.offsX) || 0), y: point.y + (Number(group.offsY) || 0) }));
            const center = points.reduce((acc, point) => ({ x: acc.x + point.x / points.length, y: acc.y + point.y / points.length }), { x: 0, y: 0 });
            const quadView = { id: `${id}:layer:${layerIndex}:quad:${quadIndex}`, layer: layerIndex, group: groupIndex, index: quadIndex, points, center, posEnv: quad.posEnv, colorEnv: quad.colorEnv };
            result.quads.push(quadView);
          });
        } catch (error) {
          result.problems.push(issue('map_quad_error', `Layer ${layerIndex}: ${error.message}`, 'error', { map: id, layer: layerIndex }));
        }
        return;
      }
      let info;
      try { info = runtime.tw.parseMapLayerTiles(layerItem.data); } catch (error) {
        result.problems.push(issue('map_layer_error', `Layer ${layerIndex}: ${error.message}`, 'error', { map: id, layer: layerIndex }));
        return;
      }
      if (!Number.isInteger(info.width) || !Number.isInteger(info.height) || info.width <= 0 || info.height <= 0) {
        result.problems.push(issue('map_layer_error', `Layer ${layerIndex} has invalid dimensions`, 'error', { map: id, layer: layerIndex }));
        return;
      }
      const cellCount = info.width * info.height;
      if (!Number.isSafeInteger(cellCount) || cellCount > maxTileCells) {
        result.problems.push(issue('map_tile_error', `Layer ${layerIndex} exceeds the tile-cell limit`, 'error', { map: id, layer: layerIndex }));
        return;
      }
      addBounds(info, group);
      const isSwitch = (info.flags & TILESLAYERFLAG_SWITCH) !== 0 && info.switchData >= 0;
      const isGame = (info.flags & TILESLAYERFLAG_GAME) !== 0 || info.image === -1;
      const layerView = { index: layerIndex, group: groupIndex, type: isSwitch ? 'switch' : (isGame ? 'game' : 'tiles'), width: info.width, height: info.height, version: info.version, flags: info.flags, image: info.image, data: info.data, occupied: 0 };
      result.layers.push(layerView);
      const raw = dataFile.getData(isSwitch ? info.switchData : info.data);
      if (!raw) {
        result.problems.push(issue('map_layer_error', `Layer ${layerIndex} has no tile data`, 'error', { map: id, layer: layerIndex }));
        return;
      }
      try {
        if (isSwitch) {
          decodeSwitchTiles(raw, info.width, info.height, (tile) => {
            if (!tile.type && !tile.number) return;
            layerView.occupied += 1;
            addEntity(layerView, group, tile.type || tile.number, tile.x, tile.y, 'switch', { switch_number: tile.number, switch_type: tile.type, flags: tile.flags, delay: tile.delay });
          }, maxTileCells);
        } else {
          decodeTileStream(raw, info.width, info.height, info.version, (tile) => {
            if (!tile.index && !tile.flags) return;
            layerView.occupied += 1;
            if (isGame) addEntity(layerView, group, tile.index, tile.x, tile.y, tileLabel(tile.index), { flags: tile.flags });
            else addVisual(layerView, group, tile.index, tile.x, tile.y);
          }, maxTileCells);
        }
      } catch (error) {
        result.problems.push(issue('map_tile_error', `Layer ${layerIndex}: ${error.message}`, 'error', { map: id, layer: layerIndex }));
      }
    });
  });
  itemList(MAP_ITEM_TYPE.IMAGE).forEach((item, index) => {
    try {
      const info = runtime.tw.parseMapImage(item.data);
      const rawName = dataFile.getData(info.imageName);
      const name = rawName ? runtime.tw.getCString(rawName) : `image-${index}`;
      result.images.push({ index, id: item.id, name, width: info.width, height: info.height, external: Boolean(info.external), format: info.format });
    } catch (error) {
      result.problems.push(issue('map_image_error', `Image ${index}: ${error.message}`, 'warn', { map: id }));
    }
  });
  result.visualTiles = [...visual.values()].sort((a, b) => a.tile - b.tile);
  if (Number.isFinite(bounds.minX)) {
    result.bounds = { min_px: [bounds.minX, bounds.minY], max_px: [bounds.maxX, bounds.maxY] };
    result.width_tiles = Math.max(0, Math.ceil((bounds.maxX - Math.min(0, bounds.minX)) / TILE_PX));
    result.height_tiles = Math.max(0, Math.ceil((bounds.maxY - Math.min(0, bounds.minY)) / TILE_PX));
  }
  return result;
}

function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

function coordinate(pathValue, unit, x, y) {
  const px = unit === 'tile' ? [x * TILE_PX + TILE_CENTER_PX, y * TILE_PX + TILE_CENTER_PX] : [x, y];
  return {
    path: pathValue, unit, x, y, px,
    tile_x: unit === 'tile' ? x : Math.floor(x / TILE_PX),
    tile_y: unit === 'tile' ? y : Math.floor(y / TILE_PX),
  };
}

function extractCoordinates(record, pathValue = '$') {
  const coordinates = [];
  const problems = [];
  const seen = new Set();
  const add = (unit, xValue, yValue, at) => {
    const x = finiteNumber(xValue); const y = finiteNumber(yValue);
    const key = `${at}:${unit}:${xValue}:${yValue}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (x === null || y === null) {
      problems.push(issue('invalid_coordinate', `Coordinate at ${at} must contain two finite numbers`, 'error', { path: at, resource_path: pathValue }));
      return;
    }
    coordinates.push(coordinate(at, unit, x, y));
  };
  const entries = Object.entries(record);
  const byKey = new Map(entries.map(([key, value]) => [normKey(key), value]));
  const get = (...keys) => keys.map((key) => byKey.get(key)).find((value) => value !== undefined);
  const px = get('px', 'pixels', 'pixel');
  if (Array.isArray(px) && px.length >= 2) add('px', px[0], px[1], `${pathValue}.px`);
  else if (isObject(px) && hasOwn(px, 'x') && hasOwn(px, 'y')) add('px', px.x, px.y, `${pathValue}.px`);
  const tile = get('tile', 'tiles');
  if (Array.isArray(tile) && tile.length >= 2) add('tile', tile[0], tile[1], `${pathValue}.tile`);
  else if (isObject(tile) && hasOwn(tile, 'x') && hasOwn(tile, 'y')) add('tile', tile.x, tile.y, `${pathValue}.tile`);
  const tileX = get('tilex');
  const tileY = get('tiley');
  if (tileX !== undefined || tileY !== undefined) add('tile', tileX, tileY, `${pathValue}.tile`);
  const x = get('x', 'positionx', 'posx');
  const y = get('y', 'positiony', 'posy');
  if (x !== undefined || y !== undefined) add('px', x, y, `${pathValue}.position`);
  for (const key of ['position', 'coordinates', 'coord']) {
    const value = byKey.get(key);
    if (!isObject(value)) continue;
    const nested = extractCoordinates(value, `${pathValue}.${key}`);
    coordinates.push(...nested.coordinates); problems.push(...nested.problems);
  }
  // JSON columns can contain arbitrarily nested position objects. Walk those
  // objects too, but do not re-read the explicit position/px/tile forms above.
  const handled = new Set(['position', 'coordinates', 'coord', 'px', 'tile']);
  for (const [key, value] of entries) {
    if (handled.has(normKey(key))) continue;
    if (isObject(value) && !isBytes(value)) {
      const nested = extractCoordinates(value, `${pathValue}.${key}`);
      coordinates.push(...nested.coordinates); problems.push(...nested.problems);
    } else if (Array.isArray(value)) {
      value.forEach((entry, index) => {
        if (!isObject(entry) || isBytes(entry)) return;
        const nested = extractCoordinates(entry, `${pathValue}.${key}[${index}]`);
        coordinates.push(...nested.coordinates); problems.push(...nested.problems);
      });
    }
  }
  return { coordinates, problems };
}

function hasCoordinateShape(record) {
  const keys = new Set(Object.keys(record).map(normKey));
  return ['x', 'y', 'positionx', 'positiony', 'posx', 'posy', 'px', 'tile', 'tilex', 'tiley', 'position', 'coordinates'].some((key) => keys.has(key));
}
function eligibleIdKey(record, key) {
  const normalized = normKey(key);
  if (['id', 'key', 'code', 'slug', 'uuid', 'guid'].includes(normalized)) return true;
  if (!normalized.endsWith('id')) return false;
  // In a positioned NPC/mob row BotID/WorldID/etc. are references, not the
  // row's primary key. In an unpositioned dictionary they can be the ID.
  if (['targetid', 'refid', 'referenceid', 'givequestid', 'twoworldid'].includes(normalized)) return false;
  if (hasCoordinateShape(record) && ['botid', 'worldid', 'mapid', 'questid', 'itemid', 'shopid'].includes(normalized)) return false;
  return true;
}
function hasIdShape(record) {
  return Object.keys(record).some((key) => eligibleIdKey(record, key) && scalarId(record[key]) !== null);
}
function recordId(record, fallback = null) {
  const entries = Object.entries(record);
  for (const key of ['ID', 'id', 'key', 'code', 'slug', 'uuid', 'guid']) {
    if (hasOwn(record, key) && scalarId(record[key]) !== null) return scalarId(record[key]);
  }
  for (const [key, value] of entries) {
    if (eligibleIdKey(record, key) && scalarId(value) !== null) return scalarId(value);
  }
  if (fallback !== null && fallback !== undefined) return fallback;
  const hasReference = entries.some(([key]) => referenceKey(key));
  if (!hasCoordinateShape(record) || !hasReference) {
    for (const key of ['Name', 'name', 'title', 'label']) {
      if (hasOwn(record, key) && scalarId(record[key]) !== null) return scalarId(record[key]);
    }
  }
  return fallback;
}
function mapLikeForRecord(record) {
  return Object.entries(record).some(([key, value]) => ['map', 'mapfile', 'mappath', 'path', 'file', 'filename'].includes(normKey(key)) && typeof value === 'string' && /\.map$/i.test(value));
}
function recordKind(record, collection, fallbackId) {
  const explicit = Object.entries(record).find(([key, value]) => ['kind', 'resource', 'resourcetype', 'type'].includes(normKey(key)) && typeof value === 'string' && value.trim());
  if (explicit) return explicit[1].trim();
  if (collection && !['root', 'resources', 'records', 'data', 'content'].includes(collection)) return collection;
  if (mapLikeForRecord(record)) return 'world';
  const keys = new Set(Object.keys(record).map(normKey));
  if (keys.has('positionx') && keys.has('radius')) return 'mob';
  if ((keys.has('botid') || keys.has('givequestid')) && keys.has('posx')) return 'npc';
  if (keys.has('positionx') || keys.has('posx')) return 'placed_content';
  if (keys.has('botid')) return 'bot';
  return fallbackId ? 'record' : 'content';
}
function normalizeRecordValue(value, key = '', depth = 0) {
  if (depth > 12) return value;
  const normalized = normKey(key);
  const binary = isBytes(value) || (['base64', 'buffer', 'bytes'].includes(normalized) && typeof value === 'string');
  if (binary) {
    const length = typeof value === 'string' ? value.length : byteLength(value);
    return `[${length} chars/bytes omitted from report]`;
  }
  if (typeof value === 'string' && looksLikeJsonContainer(value)) {
    try { return normalizeRecordValue(JSON.parse(value), key, depth + 1); } catch { /* Keep non-JSON DB text unchanged. */ }
  }
  if (Array.isArray(value)) return value.map((entry) => normalizeRecordValue(entry, key, depth + 1));
  if (isObject(value) && !isBytes(value)) {
    const output = {};
    for (const [childKey, childValue] of Object.entries(value)) output[childKey] = normalizeRecordValue(childValue, childKey, depth + 1);
    return output;
  }
  return value;
}
function publicRecord(record) {
  return isObject(record) && !isBytes(record) ? normalizeRecordValue(record) : record;
}

function collectInput(input) {
  const resources = [];
  const mapCandidates = [];
  const structuralKeys = new Set(['maps', 'position', 'coordinates', 'coord', 'px', 'tile']);
  const genericCollections = new Set(['resources', 'records', 'content', 'data', 'items']);
  const seenResources = new Set();
  const seenMaps = new Set();
  const addResource = (record, resourcePath, collection, fallbackId) => {
    if (!isObject(record)) return;
    const id = recordId(record, fallbackId);
    const key = `${resourcePath}:${id}`;
    if (seenResources.has(key)) return;
    seenResources.add(key);
    resources.push({
      id: id || `record:${resourcePath}`, id_value: id, kind: recordKind(record, collection, id),
      label: scalarId(Object.entries(record).find(([key]) => ['name', 'title', 'label'].includes(normKey(key)))?.[1]) || id || resourcePath,
      path: resourcePath, collection: collection || null, record: publicRecord(record),
    });
  };
  const addMap = (candidate, candidatePath) => {
    if (!candidate) return;
    const key = typeof candidate === 'string' ? candidate : JSON.stringify(candidate, (key, value) => isBytes(value) ? `[${byteLength(value)}:${sha256(toBuffer(value)).slice(0, 16)}]` : value);
    if (seenMaps.has(key)) return;
    seenMaps.add(key); mapCandidates.push({ candidate, path: candidatePath });
  };
  const walk = (node, nodePath, parentKey = null, inMaps = false, fromArray = false) => {
    const parentNorm = normKey(parentKey);
    const mapContext = inMaps || ['map', 'maps', 'mapfile', 'mappath'].includes(parentNorm);
    if (isBytes(node) && !isBufferJson(node)) return;
    if (Array.isArray(node)) {
      node.forEach((value, index) => walk(value, `${nodePath}[${index}]`, parentKey, mapContext, true));
      return;
    }
    if (!isObject(node)) {
      if (mapContext && typeof node === 'string' && mapNameFrom(node)) addMap(mapNameFrom(node), nodePath);
      if (typeof node === 'string' && looksLikeJsonContainer(node)) {
        try {
          const decoded = JSON.parse(node);
          walk(decoded, `${nodePath}#json`, parentKey, mapContext);
        } catch { /* A regular DB text field is not a JSON container. */ }
      }
      return;
    }
    const collection = fromArray && !parentKey ? 'root' : (parentKey && (!structuralKeys.has(parentNorm) || genericCollections.has(parentNorm)) ? parentNorm : null);
    const explicitMaps = inMaps || parentNorm === 'maps';
    const hasMapData = Boolean(node.data || node.base64 || node.buffer || node.bytes);
    const explicitMapLike = Object.entries(node).some(([key, value]) => ['map', 'mapfile', 'mappath', 'path', 'file', 'filename'].includes(normKey(key)) && mapNameFrom(value));
    const namedMap = mapNameFrom(node.name) || mapNameFrom(node.label);
    const nestedMapObject = mapContext && !explicitMaps && (hasMapData || explicitMapLike || namedMap);
    if (explicitMaps || nestedMapObject || explicitMapLike) addMap(node, nodePath);
    const inlineMap = explicitMaps || nestedMapObject;
    const arrayRecord = fromArray && collection && !inlineMap;
    const flatRootRecord = nodePath === '$' && Object.entries(node).some(([key, value]) => ['name', 'title', 'label'].includes(normKey(key)) && scalarId(value) !== null) && Object.values(node).every((value) => !isObject(value) && !Array.isArray(value));
    if ((arrayRecord || hasIdShape(node) || flatRootRecord) && !isBytes(node) && !inlineMap) {
      addResource(node, nodePath, collection);
    }
    // A dictionary such as {"resources":{"a":{...}}} gets its key as ID.
    // Do not mistake the nested position object of a record for a dictionary.
    const values = Object.values(node);
    const dictionary = collection && !hasIdShape(node) && !hasCoordinateShape(node) && values.length > 0 && values.every(isObject);
    if (dictionary) {
      for (const [key, value] of Object.entries(node)) {
        if (!hasIdShape(value)) addResource(value, `${nodePath}.${key}`, collection, key);
      }
    }
    if (isBufferJson(node)) return;
    for (const [key, value] of Object.entries(node)) {
      const childInMaps = mapContext || normKey(key) === 'maps';
      if (typeof value === 'string' && mapNameFrom(value) && (childInMaps || ['map', 'mapfile', 'mappath', 'path', 'file', 'filename'].includes(normKey(key)))) {
        addMap(value, `${nodePath}.${key}`);
      }
      walk(value, `${nodePath}.${key}`, key, childInMaps);
    }
  };
  walk(input, '$');
  return { resources, mapCandidates };
}

function referenceKey(key) {
  return /(^id$|^ref|^reference|^target|^world|^map|^bot|^quest|^item|^shop|^givequest|^two)/i.test(String(key));
}
function referenceKind(key) {
  const value = String(key).toLowerCase();
  if (value.includes('world') || value.includes('map')) return 'world';
  if (value.includes('bot') || value.includes('npc')) return 'bot';
  if (value.includes('quest')) return 'quest';
  if (value.includes('item') || value.includes('shop')) return 'item';
  return 'record';
}
function collectReferences(record, pathValue = '$') {
  const references = [];
  const walk = (node, at) => {
    if (Array.isArray(node)) { node.forEach((value, index) => walk(value, `${at}[${index}]`)); return; }
    if (!isObject(node)) return;
    for (const [key, value] of Object.entries(node)) {
      const childPath = `${at}.${key}`;
      if (Array.isArray(value)) {
        value.forEach((entry, index) => {
          if ((typeof entry === 'string' || typeof entry === 'number') && referenceKey(key)) references.push({ field: childPath, key, value: entry, path: `${childPath}[${index}]` });
        });
      } else if ((typeof value === 'string' || typeof value === 'number') && referenceKey(key) && normKey(key) !== 'id') {
        references.push({ field: childPath, key, value, path: childPath });
      }
      walk(value, childPath);
    }
  };
  walk(record, pathValue);
  return references;
}

function collectMapReferences(record, pathValue = '$') {
  const references = [];
  const seen = new Set();
  const walk = (node, at) => {
    if (Array.isArray(node)) {
      node.forEach((value, index) => walk(value, `${at}[${index}]`));
      return;
    }
    if (!isObject(node) || isBytes(node)) return;
    for (const [key, value] of Object.entries(node)) {
      const childPath = `${at}.${key}`;
      if (typeof value === 'string' && mapNameFrom(value)) {
        const reference = mapNameFrom(value);
        const referenceKey = `${childPath}:${reference}`;
        if (!seen.has(referenceKey)) { seen.add(referenceKey); references.push({ path: childPath, value: reference }); }
      }
      walk(value, childPath);
    }
  };
  walk(record, pathValue);
  return references;
}

function mapBoundsContain(map, point) {
  if (!map.bounds) return true;
  const [minX, minY] = map.bounds.min_px; const [maxX, maxY] = map.bounds.max_px;
  return point[0] >= minX && point[0] < maxX && point[1] >= minY && point[1] < maxY;
}

/** Analyze an arbitrary JSON-compatible bot/database export. */
export function analyzeContent(input, options = {}) {
  const { resources, mapCandidates } = collectInput(input);
  const maps = [];
  const problems = [];
  const mapByReference = new Map();
  const addMapReference = (map, reference) => {
    const keys = [reference, map.id, map.name, map.source, path.basename(map.name || ''), map.name?.replace(/\.map$/i, '')];
    if (typeof reference === 'string') keys.push(path.basename(reference), reference.replace(/\.map$/i, ''));
    for (const key of keys) {
      if (key !== null && key !== undefined && key !== '') mapByReference.set(String(key), map);
    }
  };
  const hasInlineBytes = (source) => Boolean(isBytes(source) || (isObject(source) && (source.data || source.base64 || source.buffer || source.bytes)));
  const sources = [...mapCandidates.map((entry) => entry.candidate), ...(options.maps || [])]
    .sort((a, b) => Number(hasInlineBytes(b)) - Number(hasInlineBytes(a)));
  for (const source of sources) {
    let loaded;
    try { loaded = readMapSource(source, options); } catch (error) {
      const reference = typeof source === 'string' ? source : (objectMapReference(source) || '');
      const alreadySupplied = maps.some((map) => map.name === path.basename(reference) || map.id === scalarId(source?.id) || map.id === reference);
      if (!alreadySupplied) problems.push(issue('map_unavailable', error.message, 'warn', { source: typeof source === 'string' ? source : source?.name || source?.path || 'map' }));
      continue;
    }
    const fingerprint = sha256(loaded.bytes);
    const identical = maps.find((map) => map.sha256 === fingerprint);
    if (identical) {
      addMapReference(identical, loaded.id); addMapReference(identical, loaded.label); addMapReference(identical, loaded.sourcePath);
      continue;
    }
    let mapId = loaded.id;
    if (maps.some((map) => map.id === mapId)) {
      mapId = `${loaded.id}@${fingerprint.slice(0, 12)}`;
      problems.push(issue('duplicate_map_id', `Different map data uses ID ${loaded.id}; analyzing it as ${mapId}`, 'warn', { map: loaded.id }));
    }
    const map = analyzeMapBuffer(loaded.bytes, { id: mapId, name: loaded.label, sourcePath: loaded.sourcePath, maxTileCells: options.maxTileCells, maxMapUncompressedBytes: options.maxMapUncompressedBytes });
    maps.push(map); addMapReference(map, loaded.id); addMapReference(map, loaded.label); addMapReference(map, loaded.sourcePath);
    problems.push(...map.problems);
  }

  const byId = new Map();
  const byKindAndId = new Map();
  for (const resource of resources) {
    const id = String(resource.id);
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(resource);
    const kindKey = `${resource.kind}:${id}`;
    if (!byKindAndId.has(kindKey)) byKindAndId.set(kindKey, []);
    byKindAndId.get(kindKey).push(resource);
  }
  const relationships = [];
  const coordinatesByResource = new Map();
  const mapForResource = new Map();
  const worldMap = new Map();
  for (const resource of resources) {
    const mapReferences = collectMapReferences(resource.record, resource.path);
    if (resource.kind === 'world' || /world/i.test(resource.kind) || mapReferences.length) {
      const reference = mapReferences[0]?.value;
      if (reference) worldMap.set(String(resource.id), mapByReference.get(path.basename(reference)) || mapByReference.get(reference) || null);
    }
  }
  const resolveMap = (resource) => {
    const record = resource.record;
    for (const reference of collectMapReferences(record, resource.path)) {
      const map = mapByReference.get(reference.value) || mapByReference.get(path.basename(reference.value));
      if (map) return map;
    }
    for (const [key, value] of Object.entries(record)) {
      if (/world/i.test(key) && scalarId(value) !== null && worldMap.has(String(scalarId(value)))) return worldMap.get(String(scalarId(value)));
    }
    if (maps.length === 1 && options.associateSingleMap !== false) return maps[0];
    return null;
  };
  for (const resource of resources) {
    const extracted = extractCoordinates(resource.record, resource.path);
    coordinatesByResource.set(resource.path, extracted.coordinates);
    problems.push(...extracted.problems.map((problem) => ({ ...problem, resource: resource.path })));
    const map = resolveMap(resource);
    if (map) {
      mapForResource.set(resource.path, map);
      relationships.push({ type: 'located_on', from: resource.path, from_id: resource.id, to: `map:${map.id}`, to_id: map.id, map: map.id });
      for (const point of extracted.coordinates) {
        if (!mapBoundsContain(map, point.px)) {
          problems.push(issue('coordinate_out_of_bounds', `Coordinate ${point.path} is outside map ${map.id}`, 'error', { resource: resource.path, map: map.id, coordinate: point }));
        }
        for (const entity of map.entities) {
          if (entity.px[0] === point.px[0] && entity.px[1] === point.px[1]) {
            relationships.push({ type: 'co_located', from: resource.path, from_id: resource.id, to: entity.id, map: map.id, coordinate: point });
          }
        }
      }
    }
    for (const reference of collectReferences(resource.record, resource.path)) {
      const value = scalarId(reference.value);
      if (value === null || value === '' || value.startsWith('$')) continue;
      if (value === '0' && !/world/i.test(reference.key)) continue;
      const kind = referenceKind(reference.key);
      let candidates = byId.get(value) || [];
      if (kind !== 'record') {
        const matching = candidates.filter((candidate) => candidate.kind.toLowerCase().includes(kind) || (kind === 'world' && candidate.kind === 'world'));
        if (matching.length) candidates = matching;
      }
      const directMap = mapByReference.get(value) || mapByReference.get(path.basename(value));
      if (candidates.length === 0 && directMap) {
        relationships.push({ type: 'references', from: resource.path, from_id: resource.id, to: `map:${directMap.id}`, to_id: directMap.id, reference: reference.path, value });
      } else if (candidates.length === 1) {
        relationships.push({ type: 'references', from: resource.path, from_id: resource.id, to: candidates[0].path, to_id: candidates[0].id, reference: reference.path, value });
      } else if (candidates.length > 1) {
        problems.push(issue('ambiguous_reference', `Reference ${reference.path}=${value} matches multiple records`, 'warn', { resource: resource.path, value }));
      } else {
        problems.push(issue('unresolved_reference', `Reference ${reference.path}=${value} has no supplied record`, 'warn', { resource: resource.path, value, reference_kind: kind }));
      }
    }
  }
  for (const [key, group] of byKindAndId) {
    if (group.length > 1) problems.push(issue('duplicate_resource_id', `Duplicate ${key} records`, 'error', { resource_kind: group[0].kind, id: group[0].id, paths: group.map((item) => item.path) }));
  }
  // De-duplicate relationships while retaining their structured endpoints.
  const relationshipKeys = new Set();
  const uniqueRelationships = relationships.filter((relationship) => {
    const key = JSON.stringify(relationship);
    if (relationshipKeys.has(key)) return false;
    relationshipKeys.add(key); return true;
  });
  const counts = { error: 0, warn: 0, info: 0 };
  for (const problem of problems) counts[problem.severity] = (counts[problem.severity] || 0) + 1;
  const verdict = counts.error ? 'error' : counts.warn ? 'warn' : 'ok';
  return {
    schema: 'mrpg-content-analysis/v1', ok: verdict !== 'error', verdict,
    summary: {
      resources: resources.length, maps: maps.length,
      map_entities: maps.reduce((sum, map) => sum + map.entities.length, 0),
      map_quads: maps.reduce((sum, map) => sum + map.quads.length, 0),
      relationships: uniqueRelationships.length, problems: counts,
    },
    resources: resources.map((resource) => ({ ...resource, coordinates: coordinatesByResource.get(resource.path) || [], map: mapForResource.get(resource.path)?.id || null })),
    maps, relationships: uniqueRelationships, problems,
  };
}

export function formatTextReport(report) {
  const lines = [`Content analysis: ${report.verdict.toUpperCase()}`, `Resources: ${report.summary.resources}; maps: ${report.summary.maps}; relationships: ${report.summary.relationships}`, ''];
  lines.push(`Resources (${report.resources.length})`);
  for (const resource of report.resources) {
    lines.push(`  [${resource.kind}] ${resource.id} — ${resource.label} (${resource.path})`);
    lines.push(`    data: ${JSON.stringify(resource.record)}`);
    for (const point of resource.coordinates) lines.push(`    coordinate ${point.unit}: px=[${point.px.join(', ')}], tile=[${point.tile_x}, ${point.tile_y}]`);
    if (resource.map) lines.push(`    map: ${resource.map}`);
  }
  lines.push('', `Maps (${report.maps.length})`);
  for (const map of report.maps) {
    const mapTitle = map.name && map.name !== map.id ? `${map.id} (${map.name})` : map.id;
    lines.push(`  ${mapTitle} — ${map.format}; ${map.groups.length} groups; ${map.layers.length} layers; ${map.entities.length} entities; ${map.quads.length} quads`);
    for (const entity of map.entities) lines.push(`    ${entity.kind} (tile ${entity.tile}) at tile [${entity.tile_x}, ${entity.tile_y}], px [${entity.px.join(', ')}], layer ${entity.layer}`);
    for (const quad of map.quads) lines.push(`    quad ${quad.index} at [${quad.center.x}, ${quad.center.y}], layer ${quad.layer}`);
    for (const image of map.images) lines.push(`    image ${image.index}: ${image.name} (${image.width}x${image.height}${image.external ? ', external' : ''})`);
    for (const tile of map.visualTiles) lines.push(`    visual ${tile.kind} (tile ${tile.tile}): ${tile.count} cells`);
    for (const problem of map.problems) lines.push(`    ! ${problem.code}: ${problem.message}`);
  }
  lines.push('', `Relationships (${report.relationships.length})`);
  for (const relationship of report.relationships) lines.push(`  ${relationship.type}: ${relationship.from} -> ${relationship.to}${relationship.value !== undefined ? ` (${relationship.value})` : ''}`);
  lines.push('', `Problems (${report.problems.length})`);
  for (const problem of report.problems) lines.push(`  [${problem.severity}] ${problem.code}: ${problem.message}`);
  return lines.join('\n');
}

function discoverMapFiles(directory) {
  const files = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.map$/i.test(entry.name)) files.push(full);
    }
  };
  walk(directory);
  return files.sort();
}

function usage() {
  return `Usage: node tools/content-analyzer.mjs [options]\n\n  --input FILE       JSON bot/database export; use - for stdin\n  --map FILE         Add a map (repeatable)\n  --maps-dir DIR     Recursively discover every .map below DIR\n  --format FORMAT    text (default) or json\n  --output FILE      Write the report instead of stdout\n  --max-map-bytes N  Maximum compressed map size (default 67108864)\n  --max-map-uncompressed-bytes N  Maximum total uncompressed size (default 536870912)\n  --max-tile-cells N Maximum cells per tile layer (default 100000000)\n  --fail-on-error    Exit 1 when the report contains errors\n  --help             Show this help\n`;
}

function positiveInteger(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`${label} requires a positive integer`);
  return number;
}

async function main(argv) {
  const options = { baseDir: process.cwd(), maps: [] };
  let inputPath = null; let format = 'text'; let output = null; let failOnError = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const next = () => argv[++index];
    if (argument === '--help' || argument === '-h') { process.stdout.write(usage()); return 0; }
    if (argument === '--input') inputPath = next();
    else if (argument === '--map') options.maps.push(next());
    else if (argument === '--maps-dir') options.maps.push(...discoverMapFiles(path.resolve(next())));
    else if (argument === '--format') format = next();
    else if (argument === '--output') output = next();
    else if (argument === '--max-map-bytes') options.maxMapBytes = positiveInteger(next(), argument);
    else if (argument === '--max-map-uncompressed-bytes') options.maxMapUncompressedBytes = positiveInteger(next(), argument);
    else if (argument === '--max-tile-cells') options.maxTileCells = positiveInteger(next(), argument);
    else if (argument === '--fail-on-error') failOnError = true;
    else throw new Error(`Unknown argument: ${argument}\n${usage()}`);
  }
  if (!['text', 'json'].includes(format)) throw new Error(`Unsupported format: ${format}`);
  if (!inputPath && options.maps.length === 0) throw new Error(`Specify --input, --map, or --maps-dir.\n${usage()}`);
  let input = {};
  if (inputPath) {
    const text = inputPath === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(inputPath, 'utf8');
    try { input = JSON.parse(text); } catch (error) { throw new Error(`Input is not valid JSON: ${error.message}`); }
    if (inputPath !== '-') options.baseDir = path.dirname(path.resolve(inputPath));
  }
  const report = analyzeContent(input, options);
  const rendered = format === 'json' ? `${JSON.stringify(report, null, 2)}\n` : `${formatTextReport(report)}\n`;
  if (output) fs.writeFileSync(output, rendered); else process.stdout.write(rendered);
  return failOnError && report.verdict === 'error' ? 1 : 0;
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isCli) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`content-analyzer: ${error.message}\n`); process.exitCode = 2;
  });
}
