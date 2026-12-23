const test = require('node:test');
const assert = require('node:assert/strict');

let simulator;
test.before(async () => {
  simulator = await import('../tools/balance-simulator.mjs');
});

test('matches server mob drop pipe parsing without shifting values after an empty slot', () => {
  const values = simulator.parsePipeValues('|2||35|4|5|');
  assert.deepEqual(values, [2, 0, 0, 0, 0]);
  assert.deepEqual(simulator.parsePipeValues('2|3|4|'), [0, 0, 0, 0, 0]);
  assert.deepEqual(simulator.parsePipeValues('|2|3|4|5|6|'), [2, 3, 4, 5, 6]);
});

test('parses weighted gathering Properties using normalized probabilities', () => {
  const values = simulator.parseNodeProperties('[101/25][102/3/75]');
  assert.equal(values.length, 2);
  assert.equal(values[0].item_id, 101);
  assert.equal(values[0].probability, 0.25);
  assert.equal(values[0].expected_quantity, 1.5);
  assert.equal(values[1].item_id, 102);
  assert.equal(values[1].probability, 0.75);
  assert.equal(values[1].expected_quantity, 3);
});

test('parses craft ingredients using the server [ItemID/Value] grammar', () => {
  assert.deepEqual(simulator.parseCraftIngredients('[101/4][102/2]'), [
    { item_id: 101, quantity: 4 },
    { item_id: 102, quantity: 2 },
  ]);
});

test('parses explicit warehouse product costs and preserves implicit config-dependent costs', () => {
  assert.deepEqual(simulator.parseWarehouseTrades('[101/2(50/7)]\n[102/1(25)]'), [
    { item_id: 101, item_quantity: 2, price: 50, explicit_products_cost: 7 },
    { item_id: 102, item_quantity: 1, price: 25, explicit_products_cost: null },
  ]);
});

test('builds sources and finds craft cycles without inventing missing sources', () => {
  const snapshot = {
    resources: {
      items: [
        { ID: 101, Name: 'Ore', Data: { random_box: [{ item_id: 102, value: 3, chance: 25 }], box: [{ item_id: 103, value: 1 }] } },
        { ID: 102, Name: 'Ingot', Data: { use_scenario: { rewards: [{ item_id: 103, value: 2, chance: 50 }] } } },
        { ID: 103, Name: 'Tool' },
      ],
      bots_mobs: [
        { ID: 201, BotID: 11, Level: 5, Power: 100, Number: 1, Respawn: 20,
          it_drop_0: 102, it_drop_1: 0, it_drop_2: 0, it_drop_3: 0, it_drop_4: 0,
          it_drop_count: '|2|0|0|0|0|', it_drop_chance: '|35|0|0|0|0|' },
      ],
      nodes_collecting: [
        { ID: 301, Name: 'Mine', Type: 'ore', Level: 4, Health: 30, Properties: '[101/50][102/1/50]' },
      ],
      crafts: [
        { ID: 401, ItemID: 102, ItemValue: 1, RequiredItems: '[101/2]', Price: 5, WorldID: 1 },
        { ID: 402, ItemID: 101, ItemValue: 1, RequiredItems: '[102/1]', Price: 5, WorldID: 1 },
      ],
      warehouses: [
        { ID: 501, Name: 'Vendor', Type: 'selling;storage', Currency: 101, Trades: '[103/1(20/4)]' },
        { ID: 502, Name: 'Buyer', Type: 'buying', Currency: 101, Trades: '[103/2(10)]' },
      ],
      quests: [{ ID: 601, Name: 'First', NextQuestID: 0, Money: 10, Exp: 20 }],
    },
  };
  const report = simulator.analyzeContentSnapshot(snapshot);
  assert.equal(report.summary.mobs, 1);
  assert.equal(report.summary.gathering_nodes, 1);
  assert.equal(report.summary.craft_cycles, 1);
  assert.equal(report.item_sources['102'].some((source) => source.type === 'random_box'), true);
  assert.equal(report.item_sources['103'].some((source) => source.type === 'deterministic_box'), true);
  assert.equal(report.item_sources['103'].some((source) => source.type === 'item_scenario_reward'), true);
  assert.equal(report.item_sources['103'].some((source) => source.type === 'warehouse_trade'), true);
  assert.equal(report.item_sinks.some((sink) => sink.type === 'craft_ingredient' && sink.item_id === 101), true);
  assert.equal(report.item_sinks.some((sink) => sink.type === 'warehouse_npc_purchase' && sink.item_id === 103), true);
  assert.equal(report.issues.some((issue) => issue.code === 'craft_dependency_cycle'), true);
});

test('tracks quest entry chains, quest step rewards and consumed versus shown item requirements', () => {
  const snapshot = {
    resources: {
      items: [
        { ID: 201, Name: 'Hand-in token' },
        { ID: 202, Name: 'Show token' },
        { ID: 203, Name: 'Action reward' },
        { ID: 204, Name: 'Quest reward' },
      ],
      quests: [
        { ID: 701, Name: 'First quest', NextQuestID: 702, Money: 0, Exp: 10 },
        { ID: 702, Name: 'Second quest', NextQuestID: 0, Money: 0, Exp: 20 },
      ],
      bots_npc: [{ ID: 801, GiveQuestID: 701 }],
      quest_board_links: [],
      quest_boards: [],
      quest_bots: [
        { ID: 901, QuestID: 701, Step: 1, TasksData: {
          reward_items: [{ id: 204, value: 2 }],
          required_items: [{ id: 201, value: 1, type: 'default' }, { id: 202, value: 1, type: 'show' }],
          move_to: [{ pick_up_item: { id: 203, value: 3 }, required_item: { id: 201, value: 2 } }],
        } },
      ],
    },
  };
  const report = simulator.analyzeContentSnapshot(snapshot);
  assert.deepEqual(report.analysis?.quest_progression?.reachable_quest_ids ?? report.quest_progression.reachable_quest_ids, ['701', '702']);
  assert.equal(report.item_sources['204'].some((source) => source.type === 'quest_step_reward'), true);
  assert.equal(report.item_sources['203'].some((source) => source.type === 'quest_action_pickup'), true);
  assert.equal(report.item_sinks.some((sink) => sink.type === 'quest_item_handin' && sink.consumes), true);
  assert.equal(report.item_sinks.some((sink) => sink.type === 'quest_show_requirement' && !sink.consumes), true);
  assert.equal(report.item_sinks.some((sink) => sink.type === 'quest_action_consumption' && sink.consumes), true);
});

test('collects scenario mob stats and drops, and passes a profile to the server-backed scenario reward model', () => {
  const snapshot = {
    resources: {
      items: [
        { ID: 301, Name: 'Summoning token', ScenarioData: {
          steps: [{ components: [{ type: 'mob_spawn', mobs: [{
            bot_id: 44,
            level: 18,
            power: 160,
            count: 3,
            boss: true,
            drops: [{ item_id: 302, count: 2, chance: 35 }],
          }] }] }],
        } },
        { ID: 302, Name: 'Scenario shard' },
      ],
      bots_mobs: [
        { ID: 401, Level: 18, Power: 80, Number: 1, it_drop_0: 301, it_drop_1: 0, it_drop_2: 0, it_drop_3: 0, it_drop_4: 0,
          it_drop_count: '|1|0|0|0|0|', it_drop_chance: '|100|0|0|0|0|' },
      ],
    },
    player_profiles: [{
      id: 'scenario-party',
      level: 18,
      is_group: true,
      player_stat_budgets: [900, 850, 760],
      experience_bonus_pct: 10,
      gold_bonus_pct: 5,
      mob_drop_bonus_pct: 8,
      lucky_drop_item_pct: 4,
      guild_drop_chance_bonus_pct: 2,
    }],
  };
  const report = simulator.analyzeContentSnapshot(snapshot);
  assert.equal(report.scenario_mobs.length, 1);
  assert.equal(report.scenario_mobs[0].base_power, 160);
  assert.equal(report.scenario_mobs[0].mob_level, 18);
  assert.equal(report.scenario_mobs[0].spawn_count, 3);
  assert.equal(report.scenario_mobs[0].drops[0].item_id, 302);
  assert.equal(report.item_sources['302'].some((source) => source.type === 'scenario_mob_drop'), true);
  assert.equal(report.reachable_item_ids.includes('302'), true);

  const modelInput = simulator.buildServerModelInput(snapshot, report);
  assert.equal(modelInput.scenario_mobs.length, 1);
  assert.equal(modelInput.scenario_mobs[0].base_power, 160);
  assert.equal(modelInput.scenario_mobs[0].is_group, true);
  assert.deepEqual(modelInput.scenario_mobs[0].player_stat_budgets, [900, 850, 760]);
  assert.equal(modelInput.scenario_mobs[0].drops[0].base_chance, 35);
  assert.equal(modelInput.scenario_mobs[0].experience_bonus_pct, 10);
});

test('flags scenario expression fields rather than pretending they were evaluated', () => {
  const snapshot = {
    resources: {
      items: [{ ID: 501, Name: 'Expression scenario', ScenarioData: {
        steps: [{ components: [{ type: 'mob_spawn', mobs: [{ bot_id: 22, level: '${player_level}', power: '10 + players * 2', count: 2 }] }] }],
      } }],
    },
  };
  const report = simulator.analyzeContentSnapshot(snapshot);
  assert.equal(report.scenario_mobs.length, 1);
  assert.equal(report.scenario_mobs[0].formula_inputs_verified, false);
  assert.equal(report.issues.some((issue) => issue.code === 'scenario_mob_dynamic_power_not_simulated'), true);
  assert.equal(report.issues.some((issue) => issue.code === 'scenario_mob_dynamic_level_not_simulated'), true);
});

test('sends live mob records and explicit cohorts to the server model', () => {
  const snapshot = {
    resources: {
      items: [{ ID: 1, Name: 'Drop' }],
      bots_mobs: [
        { ID: 10, Level: 8, Power: 120, it_drop_0: 1, it_drop_1: 0, it_drop_2: 0, it_drop_3: 0, it_drop_4: 0,
          it_drop_count: '|2|0|0|0|0|', it_drop_chance: '|40|0|0|0|0|' },
      ],
    },
    player_profiles: [{ id: 'solo-8', level: 8, mob_drop_bonus_pct: 10 }],
    experience_targets: [{ current_level: 5, target_level: 6, mob_level: 8, kills_per_hour: 50 }],
  };
  const input = simulator.buildServerModelInput(snapshot);
  assert.equal(input.mobs.length, 1);
  assert.equal(input.mobs[0].player_level, 8);
  assert.equal(input.mobs[0].drops[0].base_chance, 40);
  assert.equal(input.experience_targets[0].kills_per_hour, 50);
});

test('does not count a player-selling-only warehouse as an item source', () => {
  const snapshot = {
    resources: {
      items: [{ ID: 101, Name: 'Vendor-only item' }],
      warehouses: [{ ID: 501, Type: 'buying', Currency: 0, Trades: '[101/1(20)]' }],
    },
  };
  const report = simulator.analyzeContentSnapshot(snapshot);
  assert.deepEqual(report.reachable_item_ids, []);
  assert.equal(report.issues.some((issue) => issue.code === 'item_source_not_found_in_scanned_domains' && issue.id === '101'), true);
});

test('only marks container contents reachable when the container itself has a reachable source', () => {
  const snapshot = {
    resources: {
      items: [
        { ID: 101, Name: 'Unobtainable box', Data: { random_box: [{ item_id: 102, value: 1, chance: 100 }] } },
        { ID: 102, Name: 'Rare item' },
      ],
    },
  };
  const report = simulator.analyzeContentSnapshot(snapshot);
  assert.deepEqual(report.reachable_item_ids, []);
});

test('applies nested RFC 7396 patches without mutating the source record', () => {
  const source = {
    ID: 101,
    Name: 'Box',
    Data: { random_box: [{ item_id: 102, value: 1, chance: 100 }], keep: true },
  };
  const patched = simulator.applyJsonMergePatch(source, {
    Data: { random_box: [{ item_id: 102, value: 2, chance: 100 }] },
  });
  assert.equal(patched.Data.random_box[0].value, 2);
  assert.equal(patched.Data.keep, true);
  assert.equal(source.Data.random_box[0].value, 1);
});

test('compares scenario mob drop chance and per-wave yield between balance variants', () => {
  const snapshot = { resources: { items: [], bots_mobs: [], crafts: [], nodes_collecting: [], warehouses: [], quests: [] } };
  const makeReport = (chance, perWave) => simulator.simulateSnapshot(snapshot, {
    modelRunner: () => ({
      ok: true,
      model_version: 1,
      server_source_revision: 'test',
      mob_rewards: [],
      scenario_mob_power: [],
      experience_targets: [],
      scenario_mob_rewards: [{
        id: 'dungeons:4:mob:0@party',
        base_power: 100,
        scaled_power: 150,
        spawn_count: 3,
        rewards: { drops: [{
          item_id: 902,
          final_chance_pct: chance,
          quantity_after_mob_bonus: 2,
          expected_quantity_per_kill: 2 * chance / 100,
          expected_quantity_per_spawn_wave: perWave,
        }] },
      }],
    }),
  });
  const comparison = simulator.compareReports(makeReport(20, 1.2), makeReport(30, 1.8));
  assert.equal(comparison.model_changes.scenario_mob_drops[0].deltas.final_chance_pct.delta, 10);
  assert.ok(Math.abs(comparison.model_changes.scenario_mob_drops[0].deltas.expected_quantity_per_spawn_wave.delta - 0.6) < 1e-9);
});

test('simulates with injected server-model runner and returns immutable source hash', () => {
  const snapshot = { resources: { items: [], bots_mobs: [], crafts: [], nodes_collecting: [], warehouses: [], quests: [] } };
  const report = simulator.simulateSnapshot(snapshot, {
    modelRunner: (input) => ({ ok: true, model_version: 1, server_source_revision: 'test', mob_rewards: [], scenario_mob_power: [], experience_targets: [], received: input.schema_version }),
  });
  assert.equal(report.report_type, 'mrpg_balance_simulation');
  assert.equal(report.simulation.received, 1);
  assert.equal(typeof report.snapshot.hash, 'string');
  assert.equal(report.write_policy.startsWith('read_only'), true);
});
