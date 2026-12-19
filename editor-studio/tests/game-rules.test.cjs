'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
let loadNodeRuntime = null;
let createNodeFsMountHandler = null;
let PHP = null;
try {
  ({ loadNodeRuntime, createNodeFsMountHandler } = require('@php-wasm/node'));
  ({ PHP } = require('@php-wasm/universal'));
} catch {
  // Static rule separation is still checked without PHP-Wasm.
}

test('engine compatibility errors and owner warnings stay separate', () => {
  const rules = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/game-rules.json'), 'utf8'));
  assert.equal(rules.engine.source_commit, 'd7ea1bed99');
  assert.equal(rules.engine.spawn_block_mask.value, 7);
  assert.equal(rules.engine.entity_tiles.spawnMobs, 209);
  assert.equal(rules.engine.warehouse_radius_px, 320);
  assert.equal(rules.engine.quest_board_radius_px, 200);
  for (const rule of rules.engine.field_limits) assert.equal(rule.level, 'error');
  for (const rule of rules.project.rules) assert.equal(rule.level, 'warn');
  assert.equal(rules.engine.debuff_mismatch.auto_rename, false);
});

test('rule boundaries, UTF-8 suggestions, prefixes, and schema metadata', {
  skip: !PHP ? '@php-wasm/node is not installed' : false,
}, async () => {
  const runtime = await loadNodeRuntime('8.3', { emscriptenOptions: { processId: 1 } });
  const php = new PHP(runtime);
  try {
    php.mkdir('/studio');
    php.mount('/studio', createNodeFsMountHandler(ROOT));
    const code = String.raw`<?php
require_once '/studio/api/ai-schema.php';
$cases = [
    'bot_11' => ['bots_info', ['Name' => '12345678901']],
    'bot_12' => ['bots_info', ['Name' => '123456789012']],
    'bot_17' => ['bots_info', ['Name' => '12345678901234567']],
    'bot_utf8' => ['bots_info', ['Name' => str_repeat('Я', 16)]],
    'item_limits' => ['items', ['Name' => str_repeat('n', 24), 'Description' => str_repeat('d', 32)]],
    'item_project_warnings' => ['items', ['Name' => str_repeat('n', 27), 'Description' => str_repeat('d', 33)]],
    'item_equipment_prefix' => ['items', ['Name' => str_repeat('n', 29), 'Group' => 'Equipment', 'Type' => 'Default']],
    'debuff_mismatch' => ['bots_mobs', ['Debuffs' => 'Slowdown']],
];
$out = [];
foreach ($cases as $name => [$resource, $record]) {
    $out[$name] = ai_game_rules_validate_record($resource, $record);
}
$schema = ai_schema_tables();
$out['schema_name'] = $schema['bots_info']['columns']['Name'];
$out['prefixes'] = [
    'default_equipment' => ai_game_rules_item_storage_prefix(['Group' => 'Equipment', 'Type' => 'Default']),
    'laser' => ai_game_rules_item_storage_prefix(['Group' => 'Equipment', 'Type' => 'Equip rifle']),
    'ordinary' => ai_game_rules_item_storage_prefix(['Group' => 'Default', 'Type' => 'Default']),
];
echo json_encode($out, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
`;
    const response = await php.run({ code });
    assert.equal(response.exitCode, 0, response.text);
    const result = JSON.parse(response.text);
    const codes = (name, layer) => result[name][layer].map(issue => issue.code);
    assert.deepEqual(codes('bot_11', 'errors'), []);
    assert.deepEqual(codes('bot_11', 'warnings'), []);
    assert.deepEqual(codes('bot_12', 'errors'), []);
    assert.deepEqual(codes('bot_12', 'warnings'), ['project_name_too_long']);
    assert.deepEqual(codes('bot_17', 'errors'), ['engine_name_too_long']);
    assert.deepEqual(codes('bot_17', 'warnings'), ['project_name_too_long']);
    assert.deepEqual(codes('bot_utf8', 'errors'), ['engine_name_too_long']);
    const utf8Fix = result.bot_utf8.errors[0].suggested_fix;
    assert.ok(Buffer.byteLength(utf8Fix, 'utf8') <= 15);
    assert.equal(Buffer.from(utf8Fix, 'utf8').toString('utf8'), utf8Fix);
    assert.deepEqual(codes('item_limits', 'errors'), []);
    assert.deepEqual(codes('item_limits', 'warnings'), []);
    assert.deepEqual(codes('item_project_warnings', 'errors'), []);
    assert.deepEqual(codes('item_project_warnings', 'warnings'), ['project_name_too_long', 'project_description_too_long']);
    assert.deepEqual(codes('item_equipment_prefix', 'errors'), ['engine_name_too_long']);
    assert.equal(result.item_equipment_prefix.errors[0].suggested_fix, 'n'.repeat(28));
    assert.deepEqual(codes('debuff_mismatch', 'errors'), []);
    assert.deepEqual(codes('debuff_mismatch', 'warnings'), ['server_debuff_mismatch']);
    assert.equal(result.debuff_mismatch.warnings[0].auto_rename, false);
    assert.equal(result.schema_name.server_max_bytes, 15);
    assert.equal(result.schema_name.project_max_length, 11);
    assert.equal(result.schema_name.project_level, 'warn');
    assert.deepEqual(result.prefixes, { default_equipment: 'M', laser: 'W', ordinary: '' });
  } finally {
    try { await php.exit(); } catch { /* runtime may already be closed */ }
  }
});
