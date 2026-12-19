#!/usr/bin/env node
/**
 * Check (or regenerate) the engine layer of data/game-rules.json from the
 * authoritative MRPG server checkout. Project policy is never regenerated.
 *
 *   node tools/sync-server-schema.mjs --server-root /path/to/server --check
 *   node tools/sync-server-schema.mjs --server-root /path/to/server --write
 *
 * Pass --source-commit <sha> when intentionally moving the rules baseline.
 * Content analysis itself is dynamic and does not use a server fixture.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUDIO = path.resolve(HERE, '..');
const RULES_FILE = path.join(STUDIO, 'data/game-rules.json');
const args = process.argv.slice(2);
const option = name => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
};
const write = args.includes('--write');
const serverRoot = option('--server-root') || process.env.MRPG_SERVER_ROOT || path.resolve(STUDIO, '../..');
const sourceCommit = option('--source-commit');
const read = relative => fs.readFileSync(path.join(serverRoot, relative), 'utf8');
const number = (value, label) => {
  const result = Number(value);
  if (!Number.isFinite(result)) throw new Error(`Invalid numeric value for ${label}: ${value}`);
  return result;
};
const stripComments = source => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n\r]*/g, '');
const sorted = values => [...values].sort();
const sameSet = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

function sqlEnum(sql, table, column) {
  const tableBody = sql.match(new RegExp('CREATE TABLE(?: IF NOT EXISTS)? `' + table + '` \\(([\\s\\S]*?)\\) ENGINE='));
  if (!tableBody) throw new Error(`Missing SQL table ${table}`);
  const declaration = tableBody[1].match(new RegExp('`' + column + "` (?:enum|set)\\(((?:'(?:[^']|'')*',?)+)\\)"));
  if (!declaration) throw new Error(`Missing SQL enum/set ${table}.${column}`);
  return [...declaration[1].matchAll(/'((?:[^']|'')*)'/g)].map(match => match[1].replace(/''/g, "'"));
}

function deriveEngineRules() {
  const mapitems = read('src/game/mapitems.h');
  const collisionH = read('src/game/collision.h');
  const collisionCpp = read('src/game/collision.cpp');
  const protocol = read('src/engine/shared/protocol.h');
  const controller = read('src/game/server/gamecontroller.cpp');
  const warehouse = read('src/game/server/core/components/warehouse/warehouse_manager.cpp');
  const quests = read('src/game/server/core/components/quests/quest_manager.cpp');
  const tuning = read('src/game/tuning.h');
  const character = read('src/game/server/entities/character.h');
  const botData = read('src/game/server/core/components/bots/bot_data.h');
  const botDataCpp = read('src/game/server/core/components/bots/bot_data.cpp');
  const itemData = read('src/game/server/core/components/inventory/item_info_data.h');
  const effectManager = read('src/game/server/core/tools/effect_manager.h');
  const sql = read('mrpg_shared.sql');

  const tileSizeMatch = collisionCpp.match(/constexpr\s+float\s+TILE_SIZE\s*=\s*([0-9.]+)f/);
  if (!tileSizeMatch) throw new Error('Cannot find TILE_SIZE in collision.cpp');
  const tileSize = number(tileSizeMatch[1], 'TILE_SIZE');
  const offsetMatch = mapitems.match(/ENTITY_OFFSET\s*=\s*(\d+)\s*-\s*(\d+)\s*\*\s*(\d+)/);
  if (!offsetMatch) throw new Error('Unsupported ENTITY_OFFSET expression in mapitems.h');
  const entityOffset = Number(offsetMatch[1]) - Number(offsetMatch[2]) * Number(offsetMatch[3]);

  const entityBlock = stripComments(mapitems).match(/ENTITY_NULL\s*=\s*0([\s\S]*?)NUM_ENTITIES/);
  if (!entityBlock) throw new Error('Cannot find entity enum in mapitems.h');
  const relativeEntities = {};
  let nextEntity = 1;
  for (const match of entityBlock[1].matchAll(/(ENTITY_[A-Z0-9_]+)(?:\s*=\s*(\d+))?/g)) {
    const name = match[1];
    const value = match[2] === undefined ? nextEntity : Number(match[2]);
    relativeEntities[name] = value;
    nextEntity = value + 1;
  }
  const entityNames = {
    ENTITY_ARMOR_1: 'armor', ENTITY_HEALTH_1: 'health', ENTITY_PICKUP_SHOTGUN: 'shotgun',
    ENTITY_PICKUP_GRENADE: 'grenade', ENTITY_PICKUP_LASER: 'laser', ENTITY_NPC_WALL: 'npcWall',
    ENTITY_MOB_WALL: 'mobWall', ENTITY_PLANT: 'plant', ENTITY_ORE: 'ore', ENTITY_FISH: 'fish',
    ENTITY_SPAWN: 'spawn', ENTITY_SPAWN_MOBS: 'spawnMobs', ENTITY_SPAWN_PRISON: 'spawnPrison',
    ENTITY_RHYTHM_FIELD: 'rhythm', ENTITY_CASINO_DICE: 'casinoDice', ENTITY_CASINO_ROULETTE: 'casinoRoulette',
  };
  const entityTiles = {};
  for (const [sourceName, jsonName] of Object.entries(entityNames)) {
    if (relativeEntities[sourceName] === undefined) throw new Error(`Missing ${sourceName} in mapitems.h`);
    entityTiles[jsonName] = entityOffset + relativeEntities[sourceName];
  }

  const cleanMapitems = stripComments(mapitems);
  const tileBlock = cleanMapitems.match(/TILE_AIR\s*=\s*0([\s\S]*?)MAX_TILES\s*=\s*255/);
  if (!tileBlock) throw new Error('Cannot find tile enum in mapitems.h');
  const tileValues = {};
  let nextTile = 1;
  for (const match of tileBlock[1].matchAll(/(TILE_[A-Z0-9_]+)(?:\s*=\s*(\d+))?/g)) {
    const value = match[2] === undefined ? nextTile : Number(match[2]);
    tileValues[match[1]] = value;
    nextTile = value + 1;
  }
  const cleanCollision = stripComments(collisionCpp);
  const tileCollisionBlock = cleanCollision.match(/TILE_COLFLAG_MAP\s*=\s*\{([\s\S]*?)\};/);
  if (!tileCollisionBlock) throw new Error('Cannot find TILE_COLFLAG_MAP');
  const tileCollision = {};
  for (const match of tileCollisionBlock[1].matchAll(/\{\s*(TILE_[A-Z0-9_]+)\s*,\s*([^}]+)\}/g)) {
    const tileName = match[1];
    if (tileValues[tileName] === undefined) throw new Error(`Missing ${tileName} in tile enum`);
    let flags = 0;
    for (const flag of match[2].matchAll(/COLFLAG_([A-Z_]+)/g)) {
      const flagName = flagNamesForTile(flag[1]);
      if (!flagName) throw new Error(`Unknown collision flag ${flag[1]}`);
      flags |= flagName.value;
    }
    tileCollision[String(tileValues[tileName])] = flags;
  }
  function flagNamesForTile(sourceName) {
    const names = { SOLID: 'solid', DEATH: 'death', NOHOOK: 'nohook', SAFE: 'safe', DISALLOW_MOVE: 'disallow_move', WATER: 'water' };
    const match = collisionH.match(new RegExp('COLFLAG_' + sourceName + '\\s*=\\s*1\\s*<<\\s*(\\d+)'));
    if (!match) return null;
    return { value: 2 ** Number(match[1]) };
  }

  const flagNames = { SOLID: 'solid', DEATH: 'death', NOHOOK: 'nohook', SAFE: 'safe', DISALLOW_MOVE: 'disallow_move', WATER: 'water' };
  const collisionFlags = {};
  for (const [sourceName, jsonName] of Object.entries(flagNames)) {
    const match = collisionH.match(new RegExp('COLFLAG_' + sourceName + '\\s*=\\s*1\\s*<<\\s*(\\d+)'));
    if (!match) throw new Error(`Missing COLFLAG_${sourceName}`);
    collisionFlags[jsonName] = 2 ** Number(match[1]);
  }
  const maskMatch = controller.match(/SPAWN_BLOCK_MASK\s*=\s*([^;]+);/);
  if (!maskMatch) throw new Error('Cannot find SPAWN_BLOCK_MASK');
  const maskFlags = {};
  let maskValue = 0;
  for (const match of maskMatch[1].matchAll(/COLFLAG_([A-Z_]+)/g)) {
    const name = flagNames[match[1]];
    if (!name || collisionFlags[name] === undefined) throw new Error(`Unknown spawn mask flag ${match[1]}`);
    maskFlags[name] = collisionFlags[name];
    maskValue |= collisionFlags[name];
  }
  maskFlags.value = maskValue;

  const warehouseMatch = warehouse.match(/distance\(pItem->GetPos\(\),\s*Pos\)\s*(<=?)\s*(\d+)/);
  const boardMatch = quests.match(/distance\(board->GetPos\(\),\s*Pos\)\s*(<=?)\s*(\d+)/);
  if (!warehouseMatch || !boardMatch) throw new Error('Cannot find warehouse/quest-board range checks');
  const attemptsMatch = controller.match(/for\s*\(int\s+Try\s*=\s*0;\s*Try\s*<\s*(\d+)/);
  if (!attemptsMatch) throw new Error('Cannot find mob random attempt count');
  const rangeInclusive = controller.includes('distance(LimiterSpread.first, Pos) <= LimiterSpread.second');

  const tuningValue = name => {
    const match = tuning.match(new RegExp('MACRO_TUNING_PARAM\\(' + name + ',\\s*[^,]+,\\s*([0-9.]+)f?\\)'));
    if (!match) throw new Error(`Missing tuning parameter ${name}`);
    return number(match[1], name);
  };
  const maxNameMatch = protocol.match(/MAX_NAME_LENGTH\s*=\s*(\d+)/);
  const playerRadiusMatch = character.match(/ms_PhysSize\s*=\s*(\d+)/);
  if (!maxNameMatch || !playerRadiusMatch) throw new Error('Cannot find name/player radius constants');
  const maxNameLength = Number(maxNameMatch[1]);
  const botBufferMatch = botData.match(/m_aNameBot\s*\[\s*MAX_NAME_LENGTH\s*\]/);
  const itemNameBuffer = itemData.match(/m_aName\s*\[\s*(\d+)\s*\]/);
  const itemDescriptionBuffer = itemData.match(/m_aDescription\s*\[\s*(\d+)\s*\]/);
  if (!botBufferMatch || !itemNameBuffer || !itemDescriptionBuffer) throw new Error('Cannot find server field buffers');

  const sqlBehaviors = sqlEnum(sql, 'tw_bots_mobs', 'Behavior');
  const serverBehaviors = [...botDataCpp.matchAll(/Behavior\.hasSet\("([^"]+)"\)/g)].map(match => match[1]);
  if (serverBehaviors.length === 0) throw new Error('Cannot find server Behavior.hasSet checks');
  const behaviors = serverBehaviors;
  const sqlDebuffs = sqlEnum(sql, 'tw_bots_mobs', 'Debuffs');
  const serverEffects = [...effectManager.matchAll(/EFFECT_NAME_[A-Z_]+\s*\{\s*"([^"]+)"\s*\}/g)].map(match => match[1]);

  return {
    tile_size_px: tileSize,
    tile_center_offset_px: tileSize / 2,
    max_name_length: maxNameLength,
    entity_offset: entityOffset,
    entity_tiles: entityTiles,
    collision_flags: collisionFlags,
    tile_collision: tileCollision,
    zone_tiles: { shop: tileValues.TILE_SHOP_ZONE, quest_board: tileValues.TILE_QUEST_BOARD },
    spawn_block_mask: maskFlags,
    warehouse_radius_px: Number(warehouseMatch[2]),
    quest_board_radius_px: Number(boardMatch[2]),
    warehouse_range_strict: warehouseMatch[1] === '<',
    quest_board_range_strict: boardMatch[1] === '<',
    mob_random_attempts: Number(attemptsMatch[1]),
    mob_spawn_range_inclusive: rangeInclusive,
    physics: {
      ground_jump_velocity: tuningValue('GroundJumpImpulse'),
      air_jump_velocity: tuningValue('AirJumpImpulse'),
      gravity: tuningValue('Gravity'),
      hook_length_px: tuningValue('HookLength'),
      player_radius_px: Number(playerRadiusMatch[1]),
    },
    behaviors,
    sql_behaviors: sqlBehaviors,
    sql_debuffs: sqlDebuffs,
    server_effects_present: serverEffects,
    field_buffers: {
      engine_bot_name_buffer: maxNameLength,
      engine_item_name_buffer: Number(itemNameBuffer[1]),
      engine_item_description_buffer: Number(itemDescriptionBuffer[1]),
    },
  };
}

const rules = JSON.parse(fs.readFileSync(RULES_FILE, 'utf8'));
const derived = deriveEngineRules();
const mismatches = [];
const compare = (label, actual, expected, set = false) => {
  const equal = set ? sameSet(actual || [], expected || []) : JSON.stringify(actual) === JSON.stringify(expected);
  if (!equal) mismatches.push(`${label}: rules=${JSON.stringify(actual)} server=${JSON.stringify(expected)}`);
};
compare('engine.tile_size_px', rules.engine.tile_size_px, derived.tile_size_px);
compare('engine.tile_center_offset_px', rules.engine.tile_center_offset_px, derived.tile_center_offset_px);
compare('engine.max_name_length', rules.engine.max_name_length, derived.max_name_length);
compare('engine.entity_offset', rules.engine.entity_offset, derived.entity_offset);
compare('engine.entity_tiles', rules.engine.entity_tiles, derived.entity_tiles);
compare('engine.collision_flags', rules.engine.collision_flags, derived.collision_flags);
compare('engine.tile_collision', rules.engine.tile_collision, derived.tile_collision);
compare('engine.zone_tiles', rules.engine.zone_tiles, derived.zone_tiles);
compare('engine.spawn_block_mask', rules.engine.spawn_block_mask, derived.spawn_block_mask);
compare('engine.warehouse_radius_px', rules.engine.warehouse_radius_px, derived.warehouse_radius_px);
compare('engine.quest_board_radius_px', rules.engine.quest_board_radius_px, derived.quest_board_radius_px);
compare('engine.warehouse_range_strict', rules.engine.warehouse_range_strict, derived.warehouse_range_strict);
compare('engine.mob_random_attempts', rules.engine.mob_random_attempts, derived.mob_random_attempts);
compare('engine.mob_spawn_range_inclusive', rules.engine.mob_spawn_range_inclusive, derived.mob_spawn_range_inclusive);
compare('engine.physics', rules.engine.physics, derived.physics);
compare('engine.behaviors', rules.engine.behaviors, derived.behaviors, true);
compare('engine.sql_behaviors', rules.engine.sql_behaviors, derived.sql_behaviors, true);
compare('engine.sql_debuffs', rules.engine.sql_debuffs, derived.sql_debuffs);
for (const [id, bufferSize] of Object.entries(derived.field_buffers)) {
  const rule = rules.engine.field_limits.find(item => item.id === id);
  if (!rule) mismatches.push(`engine.field_limits.${id}: missing`);
  else compare(`engine.field_limits.${id}.buffer_size`, rule.buffer_size, bufferSize);
}
for (const effect of rules.engine.server_debuff_effects || []) {
  if (!derived.server_effects_present.includes(effect)) mismatches.push(`engine.server_debuff_effects: ${effect} is not present in effect_manager.h`);
}
const mismatchRule = rules.engine.debuff_mismatch;
for (const sqlValue of derived.sql_debuffs) {
  if (!derived.server_effects_present.includes(sqlValue) && mismatchRule.sql_value !== sqlValue) {
    mismatches.push(`debuff mismatch metadata: ${sqlValue} is absent from server effects but is not declared`);
  }
}
if (mismatchRule.server_value && !derived.server_effects_present.includes(mismatchRule.server_value)) {
  mismatches.push(`debuff mismatch metadata: server value ${mismatchRule.server_value} is absent from effect_manager.h`);
}
if (sourceCommit && rules.engine.source_commit !== sourceCommit) mismatches.push(`engine.source_commit: rules=${rules.engine.source_commit} requested=${sourceCommit}`);

if (write) {
  // Only engine values are regenerated. In particular, project.rules and its
  // warn levels are deliberately untouched.
  for (const key of ['tile_size_px', 'tile_center_offset_px', 'max_name_length', 'entity_offset', 'entity_tiles', 'collision_flags', 'tile_collision', 'zone_tiles', 'spawn_block_mask', 'warehouse_radius_px', 'quest_board_radius_px', 'warehouse_range_strict', 'quest_board_range_strict', 'mob_random_attempts', 'mob_spawn_range_inclusive', 'physics', 'sql_behaviors', 'sql_debuffs']) {
    rules.engine[key] = derived[key];
  }
  if (!sameSet(rules.engine.behaviors, derived.behaviors)) rules.engine.behaviors = derived.behaviors;
  for (const rule of rules.engine.field_limits) {
    if (derived.field_buffers[rule.id] !== undefined) rule.buffer_size = derived.field_buffers[rule.id];
  }
  if (sourceCommit) rules.engine.source_commit = sourceCommit;
  fs.writeFileSync(RULES_FILE, JSON.stringify(rules, null, 2) + '\n');
  console.log(`server schema: engine rules written (${path.relative(STUDIO, RULES_FILE)}); project policy unchanged`);
} else if (mismatches.length) {
  console.error(`server schema: ${mismatches.length} mismatch(es):`);
  for (const mismatch of mismatches) console.error(` - ${mismatch}`);
  process.exitCode = 1;
} else {
  console.log('server schema: ok (engine layer matches authoritative C++/SQL; project policy untouched)');
}
