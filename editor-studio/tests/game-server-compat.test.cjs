const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const studio = path.join(__dirname, '..');
const repo = process.env.MRPG_SERVER_ROOT || path.resolve(studio, '../..');
const read = file => fs.readFileSync(path.join(studio, file), 'utf8');
const sqlPath = path.join(repo, 'mrpg_shared.sql');
const hasMainRepo = fs.existsSync(sqlPath);
const sql = hasMainRepo ? fs.readFileSync(sqlPath, 'utf8') : '';
const plain = value => JSON.parse(JSON.stringify(value));
const sorted = values => Array.from(new Set(values)).sort();
// These are integration checks against the main game repository. A standalone
// web-tools clone intentionally has no C++ sources or SQL schema next to it.
const mainRepoTest = (name, fn) => test(name, { skip: !hasMainRepo }, fn);

function sqlValues(table, column) {
  const tableBody = sql.match(new RegExp('CREATE TABLE(?: IF NOT EXISTS)? `'+ table +'` \\(([\\s\\S]*?)\\) ENGINE='));
  assert.ok(tableBody, `missing table ${table}`);
  const declaration = tableBody[1].match(new RegExp('`' + column + "` (?:enum|set)\\(((?:'(?:[^']|'')*',?)+)\\)"));
  assert.ok(declaration, `missing enum/set ${table}.${column}`);
  return [...declaration[1].matchAll(/'((?:[^']|'')*)'/g)].map(m => m[1].replace(/''/g, "'"));
}

function literal(source, name) {
  const match = source.match(new RegExp(`const ${name} = (\\[[\\s\\S]*?\\]);`));
  assert.ok(match, `missing ${name}`);
  return plain(vm.runInNewContext(match[1]));
}

mainRepoTest('editor world, mob, and item options match the current game schema', () => {
  const worlds = read('worlds-editor.html');
  const mobs = read('mobs-editor.html');
  const items = read('items-editor.html');
  assert.deepEqual(sorted(literal(worlds, 'TYPES')), sorted(sqlValues('tw_worlds', 'Type')));
  assert.deepEqual(sorted(literal(worlds, 'FLAGS')), sorted(sqlValues('tw_worlds', 'Flags')));
  assert.deepEqual(sorted(literal(mobs, 'BEHAVIORS')), sorted(sqlValues('tw_bots_mobs', 'Behavior')));
  assert.deepEqual(sorted(literal(mobs, 'DEBUFFS')), sorted(sqlValues('tw_bots_mobs', 'Debuffs')));
  assert.deepEqual(sorted(literal(items, 'GROUPS')), sorted(sqlValues('tw_items_list', 'Group')));
  const rules = items.match(/const TYPE_RULES = (\(\(\) => \{[\s\S]*?\}\)\(\));/);
  assert.ok(rules);
  const types = Object.values(plain(vm.runInNewContext(rules[1]))).flat();
  assert.deepEqual(sorted(types), sorted(sqlValues('tw_items_list', 'Type')));
});

mainRepoTest('quest flags round-trip the exact values consumed by SQL and the game server', () => {
  const html = read('quests-editor.html');
  const definition = html.match(/const QuestFlags = Object\.freeze\(\{[\s\S]*?\}\);/)[0];
  const parse = html.match(/const parseFlags = \(raw\) => \{[\s\S]*?\n    \};/)[0];
  const result = vm.runInNewContext(`${definition}\nconst QUEST_FLAG_OPTIONS = Object.values(QuestFlags);\n${parse}\n({ QuestFlags, parseFlags })`);
  assert.deepEqual(sorted(Object.values(result.QuestFlags)), sorted(sqlValues('tw_quests_list', 'Flags')));
  const flags = 'Type repeatable,No activity point';
  assert.equal(Array.from(result.parseFlags(flags)).join(','), flags);
  const server = fs.readFileSync(path.join(repo, 'src/game/server/core/components/quests/quest_data.h'), 'utf8');
  assert.match(server, /hasSet\("No activity point"\)/);
});

mainRepoTest('game schema includes server-supported enum values', () => {
  for (const [table, column, value] of [
    ['tw_worlds', 'Type', 'social'], ['tw_bots_mobs', 'Behavior', 'ambient_chat'], ['tw_items_list', 'Type', 'Equip potion Miner'],
  ]) assert.equal(sqlValues(table, column).at(-1), value, 'new enum/set values are appended');
  assert.match(fs.readFileSync(path.join(repo, 'src/engine/shared/world_detail.h'), 'utf8'), /Type == "social"/);
  assert.match(fs.readFileSync(path.join(repo, 'src/game/server/core/components/bots/bot_data.cpp'), 'utf8'), /hasSet\("ambient_chat"\)/);
  assert.match(fs.readFileSync(path.join(repo, 'src/game/server/core/mmo_context.h'), 'utf8'), /hasSet\("Equip potion Miner"\)/);
});

mainRepoTest('editor can represent every registered server scenario component', () => {
  const context = { window: {} };
  vm.runInNewContext(read('editor-core/forms/registry.js'), context);
  const { componentSchemas, scenarioModeSchemas, componentAliases } = context.window.EditorCore.schemas;

  // The server registry fills itself from these headers: the JSON `type` of a component is its
  // `Name` constant, and no list of components is kept on the server side.
  const dir = 'src/game/server/core/scenarios/impl/components';
  const names = ['actions.h', 'conditions.h', 'objectives.h', 'attacks.h', 'actors.h']
    .flatMap(file => [...fs.readFileSync(path.join(repo, dir, file), 'utf8')
      .matchAll(/static constexpr std::string_view Name = "([^"]+)";/g)].map(m => m[1]));

  assert.equal(new Set(names).size, names.length, 'server component names must be unique');
  assert.deepEqual(sorted(Object.keys(componentSchemas)), sorted(names),
    'componentSchemas must be exactly the components the server registers');

  // The palette is an editor convenience, not a server restriction.
  for (const [mode, config] of Object.entries(scenarioModeSchemas)) {
    for (const type of config.componentTypes) assert.ok(names.includes(type), `${mode}: unknown type ${type}`);
  }

  // The dungeon finish is a preset; the other legacy names are aliases of a component that exists once.
  assert.equal(componentSchemas.dungeon_complete.preset.of, 'scenario_complete');
  for (const alias of ['universal_door_control', 'dungeon_door_control', 'universal_condition_item',
    'universal_pick_item_task', 'universal_shootmarkers', 'world_complete', 'set_group_flags',
    'set_group_lives', 'world_group_lives', 'set_group_spawn', 'quest_condition']) {
    assert.equal(componentSchemas[alias], undefined, `${alias} is not a component of its own`);
  }
  // Historical prefixes remain valid in every mode.
  for (const [type, schema] of Object.entries(componentSchemas)) {
    for (const mode of Object.values(scenarioModeSchemas)) assert.ok(mode.componentTypes.includes(type), type);
    // world_objective is a current server name, not a legacy scope prefix.
    assert.doesNotMatch(type, /^universal_|^set_group_|^world_(?!objective$)/, `${type} keeps a legacy scope prefix`);
    assert.ok(schema, type);
  }

  // Every component reads `execution_time` and `next_step_id`; the forms show them.
  for (const [type, schema] of Object.entries(componentSchemas)) {
    assert.ok(schema.fields.execution_time, `${type} must expose the shared execution_time`);
  }

  // The PHP side (validation and the AI schema) keeps exactly the same catalogue.
  const scenarioFilesPhp = read('api/scenario-files.php');
  const phpTypes = scenarioFilesPhp.match(/function scenario_known_component_types\(\): array\s*\{[\s\S]*?return \[([\s\S]*?)\];/)[1];
  assert.deepEqual(sorted([...phpTypes.matchAll(/'([a-z_]+)'/g)].map(m => m[1])), sorted(names),
    'scenario_known_component_types() must list the components of the server');
  const phpAliasesBlock = scenarioFilesPhp.match(/function scenario_component_aliases\(\): array\s*\{[\s\S]*?return \[([\s\S]*?)\];/)[1];
  const phpAliases = Object.fromEntries([...phpAliasesBlock.matchAll(/'([a-z_]+)'\s*=>\s*'([a-z_]+)'/g)].map(m => [m[1], m[2]]));
  assert.deepEqual(phpAliases, Object.fromEntries(Object.entries(plain(componentAliases)).map(([alias, target]) => [alias, target.type])),
    'scenario_component_aliases() must match the aliases of the editor');

  // Names the server dropped are only aliases, and the normaliser rewrites them.
  for (const alias of Object.keys(componentAliases)) {
    assert.equal(componentSchemas[alias], undefined, `${alias} must not be a component of its own`);
  }
  const convert = (component) => {
    context.window.EditorCore.schemas.normalizeComponent(component);
    return component;
  };
  assert.deepEqual(plain(convert({ type: 'check_has_item', item_id: 3, required: 1 })),
    { type: 'item_condition', item_id: 3, required: 1 });
  assert.deepEqual(plain(convert({ type: 'universal_door_control', key: 'a' })), { type: 'door_control', key: 'a' });
  assert.deepEqual(plain(convert({ type: 'dungeon_door_control', key: 'a' })), { type: 'door_control', key: 'a' });
  assert.deepEqual(plain(convert({ type: 'world_group_lives', action: 'add', value: 2 })),
    { type: 'group_set_lives', action: 'add', value: 2 });
  assert.deepEqual(plain(convert({ type: 'universal_use_chat', chat: '/rules' })),
    { type: 'use_chat_code', code: '/rules' });
  assert.deepEqual(plain(convert({ type: 'check_quest_finished', quest_id: 7 })), {
    type: 'dynamic_condition', quest_id: 7, quest_state: 'finished',
    condition_type: 'quest_state', step: -1, show_progress: false
  });
});

mainRepoTest('scenario timing preserves legacy ticks and authored seconds when saving', async (t) => {
  const html = read('scenario-editor.html');
  const registry = read('editor-core/forms/registry.js');
  const component = fs.readFileSync(path.join(repo, 'src/game/server/core/scenarios/base/component.cpp'), 'utf8');
  const step = fs.readFileSync(path.join(repo, 'src/game/server/core/scenarios/base/scenario_step.cpp'), 'utf8');
  assert.match(component, /m_ExecutionTimeTick--/);
  const componentHeader = fs.readFileSync(path.join(repo, 'src/game/server/core/scenarios/base/component.h'), 'utf8');
  assert.match(componentHeader, /ParseScenarioSeconds\(j, "execution_time_s"\)/);
  assert.match(step, /m_DelayTicks < 0/);
  assert.match(step, /\(CurrentTick - m_StartTick\) >= m_DelayTicks/);
  assert.doesNotMatch(html + registry, /(?:Delay|Run time|Minimum completion time) \(ms\)/);

  const context = { window: {} };
  vm.runInNewContext(registry, context);
  for (const [type, schema] of Object.entries(context.window.EditorCore.schemas.componentSchemas)) {
    assert.match(schema.fields.execution_time.label, /\(ticks\)$/, `${type}: legacy execution time uses server ticks`);
  }

  const { bootEditor } = require('./helpers/page-boot.cjs');
  const legacy = { id: 'legacy', delay: 100, components: [{ type: 'wait', duration: 1, execution_time: 75 }] };
  const authored = { id: 'authored', delay_s: 2.5, components: [{ type: 'wait', duration: 1, execution_time_s: 1.5, at: 0.5 }] };
  const { editor, posts } = await bootEditor(t, { files: { 'timings.json': { steps: [legacy, authored] } } });
  for (let i = 0; i < 50 && editor.currentFilename !== 'timings.json'; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(editor.currentFilename, 'timings.json');
  await editor.saveScenario();
  const [savedLegacy, savedAuthored] = posts.at(-1).content.steps;
  assert.equal(savedLegacy.delay, 100);
  assert.equal(savedLegacy.components[0].execution_time, 75);
  assert.equal(savedAuthored.delay_s, 2.5);
  assert.equal(savedAuthored.components[0].execution_time_s, 1.5);
  assert.equal(savedAuthored.components[0].at, 0.5);
});

mainRepoTest('scenario branch components, component defaults, completion_logic, vouchers, and NPC roles match server C++', () => {
  const context = { window: {} };
  vm.runInNewContext(read('editor-core/forms/registry.js'), context);
  const { componentSchemas } = context.window.EditorCore.schemas;

  for (const type of ['dynamic_condition', 'condition_movement']) {
    const schema = componentSchemas[type];
    assert.ok(schema, `missing schema ${type}`);
    assert.deepEqual(plain(schema.linkTargets), ['pass_step_id', 'fail_step_id'], `${type} must expose pass/fail linkTargets`);
    for (const field of ['timeout', 'pass_step_id', 'fail_step_id']) {
      assert.ok(schema.fields[field], `${type} missing field ${field}`);
    }
  }

  assert.equal(componentSchemas.use_chat_code.fields.hidden.default, true);
  assert.equal(componentSchemas.group_set_spawn.fields.enable_spawn.default, true);
  assert.equal(componentSchemas.condition_movement.fields.entire_group.default, false);
  assert.equal(componentSchemas.activate_point.fields.entire_group.default, false);
  assert.equal(componentSchemas.activate_point.fields.duration.ui.min, 0);

  const scenarioFilesPhp = read('api/scenario-files.php');
  const aiSchemaPhp = read('api/ai-schema.php');
  const scenarioStepCpp = fs.readFileSync(path.join(repo, 'src/game/server/core/scenarios/base/scenario_step.cpp'), 'utf8');
  for (const logic of ['all_of', 'any_of', 'sequential']) {
    assert.ok(scenarioStepCpp.includes(`"${logic}"`), `C++ missing logic ${logic}`);
    assert.ok(scenarioFilesPhp.includes(`'${logic}'`), `scenario-files.php missing logic ${logic}`);
    assert.ok(aiSchemaPhp.includes(`'${logic}'`), `ai-schema.php missing logic ${logic}`);
  }
  assert.doesNotMatch(scenarioFilesPhp, /'parallel'/);
  assert.doesNotMatch(aiSchemaPhp, /'parallel'/);

  const vouchersHtml = read('vouchers-editor.html');
  const voucherFns = vouchersHtml.slice(
    vouchersHtml.indexOf('    const emptyVoucher = () => ({'),
    vouchersHtml.indexOf('    const formatUntil = (sec) => {'),
  );
  const { fromRow, toPayload } = vm.runInNewContext(`${voucherFns}\n({ fromRow, toPayload })`);
  const parsedVoucher = fromRow({ ID: 1, Code: 'GIFT', Multiple: 1, ValidUntil: 1800000000, Data: { exp: 250, money: 500, items: [{ id: 1, value: 3 }] } });
  assert.deepEqual(plain(parsedVoucher), { ID: 1, Code: 'GIFT', Multiple: 1, ValidUntil: 1800000000, exp: 250, money: 500, items: [{ id: 1, value: 3 }] });
  assert.deepEqual(plain(toPayload(parsedVoucher)), { Code: 'GIFT', Multiple: 1, ValidUntil: 1800000000, Data: { items: [{ id: 1, value: 3 }], exp: 250, money: 500 } });
  assert.deepEqual(plain(toPayload({ Code: 'ONLY_ITEMS', Multiple: 0, ValidUntil: 0, exp: 0, money: 0, items: [] })), { Code: 'ONLY_ITEMS', Multiple: 0, ValidUntil: 0, Data: { items: [] } });
  const refSchema = JSON.parse(read('editor-core/data/reference-schema.json'));
  assert.deepEqual(refSchema.vouchers, [{ column: 'Data', codec: 'json', paths: { 'items.*.id': 'items' } }]);
  assert.match(aiSchemaPhp, /'ValidUntil'\s*=>\s*\['type'\s*=>\s*'int'/);
  assert.match(aiSchemaPhp, /'Function'\s*=>\s*\['type'\s*=>\s*'int',\s*'nullable'\s*=>\s*false,\s*'min'\s*=>\s*-1,\s*'max'\s*=>\s*2/);

  const botsNpcHtml = read('bots-npc-editor.html');
  const npcOpts = literal(botsNpcHtml, 'FUNCTION_OPTIONS');
  assert.deepEqual(npcOpts.map(o => o.value), [-1, 0, 1, 2]);
  assert.match(read('editor-core/forms/field-renderer.js'), /ui\.valueType\s*\?\s*`data-value-type=/);
});

mainRepoTest('group policy percent, mob attack gating, freeze pinning and broadcast wrap match server C++', () => {
  const context = { window: {} };
  vm.runInNewContext(read('editor-core/forms/registry.js'), context);
  const { componentSchemas } = context.window.EditorCore.schemas;

  // The old movement-only editor name becomes the server's character_restrictions.
  const convert = (component) => {
    context.window.EditorCore.schemas.normalizeComponent(component);
    return plain(component);
  };
  assert.deepEqual(convert({ type: 'moving_disable', state: true }),
    { type: 'character_restrictions', movement_disabled: true });
  assert.ok(componentSchemas.character_restrictions.fields.incoming_damage_disabled);
  assert.ok(componentSchemas.character_restrictions.fields.fire_disabled);
  assert.equal(componentSchemas.character_restrictions.fields.fire_disabled.default, false);
  assert.ok(componentSchemas.mob_attack.fields.trigger_range);
  assert.ok(componentSchemas.mob_attack.fields.inner_radius);

  // The editor stores the policy as a fraction and edits it in percent.
  const html = read('scenario-editor.html');
  assert.match(html, /sc-group-policy-panel/);
  const persistence = read('editor-core/scenario/scenario-editor-persistence.js');
  assert.match(persistence, /basePayload\.group_policy = EditorCore\.utils\.cloneData\(this\.scenarioData\.group_policy\)/);
  assert.match(persistence, /payload\.group_policy === undefined/);

  const baseCpp = fs.readFileSync(path.join(repo, 'src/game/server/core/scenarios/base/scenario_base.cpp'), 'utf8');
  // Percent form above 1 (50 -> 0.5) and the requirement clamped to the roster.
  assert.match(baseCpp, /if\(MinRatio > 1\.0 && MinRatio <= 100\.0\)\s*MinRatio \/= 100\.0;/);
  assert.match(baseCpp, /std::clamp\(std::max\(m_GroupPolicy->m_MinParticipants, RequiredByRatio\), 1, TotalParticipants\)/);

  const attacksH = fs.readFileSync(path.join(repo, 'src/game/server/core/scenarios/impl/components/attacks.h'), 'utf8');
  // No empty strikes: mob-anchored rounds need a participant in reach; skipped rounds retry.
  assert.match(attacksH, /bool HasTargetNear\(vec2 Center, float Range\) const/);
  assert.match(attacksH, /GateByPresence = m_Anchor == "mob" \|\| TriggerRange > 0\.f/);
  assert.match(attacksH, /m_Shape == "ring"/);
  assert.match(attacksH, /CreateCircleExplosion\(Count, BlastRadius/);
  // Freeze pins the core position too, and movement-disabled zeroes gravity.
  assert.match(baseCpp, /pChr->PinPosition\(It->second\.m_Pos\)/);
  const characterCpp = fs.readFileSync(path.join(repo, 'src/game/server/entities/character.cpp'), 'utf8');
  assert.match(characterCpp, /pTuningParams->m_Gravity = 0\.0f;/);
  assert.match(characterCpp, /void CCharacter::PinPosition\(vec2 Pos\)/);
  const actionsH = fs.readFileSync(path.join(repo, 'src/game/server/core/scenarios/impl/components/actions.h'), 'utf8');
  assert.match(actionsH, /j\.value\("fire_disabled", false\)/);
  assert.match(characterCpp, /if\(IsCinematic\(\) \|\| m_ScenarioFireDisabled \|\| m_ReloadTimer != 0\)/);
  assert.match(attacksH, /CreateLaser\(From, To, LASERTYPE_SHOTGUN\)/);
  assert.match(attacksH, /SetMarkerLaserType\(LASERTYPE_DRAGGER\)/);
  assert.match(attacksH, /CreateAreaFill\(\)/);
  assert.match(attacksH, /CScenarioTargetExprContext Context\(\*Scenario\(\), pPlayer\)/);
  const exprCpp = fs.readFileSync(path.join(repo, 'src/game/server/core/scenarios/base/scenario_expr.cpp'), 'utf8');
  assert.match(exprCpp, /Name == "pct"/);
  assert.match(fs.readFileSync(path.join(repo, 'src/game/server/core/scenarios/base/scenario_target_expr.h'), 'utf8'), /target_max_hp/);
  const exprHeader = fs.readFileSync(path.join(repo, 'src/game/server/core/scenarios/base/scenario_expr.h'), 'utf8');
  const componentHeader = fs.readFileSync(path.join(repo, 'src/game/server/core/scenarios/base/component.h'), 'utf8');
  assert.match(exprHeader, /AllowMobAttackDamage = false/);
  assert.match(componentHeader, /AllowMobAttackDamage = false/);
  assert.match(attacksH, /m_Damage = ParseNumberField\(j, "damage", 10, true\)/);
  assert.match(exprCpp, /m_AllowMobAttackDamage && std::ranges::find\(DAMAGE_NAMES, Name\) != DAMAGE_NAMES.end\(\)/);
  assert.match(fs.readFileSync(path.join(repo, 'src/test/scenario_expr.cpp'), 'utf8'), /ScenarioExpr, MobAttackDamageNames/);
  assert.match(fs.readFileSync(path.join(repo, 'src/game/server/core/scenarios/entities/scenario_visuals.h'), 'utf8'), /MinSegments = 8, int MaxSegments = 12/);
  const areaFillH = fs.readFileSync(path.join(repo, 'src/game/server/core/scenarios/entities/attack_area_fill.h'), 'utf8');
  assert.match(areaFillH, /Pos = pFill->m_Sampler\(SnappingClient, static_cast<int>\(i\)\)/);
  assert.match(areaFillH, /SnapProjectile\(SnappingClient, vIDs\[i\], \*Pos,/);
  const objectiveCpp = fs.readFileSync(path.join(repo, 'src/game/server/core/scenarios/entities/world_objective.cpp'), 'utf8');
  assert.doesNotMatch(objectiveCpp, /LASERTYPE_DOOR/);
  assert.match(objectiveCpp, /LASERTYPE_FREEZE/);

  // Broadcast appends are word-wrapped instead of one 200-char centered line.
  const playerCpp = fs.readFileSync(path.join(repo, 'src/game/server/player.cpp'), 'utf8');
  assert.doesNotMatch(playerCpp, /str_format\([^;]*%-200s/);
  assert.match(playerCpp, /MaxAppendLineCharacters = 72/);
  assert.match(playerCpp, /BroadcastText::WrapAppend\(/);
});

mainRepoTest('AI schema documents component fields and the editor covers actor follow/fight fields', () => {
  const aiSchemaPhp = read('api/ai-schema.php');
  // The AI gets a per-component field table (with enums), not only type names.
  const fieldsFn = aiSchemaPhp.match(/function ai_schema_scenario_component_fields\(\): array\s*\{([\s\S]*?)\n\}/);
  assert.ok(fieldsFn, 'ai_schema_scenario_component_fields exists');
  for (const type of ['mob_attack', 'choice', 'rank_ending', 'world_objective', 'actor_action', 'character_restrictions']) {
    assert.ok(fieldsFn[1].includes(`'${type}' =>`), `component fields documented for ${type}`);
  }
  assert.match(fieldsFn[1], /ring\|rect\|line\|cone/);
  assert.match(fieldsFn[1], /'fire_disabled'/);
  assert.match(aiSchemaPhp, /'cutscene_rule'/);
  assert.match(aiSchemaPhp, /'dodge_phase_rule'/);
  assert.match(aiSchemaPhp, /'damage_formula'/);
  assert.match(aiSchemaPhp, /'pct\(percent, base\)'/);
  assert.match(read('api/ai-scenario-guide.php'), /'pct\(percent, base\)'/);
  const guidePhp = read('api/ai-scenario-guide.php');
  assert.match(guidePhp, /'cutscene_weapon_fire'/);
  assert.match(guidePhp, /'dodge_phase'/);
  assert.match(guidePhp, /'dodge_phase_invulnerable_stuck'/);
  assert.match(aiSchemaPhp, /'group_policy' => \[/);
  assert.match(aiSchemaPhp, /'create_dungeon_group' => \[/);
  // The teaching example uses the server's message shape (mode + text), not chat fields.
  assert.match(aiSchemaPhp, /'mode' => 'full', 'text' => 'Welcome to Green Valley!'/);
  assert.doesNotMatch(aiSchemaPhp, /'chat' => 'Welcome to Green Valley!'/);
  // The PHP validator checks call_step_id links like every other step link.
  assert.match(read('api/scenario-files.php'), /call_step_id/);

  const context = { window: {} };
  vm.runInNewContext(read('editor-core/forms/registry.js'), context);
  const { componentSchemas } = context.window.EditorCore.schemas;
  // actor_remove can keep the camera on the spot (the server reads follow_camera there too)
  assert.ok(componentSchemas.actor_remove.fields.follow_camera);
  // actor_action behavior-follow can set target/distance/catch_up/run like actor_create
  for (const name of ['target', 'target_tag', 'distance', 'catch_up', 'run'])
    assert.ok(componentSchemas.actor_action.fields[name], `actor_action follow field ${name}`);
  // the standing-fighter role is reachable on any behavior: a `fight` flag plus its fields
  assert.ok(componentSchemas.actor_create.fields.fight, 'fight flag field exists');
  assert.ok(componentSchemas.actor_create.fields.fight_tag, 'fight_tag field exists');
});
