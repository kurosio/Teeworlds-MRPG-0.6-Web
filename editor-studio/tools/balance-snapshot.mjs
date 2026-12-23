#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const PAGE_SIZE = 500;
const PAGE_BYTES = 2_000_000;
const MAX_ROWS = 100_000;
const API_URL = process.env.EDITOR_STUDIO_API_URL;
const TOKEN = process.env.EDITOR_STUDIO_TOKEN;

function argsFrom(argv) {
  const result = { simulate: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--simulate') {
      result.simulate = true;
      continue;
    }
    if (!arg.startsWith('--')) throw new Error('Unexpected argument: ' + arg);
    const key = arg.slice(2);
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new Error('Missing value for ' + arg);
    result[key.replaceAll('-', '_')] = value;
  }
  return result;
}

function number(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

function bool(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function parseJson(value, fallback = {}) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || value.trim() === '') return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

function parsePipe(value, count = 5) {
  const raw = String(value ?? '').trim();
  if (!raw) return Array(count).fill(0);
  const parts = raw.replace(/^\|/, '').replace(/\|$/, '').split('|');
  return Array.from({ length: count }, (_, i) => {
    const parsed = Number(parts[i] ?? 0);
    return Number.isFinite(parsed) ? parsed : 0;
  });
}

function parseNodeProperties(value) {
  const result = [];
  const text = String(value ?? '');
  const expression = /\[([^\]]+)\]/g;
  for (const match of text.matchAll(expression)) {
    const parts = match[1].split('/').map(part => part.trim());
    if (parts.length !== 2 && parts.length !== 3) continue;
    const itemId = number(parts[0], -1);
    const amount = parts.length === 3 ? number(parts[1], 0) : null;
    const weight = Number(parts[parts.length - 1]);
    if (itemId <= 0 || !Number.isFinite(weight) || weight <= 0) continue;
    if (amount !== null && amount <= 0) continue;
    result.push({
      item_id: itemId,
      weight,
      ...(amount === null ? {} : { amount }),
    });
  }
  return result;
}

function parseQuestBotRewards(rows) {
  const rewards = [];
  const warnings = [];
  for (const row of rows || []) {
    const data = parseJson(row.TasksData, null);
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
    const entries = Array.isArray(data.reward_items) ? data.reward_items : [];
    for (const reward of entries) {
      const itemId = number(reward?.id, -1);
      const amount = number(reward?.value, 0);
      if (itemId <= 0 || amount <= 0) {
        warnings.push({
          quest_id: number(row.QuestID, 0),
          quest_bot_id: number(row.ID, 0),
          step: number(row.Step, 0),
          code: 'invalid_quest_bot_reward',
        });
        continue;
      }
      rewards.push({
        quest_id: number(row.QuestID, 0),
        quest_bot_id: number(row.ID, 0),
        step: number(row.Step, 0),
        item_id: itemId,
        amount,
      });
    }
  }
  return { rewards, warnings };
}

function parseRequiredItems(value) {
  const result = [];
  const text = String(value ?? '');
  const expression = /\[(\d+)\s*\/\s*(\d+)\]/g;
  for (const match of text.matchAll(expression)) {
    const itemId = number(match[1], -1);
    const amount = number(match[2], 0);
    if (itemId > 0 && amount > 0) result.push({ item_id: itemId, amount });
  }
  return result;
}

function parseWarehouseTrades(value, itemsById) {
  const trades = [];
  const warnings = [];
  const lines = String(value ?? '').split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex].trim();
    if (!line || line.startsWith('#') || line.startsWith('*')) continue;
    if (!line.startsWith('[') || !line.endsWith(']')) {
      warnings.push({ line: lineIndex + 1, code: 'unrecognized_trade_line', text: line });
      continue;
    }
    const body = line.slice(1, -1).trim();
    const collection = body.match(/^COLLECTION\(\s*([^:]+)\s*:\s*(.+?)\s*\)$/i);
    if (collection) {
      const group = collection[1].trim();
      const type = collection[2].trim();
      for (const item of itemsById.values()) {
        if (group && item.group !== group) continue;
        if (type && item.type !== type) continue;
        if (item.initial_price <= 0) continue;
        trades.push({
          item_id: item.id,
          amount: 1,
          price: item.initial_price,
          products_cost: null,
          source: 'verified_collection_expansion_from_item_group_type_and_initial_price',
        });
      }
      continue;
    }

    const match = body.match(/^(\d+)\s*\/\s*(\d+)\s*\(\s*(\d+)(?:\s*\/\s*(\d+))?\s*\)$/);
    if (!match) {
      warnings.push({ line: lineIndex + 1, code: 'malformed_trade_entry', text: line });
      continue;
    }
    const itemId = number(match[1], -1);
    const amount = number(match[2], 0);
    const price = number(match[3], 0);
    const explicitProducts = match[4] === undefined ? null : number(match[4], -1);
    if (itemId <= 0 || amount <= 0 || price <= 0 || !itemsById.has(itemId)) {
      warnings.push({ line: lineIndex + 1, code: 'invalid_trade_entry', text: line });
      continue;
    }
    trades.push({
      item_id: itemId,
      amount,
      price,
      products_cost: explicitProducts !== null && explicitProducts >= 0 ? explicitProducts : null,
      products_cost_source: explicitProducts !== null ? 'explicit_trade_entry' : 'server_percent_products_by_price_or_no_storage_gate',
    });
  }
  return { trades, warnings };
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
}

async function readJsonFile(path) {
  if (!path) return null;
  const raw = await readFile(resolve(path), 'utf8');
  return JSON.parse(raw);
}

async function fetchResource(resource) {
  const all = [];
  let offset = 0;
  let total = null;
  while (true) {
    const url = new URL(API_URL);
    url.searchParams.set('action', 'list');
    url.searchParams.set('resource', resource);
    url.searchParams.set('limit', String(PAGE_SIZE));
    url.searchParams.set('offset', String(offset));
    url.searchParams.set('max_bytes', String(PAGE_BYTES));
    url.searchParams.set('decode', '1');

    const response = await fetch(url, {
      headers: { Authorization: 'Bearer ' + TOKEN, Accept: 'application/json' },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let payload;
    try { payload = JSON.parse(text); }
    catch { throw new Error(resource + ': API returned invalid JSON (HTTP ' + response.status + ').'); }

    if (!response.ok || payload.ok === false) {
      const error = payload.error || payload.message || ('HTTP ' + response.status);
      const code = payload.code ? ' [' + payload.code + ']' : '';
      throw new Error(resource + ': ' + error + code);
    }

    const rows = Array.isArray(payload.rows) ? payload.rows : [];
    all.push(...rows);
    if (all.length > MAX_ROWS) throw new Error(resource + ': exceeded safety limit of ' + MAX_ROWS + ' rows.');
    total = number(payload.total, all.length);

    if (!payload.has_more) break;
    const next = number(payload.next_offset, offset + rows.length);
    if (next <= offset || rows.length === 0) {
      throw new Error(resource + ': pagination did not advance; refusing to build a partial snapshot.');
    }
    offset = next;
  }
  all.sort((a, b) => number(a.ID) - number(b.ID));
  return { rows: all, total: total ?? all.length };
}

function itemAttributes(row, attributeById) {
  const attributes = {};
  for (const [idField, valueField] of [['AT1', 'ATValue1'], ['AT2', 'ATValue2']]) {
    const id = number(row[idField], 0);
    const value = number(row[valueField], 0);
    if (id <= 0 || value === 0) continue;
    const definition = attributeById.get(id);
    const key = definition?.Name || String(id);
    attributes[key] = (attributes[key] || 0) + value;
  }
  return attributes;
}

function aggregateEquipment(bot, itemsById) {
  const totals = {};
  const used = [];
  const slotFields = ['SlotHammer', 'SlotGun', 'SlotShotgun', 'SlotGrenade', 'SlotRifle', 'SlotArmor'];
  for (const field of slotFields) {
    const itemId = number(bot?.[field], 0);
    const item = itemsById.get(itemId);
    if (!item) continue;
    used.push(itemId);
    for (const [name, value] of Object.entries(item.attributes || {})) {
      totals[name] = (totals[name] || 0) + number(value);
    }
  }
  return { attributes: totals, item_ids: [...new Set(used)] };
}

function flagsText(value) {
  if (Array.isArray(value)) return value.join(',');
  return String(value ?? '');
}

async function main() {
  const cli = argsFrom(process.argv.slice(2));
  if (!API_URL) throw new Error('Set EDITOR_STUDIO_API_URL to the full Editor Studio /api/ai.php URL.');
  if (!TOKEN) throw new Error('Set EDITOR_STUDIO_TOKEN to a read-scoped Editor Studio Bearer token.');
  if (!/^https?:\/\//i.test(API_URL)) throw new Error('EDITOR_STUDIO_API_URL must be an HTTP(S) URL.');

  const configDoc = (await readJsonFile(cli.config)) || {};
  const cohortsDoc = (await readJsonFile(cli.cohorts)) ?? configDoc.cohorts;
  const cohorts = Array.isArray(cohortsDoc)
    ? cohortsDoc
    : (Array.isArray(cohortsDoc?.cohorts) ? cohortsDoc.cohorts : []);
  const cohortList = cohorts.length
    ? cohorts.map((cohort, index) => ({
        ...cohort,
        id: String(cohort.id ?? 'cohort_' + (index + 1)),
        assumed: cohort.assumed ?? true,
      }))
    : [{
        id: 'default_assumed',
        level: 1,
        assumed: true,
        bonuses: {},
        profession_levels: { miner: 1, farmer: 1, fisherman: 1 },
        attributes: { Efficiency: 1, Extraction: 1, Patience: 1 },
      }];

  const requiredResources = ['items', 'bots_info', 'bots_mobs', 'nodes_collecting', 'quests', 'crafts', 'attributes'];
  const optionalResources = ['warehouses', 'quest_bots', 'quest_boards', 'dungeons', 'worlds', 'scenarios'];
  const resourceData = {};
  const resourceStatus = {};
  const warnings = [];

  const results = await Promise.all([...requiredResources, ...optionalResources].map(async resource => {
    try {
      const result = await fetchResource(resource);
      resourceData[resource] = result.rows;
      resourceStatus[resource] = { available: true, rows: result.rows.length, total: result.total };
    } catch (error) {
      resourceStatus[resource] = { available: false, error: String(error.message || error) };
      if (requiredResources.includes(resource)) warnings.push('Required resource unavailable: ' + resource + '. ' + error.message);
      else warnings.push('Optional resource unavailable: ' + resource + '. ' + error.message);
    }
  }));

  for (const resource of requiredResources) {
    if (!resourceStatus[resource]?.available) {
      throw new Error('Snapshot is incomplete because a required resource could not be read: ' + resource + '. ' + resourceStatus[resource]?.error);
    }
  }

  const attributeRows = resourceData.attributes || [];
  const attributeById = new Map(attributeRows.map(row => [number(row.ID), row]));
  const attributeDefinitions = attributeRows.map(row => ({
    id: number(row.ID),
    name: String(row.Name || row.ID),
    group: String(row.Group || 'Other'),
  }));

  const items = (resourceData.items || []).map(row => ({
    id: number(row.ID),
    name: String(row.Name || ''),
    group: String(row.Group || ''),
    type: String(row.Type || ''),
    initial_price: number(row.InitialPrice),
    attributes: itemAttributes(row, attributeById),
    data: parseJson(row.Data, {}),
    source_flags: String(row.Flags || ''),
  }));

  const itemsById = new Map(items.map(item => [item.id, item]));
  const botsInfoById = new Map((resourceData.bots_info || []).map(row => [number(row.ID), row]));

  const profileConfig = configDoc.config && typeof configDoc.config === 'object'
    ? configDoc.config
    : {};
  const mobKillTimes = profileConfig.kill_seconds_by_mob || configDoc.kill_seconds_by_mob || {};
  const mobKillTimeEvidence = String(profileConfig.kill_seconds_evidence || configDoc.kill_seconds_evidence || 'operator_supplied_model');
  const mobs = (resourceData.bots_mobs || []).map(row => {
    const botInfo = botsInfoById.get(number(row.BotID));
    const equipment = aggregateEquipment(botInfo, itemsById);
    const counts = parsePipe(row.it_drop_count);
    const chances = parsePipe(row.it_drop_chance);
    const drops = [];
    for (let i = 0; i < 5; i++) {
      const itemId = number(row['it_drop_' + i], 0);
      const amount = number(counts[i], 0);
      const chancePct = Number(chances[i] || 0);
      if (itemId > 0 && amount > 0 && Number.isFinite(chancePct) && chancePct > 0) {
        drops.push({ item_id: itemId, amount, chance_pct: chancePct });
      }
    }
    return {
      id: number(row.ID),
      bot_id: number(row.BotID),
      name: String(botInfo?.Name || ('Mob #' + row.ID)),
      level: Math.max(1, number(row.Level, 1)),
      power: Math.max(0, number(row.Power, 0)),
      boss: bool(row.Boss),
      spawn_count: Math.max(1, number(row.Number, 1)),
      respawn_seconds: Math.max(0, number(row.Respawn, 0)),
      world_id: number(row.WorldID, 0),
      drops,
      equipment_item_ids: equipment.item_ids,
      equipment_attributes: equipment.attributes,
      kill_seconds: Number.isFinite(Number(mobKillTimes[String(number(row.ID))])) && Number(mobKillTimes[String(number(row.ID))]) > 0
        ? Number(mobKillTimes[String(number(row.ID))])
        : null,
      kill_seconds_evidence: mobKillTimes[String(number(row.ID))] ? mobKillTimeEvidence : 'unknown',
    };
  });

  const nodes = (resourceData.nodes_collecting || []).map(row => ({
    id: number(row.ID),
    name: String(row.Name || ''),
    type: String(row.Type || ''),
    level: Math.max(1, number(row.Level, 1)),
    health: Math.max(1, number(row.Health, 1)),
    world_id: number(row.WorldID, 0),
    switch_id: number(row.SwitchID, 0),
    items: parseNodeProperties(row.Properties),
    respawn_seconds: Number.isFinite(Number((profileConfig.respawn_seconds_by_node || configDoc.respawn_seconds_by_node)?.[String(number(row.ID))]))
      ? Number((profileConfig.respawn_seconds_by_node || configDoc.respawn_seconds_by_node)[String(number(row.ID))])
      : null,
    action_seconds_per_hit: Number.isFinite(Number((profileConfig.action_seconds_per_hit_by_node || configDoc.action_seconds_per_hit_by_node)?.[String(number(row.ID))]))
      ? Number((profileConfig.action_seconds_per_hit_by_node || configDoc.action_seconds_per_hit_by_node)[String(number(row.ID))])
      : null,
  }));

  const quests = (resourceData.quests || []).map(row => ({
    id: number(row.ID),
    name: String(row.Name || ''),
    experience: Math.max(0, number(row.Exp)),
    gold: Math.max(0, number(row.Money)),
    flags: flagsText(row.Flags),
    repeatable: flagsText(row.Flags).includes('Type repeatable'),
    next_quest_id: number(row.NextQuestID, 0),
  }));

  const recipes = (resourceData.crafts || []).map(row => ({
    id: number(row.ID),
    item_id: number(row.ItemID),
    item_amount: Math.max(0, number(row.ItemValue)),
    fee: Math.max(0, number(row.Price)),
    world_id: number(row.WorldID, 0),
    required_items: parseRequiredItems(row.RequiredItems),
  }));

  const defaults = {
    quest_experience_percent_per_level: 40,
    quest_gold_percent_per_level: 40,
    repeatable_reward_max_level: 30,
    guild_progression_percent_per_level: 5,
    percent_products_by_price: 10,
    boss_downscale_divider: 30,
    scenario_min_power: 1,
    scenario_max_power: 10000,
    scenario_solo_stat_base_weight: 0.35,
    scenario_group_stat_base_weight: 0.25,
    scenario_diminishing_knee: 1500,
  };
  const configOverrides = profileConfig;
  const config = { ...defaults, ...configOverrides };

  const warehouseRows = resourceData.warehouses || [];
  const shops = warehouseRows.map(row => {
    const typeFlags = flagsText(row.Type).split(/[,|;]/).map(value => value.trim()).filter(Boolean);
    const parsed = parseWarehouseTrades(row.Trades, itemsById);
    const trades = parsed.trades.map(trade => {
      if (!typeFlags.includes('storage') || trade.products_cost !== null) return trade;
      const percent = Number(config.percent_products_by_price);
      return {
        ...trade,
        products_cost: Number.isFinite(percent)
          ? Math.trunc((Math.max(1, trade.price) * percent) / 100)
          : null,
        products_cost_source: Number.isFinite(percent)
          ? 'server_CTrade_GetProductsCost_translate_to_percent_rest'
          : 'unknown_live_sv_percent_products_by_price',
      };
    });
    return {
      id: number(row.ID),
      name: String(row.Name || ''),
      type_flags: typeFlags,
      currency_item_id: number(row.Currency, 0),
      world_id: number(row.WorldID, 0),
      storage_enabled: typeFlags.includes('storage'),
      // In the runtime WF_BUY shows BuyItem(): the player buys from the warehouse.
      // WF_SELL shows SellItem(): the player sells to the warehouse.
      sells_to_player: typeFlags.includes('buying'),
      buys_from_player: typeFlags.includes('selling'),
      trades,
      parser_warnings: parsed.warnings,
    };
  });

  const questBotRewardData = parseQuestBotRewards(resourceData.quest_bots || []);
  const optionalExtras = {
    warehouses: resourceData.warehouses || [],
    quest_bots: resourceData.quest_bots || [],
    quest_boards: resourceData.quest_boards || [],
    dungeons: resourceData.dungeons || [],
    worlds: resourceData.worlds || [],
    scenario_files: resourceData.scenarios || [],
  };

  const snapshot = {
    schema: 'mrpg.balance.snapshot.v1',
    meta: {
      generated_at: new Date().toISOString(),
      server_commit: cli.server_commit || process.env.MRPG_SERVER_COMMIT || null,
      config_revision: configDoc.revision || process.env.MRPG_BALANCE_CONFIG_REVISION || 'source-defaults-plus-operator-overrides',
      resource_status: resourceStatus,
      row_counts: Object.fromEntries(Object.entries(resourceStatus).map(([key, status]) => [key, status.rows ?? null])),
      complete_resources: [...requiredResources].every(key => resourceStatus[key]?.available),
      optional_resource_warnings: warnings,
      unsupported_resource_counts: {
        warehouses: optionalExtras.warehouses.length,
        quest_bots: optionalExtras.quest_bots.length,
        quest_boards: optionalExtras.quest_boards.length,
        dungeons: optionalExtras.dungeons.length,
        worlds: optionalExtras.worlds.length,
        scenario_files: optionalExtras.scenario_files.length,
      },
      normalized_warehouse_count: shops.length,
      warehouse_parser_warning_count: shops.reduce((sum, shop) => sum + shop.parser_warnings.length, 0),
      quest_bot_reward_count: questBotRewardData.rewards.length,
      quest_bot_parser_warning_count: questBotRewardData.warnings.length,
      parser_warnings: [
        ...shops.flatMap(shop => shop.parser_warnings.map(warning => ({ resource: 'warehouses', warehouse_id: shop.id, ...warning }))),
        ...questBotRewardData.warnings,
      ],
      player_telemetry_available: false,
      cohort_source: cli.cohorts ? 'user_supplied_file' : (cohorts.length ? 'config_file' : 'assumed_placeholder'),
      kill_time_source: Object.keys(mobKillTimes).length > 0 ? mobKillTimeEvidence : 'not_supplied',
      node_timing_source: (configOverrides.action_seconds_per_hit_by_node || configOverrides.respawn_seconds_by_node || configDoc.action_seconds_per_hit_by_node || configDoc.respawn_seconds_by_node) ? 'operator_supplied' : 'not_supplied',
    },
    config,
    config_provenance: {
      quest_experience_percent_per_level: 'src/game/variables.h default; verify against live server config if overridden',
      quest_gold_percent_per_level: 'src/game/variables.h default; verify against live server config if overridden',
      repeatable_reward_max_level: 'src/game/variables.h default; verify against live server config if overridden',
      guild_progression_percent_per_level: 'src/game/server/core/components/guilds/guild_data.h',
      boss_downscale_divider: 'src/game/server/core/balance/balance.cpp default',
      percent_products_by_price: 'src/game/variables.h default; verify against live server config if overridden',
    },
    cohorts: cohortList,
    attribute_definitions: attributeDefinitions,
    items,
    mobs,
    nodes,
    quests,
    quest_bot_rewards: questBotRewardData.rewards,
    recipes,
    shops,
    scenario_power_cases: configOverrides.scenario_power_cases || configDoc.scenario_power_cases || [],
    variants: configOverrides.variants || configDoc.variants || [],
    sensitivity_cases: configOverrides.sensitivity_cases || configDoc.sensitivity_cases || [],
    ...((configOverrides.objective || configDoc.objective) ? { objective: (configOverrides.objective || configDoc.objective) } : {}),
  };

  // Hash all data except volatile generation time and the hash itself.
  const hashPayload = structuredClone(snapshot);
  delete hashPayload.meta.generated_at;
  hashPayload.meta.content_hash = undefined;
  snapshot.meta.content_hash = createHash('sha256').update(JSON.stringify(stable(hashPayload))).digest('hex');
  snapshot.meta.snapshot_id = snapshot.meta.content_hash;

  if (cli.snapshot_output) {
    await writeFile(resolve(cli.snapshot_output), JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
  }

  let output = snapshot;
  if (cli.simulate) {
    const engine = cli.engine || process.env.MRPG_BALANCE_SIMULATOR_BIN;
    if (!engine) throw new Error('Set MRPG_BALANCE_SIMULATOR_BIN or pass --engine when using --simulate.');
    const run = spawnSync(resolve(engine), [], {
      input: JSON.stringify(snapshot),
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    if (run.error) throw run.error;
    if (run.signal) throw new Error('Balance simulator terminated by signal ' + run.signal);
    if (!run.stdout) throw new Error('Balance simulator returned empty stdout. ' + (run.stderr || ''));
    try { output = JSON.parse(run.stdout); }
    catch { throw new Error('Balance simulator returned invalid JSON: ' + (run.stderr || run.stdout.slice(0, 1000))); }
    if (run.status !== 0 && output.verdict !== 'error') {
      throw new Error('Balance simulator exited with code ' + run.status);
    }
  }

  const rendered = JSON.stringify(output, null, 2) + '\n';
  if (cli.output) await writeFile(resolve(cli.output), rendered, 'utf8');
  else process.stdout.write(rendered);
}

main().catch(error => {
  process.stderr.write('balance-snapshot: ' + String(error.message || error) + '\n');
  process.exitCode = 1;
});
