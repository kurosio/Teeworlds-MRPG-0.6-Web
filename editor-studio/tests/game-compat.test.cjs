const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('game compat: mob_control/on_spawn invulnerable is a JSON boolean everywhere (string form breaks the server blueprint)', () => {
  for (const rel of ['api/ai-lib.php', 'api/ai-scenario-guide.php', 'api/ai-schema.php', 'api/mcp.php']) {
    const src = read(rel);
    assert.doesNotMatch(src, /invulnerable\s+\\?"(?:true|false)\\?"/, `${rel} must not teach invulnerable string form`);
    assert.doesNotMatch(src, /invulnerable\s+"(?:true|false)"/, `${rel} must not teach invulnerable string form`);
  }
  const guide = read('api/ai-scenario-guide.php');
  assert.match(guide, /invulnerable true\/false booleans/, 'guide states the boolean type for mob_control');
  const validator = read('api/scenario-files.php');
  assert.match(validator, /\$cType === 'mob_control' && array_key_exists\('invulnerable', \$comp\) && !is_bool/, 'validator rejects non-boolean mob_control invulnerable');
  assert.match(validator, /on_spawn\.invulnerable/, 'validator rejects non-boolean on_spawn invulnerable');
});

test('game compat: scenario guide catalog covers the server component registry (41 types)', () => {
  // Source of truth: Teeworlds-MRPG-0.6 src/game/server/core/scenarios/impl/components/*.h
  // (static constexpr Name = ...), audited 2026-12-28. Update together with the game.
  const expected = [
    'activate_point', 'actor_action', 'actor_create', 'actor_remove', 'branch_random', 'branch_variable',
    'camera', 'character_restrictions', 'check', 'choice', 'cinematic', 'condition_movement', 'defeat_mobs',
    'door_control', 'dungeon_complete', 'dynamic_condition', 'emote', 'follow_camera', 'group_set_flags',
    'group_set_lives', 'group_set_spawn', 'item_condition', 'message', 'mob_attack', 'mob_condition',
    'mob_control', 'mob_distance', 'pick_item_task', 'quest_action', 'random_variable', 'rank_ending',
    'restore_resources', 'scenario_complete', 'set_variable', 'shootmarkers', 'sound', 'spawn_mobs',
    'teleport', 'use_chat_code', 'wait', 'world_objective',
  ];
  const guide = read('api/ai-scenario-guide.php');
  const at = guide.indexOf('function ai_scenario_guide_components');
  const next = guide.indexOf('\nfunction ', at + 10);
  const catalog = guide.slice(at, next > 0 ? next : undefined);
  const keys = [...new Set([...catalog.matchAll(/\n\s{8}'([a-z][a-z0-9_]+)'\s*=>/g)].map((m) => m[1]))].sort();
  assert.deepEqual(keys, [...expected].sort(), 'guide catalog matches the game component registry exactly');
});
