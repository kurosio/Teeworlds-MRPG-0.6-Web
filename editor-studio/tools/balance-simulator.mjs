#!/usr/bin/env node
/**
 * MRPG Balance Simulator orchestration layer.
 *
 * The C++ balance_model executable is the formula authority. This module
 * snapshots Editor Studio data, parses the server's content DSL, builds
 * a dependency/report view, and sends formula inputs to that executable.
 * It never writes to the game database or proposes content changes.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const API_PATH = 'api/ai.php';
const DEFAULT_PAGE_SIZE = 500;
const DEFAULT_MAX_RECORDS = 20000;
const BALANCE_RESOURCES = [
  'items', 'bots_mobs', 'nodes_collecting', 'crafts', 'warehouses',
  'quests', 'quest_bots', 'dungeons', 'quest_boards', 'quest_board_links',
  'worlds', 'aethers', 'bots_info', 'bots_npc', 'scenarios',
];

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
}

function sha256(value) {
  return createHash('sha256').update(JSON.stringify(stableValue(value))).digest('hex');
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function numeric(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function recordId(record) {
  return String(record?.ID ?? record?.id ?? '');
}

export function parsePipeValues(raw, expectedLength = 5) {
  const values = Array(expectedLength).fill(0);
  // Match the server's ParsePipedValues sscanf format: "|v1|v2|...|".
  // A missing value stops subsequent assignments instead of shifting later
  // numbers into an earlier slot.
  if (typeof raw !== 'string' || raw.trim() === '' || !raw.startsWith('|')) return values;
  const segments = raw.split('|');
  for (let index = 0; index < expectedLength; index += 1) {
    const segment = segments[index + 1];
    if (segment === undefined || segment.trim() === '') break;
    const match = segment.match(/^\s*[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/i);
    if (!match) break;
    const value = Number(match[0]);
    if (!Number.isFinite(value)) break;
    values[index] = value;
  }
  return values;
}

function parseBracketEntries(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  const entries = [];
  for (const match of raw.matchAll(/\[([^\]]+)\]/g)) {
    const parts = match[1].split('/').map((part) => part.trim());
    if (parts.length < 2 || parts.length > 3) continue;
    const itemId = numeric(parts[0], NaN);
    if (!Number.isInteger(itemId) || itemId <= 0) continue;
    if (parts.length === 2) {
      const chance = numeric(parts[1], NaN);
      if (Number.isFinite(chance)) entries.push({ item_id: itemId, amount: null, weight: chance });
    } else {
      const amount = numeric(parts[1], NaN);
      const chance = numeric(parts[2], NaN);
      if (Number.isFinite(amount) && Number.isFinite(chance)) {
        entries.push({ item_id: itemId, amount, weight: chance });
      }
    }
  }
  return entries;
}

/** Mirrors the C++ world loader: normalize positive Properties weights. */
export function parseNodeProperties(raw) {
  const parsed = parseBracketEntries(raw).filter((entry) => entry.weight > 0 && entry.weight <= 100);
  const totalWeight = parsed.reduce((sum, entry) => sum + entry.weight, 0);
  if (totalWeight <= 0) return [];
  return parsed.map((entry) => ({
    ...entry,
    probability: entry.weight / totalWeight,
    expected_quantity: entry.amount === null ? 1.5 : entry.amount,
  }));
}

export function parseCraftIngredients(raw) {
  // CraftManager parses [ItemID/Value] (two values), unlike gathering
  // Properties where [ItemID/Chance] is a weighted entry.
  return parseBracketEntries(raw)
    .filter((entry) => entry.amount === null && Number.isInteger(entry.weight) && entry.weight > 0)
    .map((entry) => ({ item_id: entry.item_id, quantity: entry.weight }));
}

/** Mirrors warehouse_data.cpp's [ItemID/Value(Price[/Products])] rows. */
export function parseWarehouseTrades(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  const trades = [];
  for (const line of raw.split(/\r?\n/)) {
    const match = line.trim().match(/^\[(\d+)\s*\/\s*(\d+)\s*\(\s*(\d+)(?:\s*\/\s*(\d+))?\s*\)\]$/);
    if (!match) continue;
    trades.push({
      item_id: Number(match[1]),
      item_quantity: Number(match[2]),
      price: Number(match[3]),
      explicit_products_cost: match[4] === undefined ? null : Number(match[4]),
    });
  }
  return trades;
}

function parseJsonField(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || value.trim() === '') return null;
  try { return JSON.parse(value); } catch { return null; }
}

function ensureResources(snapshot) {
  const value = snapshot?.resources ?? snapshot?.data ?? snapshot;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Snapshot must contain a resources object keyed by Editor Studio resource name.');
  }
  const normalized = {};
  for (const [key, rows] of Object.entries(value)) {
    if (Array.isArray(rows)) normalized[key] = rows;
  }
  return normalized;
}

async function apiGet(baseUrl, token, params, fetchImpl = fetch) {
  const url = new URL(API_PATH, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  const body = await response.text();
  let payload;
  try { payload = JSON.parse(body); } catch {
    throw new Error(`Editor Studio returned non-JSON response (HTTP ${response.status}).`);
  }
  if (!response.ok || payload?.ok === false) {
    throw new Error(payload?.error || payload?.message || `Editor Studio request failed (HTTP ${response.status}).`);
  }
  return payload;
}

export async function fetchEditorSnapshot({
  editorUrl,
  token,
  fetchImpl = fetch,
  pageSize = DEFAULT_PAGE_SIZE,
  maxRecords = DEFAULT_MAX_RECORDS,
} = {}) {
  if (!editorUrl) throw new Error('Set --editor-url or EDITOR_STUDIO_URL.');
  if (!token) throw new Error('Set EDITOR_STUDIO_TOKEN (the token is read from the environment, not CLI arguments).');

  const baseUrl = editorUrl.replace(/\/+$/, '');
  const bootstrap = await apiGet(baseUrl, token, { action: 'bootstrap', include_schemas: 0 }, fetchImpl);
  const readable = new Set(Object.keys(bootstrap.resources_summary ?? {}));
  const frameworkDomains = bootstrap.balance_framework?.domains ?? {};
  const domainResources = new Set(Object.values(frameworkDomains).flatMap((value) => asArray(value)));
  const selected = BALANCE_RESOURCES.filter((resource) => readable.has(resource)
    && (domainResources.size === 0 || domainResources.has(resource)));

  const resources = {};
  const resourceMeta = {};
  for (const resource of selected) {
    const rows = [];
    let offset = 0;
    let total = null;
    let pages = 0;
    do {
      const page = await apiGet(baseUrl, token, {
        action: 'list',
        resource,
        limit: Math.min(pageSize, 500),
        offset,
        max_bytes: 2097152,
        decode: 1,
      }, fetchImpl);
      const pageRows = asArray(page.rows);
      if (total === null) total = numeric(page.total, pageRows.length);
      rows.push(...pageRows);
      pages += 1;
      const next = page.next_offset;
      if (next === null || next === undefined || pageRows.length === 0) break;
      offset = numeric(next, offset + pageRows.length);
      if (rows.length >= maxRecords) break;
      if (pages > Math.ceil(maxRecords / Math.max(1, pageSize)) + 2) {
        throw new Error(`Pagination safety limit exceeded for resource ${resource}.`);
      }
    } while (offset < total && rows.length < maxRecords);
    resources[resource] = rows;
    resourceMeta[resource] = {
      total: total ?? rows.length,
      loaded: rows.length,
      truncated: (total ?? rows.length) > rows.length,
      pages,
    };
  }

  const snapshot = {
    schema_version: 1,
    captured_at: new Date().toISOString(),
    source: 'editor-studio-live-read',
    bootstrap: {
      api_version: bootstrap.api_version ?? null,
      resources_summary: bootstrap.resources_summary ?? {},
      balance_framework_version: bootstrap.balance_framework?.version ?? null,
      balance_framework: bootstrap.balance_framework ?? {},
      task_profiles: bootstrap.task_profiles ?? {},
    },
    resource_meta: resourceMeta,
    resources,
  };
  snapshot.snapshot_hash = sha256({
    api_version: snapshot.bootstrap.api_version,
    resources: snapshot.resources,
    resource_meta: snapshot.resource_meta,
    balance_framework: snapshot.bootstrap.balance_framework,
  });
  return snapshot;
}

function addSource(sourceIndex, itemId, source) {
  const key = String(itemId);
  if (!sourceIndex[key]) sourceIndex[key] = [];
  sourceIndex[key].push(source);
}

function collectScenarioMobs(value, owner, output, issues = []) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const entry of value) collectScenarioMobs(entry, owner, output, issues);
    return;
  }
  if (Array.isArray(value.mobs)) {
    const scenarioTag = typeof value.tag === 'string' ? value.tag : '';
    const keepMode = typeof value.keep === 'string' ? value.keep : 'step';
    for (let index = 0; index < value.mobs.length; index += 1) {
      const mob = value.mobs[index] ?? {};
      const rawPower = mob.power ?? 1;
      const rawLevel = mob.level ?? 1;
      const rawCount = mob.count ?? 1;
      const power = numeric(rawPower, NaN);
      const level = numeric(rawLevel, NaN);
      const count = numeric(rawCount, NaN);
      if (!Number.isFinite(power) || power <= 0 || !Number.isInteger(power)) {
        issues.push({
          severity: 'warning',
          code: 'scenario_mob_dynamic_power_not_simulated',
          resource: owner.resource,
          id: owner.id,
          message: `Scenario mob ${index} uses a non-literal or invalid power value; the live expression is not evaluated by the offline model.`,
        });
      }
      if (!Number.isFinite(level) || level <= 0 || !Number.isInteger(level)) {
        issues.push({
          severity: 'warning',
          code: 'scenario_mob_dynamic_level_not_simulated',
          resource: owner.resource,
          id: owner.id,
          message: `Scenario mob ${index} uses a non-literal or invalid level value; the live expression is not evaluated by the offline model.`,
        });
      }
      if (!Number.isFinite(count) || count < 0 || !Number.isInteger(count)) {
        issues.push({
          severity: 'warning',
          code: 'scenario_mob_dynamic_count_not_simulated',
          resource: owner.resource,
          id: owner.id,
          message: `Scenario mob ${index} uses a non-literal or invalid count value; the live expression is not evaluated by the offline model.`,
        });
      }
      const rawDrops = asArray(mob.drops);
      if (rawDrops.length > 5) {
        issues.push({
          severity: 'warning',
          code: 'scenario_mob_drop_slot_overflow',
          resource: owner.resource,
          id: owner.id,
          message: `Scenario mob ${index} has ${rawDrops.length} drop entries; the runtime supports only five slots.`,
        });
      }
      const drops = rawDrops.slice(0, 5).map((drop, slot) => ({
        item_id: numeric(drop?.item_id, 0),
        base_quantity: Math.max(1, numeric(drop?.count, 1)),
        base_chance: Math.max(0, numeric(drop?.chance, 0)),
        slot,
      })).filter((drop) => drop.item_id > 0);
      output.push({
        id: `${owner.resource}:${owner.id}:mob:${index}`,
        source_resource: owner.resource,
        source_id: String(owner.id),
        source_owner: `${owner.resource}:${owner.id}`,
        source_item_id: owner.resource === 'items' ? String(owner.id) : null,
        quest_id: owner.resource === 'quest_bots' ? String(owner.quest_id ?? '') : null,
        bot_id: numeric(mob.bot_id, 0),
        base_power: Number.isFinite(power) && power > 0 ? Math.round(power) : 1,
        mob_level: Number.isFinite(level) && level > 0 ? Math.round(level) : 1,
        spawn_count: Number.isFinite(count) && count >= 0 ? Math.round(count) : 1,
        boss: Boolean(mob.boss),
        tag: scenarioTag,
        keep_mode: keepMode,
        respawn_enabled: scenarioTag.length === 0,
        drops,
        formula_inputs_verified: Number.isFinite(power) && Number.isInteger(power) && Number.isFinite(level) && level > 0 && Number.isInteger(level) && Number.isFinite(count) && count >= 0 && Number.isInteger(count),
      });
    }
  }
  for (const [key, child] of Object.entries(value)) {
    if (key !== 'mobs') collectScenarioMobs(child, owner, output, issues);
  }
}

function deriveReachableItems(itemSources, crafts, reachableQuestIds = new Set()) {
  const reachable = new Set();
  const conditional = [];
  for (const [itemId, sources] of Object.entries(itemSources)) {
    for (const source of sources) {
      if (['mob_drop', 'gathering_node', 'warehouse_trade'].includes(source.type)) {
        if (source.type !== 'warehouse_trade' || source.direction === 'player_can_buy' || source.direction === 'player_can_buy_and_sell') {
          reachable.add(String(itemId));
        }
      } else if (['random_box', 'deterministic_box', 'item_scenario_reward'].includes(source.type)) {
        conditional.push({ item_id: String(itemId), source_item_id: String(source.source_item_id) });
      } else if (['quest_step_reward', 'quest_action_pickup'].includes(source.type)) {
        conditional.push({ item_id: String(itemId), quest_id: String(source.quest_id), requires_quest_access: true });
      } else if (source.type === 'scenario_mob_drop') {
        conditional.push({
          item_id: String(itemId),
          source_resource: source.source_resource,
          source_item_id: source.source_item_id ? String(source.source_item_id) : '',
          quest_id: source.quest_id ? String(source.quest_id) : '',
          requires_scenario_access: true,
        });
      }
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const source of conditional) {
      const sourceIsReachable = source.requires_quest_access
        ? reachableQuestIds.has(source.quest_id)
        : source.requires_scenario_access
          ? (source.source_resource === 'items' && reachable.has(source.source_item_id))
            || (source.source_resource === 'quest_bots' && reachableQuestIds.has(source.quest_id))
          : reachable.has(source.source_item_id);
      if (sourceIsReachable && !reachable.has(source.item_id)) {
        reachable.add(source.item_id);
        changed = true;
      }
    }
    for (const craft of crafts) {
      if (craft.output_item_id <= 0 || craft.required_items.length === 0) continue;
      const inputsReachable = craft.required_items.every((entry) => reachable.has(String(entry.item_id)));
      if (inputsReachable && !reachable.has(String(craft.output_item_id))) {
        reachable.add(String(craft.output_item_id));
        changed = true;
      }
    }
  }
  return [...reachable].sort((a, b) => Number(a) - Number(b));
}

function detectCraftCycles(crafts) {
  const graph = new Map();
  for (const craft of crafts) {
    const output = String(craft.output_item_id);
    if (!graph.has(output)) graph.set(output, new Set());
    for (const ingredient of craft.required_items) {
      graph.get(output).add(String(ingredient.item_id));
    }
  }
  const state = new Map();
  const stack = [];
  const cycles = [];
  const visit = (node) => {
    const status = state.get(node) ?? 0;
    if (status === 2) return;
    if (status === 1) {
      const start = stack.indexOf(node);
      cycles.push([...stack.slice(start), node]);
      return;
    }
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      if (graph.has(next)) visit(next);
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const node of graph.keys()) visit(node);
  return cycles;
}

function parseQuestItemSpec(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const itemId = numeric(value.id ?? value.ID, 0);
  const quantity = numeric(value.value ?? value.Value, 0);
  if (!Number.isInteger(itemId) || itemId <= 0 || !Number.isInteger(quantity) || quantity <= 0) return null;
  return { item_id: itemId, quantity };
}

function analyzeQuestProgression(resources, itemSources, itemById) {
  const quests = asArray(resources.quests);
  const questBots = asArray(resources.quest_bots);
  const npcs = asArray(resources.bots_npc);
  const boardLinks = asArray(resources.quest_board_links);
  const questBoards = new Set(asArray(resources.quest_boards).map((row) => recordId(row)));
  const questById = new Map(quests.map((quest) => [String(quest.ID), quest]));
  const entryQuestIds = new Set();
  const issues = [];
  const itemSinks = [];
  const steps = [];
  const questBotById = new Map(questBots.map((row) => [recordId(row), row]));

  for (const npc of npcs) {
    const questId = numeric(npc.GiveQuestID, 0);
    if (questId <= 0) continue;
    if (!questById.has(String(questId))) {
      issues.push({
        severity: 'error',
        code: 'npc_quest_giver_reference_missing',
        resource: 'bots_npc',
        id: recordId(npc),
        message: `NPC GiveQuestID references missing quest ${questId}.`,
      });
      continue;
    }
    entryQuestIds.add(String(questId));
  }

  for (const link of boardLinks) {
    const questId = numeric(link.QuestID, 0);
    const boardId = numeric(link.DailyBoardID, 0);
    if (!questById.has(String(questId))) {
      issues.push({
        severity: 'error',
        code: 'quest_board_quest_reference_missing',
        resource: 'quest_board_links',
        id: recordId(link),
        message: `Quest board link references missing quest ${questId}.`,
      });
      continue;
    }
    if (!questBoards.has(String(boardId))) {
      issues.push({
        severity: 'error',
        code: 'quest_board_reference_missing',
        resource: 'quest_board_links',
        id: recordId(link),
        message: `Quest board link references missing board ${boardId}.`,
      });
      continue;
    }
    entryQuestIds.add(String(questId));
  }

  // A quest reached through a known NPC/board entry also unlocks its NextQuest chain.
  const reachableQuestIds = new Set();
  const pending = [...entryQuestIds];
  while (pending.length > 0) {
    const id = pending.shift();
    if (reachableQuestIds.has(id)) continue;
    reachableQuestIds.add(id);
    const quest = questById.get(id);
    const nextId = numeric(quest?.NextQuestID, 0);
    if (nextId > 0 && questById.has(String(nextId)) && !reachableQuestIds.has(String(nextId))) {
      pending.push(String(nextId));
    }
  }

  for (const bot of questBots) {
    const questId = numeric(bot.QuestID, 0);
    const stepNumber = numeric(bot.Step, 0);
    const owner = recordId(bot);
    if (!questById.has(String(questId))) {
      issues.push({
        severity: 'error',
        code: 'quest_step_parent_missing',
        resource: 'quest_bots',
        id: owner,
        message: `Quest bot step references missing quest ${questId}.`,
      });
      continue;
    }

    const tasks = parseJsonField(bot.TasksData) ?? {};
    if (typeof tasks !== 'object' || Array.isArray(tasks)) {
      issues.push({
        severity: 'warning',
        code: 'quest_tasks_data_invalid',
        resource: 'quest_bots',
        id: owner,
        message: 'TasksData is not a JSON object; quest task economy data was not analyzed.',
      });
      continue;
    }

    let rewardItemCount = 0;
    let consumedItemCount = 0;
    const requiredItems = asArray(tasks.required_items);
    for (const required of requiredItems) {
      const parsed = parseQuestItemSpec(required);
      if (!parsed) {
        issues.push({
          severity: 'warning',
          code: 'quest_required_item_invalid',
          resource: 'quest_bots',
          id: owner,
          message: 'A required_items entry has an invalid item id or quantity.',
        });
        continue;
      }
      const type = String(required.type ?? 'default').toLowerCase();
      const consumes = type !== 'show';
      itemSinks.push({
        type: type === 'show' ? 'quest_show_requirement' : (type === 'pickup' ? 'quest_instance_pickup_consumed' : 'quest_item_handin'),
        quest_id: questId,
        quest_step_id: owner,
        item_id: parsed.item_id,
        quantity: parsed.quantity,
        consumes,
      });
      if (consumes) consumedItemCount += 1;
      if (!itemById.has(String(parsed.item_id))) {
        issues.push({
          severity: 'error',
          code: 'quest_required_item_missing',
          resource: 'quest_bots',
          id: owner,
          message: `Quest requirement references missing item ${parsed.item_id}.`,
        });
      }
    }

    const rewards = asArray(tasks.reward_items);
    for (const reward of rewards) {
      const parsed = parseQuestItemSpec(reward);
      if (!parsed) {
        issues.push({
          severity: 'warning',
          code: 'quest_reward_item_invalid',
          resource: 'quest_bots',
          id: owner,
          message: 'A reward_items entry has an invalid item id or quantity.',
        });
        continue;
      }
      addSource(itemSources, parsed.item_id, {
        type: 'quest_step_reward',
        source_id: owner,
        quest_id: questId,
        quest_step: stepNumber,
        quantity: parsed.quantity,
      });
      rewardItemCount += 1;
      if (!itemById.has(String(parsed.item_id))) {
        issues.push({
          severity: 'error',
          code: 'quest_reward_item_missing',
          resource: 'quest_bots',
          id: owner,
          message: `Quest reward references missing item ${parsed.item_id}.`,
        });
      }
    }

    const moveTo = asArray(tasks.move_to);
    let movePickupCount = 0;
    let moveRequiredCount = 0;
    for (let index = 0; index < moveTo.length; index += 1) {
      const action = moveTo[index];
      const picked = parseQuestItemSpec(action?.pick_up_item);
      if (picked) {
        addSource(itemSources, picked.item_id, {
          type: 'quest_action_pickup',
          source_id: owner,
          quest_id: questId,
          quest_step: stepNumber,
          action_index: index,
          quantity: picked.quantity,
        });
        movePickupCount += 1;
        if (!itemById.has(String(picked.item_id))) {
          issues.push({
            severity: 'error',
            code: 'quest_action_pickup_item_missing',
            resource: 'quest_bots',
            id: owner,
            message: `Quest action pickup references missing item ${picked.item_id}.`,
          });
        }
      }
      const required = parseQuestItemSpec(action?.required_item);
      if (required) {
        itemSinks.push({
          type: 'quest_action_consumption',
          quest_id: questId,
          quest_step_id: owner,
          action_index: index,
          item_id: required.item_id,
          quantity: required.quantity,
          consumes: true,
        });
        moveRequiredCount += 1;
        if (!itemById.has(String(required.item_id))) {
          issues.push({
            severity: 'error',
            code: 'quest_action_required_item_missing',
            resource: 'quest_bots',
            id: owner,
            message: `Quest action requires missing item ${required.item_id}.`,
          });
        }
      }
    }

    steps.push({
      id: owner,
      quest_id: questId,
      step: stepNumber,
      known_entry_path: reachableQuestIds.has(String(questId)),
      reward_item_count: rewardItemCount,
      consumed_item_count: consumedItemCount + moveRequiredCount,
      show_only_requirement_count: itemSinks.filter((sink) => sink.quest_step_id === owner && sink.type === 'quest_show_requirement').length,
      action_pickup_count: movePickupCount,
      defeat_bots: asArray(tasks.defeat_bots).map((entry) => ({
        bot_id: numeric(entry?.id, 0),
        required_count: numeric(entry?.value, 0),
      })),
    });
  }

  const questsWithoutKnownEntry = quests
    .filter((quest) => !reachableQuestIds.has(String(quest.ID)))
    .map((quest) => String(quest.ID));

  for (const questId of questsWithoutKnownEntry) {
    const hasSteps = questBots.some((bot) => String(numeric(bot.QuestID, 0)) === questId);
    if (hasSteps) {
      issues.push({
        severity: 'warning',
        code: 'quest_has_no_known_entry_path',
        resource: 'quests',
        id: questId,
        message: 'No NPC GiveQuestID, quest-board link or reachable NextQuest chain was found in the loaded snapshot. Scenario or other runtime entry paths may still exist.',
      });
    }
  }

  return {
    entry_quest_ids: [...entryQuestIds].sort((a, b) => Number(a) - Number(b)),
    reachable_quest_ids: [...reachableQuestIds].sort((a, b) => Number(a) - Number(b)),
    steps,
    item_sinks: itemSinks,
    issues,
  };
}

function analyzeQuestChains(quests) {
  const byId = new Map(quests.map((quest) => [String(quest.ID), quest]));
  const issues = [];
  for (const quest of quests) {
    const next = numeric(quest.NextQuestID, 0);
    if (next > 0 && !byId.has(String(next))) {
      issues.push({
        severity: 'warning',
        code: 'quest_next_reference_missing',
        resource: 'quests',
        id: recordId(quest),
        message: `NextQuestID ${next} is not present in the loaded quest snapshot.`,
      });
    }
  }
  const visited = new Set();
  for (const quest of quests) {
    const start = String(quest.ID);
    const path = [];
    const positions = new Map();
    let current = start;
    while (current && byId.has(current)) {
      if (positions.has(current)) {
        const cycle = path.slice(positions.get(current)).concat(current);
        issues.push({
          severity: 'error',
          code: 'quest_chain_cycle',
          resource: 'quests',
          id: start,
          message: `Quest chain contains a cycle: ${cycle.join(' -> ')}.`,
        });
        break;
      }
      if (visited.has(current)) break;
      positions.set(current, path.length);
      path.push(current);
      const next = numeric(byId.get(current)?.NextQuestID, 0);
      current = next > 0 ? String(next) : '';
    }
    for (const id of path) visited.add(id);
  }
  return issues;
}

export function analyzeContentSnapshot(snapshot) {
  const resources = ensureResources(snapshot);
  const items = asArray(resources.items);
  const mobs = asArray(resources.bots_mobs);
  const nodes = asArray(resources.nodes_collecting);
  const craftsRaw = asArray(resources.crafts);
  const warehouses = asArray(resources.warehouses);
  const quests = asArray(resources.quests);
  const itemById = new Map(items.map((item) => [String(item.ID), item]));
  const itemSources = {};
  const issues = [];
  const mobAnalysis = [];
  const nodeAnalysis = [];
  const craftAnalysis = [];
  const craftSinks = [];
  const warehouseAnalysis = [];
  const warehouseSinks = [];

  for (const mob of mobs) {
    const ids = Array.from({ length: 5 }, (_, index) => numeric(mob[`it_drop_${index}`], 0));
    const quantities = parsePipeValues(mob.it_drop_count);
    const chances = parsePipeValues(mob.it_drop_chance);
    const drops = [];
    for (let index = 0; index < ids.length; index += 1) {
      const itemId = ids[index];
      if (itemId <= 0) continue;
      const quantity = quantities[index];
      const chance = chances[index];
      if (quantity <= 0 || chance <= 0) {
        issues.push({
          severity: 'warning',
          code: 'mob_drop_has_non_positive_value',
          resource: 'bots_mobs',
          id: recordId(mob),
          message: `Drop slot ${index} has item ${itemId} but a non-positive quantity or chance.`,
        });
        continue;
      }
      const drop = { item_id: itemId, base_quantity: quantity, base_chance: chance, slot: index };
      drops.push(drop);
      addSource(itemSources, itemId, {
        type: 'mob_drop',
        source_id: recordId(mob),
        mob_level: numeric(mob.Level, 0),
        quantity,
        chance_pct: chance,
      });
      if (!itemById.has(String(itemId))) {
        issues.push({
          severity: 'error',
          code: 'mob_drop_item_missing',
          resource: 'bots_mobs',
          id: recordId(mob),
          message: `Mob drop references missing item ${itemId}.`,
        });
      }
    }
    mobAnalysis.push({
      id: recordId(mob),
      bot_id: numeric(mob.BotID, 0),
      level: numeric(mob.Level, 0),
      power: numeric(mob.Power, 0),
      count: numeric(mob.Number, 0),
      respawn_seconds: numeric(mob.Respawn, null),
      boss: Boolean(numeric(mob.Boss, 0)),
      drops,
    });
  }

  for (const node of nodes) {
    const itemsForNode = parseNodeProperties(String(node.Properties ?? ''));
    const totalWeight = itemsForNode.reduce((sum, entry) => sum + entry.weight, 0);
    for (const entry of itemsForNode) {
      addSource(itemSources, entry.item_id, {
        type: 'gathering_node',
        source_id: recordId(node),
        node_type: String(node.Type ?? ''),
        required_profession_level: numeric(node.Level, 0),
        chance_pct: entry.probability * 100,
        expected_quantity_per_harvest: entry.expected_quantity,
      });
      if (!itemById.has(String(entry.item_id))) {
        issues.push({
          severity: 'error',
          code: 'gathering_item_missing',
          resource: 'nodes_collecting',
          id: recordId(node),
          message: `Properties references missing item ${entry.item_id}.`,
        });
      }
    }
    if (itemsForNode.length === 0) {
      issues.push({
        severity: 'error',
        code: 'gathering_properties_invalid',
        resource: 'nodes_collecting',
        id: recordId(node),
        message: 'Properties contains no valid positive weighted item entries.',
      });
    }
    const runtimeRespawnSeconds = 20;
    nodeAnalysis.push({
      id: recordId(node),
      name: String(node.Name ?? ''),
      type: String(node.Type ?? ''),
      required_profession_level: numeric(node.Level, 0),
      health: numeric(node.Health, 0),
      items: itemsForNode.map((entry) => ({
        item_id: entry.item_id,
        normalized_chance_pct: entry.probability * 100,
        expected_quantity_per_harvest: entry.expected_quantity,
      })),
      runtime_respawn_seconds: runtimeRespawnSeconds,
      respawn_basis: 'server_default_20s; house_farm_override_not_in_snapshot',
      theoretical_respawn_limited_harvests_per_hour: 3600 / runtimeRespawnSeconds,
      limitations: ['Does not include tool hit count, gathering action time, travel, competition, house-farm respawn override or active player bonuses.'],
      total_configured_weight: totalWeight,
    });
  }

  // Item Data JSON is interpreted by the live CItemDescription loader.
  // Random box chances are weights normalized by ChanceProcessor; deterministic
  // boxes guarantee every listed item once per use; use_scenario rewards carry
  // an explicit chance percentage.
  for (const item of items) {
    const data = parseJsonField(item.Data);
    if (!data || typeof data !== 'object') continue;
    const randomBox = Array.isArray(data.random_box) ? data.random_box : [];
    const validRandom = randomBox.map((entry) => ({
      item_id: numeric(entry?.item_id, -1),
      value: numeric(entry?.value, 1),
      weight: numeric(entry?.chance, 100),
    })).filter((entry) => entry.item_id > 0 && entry.value > 0 && entry.weight > 0);
    const totalRandomWeight = validRandom.reduce((sum, entry) => sum + entry.weight, 0);
    for (const entry of validRandom) {
      const probability = totalRandomWeight > 0 ? entry.weight / totalRandomWeight : 0;
      addSource(itemSources, entry.item_id, {
        type: 'random_box',
        source_item_id: numeric(item.ID, 0),
        normalized_chance_pct: probability * 100,
        expected_quantity_per_open: entry.value * probability,
        configured_quantity: entry.value,
        chance_basis: 'normalized_weight',
      });
      if (!itemById.has(String(entry.item_id))) {
        issues.push({
          severity: 'error',
          code: 'random_box_item_missing',
          resource: 'items',
          id: recordId(item),
          message: `Random box references missing item ${entry.item_id}.`,
        });
      }
    }
    const deterministicBox = Array.isArray(data.box) ? data.box : [];
    for (const entry of deterministicBox) {
      const itemId = numeric(entry?.item_id, -1);
      const value = numeric(entry?.value, 1);
      if (itemId <= 0 || value <= 0) continue;
      addSource(itemSources, itemId, {
        type: 'deterministic_box',
        source_item_id: numeric(item.ID, 0),
        guaranteed_quantity_per_open: value,
        chance_pct: 100,
      });
      if (!itemById.has(String(itemId))) {
        issues.push({
          severity: 'error',
          code: 'box_item_missing',
          resource: 'items',
          id: recordId(item),
          message: `Deterministic box references missing item ${itemId}.`,
        });
      }
    }
    const scenarioRewards = Array.isArray(data.use_scenario?.rewards) ? data.use_scenario.rewards : [];
    for (const reward of scenarioRewards) {
      const itemId = numeric(reward?.item_id, -1);
      const value = numeric(reward?.value, 0);
      const chance = Math.max(0, Math.min(100, numeric(reward?.chance, 100)));
      if (itemId <= 0 || value <= 0 || chance <= 0) continue;
      addSource(itemSources, itemId, {
        type: 'item_scenario_reward',
        source_item_id: numeric(item.ID, 0),
        quantity: value,
        chance_pct: chance,
        expected_quantity_per_completion: value * chance / 100,
      });
      if (!itemById.has(String(itemId))) {
        issues.push({
          severity: 'error',
          code: 'item_scenario_reward_missing',
          resource: 'items',
          id: recordId(item),
          message: `Item scenario reward references missing item ${itemId}.`,
        });
      }
    }
  }

  for (const craft of craftsRaw) {
    const requiredItems = parseCraftIngredients(String(craft.RequiredItems ?? ''));
    const outputId = numeric(craft.ItemID, 0);
    const outputValue = numeric(craft.ItemValue, 0);
    const ingredients = [];
    for (const ingredient of requiredItems) {
      ingredients.push(ingredient);
      craftSinks.push({
        type: 'craft_ingredient',
        craft_id: recordId(craft),
        output_item_id: outputId,
        output_quantity: outputValue,
        item_id: ingredient.item_id,
        quantity: ingredient.quantity,
        consumes: true,
      });
      if (!itemById.has(String(ingredient.item_id))) {
        issues.push({
          severity: 'error',
          code: 'craft_ingredient_missing',
          resource: 'crafts',
          id: recordId(craft),
          message: `Craft references missing ingredient item ${ingredient.item_id}.`,
        });
      }
    }
    if (!itemById.has(String(outputId))) {
      issues.push({
        severity: 'error',
        code: 'craft_output_missing',
        resource: 'crafts',
        id: recordId(craft),
        message: `Craft output item ${outputId} does not exist in the item snapshot.`,
      });
    } else if (outputValue > 0) {
      addSource(itemSources, outputId, {
        type: 'craft_output',
        source_id: recordId(craft),
        output_quantity: outputValue,
      });
    }
    if (outputId > 0 && (outputValue <= 0 || numeric(craft.Price, 0) < 0 || ingredients.some((entry) => entry.quantity <= 0))) {
      issues.push({
        severity: 'error',
        code: 'craft_non_positive_value',
        resource: 'crafts',
        id: recordId(craft),
        message: 'Craft contains a non-positive output quantity, fee or ingredient quantity.',
      });
    }
    if (ingredients.some((entry) => entry.item_id === outputId)) {
      issues.push({
        severity: 'error',
        code: 'craft_self_dependency',
        resource: 'crafts',
        id: recordId(craft),
        message: `Craft output item ${outputId} is also required as an ingredient.`,
      });
    }
    craftAnalysis.push({
      id: recordId(craft),
      group: String(craft.GroupName ?? ''),
      output_item_id: outputId,
      output_quantity: outputValue,
      gold_fee: numeric(craft.Price, 0),
      required_items: ingredients,
      world_id: numeric(craft.WorldID, 0),
    });
  }

  const scenarioMobs = [];
  for (const dungeon of asArray(resources.dungeons)) {
    const scenario = parseJsonField(dungeon.Scenario);
    if (scenario) collectScenarioMobs(scenario, { resource: 'dungeons', id: recordId(dungeon) }, scenarioMobs, issues);
  }
  for (const item of items) {
    const scenario = parseJsonField(item.ScenarioData);
    if (scenario) collectScenarioMobs(scenario, { resource: 'items', id: recordId(item) }, scenarioMobs, issues);
  }
  for (const questBot of asArray(resources.quest_bots)) {
    const scenario = parseJsonField(questBot.ScenarioData);
    if (scenario) collectScenarioMobs(scenario, {
      resource: 'quest_bots',
      id: recordId(questBot),
      quest_id: numeric(questBot.QuestID, 0),
    }, scenarioMobs, issues);
  }
  for (const scenarioMob of scenarioMobs) {
    for (const drop of scenarioMob.drops) {
      addSource(itemSources, drop.item_id, {
        type: 'scenario_mob_drop',
        source_resource: scenarioMob.source_resource,
        source_id: scenarioMob.source_id,
        source_item_id: scenarioMob.source_item_id,
        quest_id: scenarioMob.quest_id,
        mob_id: scenarioMob.id,
        quantity: drop.base_quantity,
        chance_pct: drop.base_chance,
        access_status: scenarioMob.source_resource === 'dungeons'
          ? 'requires_dungeon_entry_validation'
          : 'conditional_on_owner_access',
      });
      if (!itemById.has(String(drop.item_id))) {
        issues.push({
          severity: 'error',
          code: 'scenario_mob_drop_item_missing',
          resource: scenarioMob.source_resource,
          id: scenarioMob.source_id,
          message: `Scenario mob drop references missing item ${drop.item_id}.`,
        });
      }
    }
  }

  const questProgression = analyzeQuestProgression(resources, itemSources, itemById);
  issues.push(...questProgression.issues);

  const craftCycles = detectCraftCycles(craftAnalysis);
  for (const cycle of craftCycles) {
    issues.push({
      severity: 'error',
      code: 'craft_dependency_cycle',
      resource: 'crafts',
      id: cycle[0],
      message: `Craft dependency cycle detected: ${cycle.join(' -> ')}.`,
    });
  }

  for (const warehouse of warehouses) {
    const trades = parseWarehouseTrades(String(warehouse.Trades ?? ''));
    const flags = String(warehouse.Type ?? '').toLowerCase();
    const isBuying = flags.includes('buying');
    const isSelling = flags.includes('selling');
    for (const trade of trades) {
      if (isSelling || isBuying) {
        if (isSelling) {
          addSource(itemSources, trade.item_id, {
            type: 'warehouse_trade',
            source_id: recordId(warehouse),
            direction: isBuying ? 'player_can_buy_and_sell' : 'player_can_buy',
            currency_item_id: numeric(warehouse.Currency, 0),
            currency_price: trade.price,
            item_quantity: trade.item_quantity,
          });
        }
      }
      if (!itemById.has(String(trade.item_id))) {
        issues.push({
          severity: 'error',
          code: 'warehouse_item_missing',
          resource: 'warehouses',
          id: recordId(warehouse),
          message: `Warehouse trade references missing item ${trade.item_id}.`,
        });
      }
      if (isBuying) {
        warehouseSinks.push({
          type: 'warehouse_npc_purchase',
          warehouse_id: recordId(warehouse),
          item_id: trade.item_id,
          quantity: trade.item_quantity,
          currency_item_id: numeric(warehouse.Currency, 0),
          currency_price: trade.price,
          consumes: true,
        });
      }
      if (numeric(warehouse.Currency, 0) > 0 && !itemById.has(String(numeric(warehouse.Currency, 0)))) {
        issues.push({
          severity: 'warning',
          code: 'warehouse_currency_missing',
          resource: 'warehouses',
          id: recordId(warehouse),
          message: `Warehouse currency item ${warehouse.Currency} is not present in the loaded items.`,
        });
      }
    }
    if (/collection\s*\(/i.test(String(warehouse.Trades ?? ''))) {
      issues.push({
        severity: 'info',
        code: 'warehouse_collection_not_expanded',
        resource: 'warehouses',
        id: recordId(warehouse),
        message: 'COLLECTION(...) trade rows are derived by the server from the live item catalogue and are not expanded by this offline parser.',
      });
    }
    warehouseAnalysis.push({
      id: recordId(warehouse),
      name: String(warehouse.Name ?? ''),
      type: String(warehouse.Type ?? ''),
      currency_item_id: numeric(warehouse.Currency, 0),
      player_can_buy: isSelling,
      player_can_sell: isBuying,
      trades: trades.map((trade) => ({
        ...trade,
        products_cost: trade.explicit_products_cost,
        products_cost_status: trade.explicit_products_cost === null
          ? 'runtime_config_required:SvPercentProductsByPrice'
          : 'verified_explicit_value',
      })),
    });
  }

  const reachableQuestSet = new Set(questProgression.reachable_quest_ids);
  const reachableItemIds = deriveReachableItems(itemSources, craftAnalysis, reachableQuestSet);
  const reachableItemSet = new Set(reachableItemIds);

  const questIssues = analyzeQuestChains(quests);
  issues.push(...questIssues);
  const questAnalysis = quests.map((quest) => ({
    id: recordId(quest),
    name: String(quest.Name ?? ''),
    next_quest_id: numeric(quest.NextQuestID, 0),
    base_gold_reward: numeric(quest.Money, 0),
    base_experience_reward: numeric(quest.Exp, 0),
    flags: quest.Flags ?? null,
    reward_scaling_status: 'base_record_value_only; runtime quest and guild multipliers require matching server configuration',
  }));

  for (const item of items) {
    const id = recordId(item);
    if (!reachableItemSet.has(id)) {
      issues.push({
        severity: 'warning',
        code: 'item_source_not_found_in_scanned_domains',
        resource: 'items',
        id,
        message: 'No reachable source path was found through loaded mob drops, gathering nodes, player-buyable warehouse trades, item containers, item-scenario rewards or fully supplied craft recipes. Other reward/runtime sources may exist and are not ruled out.',
      });
    }
  }

  const summary = {
    items: items.length,
    mobs: mobs.length,
    gathering_nodes: nodes.length,
    crafts: craftAnalysis.length,
    warehouses: warehouseAnalysis.length,
    quests: questAnalysis.length,
    quest_bot_steps: questProgression.steps.length,
    reachable_quests: questProgression.reachable_quest_ids.length,
    quest_item_sinks: questProgression.item_sinks.length,
    craft_item_sinks: craftSinks.length,
    warehouse_item_sinks: warehouseSinks.length,
    scenario_mobs: scenarioMobs.length,
    scenario_mob_drop_slots: scenarioMobs.reduce((sum, mob) => sum + mob.drops.length, 0),
    item_ids_with_known_sources: Object.keys(itemSources).length,
    reachable_item_count: reachableItemIds.length,
    craft_cycles: craftCycles.length,
    errors: issues.filter((issue) => issue.severity === 'error').length,
    warnings: issues.filter((issue) => issue.severity === 'warning').length,
  };

  return {
    summary,
    mob_records: mobAnalysis,
    gathering_nodes: nodeAnalysis,
    crafts: craftAnalysis,
    craft_sinks: craftSinks,
    warehouses: warehouseAnalysis,
    warehouse_sinks: warehouseSinks,
    quests: questAnalysis.map((quest) => ({
      ...quest,
      known_entry_path: reachableQuestSet.has(String(quest.id)),
      entry_status: reachableQuestSet.has(String(quest.id)) ? 'known_npc_board_or_chain' : 'no_known_entry_path',
    })),
    quest_progression: questProgression,
    scenario_mobs: scenarioMobs,
    item_sinks: [...craftSinks, ...warehouseSinks, ...questProgression.item_sinks],
    item_sources: itemSources,
    reachable_item_ids: reachableItemIds,
    craft_cycles: craftCycles,
    issues,
    limitations: [
      'The report covers only records visible to the authenticated Editor Studio token; ACL-hidden resources are not inferred.',
      'The server executable is the formula authority. Values not supplied to it (gear, buffs, guild progression, server config, observed kill rates and travel time) are not fabricated.',
      'Gathering throughput is respawn-limited upper bound only; house-based respawn, harvest time, travel and competition are not modeled without inputs.',
      'Warehouse COLLECTION(...) expansion and implicit product cost require server-side item metadata/configuration and are not guessed.',
      'Quest values are reported as configured base rewards; current level/guild scaling depends on server config and player state.',
      'Scenario mobs with expression-based level, power or count are reported with warnings; this offline model does not execute the scenario expression evaluator.',
      'Scenario mob drops are linked to their owner content; dungeon-origin drops are not marked reachable until dungeon entry/access is verified.',
      'Scenario geometry, telegraph fairness, player fun and encounter time require map/runtime/playtest evidence outside this static data model.',
    ],
  };
}

export function buildServerModelInput(snapshot, analysis = analyzeContentSnapshot(snapshot)) {
  const resources = ensureResources(snapshot);
  const profiles = asArray(snapshot.player_profiles);
  const mobs = [];
  for (const mob of analysis.mob_records) {
    const matched = profiles.length > 0 ? profiles : [{
      id: 'same_level_no_bonus_baseline',
      level: mob.level || 1,
      experience_bonus_pct: 0,
      gold_bonus_pct: 0,
      mob_drop_bonus_pct: 0,
      lucky_drop_item_pct: 0,
      guild_drop_chance_bonus_pct: 0,
    }];
    for (const profile of matched) {
      mobs.push({
        id: `${mob.id}@${profile.id ?? 'profile'}`,
        mob_level: mob.level || 1,
        mob_power: mob.power || 1,
        player_level: numeric(profile.level, mob.level || 1),
        experience_bonus_pct: numeric(profile.experience_bonus_pct, 0),
        gold_bonus_pct: numeric(profile.gold_bonus_pct, 0),
        mob_drop_bonus_pct: numeric(profile.mob_drop_bonus_pct, 0),
        lucky_drop_item_pct: numeric(profile.lucky_drop_item_pct, 0),
        guild_drop_chance_bonus_pct: numeric(profile.guild_drop_chance_bonus_pct, 0),
        drops: mob.drops,
        assumptions: profiles.length === 0 ? ['Player level is set equal to mob level.', 'Player, guild and temporary bonuses are set to zero.'] : [],
      });
    }
  }

  const scenarioMobs = asArray(analysis.scenario_mobs);
  const scenarioPower = [];
  const scenarioRewards = [];
  const cohorts = profiles.length > 0 ? profiles : [{
    id: 'same_level_no_bonus_baseline',
    level: 1,
    experience_bonus_pct: 0,
    gold_bonus_pct: 0,
    mob_drop_bonus_pct: 0,
    lucky_drop_item_pct: 0,
    guild_drop_chance_bonus_pct: 0,
    is_group: false,
    player_stat_budgets: [],
  }];

  for (const scenarioMob of scenarioMobs) {
    if (!scenarioMob.formula_inputs_verified) continue;
    for (const profile of cohorts) {
      const budgets = asArray(profile.player_stat_budgets).map((value) => Math.trunc(numeric(value, 0)));
      const cohortId = profile.id ?? 'profile';
      const modelCase = {
        id: `${scenarioMob.id}@${cohortId}`,
        source_owner: scenarioMob.source_owner,
        base_power: scenarioMob.base_power,
        mob_level: scenarioMob.mob_level,
        spawn_count: scenarioMob.spawn_count,
        player_level: numeric(profile.level, scenarioMob.mob_level || 1),
        experience_bonus_pct: numeric(profile.experience_bonus_pct, 0),
        gold_bonus_pct: numeric(profile.gold_bonus_pct, 0),
        mob_drop_bonus_pct: numeric(profile.mob_drop_bonus_pct, 0),
        lucky_drop_item_pct: numeric(profile.lucky_drop_item_pct, 0),
        guild_drop_chance_bonus_pct: numeric(profile.guild_drop_chance_bonus_pct, 0),
        is_group: Boolean(profile.is_group),
        player_stat_budgets: budgets,
        drops: scenarioMob.drops.map((drop) => ({
          item_id: drop.item_id,
          base_quantity: drop.base_quantity,
          base_chance: drop.base_chance,
        })),
        formula_inputs_verified: scenarioMob.formula_inputs_verified,
        tag: scenarioMob.tag,
        keep_mode: scenarioMob.keep_mode,
        respawn_enabled: scenarioMob.respawn_enabled,
        assumptions: budgets.length === 0
          ? ['No raw player stat budgets supplied; scenario mob uses base power without player scaling.']
          : [],
      };
      scenarioRewards.push(modelCase);
      if (budgets.length > 0) {
        scenarioPower.push({
          id: modelCase.id,
          base_power: scenarioMob.base_power,
          is_group: Boolean(profile.is_group),
          player_stat_budgets: budgets,
        });
      }
    }
  }

  const progressionTargets = asArray(snapshot.experience_targets);
  return {
    schema_version: 1,
    mobs,
    scenario_mob_power: scenarioPower,
    scenario_mobs: scenarioRewards,
    experience_targets: progressionTargets,
  };
}

function executeServerModel(modelInput, serverModelPath) {
  if (!serverModelPath) throw new Error('Set --server-model or MRPG_BALANCE_MODEL to the compiled C++ balance_model executable.');
  const raw = execFileSync(serverModelPath, [], {
    input: JSON.stringify(modelInput),
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  const output = JSON.parse(raw);
  if (output.ok !== true) throw new Error(output.error || 'Balance Model failed.');
  return output;
}

export function applyJsonMergePatch(target, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return structuredClone(patch);
  }
  const output = target && typeof target === 'object' && !Array.isArray(target)
    ? structuredClone(target)
    : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete output[key];
    else output[key] = applyJsonMergePatch(output[key], value);
  }
  return output;
}

function mergeVariant(snapshot, variant) {
  const next = structuredClone(snapshot);
  const resources = ensureResources(next);
  for (const change of asArray(variant.changes)) {
    const rows = resources[change.resource];
    if (!Array.isArray(rows)) throw new Error(`Variant ${variant.name ?? ''} refers to unavailable resource ${change.resource}.`);
    const row = rows.find((entry) => recordId(entry) === String(change.id));
    if (!row) throw new Error(`Variant ${variant.name ?? ''} cannot find ${change.resource} #${change.id}.`);
    if (!change.patch || typeof change.patch !== 'object' || Array.isArray(change.patch)) {
      throw new Error('Each variant change needs a patch object.');
    }
    const patched = applyJsonMergePatch(row, change.patch);
    for (const key of Object.keys(row)) delete row[key];
    Object.assign(row, patched);
  }
  next.resources = resources;
  next.snapshot_hash = sha256(resources);
  return next;
}

export function simulateSnapshot(snapshot, {
  serverModelPath,
  modelRunner = executeServerModel,
} = {}) {
  const analysis = analyzeContentSnapshot(snapshot);
  const modelInput = buildServerModelInput(snapshot, analysis);
  const model = modelRunner(modelInput, serverModelPath);
  const snapshotHash = snapshot.snapshot_hash ?? sha256({
    resources: ensureResources(snapshot),
    resource_meta: snapshot.resource_meta ?? {},
    api_version: snapshot.bootstrap?.api_version ?? null,
    balance_framework: snapshot.bootstrap?.balance_framework ?? null,
  });
  const analysisInputHash = sha256({
    snapshot_hash: snapshotHash,
    player_profiles: asArray(snapshot.player_profiles),
    experience_targets: asArray(snapshot.experience_targets),
  });
  return {
    schema_version: 1,
    report_type: 'mrpg_balance_simulation',
    snapshot: {
      hash: snapshotHash,
      analysis_input_hash: analysisInputHash,
      captured_at: snapshot.captured_at ?? null,
      source: snapshot.source ?? 'supplied-json-snapshot',
      server_source_revision: model.server_source_revision ?? 'unknown',
    },
    coverage: {
      resources: Object.fromEntries(Object.entries(snapshot.resource_meta ?? {}).map(([key, value]) => [key, value])),
      loaded_record_count: Object.values(ensureResources(snapshot)).reduce((sum, rows) => sum + rows.length, 0),
      analysis: analysis.summary,
    },
    analysis,
    simulation: model,
    confidence: {
      executable_formulas: 'verified_by_shared_server_cpp',
      static_content_graph: 'verified_for_loaded_records_and_supported_parsers',
      player_pacing: 'partial_until_player_profiles_and_observed_activity_rates_are_supplied',
      encounter_fairness_and_enjoyment: 'requires_runtime_playtest_or_telemetry',
    },
    write_policy: 'read_only; no game database, Editor Studio record or change request is modified',
  };
}

function compareMobDropRows(beforeRows, afterRows) {
  const flatten = (rows) => {
    const output = new Map();
    for (const mob of asArray(rows)) {
      for (const drop of asArray(mob.rewards?.drops)) {
        output.set(`${mob.id}:${drop.item_id}`, { mob_id: mob.id, ...drop });
      }
    }
    return output;
  };
  const before = flatten(beforeRows);
  const after = flatten(afterRows);
  const changes = [];
  for (const [id, newDrop] of after) {
    const oldDrop = before.get(id);
    if (!oldDrop) {
      changes.push({ id, status: 'added', after: newDrop });
      continue;
    }
    const deltas = {};
    for (const field of ['final_chance_pct', 'quantity_after_mob_bonus', 'expected_quantity_per_kill']) {
      if (oldDrop[field] !== newDrop[field]) {
        deltas[field] = { before: oldDrop[field], after: newDrop[field], delta: newDrop[field] - oldDrop[field] };
      }
    }
    if (Object.keys(deltas).length) changes.push({ id, status: 'changed', deltas });
  }
  for (const id of before.keys()) {
    if (!after.has(id)) changes.push({ id, status: 'removed' });
  }
  return changes;
}

function compareScenarioDropRows(beforeRows, afterRows) {
  const flatten = (rows) => {
    const output = new Map();
    for (const mob of asArray(rows)) {
      for (const drop of asArray(mob.rewards?.drops)) {
        output.set(`${mob.id}:${drop.item_id}`, { scenario_mob_id: mob.id, ...drop });
      }
    }
    return output;
  };
  const before = flatten(beforeRows);
  const after = flatten(afterRows);
  const changes = [];
  for (const [id, newDrop] of after) {
    const oldDrop = before.get(id);
    if (!oldDrop) {
      changes.push({ id, status: 'added', after: newDrop });
      continue;
    }
    const deltas = {};
    for (const field of ['final_chance_pct', 'quantity_after_mob_bonus', 'expected_quantity_per_kill', 'expected_quantity_per_spawn_wave']) {
      if (oldDrop[field] !== newDrop[field]) {
        deltas[field] = {
          before: oldDrop[field],
          after: newDrop[field],
          delta: newDrop[field] - oldDrop[field],
        };
      }
    }
    if (Object.keys(deltas).length) changes.push({ id, status: 'changed', deltas });
  }
  for (const id of before.keys()) {
    if (!after.has(id)) changes.push({ id, status: 'removed' });
  }
  return changes;
}

function compareModelRows(beforeRows, afterRows, key, fields) {
  const before = new Map(asArray(beforeRows).map((row) => [String(row[key]), row]));
  const after = new Map(asArray(afterRows).map((row) => [String(row[key]), row]));
  const results = [];
  for (const [id, afterRow] of after) {
    const beforeRow = before.get(id);
    if (!beforeRow) {
      results.push({ id, status: 'added', after: afterRow });
      continue;
    }
    const deltas = {};
    for (const [label, getter] of Object.entries(fields)) {
      const oldValue = getter(beforeRow);
      const newValue = getter(afterRow);
      if (typeof oldValue === 'number' && typeof newValue === 'number' && oldValue !== newValue) {
        deltas[label] = { before: oldValue, after: newValue, delta: newValue - oldValue };
      }
    }
    if (Object.keys(deltas).length > 0) results.push({ id, status: 'changed', deltas });
  }
  for (const id of before.keys()) {
    if (!after.has(id)) results.push({ id, status: 'removed' });
  }
  return results;
}

export function compareReports(baseline, variant, label = 'variant') {
  const before = baseline.analysis.summary;
  const after = variant.analysis.summary;
  const mobFields = {
    experience: (row) => row.rewards?.experience?.after_bonus,
    gold: (row) => row.rewards?.gold?.after_bonus,
    material: (row) => row.rewards?.material?.after_bonus,
  };
  return {
    label,
    baseline_snapshot: baseline.snapshot.hash,
    baseline_analysis_input_hash: baseline.snapshot.analysis_input_hash,
    variant_snapshot: variant.snapshot.hash,
    variant_analysis_input_hash: variant.snapshot.analysis_input_hash,
    changed_counts: Object.fromEntries(Object.keys(after).map((key) => [key, {
      before: before[key] ?? null,
      after: after[key],
      delta: typeof before[key] === 'number' && typeof after[key] === 'number' ? after[key] - before[key] : null,
    }])),
    model_changes: {
      mob_rewards: compareModelRows(baseline.simulation.mob_rewards, variant.simulation.mob_rewards, 'id', mobFields),
      mob_drops: compareMobDropRows(baseline.simulation.mob_rewards, variant.simulation.mob_rewards),
      scenario_power: compareModelRows(baseline.simulation.scenario_mob_power, variant.simulation.scenario_mob_power, 'id', {
        scaled_power: (row) => row.scaled_power,
      }),
      scenario_mob_rewards: compareModelRows(baseline.simulation.scenario_mob_rewards, variant.simulation.scenario_mob_rewards, 'id', {
        base_power: (row) => row.base_power,
        scaled_power: (row) => row.scaled_power,
        experience: (row) => row.rewards?.experience?.after_bonus,
        gold: (row) => row.rewards?.gold?.after_bonus,
        material: (row) => row.rewards?.material?.after_bonus,
        spawn_count: (row) => row.spawn_count,
      }),
      scenario_mob_drops: compareScenarioDropRows(baseline.simulation.scenario_mob_rewards, variant.simulation.scenario_mob_rewards),
      experience_targets: compareModelRows(baseline.simulation.experience_targets, variant.simulation.experience_targets, 'id', {
        total_kills: (row) => row.total_kills,
        estimated_hours: (row) => row.estimated_hours,
      }),
    },
    issue_codes_added: variant.analysis.issues.filter((issue) => !baseline.analysis.issues.some((old) =>
      old.code === issue.code && old.resource === issue.resource && old.id === issue.id)).map((issue) => issue.code),
    issue_codes_resolved: baseline.analysis.issues.filter((issue) => !variant.analysis.issues.some((next) =>
      next.code === issue.code && next.resource === issue.resource && next.id === issue.id)).map((issue) => issue.code),
  };
}

export function renderTextReport(report) {
  const lines = [
    'MRPG Balance Simulator',
    `Snapshot: ${report.snapshot.hash}`,
    `Server formula revision: ${report.snapshot.server_source_revision}`,
    '',
    'Loaded content:',
    ...Object.entries(report.coverage.resources).map(([name, meta]) =>
      `  ${name}: ${meta.loaded}/${meta.total}${meta.truncated ? ' (truncated)' : ''}`),
    `  total records: ${report.coverage.loaded_record_count}`,
    '',
    'Analysis summary:',
    ...Object.entries(report.analysis.summary).map(([key, value]) => `  ${key}: ${value}`),
    '',
    'Server model:',
    `  model version: ${report.simulation.model_version}`,
    `  mob reward cohorts: ${asArray(report.simulation.mob_rewards).length}`,
    `  scenario mob power cases: ${asArray(report.simulation.scenario_mob_power).length}`,
    `  scenario mob reward cases: ${asArray(report.simulation.scenario_mob_rewards).length}`,
    `  experience targets: ${asArray(report.simulation.experience_targets).length}`,
    '',
    'Issues:',
    ...(report.analysis.issues.length ? report.analysis.issues.map((issue) =>
      `  [${issue.severity}] ${issue.code} ${issue.resource}#${issue.id}: ${issue.message}`) : ['  none']),
    '',
    'Limitations:',
    ...report.analysis.limitations.map((limitation) => `  - ${limitation}`),
    '',
    'Read-only: no records or game database were changed.',
  ];
  return lines.join('\n');
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (key === 'help') { options.help = true; continue; }
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for --${key}`);
    options[key] = value;
    i += 1;
  }
  return options;
}

function usage() {
  return `Usage:
  node tools/balance-simulator.mjs --input snapshot.json --server-model /path/to/balance_model
  node tools/balance-simulator.mjs --editor-url https://studio.example/editor-studio --server-model /path/to/balance_model

Options:
  --input FILE          Read an exported snapshot instead of calling Editor Studio.
  --editor-url URL      Editor Studio base URL. Or use EDITOR_STUDIO_URL.
  --token-env NAME      Environment variable containing Bearer token (default EDITOR_STUDIO_TOKEN).
  --server-model FILE   Compiled C++ balance_model executable. Or use MRPG_BALANCE_MODEL.
  --format json|text    Output format (default text).
  --profiles FILE       Add player cohorts and/or experience_targets as JSON.
  --variants FILE       Add comparison variants as JSON array (or {variants:[...]}).
  --save-snapshot FILE  Save the live Editor Studio snapshot before simulation.
  --output FILE         Write report to file instead of stdout.
  --help                Show this help.

Live API access is read-only. The token is never accepted as a command-line argument.
`;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usage());
    return;
  }
  let snapshot;
  if (options.input) {
    snapshot = JSON.parse(await readFile(resolve(options.input), 'utf8'));
  } else {
    const tokenEnv = options['token-env'] ?? 'EDITOR_STUDIO_TOKEN';
    snapshot = await fetchEditorSnapshot({
      editorUrl: options['editor-url'] ?? process.env.EDITOR_STUDIO_URL,
      token: process.env[tokenEnv],
    });
  }
  if (options.profiles) {
    const profiles = JSON.parse(await readFile(resolve(options.profiles), 'utf8'));
    snapshot.player_profiles = Array.isArray(profiles) ? profiles : asArray(profiles.player_profiles);
    if (Array.isArray(profiles.experience_targets)) snapshot.experience_targets = profiles.experience_targets;
  }
  if (options.variants) {
    const variants = JSON.parse(await readFile(resolve(options.variants), 'utf8'));
    snapshot.variants = Array.isArray(variants) ? variants : asArray(variants.variants);
  }
  if (options['save-snapshot']) {
    await writeFile(resolve(options['save-snapshot']), `${JSON.stringify(snapshot, null, 2)}\\n`, 'utf8');
  }
  const serverModelPath = options['server-model'] ?? process.env.MRPG_BALANCE_MODEL;
  const report = simulateSnapshot(snapshot, { serverModelPath });
  const variants = asArray(snapshot.variants);
  if (variants.length > 0) {
    report.variants = [];
    for (const variant of variants) {
      const variantSnapshot = mergeVariant(snapshot, variant);
      const variantReport = simulateSnapshot(variantSnapshot, { serverModelPath });
      report.variants.push({
        name: variant.name ?? 'unnamed',
        changes: asArray(variant.changes),
        comparison: compareReports(report, variantReport, variant.name ?? 'unnamed'),
        simulation: variantReport.simulation,
        analysis: variantReport.analysis,
      });
    }
  }
  const format = options.format ?? 'text';
  if (!['text', 'json'].includes(format)) throw new Error('--format must be json or text.');
  const output = format === 'json' ? JSON.stringify(report, null, 2) : renderTextReport(report);
  if (options.output) await writeFile(resolve(options.output), `${output}\n`, 'utf8');
  else process.stdout.write(`${output}\n`);
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((error) => {
    process.stderr.write(`Balance Simulator: ${error.message}\n`);
    process.exitCode = 1;
  });
}
