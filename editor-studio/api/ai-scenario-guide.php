<?php
// Scenario authoring guide for AI clients: how the game server runs a scenario, what every
// component means, which patterns build dynamic scenarios and logic chains, the mistakes the
// validator does not catch, the example files and the real scenarios stored in the game DB.
//
// Published through GET api/ai.php?action=scenario_guide[&section=...], the MCP tool
// `get_scenario_guide`, the MCP resource `mrpg://scenario-guide` and (as a short summary) in
// manifest.scenario_schema.authoring. `ai_scenario_design_hints()` reports the design mistakes
// of a concrete file in analyze_scenario.
//
// Facts come from the server (src/game/server/core/scenarios, impl/components/*.h), the editor
// registry (editor-core/forms/registry.js) and SCENARIO_LOGIC.md; tests/ai-scenario-guide.test.cjs
// keeps the component catalogue in step with the registry and the example index with the files.

declare(strict_types=1);

require_once __DIR__ . '/scenario-files.php';
require_once __DIR__ . '/ai-scenario-authoring.php';

const AI_SCENARIO_GUIDE_VERSION = '1.6';

/** Names of the guide sections (GET action=scenario_guide&section=<name>). */
function ai_scenario_guide_sections(): array
{
    return [
        'runtime', 'structure', 'logic', 'expressions', 'triggers', 'actors_and_tags',
        'components', 'event_blocks', 'patterns', 'pitfalls', 'examples', 'db_examples', 'cutscenes',
        'experience_design', 'workflow', 'playbook', 'checklist',
    ];
}

/** The full guide. Examples are enriched with live data of the scenario directory. */
function ai_scenario_guide(?string $scenariosDir = null): array
{
    return [
        'version' => AI_SCENARIO_GUIDE_VERSION,
        'purpose' => 'Teach an AI author to build flexible, dynamic MRPG scenarios and complex logic chains that the editor saves unchanged and the game server runs as intended.',
        'sections' => ai_scenario_guide_sections(),
        'runtime' => ai_scenario_guide_runtime(),
        'structure' => ai_scenario_guide_structure(),
        'logic' => ai_scenario_guide_logic(),
        'expressions' => ai_scenario_guide_expressions(),
        'triggers' => ai_scenario_guide_triggers(),
        'actors_and_tags' => ai_scenario_guide_actors(),
        'components' => ai_scenario_guide_components(),
        'cutscenes' => ai_scenario_guide_cutscenes(),
        'event_blocks' => ai_scenario_guide_event_blocks(),
        'patterns' => ai_scenario_guide_patterns(),
        'experience_design' => ai_scenario_guide_experience_design(),
        'pitfalls' => ai_scenario_guide_pitfalls(),
        'examples' => ai_scenario_guide_examples($scenariosDir),
        'db_examples' => ai_scenario_guide_db_examples(),
        'workflow' => ai_scenario_guide_workflow(),
        'playbook' => ai_scenario_authoring_playbook(),
        'checklist' => ai_scenario_guide_checklist(),
    ];
}

/**
 * One section of the guide, or null for an unknown name.
 *
 * @return array<string, mixed>|null
 */
function ai_scenario_guide_section(string $section, ?string $scenariosDir = null): ?array
{
    if (!in_array($section, ai_scenario_guide_sections(), true)) {
        return null;
    }
    return match ($section) {
        'runtime' => ai_scenario_guide_runtime(),
        'structure' => ai_scenario_guide_structure(),
        'logic' => ai_scenario_guide_logic(),
        'expressions' => ai_scenario_guide_expressions(),
        'triggers' => ai_scenario_guide_triggers(),
        'actors_and_tags' => ai_scenario_guide_actors(),
        'components' => ai_scenario_guide_components(),
        'cutscenes' => ai_scenario_guide_cutscenes(),
        'event_blocks' => ai_scenario_guide_event_blocks(),
        'patterns' => ai_scenario_guide_patterns(),
        'experience_design' => ai_scenario_guide_experience_design(),
        'pitfalls' => ai_scenario_guide_pitfalls(),
        'examples' => ai_scenario_guide_examples($scenariosDir),
        'db_examples' => ai_scenario_guide_db_examples(),
        'workflow' => ai_scenario_guide_workflow(),
        'playbook' => ai_scenario_authoring_playbook(),
        'checklist' => ai_scenario_guide_checklist(),
    };
}

/** Short form for manifest.scenario_schema: what to read first and the rules that matter most. */
function ai_scenario_guide_summary(): array
{
    $pitfalls = ai_scenario_guide_pitfalls();
    return [
        'version' => AI_SCENARIO_GUIDE_VERSION,
        'read_full_guide' => 'GET api/ai.php?action=scenario_guide[&section=<name>] | MCP tool get_scenario_guide | MCP resource mrpg://scenario-guide | MCP prompt design_mrpg_scenario',
        'sections' => ai_scenario_guide_sections(),
        'core_rules' => [
            'A step runs its components together (all_of, default), until the first wins (any_of) or one after another (sequential). Use sequential for cutscenes and ordered actions.',
            'Without a link the next step in array order follows; the last step ends the run; "::end" ends it explicitly.',
            'Timing: execution_time and step delay are ticks (50 per second); wait.duration, timeout, step timeout and activate_point.duration are seconds.',
            'Expressions are supported by documented numeric fields, including mobs[].count/level/power, wait.duration, timeouts, set_variable.value, and defeat_mobs.kill_target/duration. defeat_mobs evaluates kill_target and survival duration once when that objective starts.',
            'Variables are per-run signed 32-bit counters, default 0: set_variable (set/add/sub/min/max), random_variable, trigger do. Show them in texts with ${var}.',
            'Triggers react to combat, spawning, inventory, quest and profession events. They support filters, an optional when-expression and one action: change a variable or goto a step.',
            'Every on_* block is a separate run with its own steps, triggers, tags and editor groups; links never cross blocks. Items and quest bots run ONLY their on_* block, dungeons run the base steps.',
            'An objective with fail_step_id needs a positive timeout; a check/condition decides immediately only when it has no timeout.',
            'Cutscenes: sequential steps; cinematic on + character_restrictions (movement and fire disabled) open, every exit clears them; camera tracks use strictly increasing key times in seconds; mark only a standalone scene with consecutive steps as cutscene:true. Keep brief transitions between combat phases as ordinary steps (see section cutscenes).',
            'Cast distinct bots_info per named NPC and stage movement: never one bot_id idle at one point for a whole cast/quest. Multi-step quests relay giver → guide/witness → turn-in across verified points; actors get patrol/follow/move_to/teleport/talk/fight beats, not rooted decoration.',
        ],
        'top_pitfalls' => array_slice(array_keys($pitfalls), 0, 8),
        'examples' => 'scenarios/example_01…38_*.json (editor-ready, indexed by player experience and mechanics) + dynamic_boss.json + tutorial_data.json; see section examples. Modern cutscenes: example_06 (staged), example_32 (camera tracks, sound, cinematic, skippable group, vote). Multi-NPC cast/staging: example_38 (lantern relay handoff).',
        'experience_design' => 'Choose a distinct player verb and primary archetype; combine only mechanics that create meaningful agency, variety and a clear payoff. Read section experience_design before designing a new scenario.',
        'db_examples' => 'Historical examples are in section db_examples. Use the live scenario library for current files, dungeon, item and quest-bot records.',
        'design_hints' => 'analyze_scenario returns design_hints: wave/tag kill targets, unknown tags, unread/unwritten variables, instant loops, parallel camera shots, missing completion, camera key order, unbalanced cinematic levels, same-bot casts, unused or never-moving actors.',
    ];
}

function ai_scenario_guide_runtime(): array
{
    return [
        'where_scenarios_live' => [
            'scenario files' => 'editor-studio/scenarios/*.json — authoring library and templates (resource "scenarios"); the server reads tutorial_data.json from server_data/.',
            'dungeons.Scenario' => 'The whole JSON is the dungeon run (base "steps"), mode dungeon, host CDungeonScenario; dungeons.TimeLimit limits the run.',
            'items.ScenarioData' => 'Only the on_* blocks run: on_got, on_lost, on_equip, on_unequip, on_use. Universal (one player) unless items.Data.use_scenario is set; then on_use starts a world scenario.',
            'quest_bots.ScenarioData' => 'Only the on_* blocks run, as universal scenarios of the player: on_recieve_objectives (dialog accepted), on_complete_objectives (objectives handed in), on_end (quest step finished).',
        ],
        'items_use_scenario' => [
            'field' => 'items.Data.use_scenario = {name, world_id, single, duration, rewards:[{item_id, value, chance}]}',
            'behaviour' => 'on_use starts a CWorldScenario in world_id (or the current world when world_id < 0); only one world scenario per world; the name is announced to the world; rewards are granted by scenario_complete {successful:true}.',
            'note' => 'items.ScenarioMode (universal|world) is the editor palette hint; the server decides by use_scenario.',
        ],
        'modes' => [
            'universal' => 'One player. An extra life (group_set_lives) pauses the run until respawn; without one, death ends the run.',
            'default' => 'Like universal, without a host binding.',
            'world' => 'Every participant of a world scenario started by an item; group flags, lives and spawn apply; duration from use_scenario.',
            'dungeon' => 'The dungeon group; door_control, activate_point and dungeon_complete are typical; the dungeon grants its own rewards.',
        ],
        'server_entry_points' => [
            'CPlayer::StartUniversalScenario / StartWorldScenario (player.cpp)',
            'CPlayerItem::StartEmbeddedScenario (item_data.cpp)',
            'quest bots: dialogs_data.cpp (on_recieve_objectives, on_complete_objectives), quest_step_data.cpp (on_end)',
            'dungeons: dungeon.cpp RegisterScenario<CDungeonScenario>',
            'implementations: core/scenarios/impl/scenario_{universal,world,dungeon}.cpp, components impl/components/{actions,attacks,conditions,objectives,actors,mobs_common}.h',
        ],
        'run_lifecycle' => 'Start clears variables, spawned tags and triggers, enters the first step in array order. Each tick the current step updates its components; a decisive link jumps immediately, otherwise the step completes by completion_logic (+ delay) and the scenario goes to the component next_step_id, else the next step in order. The run ends after the last step, on "::end", scenario_complete/dungeon_complete, or when no participant is left.',
    ];
}

function ai_scenario_guide_structure(): array
{
    return [
        'file' => [
            'scenario_mode' => 'universal | world | dungeon | default',
            'steps' => '[step] — the base run (dungeons, standalone/world files)',
            'triggers' => '[trigger] — triggers of the base run',
            'on_<event>' => '{steps:[...], triggers:[...], editor_data:{groups,...}} — one separate run per event block',
            'editor_data' => '{groups:[{id,name,steps:[ids],collapsed}], variables descriptions, graph notes, positions} — editor only, the server ignores it; groups of an event block live in that block',
        ],
        'step' => [
            'id' => 'unique string in the whole file (not "::end")',
            'components' => 'ordered list; order matters for sequential steps and for "first finished link wins"',
            'completion_logic' => 'all_of (default) | any_of | sequential',
            'delay' => 'ticks to wait after the step is complete before leaving it (-1/absent = none); only ordinary transitions wait',
            'timeout' => 'seconds (number or expression); when it expires the step jumps to timeout_step_id',
            'timeout_step_id' => 'target of the step timeout (same run, or "::end")',
            'call_step_id' => 'phase subroutine: after this step completes the called step runs once, then the run continues with this step\'s own successor (its link, else the next step). timeout_step_id and trigger goto skip the call; an explicit link, timeout_step_id or goto inside the phase leaves it without returning. A phase may call another phase; recursive calls are refused. Keep phase steps out of the ordinary order (after a step that links away), or they also run in line',
            'msg_info' => 'objective shown when the step starts and alongside live component progress; supports ${var}',
        ],
        'component_common_fields' => [
            'type' => 'component name (see section components; legacy names are aliases)',
            'execution_time' => 'minimum ticks before the component may report completion; does not delay its action',
            'execution_time_variable' => 'variable whose value replaces execution_time at component start',
            'next_step_id' => 'where to go when this component completes the step (ordinary transition)',
            'route_variable / route_value / route_source + less_step_id / equal_step_id / greater_step_id' => 'compare a variable when the component finishes and override its ordinary output',
            'entire_group' => 'participant checks: false = one participant is enough, true = all',
        ],
        'positions' => '{x, y} in world pixels (tile * 32 + 16). Verify points with analyze_map / placement_check before proposing.',
        'ids_in_scenarios' => 'bot_id → bots_info, item_id → items, quest_id → quests. New records in the same CR can be referenced with "$alias".',
    ];
}

function ai_scenario_guide_logic(): array
{
    return [
        'completion_logic' => [
            'all_of' => 'All components start together; the step completes when every one completed. Good for parallel objectives (kill AND capture).',
            'any_of' => 'All start together; the first completed component completes the step and its next_step_id wins. Good for choices (chat codes, pick a door, objective vs timer).',
            'sequential' => 'One component after another, in list order. Use for cutscenes, set-up steps, "message → wait → fight".',
        ],
        'link_kinds' => [
            'ordinary' => 'next_step_id of the component that completed the step; empty keeps array order.',
            'decisive' => 'pass_step_id/fail_step_id (conditions, objectives), true_step_id/false_step_id (branch_random), less/equal/greater (branch_variable and generic routing): leave the step at once on the first matching update; the first match in component order wins; delay and execution_time do not apply.',
            'step_timeout' => 'timeout + timeout_step_id on the step.',
            'trigger_goto' => 'a trigger with goto jumps from whatever step is running.',
            'end' => '"::end" stops the run without completion rewards.',
        ],
        'decisions' => [
            'on_entry' => 'branch_variable, branch_random, check without timeout, dynamic_condition/item_condition with check_once or a fail link and no timeout decide on entry.',
            'waiting' => 'check/dynamic_condition/condition_movement/mob_condition with timeout wait for success, fail on timeout.',
            'after_action' => 'Generic routing on an ordinary component (wait, message, set_variable...) compares the variable AFTER the component ran (set_variable add + route = counter loop).',
        ],
        'loops' => 'Link back to an earlier step (or the same step) to repeat; every loop needs an exit (counter route, check, objective, trigger goto) and something that takes time (wait, objective, execution_time) — otherwise it spins every tick.',
        'state' => 'Variables, spawned tags (keep=scenario) and actors survive steps; mobs with keep=step and objective entities are removed at step end.',
    ];
}

function ai_scenario_guide_expressions(): array
{
    return [
        'where' => 'mob count/level/power (mobs[].count/level/power), defeat_mobs.kill_target and survival duration, wait.duration, timeouts, set_variable.value, check.expr, trigger when and do.value, actor power/timeout; integers are saved as numbers and expressions as strings. Objective expressions are evaluated once when the objective starts.',
        'operators' => '|| && == != <= >= < > + - * / %, unary - !, parentheses; comparisons give 1/0; integer arithmetic saturates.',
        'names' => [
            'players' => 'participants in the run',
            'alive' => 'participants alive now',
            'avg_level' => 'average participant level',
            'max_level' => 'highest participant level',
            'step_time' => 'seconds since the current step started',
            '${var}' => 'scenario variable (0 when unset)',
            '@tag' => 'number of alive mobs spawned with this tag in the run (mob tags only, not actor tags)',
            'hp(@tag)' => 'health percent of the tagged mob (boss phases)',
            'target_hp' => 'in mob_attack.damage: current health of the participant being hit',
            'target_max_hp' => 'in mob_attack.damage: max health of the participant being hit',
            'target_hp_pct' => 'in mob_attack.damage: health percent of the participant being hit',
            'event_value' => 'only in triggers: the number provided by the event, such as a damage amount, item count, quest state or new level',
            'min(a,b) / max(a,b) / clamp(x,lo,hi) / rand(a,b)' => 'functions used by the examples (e.g. "max(10, 25 - 3 * ${fury})")',
            'pct(percent, base)' => 'integer percent of base, e.g. "pct(25, 1000)" = 250, "pct(10, ${power})" or "pct(25, target_max_hp)"',
        ],
        'text' => 'In message.text, actor lines and step msg_info "${var}" prints a variable; when no variable has that name the inside is evaluated as a formula ("${players}", "${10 * ${wave}}", "${pct(25, ${power})}"); unparsable placeholders stay literal. Dialog texts also know <player>.',
        'samples' => ['1 + players', 'max_level + 2', '80 + 15 * players', '${deaths} >= players + 2', 'hp(@titan) <= 66', '${wave} % 2 == 0', '@frogs == 0', 'pct(25, target_max_hp)', 'pct(10, ${power})'],
    ];
}

function ai_scenario_guide_triggers(): array
{
    return [
        'shape' => '{event, filter:{tag|bot_id|item_id|quest_id|participant}, when?, once?, do:{variable, operation, value} | goto:"step_id"}',
        'events' => [
            'CharacterDeath' => 'a mob or participant died (filter participant:true for players, tag/bot_id for mobs)',
            'CharacterDamage' => 'damage dealt; event_value = damage',
            'CharacterSpawn' => 'a character spawned or respawned; event_value = 1',
            'PlayerGotItem' => 'participant received an item; filter item_id; event_value = count',
            'PlayerLostItem' => 'items were removed from the inventory; filter item_id; event_value = count removed',
            'PlayerCraftItem' => 'crafting produced an item; filter item_id matches the resulting item; event_value = base quantity crafted',
            'PlayerEquipItem' => 'an item was equipped; filter item_id; event_value = 1',
            'PlayerUnequipItem' => 'an item was unequipped; filter item_id; event_value = 1',
            'PlayerEnchantItem' => 'item enchantment changed; filter item_id; event_value = new enchantment level',
            'PlayerQuestChangeState' => 'quest status changed; filter quest_id; event_value = 0 (not accepted), 1 (accepted) or 2 (finished)',
            'PlayerProfessionLevelUp' => 'a profession gained a level; event_value = new level',
            'BossSpawn' => 'a boss mob appeared',
            'BossDeath' => 'a boss mob died',
        ],
        'operations' => ['set', 'add', 'sub', 'min', 'max'],
        'rules' => [
            'A trigger has exactly one action: do (variable) or goto (step of the same run).',
            'once:true fires the trigger one time per run — use it for phase changes and victory/defeat gotos.',
            'when is evaluated after the event (event_value available).',
            'Triggers live next to steps: content.triggers for the base run, content.on_x.triggers for a block.',
        ],
        'typical' => [
            'kill counter' => '{"event":"CharacterDeath","filter":{"tag":"golems"},"do":{"variable":"kills","operation":"add","value":1}}',
            'damage meter' => '{"event":"CharacterDamage","filter":{"tag":"golems"},"do":{"variable":"damage","operation":"add","value":"event_value"}}',
            'boss phase at 50%' => '{"event":"CharacterDamage","filter":{"tag":"warden"},"when":"hp(@warden) <= 50","once":true,"goto":"warden_rage"}',
            'defeat after too many deaths' => '{"event":"CharacterDeath","filter":{"participant":true},"when":"${deaths} >= players + 2","once":true,"goto":"defeat"}',
            'loot counter' => '{"event":"PlayerGotItem","filter":{"item_id":136},"do":{"variable":"shards","operation":"add","value":"event_value"}}',
            'quest completion' => '{"event":"PlayerQuestChangeState","filter":{"participant":true,"quest_id":7},"when":"event_value == 2","once":true,"goto":"victory"}',
            'victory on boss death' => '{"event":"BossDeath","filter":{"tag":"warden"},"once":true,"goto":"victory"}',
        ],
        'see' => 'scenarios/example_12_echo_arena_triggers.json shows combat and loot triggers.',
    ];
}

function ai_scenario_guide_actors(): array
{
    return [
        'mob_tags' => 'spawn_mobs/defeat_mobs "tag" names a mob group; mob_condition, mob_control, mob_attack, @tag, hp(@tag) and trigger filter.tag read it. A tag must be spawned in the same run before it is read. keep=step removes the group at step end, keep=scenario keeps it (needs a tag).',
        'async_spawn' => [
            'title' => 'Асинхронный спавн: почему on_spawn предпочтительнее отдельного mob_control',
            'summary' => 'spawn_mobs завершается сразу, а персонаж бота создаётся на следующем тике сервера. До этого моб числится в очереди спавна (TagPending > 0), но уже учитывается в @tag и any_alive. Отдельный mob_control с invulnerable или behavior в том же шаге перебирает только мобов с персонажем, поэтому щит или поведение могут примениться впустую.',
            'recommendation' => 'Задавайте invulnerable и behavior через spawn_mobs.on_spawn — они записываются в данные бота до появления персонажа и действуют с первого тика. Если нужно менять состояние через mob_control после спавна, сначала дождитесь выхода всей группы гейтом mob_condition { "spawned": true } (с timeout на случай пустого спавна).',
            'positions' => 'mobs[].position {"x","y"} задаёт точку отдельного моба вместо позиции шага; mobs[].offset {"x","y"} смещает точку шага.',
            'states' => [
                'before_spawn' => '@tag=0, any_alive=false, all_dead=false, spawned=false',
                'pending_spawn' => '@tag=count, any_alive=true, all_dead=false, spawned=false',
                'on_ground' => '@tag=count, any_alive=true, all_dead=false, spawned=true',
                'all_defeated' => '@tag=0, any_alive=false, all_dead=true, spawned=true',
            ],
        ],
        'hp_phases' => [
            'title' => 'Фазы босса: hp_percent против переспавна',
            'summary' => 'mob_control.hp_percent (целое 0..100 или выражение) выставляет здоровье каждого живого моба с тегом в указанный процент от его собственного GetMaxHealth(). Персонаж, эффекты, цель игроков и максимум HP сохраняются — переспавн ради смены фазы не нужен.',
            'zero' => 'hp_percent: 0 убивает моба обычным путём (через Die), поэтому срабатывают CharacterDeath, счётчики убийств и all_dead.',
            'order' => 'Как и остальные поля mob_control, hp_percent работает только по живым мобам с персонажем (в шаге спавна дождитесь mob_condition { "spawned": true }). invulnerable и behavior применяются раньше, чем hp_percent.',
            'pin_conflict' => 'Сервер (S2) ведёт счётчик пинов (PinMob/UnpinMob), поэтому две и более mob_attack с одинаковым tag в одном шаге допустимы и выдают лишь предупреждение (warning) pin_conflict: убедитесь, что рисунок телеграмм читается, или при желании разнесите атаки по шагам.',
        ],
        'respawn' => 'Untagged defeat_mobs mobs respawn (count = alive at once), so wave kill_target may exceed count. Tagged mobs do not respawn.',
        'actors' => 'actor_create places a DB bot (bot_id) visible only to participants; it cannot be hurt, hooked or pushed. Actor tags are a separate namespace: @tag never counts actors.',
        'roles' => 'behavior idle | patrol (points, wait, loop) | follow (target group|player|actor + target_tag, distance, catch_up); fight:true attacks scenario mobs (fight_tag, radius, power) and returns to the role.',
        'casting_and_staging' => 'Cast a DISTINCT bots_info identity per named NPC (actor_create.bot_id, quest_bots.BotID, bots_npc.BotID): search the live pool first and create a new bots_info (name/skin/equipment) when no fitting character exists — the same bot_id for every actor makes identical people. Identity (bots_info) is separate from placement (bots_npc/quest_bots rows: world point + job/dialog/tasks) and from scene staging (actor_create for one run). Give every actor a job and, when the scene has movement, a movement beat: behavior patrol (points with waits) or follow (group/player/actor), fight:true against fight_tag mobs, actor_action move_to (wait:false walks in the background, wait_move syncs), teleport between beats, talk/dialog lines distributed among speakers, look_at/emote reactions, or a behavior action that changes the role mid-scene. Absent behavior = idle (stands still): right for a stationary dialog/shop figure, wrong as the only staging for a guide, escort or witness who should move with the action. design_hints flag the failures: same_bot_for_all_actors, actor_never_acts (created but never used), static_actor (idle and never moves in this run).',
        'actions' => 'actor_action: move_to (waits for arrival unless wait:false; timeout in seconds, default 10, then on_move_timeout teleport (default) or stop), wait_move, teleport, look_at, say, talk (lines of several actors, interval), emote, emoticon, dialog (window, waits until all read), hammer_dialog (dialog on hammer hit), behavior (change role).',
        'camera' => 'follow_camera:true on actor components makes cameras follow the actor while the component runs; execution_time keeps it; camera_smooth:false cuts immediately.',
        'removal' => 'actor_remove or the end of the run removes the actor without a death.',
        'see' => ['example_03_bridge_escort.json', 'example_05_campfire_dispute.json', 'example_06_pass_ambush_cutscene.json', 'example_07_mercenary_squad.json', 'example_15_village_night_watch.json'],
    ];
}

/**
 * Component catalogue: purpose, the fields that matter and the outputs. Every registered
 * component has an entry (tests/ai-scenario-guide.test.cjs compares with editor-core/forms/registry.js).
 */
function ai_scenario_guide_components(): array
{
    return [
        // variables & logic
        'set_variable' => ['category' => 'variables', 'kind' => 'action', 'does' => 'Change a counter once per visit.', 'fields' => ['variable', 'operation', 'value', 'source_variable'], 'outputs' => ['next_step_id', 'routing'], 'tips' => 'operation set|add|sub|min (upper bound)|max (lower bound); source_variable copies/combines another counter; add + route_variable = loop counter.'],
        'random_variable' => ['category' => 'variables', 'kind' => 'action', 'does' => 'Roll an integer once per visit. Both inclusive bounds accept expressions. Dynamic bounds are sorted after evaluation.', 'fields' => ['variable', 'minimum', 'maximum'], 'outputs' => ['next_step_id', 'routing'], 'tips' => 'Follow with branch_variable for a 3-way random choice.'],
        'branch_variable' => ['category' => 'variables', 'kind' => 'decision', 'does' => 'Compare a counter on entry and jump.', 'fields' => ['route_variable', 'route_value'], 'outputs' => ['less_step_id', 'equal_step_id', 'greater_step_id'], 'tips' => 'route_source compares with another variable; an empty output keeps the ordinary order.'],
        'branch_random' => ['category' => 'logic', 'kind' => 'decision', 'does' => 'Evaluate chance_percent (integer or expression), clamp to 0..100 and roll once on entry.', 'fields' => ['chance_percent'], 'outputs' => ['true_step_id', 'false_step_id']],
        'check' => ['category' => 'logic', 'kind' => 'decision', 'does' => 'Evaluate an expression; without timeout decide at once, with timeout wait until it is true.', 'fields' => ['expr', 'timeout'], 'outputs' => ['pass_step_id', 'fail_step_id'], 'tips' => '"@boss == 0", "hp(@titan) <= 33", "${kills} >= 10 + 5 * players".'],
        'dynamic_condition' => ['category' => 'logic', 'kind' => 'condition', 'does' => 'Participants, alive participants, item count (each or total) or quest state; wait, decide once, invert, time out.', 'fields' => ['condition_type', 'compare', 'value', 'item_id', 'item_scope', 'quest_id', 'quest_state', 'step', 'entire_group', 'invert', 'check_once', 'timeout', 'show_progress'], 'outputs' => ['pass_step_id', 'fail_step_id', 'next_step_id'], 'tips' => 'condition_type players_count|alive_players_count|item_count|quest_state; check_once decides immediately (use it for "has item?" forks).'],
        'item_condition' => ['category' => 'player', 'kind' => 'condition', 'does' => 'Wait until participants have item_id x required; optionally remove it.', 'fields' => ['item_id', 'required', 'entire_group', 'remove', 'show_progress', 'timeout'], 'outputs' => ['pass_step_id', 'fail_step_id', 'next_step_id'], 'tips' => 'No check_once: for an immediate fork use dynamic_condition item_count + check_once.'],
        'condition_movement' => ['category' => 'logic', 'kind' => 'condition', 'does' => 'Wait until one participant (128 px) or all (256 px, entire_group) reach a position.', 'fields' => ['position', 'entire_group', 'timeout'], 'outputs' => ['pass_step_id', 'fail_step_id', 'next_step_id']],
        'use_chat_code' => ['category' => 'logic', 'kind' => 'condition', 'does' => 'Wait for an exact chat code from one or all participants.', 'fields' => ['code', 'entire_group', 'hidden', 'timeout'], 'outputs' => ['pass_step_id', 'fail_step_id', 'next_step_id'], 'tips' => 'Several use_chat_code in an any_of step = a menu of answers, each with its own next_step_id.'],
        'wait' => ['category' => 'logic', 'kind' => 'timer', 'does' => 'Complete after duration seconds.', 'fields' => ['duration'], 'outputs' => ['next_step_id', 'routing'], 'tips' => 'duration accepts expressions; in an any_of step it is the timer that races an objective.'],
        // mobs
        'defeat_mobs' => ['category' => 'mobs', 'kind' => 'objective', 'does' => 'Spawn mobs and wait: annihilation (all dead), wave (kill_target kills, supports an expression evaluated once on start), survival (duration seconds, also supports an expression).', 'fields' => ['mode', 'position', 'radius', 'activeradius', 'wanderradius', 'kill_target', 'duration', 'mobs', 'tag', 'keep', 'timeout'], 'outputs' => ['next_step_id', 'pass_step_id', 'fail_step_id'], 'tips' => 'kill_target and survival duration accept integer literals or expressions and are evaluated once when the objective starts. mob count/level/power also accept expressions. Untagged wave mobs respawn; tagged mobs do not, so a tagged wave kill_target must not exceed the initial spawned total.'],
        'spawn_mobs' => ['category' => 'mobs', 'kind' => 'action', 'does' => 'Spawn a tagged group and continue immediately; supports on_spawn (invulnerable/behavior from tick 1) and per-mob position/offset.', 'fields' => ['tag', 'keep', 'position', 'on_spawn', 'mobs', 'radius', 'activeradius', 'wanderradius'], 'outputs' => ['next_step_id'], 'tips' => 'Pair with mob_condition/check/triggers; keep=scenario for a boss that lives through several steps. Prefer on_spawn over a separate mob_control in the same step because bot characters spawn on the next tick.'],
        'mob_condition' => ['category' => 'mobs', 'kind' => 'condition', 'does' => 'Wait until the tagged group satisfies exactly one condition: all_dead, any_alive, not_spawned, spawned (every mob in the group is actually in the world), hp_below_percent, hp_above_percent (0..100) or count_alive_below (the group spawned and fewer than N mobs are alive).', 'fields' => ['tag', 'all_dead', 'any_alive', 'not_spawned', 'spawned', 'hp_below_percent', 'hp_above_percent', 'count_alive_below', 'timeout'], 'outputs' => ['pass_step_id', 'fail_step_id', 'next_step_id']],
        'mob_distance' => ['category' => 'mobs', 'kind' => 'condition', 'does' => 'Route immediately to a different step when the closest live pair between a tagged source mob group and its target enters one of the configured distance bands.', 'fields' => ['tag', 'target_mode', 'target_tag', 'ranges', 'out_of_range_step_id', 'no_target_step_id', 'timeout', 'fail_step_id'], 'outputs' => ['ranges[].step_id', 'out_of_range_step_id', 'no_target_step_id', 'fail_step_id'], 'tips' => 'Measure the minimum 2D distance across every live source-tag mob and every live target. target_mode=participants is the default; target_mode=mob_tag requires a different target_tag. ranges is an ordered array of 1–8 {label, radius, step_id} entries. Radii are inclusive upper bounds and must strictly increase: e.g. 150 routes close, 320 routes medium (distance >150 and <=320), 520 routes long. The first matching entry wins. No live source/target pair uses no_target_step_id; a live target beyond the last radius uses out_of_range_step_id. These links must point within the same event. Keep attacks in the destination steps, not beside mob_distance in an all_of step, so an attack cannot start before the range branch resolves. Empty optional routes fall back to fail_step_id/timeout, or keep waiting if none are configured.'],

        'choice' => ['category' => 'logic', 'kind' => 'condition', 'does' => 'Ask the participants to pick one of 2–4 options in chat: store the picked option\'s value into a variable and jump to its step.', 'fields' => ['options', 'mode', 'tie_break', 'entire_group', 'hidden', 'timeout'], 'outputs' => ['fail_step_id', 'next_step_id'], 'tips' => 'options: [{label, variable, value, step_id}]; the participant types the label or the option number. Optional option.when is an expression evaluated once per visit. Keep one unconditional option. Numbers stay fixed. mode: first (first answer wins, the default), all (everyone must answer), vote (answers can be changed until timeout; the vote timeout is a whole number of seconds >= 5). tie_break (vote only): first, a random tied option, or fail_step (needs fail_step_id).'],
        'rank_ending' => ['category' => 'logic', 'kind' => 'action', 'does' => 'Sample the score variable once and jump to the ending step of the highest rank its value meets.', 'fields' => ['score_variable', 'ranks', 'result_variable', 'default_step_id'], 'outputs' => ['next_step_id'], 'tips' => 'ranks: [{min_score, step_id, label}]; the rank index (0-based) goes into result_variable. Make the score final before the step starts (sequential or a dedicated step).'],
        'mob_control' => ['category' => 'mobs', 'kind' => 'action', 'does' => 'Shield on/off (invulnerable true/false booleans), add behaviours, set health percent (hp_percent 0..100 or expression; 0 kills via Die), or despawn a tagged group.', 'fields' => ['tag', 'despawn', 'invulnerable', 'behavior', 'hp_percent'], 'outputs' => ['next_step_id'], 'tips' => 'During a dodge phase set invulnerable true on the tagged mob for the whole phase (damage on the mob is disabled) and restore false at the end and on every exit branch. Use hp_percent for boss phases without respawning (keeps the same character, aggro and max HP).'],
        'mob_attack' => ['category' => 'mobs', 'kind' => 'action', 'does' => 'A tagged group warns a danger area (prepare seconds), then strikes it: damage only the participants inside. Shape: circle, rectangle, line or cone. Supports single, repeated (strikes/interval), sequential and simultaneous strikes in several areas.', 'fields' => ['tag', 'shape', 'anchor', 'position', 'count', 'offset', 'radius', 'width', 'height', 'length', 'direction', 'angle', 'target_range', 'spread', 'prepare', 'damage', 'effect', 'strikes', 'interval', 'simultaneous', 'freeze', 'invulnerable'], 'outputs' => ['next_step_id'], 'tips' => 'anchor: mob (one area per living mob), player (each participant), position (a fixed point), random (count points within radius). direction defaults to target for rect/line/cone: mob anchors face the nearest live participant; player anchors face back toward the nearest live tagged mob; position/random anchors face the nearest live participant. Use angle only when the user explicitly requests a fixed direction. target_range is the maximum target-acquisition distance (0 = unlimited); it does not change the cone reach or hit shape radius. If no living target is inside target_range, that area is skipped rather than firing along an arbitrary fallback angle. Directional shapes automatically pin tagged mobs in place for the component lifetime using movement-only freeze; incoming damage remains enabled. For circle attacks, freeze is optional and should be enabled only when the user asks for an immobile attacker. Never set invulnerable unless the user explicitly requests a shield. The telegraph uses a danger outline plus jittering projectile markers that fill the exact damage area, switching to an urgent shotgun-type outline shortly before impact; the safe spot is outside the marked shape (or in the safe center of a ring). In a dodge phase, disable damage on the attacking mob with mob_control invulnerable true and let these telegraphed strikes be the only damage players must avoid. `damage` accepts an integer or a formula evaluated per hit participant with `target_hp`, `target_max_hp`, `target_hp_pct`, variables and `pct(percent, base)` (e.g. "pct(25, target_max_hp)"). Prefer finite strikes (default 1, usually 1–3) with interval at least 0.5 seconds; use strikes 0 only when the user explicitly asks for a sustained repeating attack. Repeated rounds have a cooldown; do not combine continuous strikes with prepare 0 unless explicitly requested. simultaneous: on — all areas at once, off — areas one per interval.'],
        // actors
        'actor_create' => ['category' => 'actors', 'kind' => 'action', 'does' => 'Place a scripted DB bot visible to participants with a role.', 'fields' => ['tag', 'bot_id', 'position', 'behavior', 'fight', 'target', 'target_tag', 'distance', 'catch_up', 'points', 'loop', 'run', 'fight_tag', 'radius', 'power', 'dialog', 'follow_camera', 'camera_smooth'], 'outputs' => ['next_step_id']],
        'actor_action' => ['category' => 'actors', 'kind' => 'action', 'does' => 'Walk, appear, look, say/talk, emote, dialog window, hammer dialog or change role.', 'fields' => ['tag', 'action', 'behavior', 'target', 'position', 'target_tag', 'distance', 'wait', 'timeout', 'on_move_timeout', 'text', 'lines', 'interval', 'emote_type', 'emoticon_type', 'duration', 'run', 'power', 'dialog', 'follow_camera', 'camera_smooth'], 'outputs' => ['next_step_id'], 'tips' => 'move_to/talk/dialog hold the step until done; wait:false walks in the background (wait_move later).'],
        'actor_remove' => ['category' => 'actors', 'kind' => 'action', 'does' => 'Remove an actor without a death.', 'fields' => ['tag', 'follow_camera', 'camera_smooth'], 'outputs' => ['next_step_id']],
        // presentation & player
        'message' => ['category' => 'messages', 'kind' => 'action', 'does' => 'Text to participants: chat, broadcast or full.', 'fields' => ['text', 'mode', 'actor_tag', 'execution_time'], 'outputs' => ['next_step_id', 'routing'], 'tips' => 'In a sequential cutscene give each line execution_time (ticks) so the next line waits. actor_tag names the speaking actor_create of the same run (cutscene lines).'],
        'follow_camera' => ['category' => 'messages', 'kind' => 'action', 'does' => 'Lock cameras on a position for execution_time ticks.', 'fields' => ['position', 'execution_time', 'smooth'], 'outputs' => ['next_step_id'], 'tips' => 'execution_time 0 does not lock; several shots belong in a sequential step.'],
        'emote' => ['category' => 'messages', 'kind' => 'action', 'does' => 'Set eyes and optionally an emoticon for participants.', 'fields' => ['emote_type', 'emoticon_type'], 'outputs' => ['next_step_id']],
        'camera' => ['category' => 'messages', 'kind' => 'action', 'does' => 'Move participant cameras along timed keys, optionally following an actor.', 'fields' => ['mode', 'keys', 'follow_tag', 'restore_seconds'], 'outputs' => ['next_step_id'], 'tips' => 'keys: 1..128 of {pos {x,y}, t seconds from the component start (strictly increasing), ease linear|ease_in|ease_out|ease_in_out}. With follow_tag the key positions are offsets from that actor. mode legacy holds the first key like follow_camera. restore_seconds is the smooth return to the player after a track.'],
        'sound' => ['category' => 'messages', 'kind' => 'action', 'does' => 'Play a server sound effect when the component starts (respecting at).', 'fields' => ['id', 'mode', 'position'], 'outputs' => ['next_step_id'], 'tips' => 'id must exist in the server sound.manifest. mode player (default) is heard only by step participants; global is anchored at position.'],
        'cinematic' => ['category' => 'messages', 'kind' => 'action', 'does' => 'Raise or lower the cinematic restriction level (control and damage limits).', 'fields' => ['on'], 'outputs' => ['next_step_id'], 'tips' => 'on:true adds one restriction level, on:false removes one level; stack levels for cutscenes and remove every level afterwards.'],
        'teleport' => ['category' => 'player', 'kind' => 'action', 'does' => 'Teleport all participants (waits until all have characters); same world only.', 'fields' => ['position'], 'outputs' => ['next_step_id']],
        'character_restrictions' => ['category' => 'player', 'kind' => 'action', 'does' => 'Set movement, weapon fire, incoming damage and damage from the participants’ attacks independently.', 'fields' => ['movement_disabled', 'incoming_damage_disabled', 'outgoing_damage_disabled', 'fire_disabled'], 'outputs' => ['next_step_id'], 'tips' => 'Movement defaults to disabled; weapon fire and damage default to enabled. fire_disabled blocks firing from every weapon (hammer, gun, shotgun, grenade, laser, ninja). Set all four flags to false to clear restrictions. Always keep fire_disabled true while a cutscene is in progress.'],
        'restore_resources' => ['category' => 'player', 'kind' => 'action', 'does' => 'Restore HP/MP/ammo.', 'fields' => ['restore_hp', 'restore_mp', 'restore_ammo'], 'outputs' => ['next_step_id']],
        'quest_action' => ['category' => 'player', 'kind' => 'action', 'does' => 'Accept or reset a quest for each participant.', 'fields' => ['quest_id', 'action'], 'outputs' => ['next_step_id']],
        'pick_item_task' => ['category' => 'player', 'kind' => 'objective', 'does' => 'Personal item drop for each participant; wait for pickups.', 'fields' => ['position', 'item', 'entire_group', 'chat', 'broadcast', 'timeout'], 'outputs' => ['next_step_id', 'pass_step_id', 'fail_step_id']],
        'world_objective' => ['category'=>'mobs', 'kind'=>'objective', 'does'=>'Place a progress marker at position. Defend against tagged mobs, escort cargo or reach a boss HP target.', 'fields'=>['mode','position','destination','tag','duration','radius','hp_target','entire_group','timeout'], 'outputs'=>['pass_step_id','fail_step_id','next_step_id'], 'tips'=>'defend and escort require duration and radius. Escort needs a different destination. Defend and boss need a spawned tag. Chain boss objectives with descending hp_target percentages, ending at 0 for death.'],
        'shootmarkers' => ['category' => 'player', 'kind' => 'objective', 'does' => 'Targets to destroy with projectiles.', 'fields' => ['markers', 'timeout'], 'outputs' => ['next_step_id', 'pass_step_id', 'fail_step_id'], 'tips' => 'markers: [{position, health}].'],
        'activate_point' => ['category' => 'player', 'kind' => 'objective', 'does' => 'Hold a point (128 px) for duration seconds; leaving resets.', 'fields' => ['position', 'duration', 'entire_group', 'action_text', 'timeout'], 'outputs' => ['next_step_id', 'pass_step_id', 'fail_step_id'], 'tips' => 'Two activate_point in an any_of step = choose a path (dungeons#4 path_choosing).'],
        // scenario settings & completion
        'door_control' => ['category' => 'scenario', 'kind' => 'action', 'does' => 'Create or remove a scenario door by key (the wall extends down to the map wall); blocks only this run.', 'fields' => ['action', 'position', 'key'], 'outputs' => ['next_step_id']],
        'group_set_flags' => ['category' => 'settings', 'kind' => 'action', 'does' => 'Participant damage/collision/hook/PvP flags.', 'fields' => ['disable_group_damage', 'disable_group_collision', 'disable_group_hooking', 'disable_group_pvp'], 'outputs' => ['next_step_id']],
        'group_set_lives' => ['category' => 'settings', 'kind' => 'action', 'does' => 'Set/add/sub shared lives.', 'fields' => ['action', 'value'], 'outputs' => ['next_step_id']],
        'group_set_spawn' => ['category' => 'settings', 'kind' => 'action', 'does' => 'Set or reset the respawn point.', 'fields' => ['enable_spawn', 'position'], 'outputs' => ['next_step_id']],
        'scenario_complete' => ['category' => 'scenario', 'kind' => 'end', 'does' => 'Finish with success/failure sound; success grants configured rewards (world items use_scenario.rewards).', 'fields' => ['successful']],
        'dungeon_complete' => ['category' => 'scenario', 'kind' => 'end', 'does' => 'Finish silently; the host (dungeon) grants its own rewards.', 'fields' => ['successful']],
    ];
}

function ai_scenario_guide_cutscenes(): array
{
    return [
        'overview' => 'A cutscene is an ordered (sequential) chain of shots. Open it with cinematic on:true and character_restrictions (movement_disabled true, fire_disabled true). Close every exit path (normal end, failure, tie) with cinematic on:false for each opened level and character_restrictions with all four flags false.',
        'camera_track' => [
            'component' => 'camera {mode: track|legacy, keys: [{pos {x,y}, t seconds, ease}], follow_tag, restore_seconds}',
            'keys' => '1..128 keys; t is seconds from the component start and must strictly increase; ease applies to the segment ending at the key (linear|ease_in|ease_out|ease_in_out).',
            'follow_tag' => 'With follow_tag the key positions are offsets from that actor; without it they are absolute world points.',
            'legacy' => 'mode legacy holds the first key like follow_camera; give keys only in track mode.',
            'restore_seconds' => 'Smooth return to each player camera after the track (default 0.5).',
            'see' => ['example_32_court_verdict_cutscene.json (point tour + actor follow)', 'example_06_pass_ambush_cutscene.json (briefing follow camera)'],
        ],
        'timing' => [
            'execution_time_s / at' => 'Seconds (floats allowed): at delays the component start; execution_time_s keeps it running. In sequential steps they accumulate in component order. execution_time (ticks, 50/s) remains the legacy equivalent.',
            'wait.duration' => 'Seconds; a wait also extends the timed length of its step.',
        ],
        'sound' => 'sound {id, mode player|global, position}: id must exist in the server sound.manifest (SOUND_... names). player (default) is heard by step participants only; global is anchored at position and heard in range. Sound starts when the component starts (respecting at).',
        'cinematic' => 'cinematic {on}: on:true adds one restriction level, on:false removes one. Balance every level on every exit, or the restriction leaks into gameplay.',
        'skippable_groups' => [
            'where' => 'Put {"id":"intro","steps":["intro_1","intro_2"],"cutscene":true} in the owning run’s runtime groups array. The editor mirrors it in its group settings.',
            'rules' => 'Use consecutive steps in authored order. The vote stays open from entry until the group ends. F3 confirms, F4 has no effect. One active player confirms immediately; a shared run requires more than half of active participants. The server jumps to the first step after the group, or ends the run when there is no next step.',
            'authoring' => 'Put required gameplay setup and the normal continuation outside the cutscene. Keep cutscene-only dialogue, camera and effects inside. Verify both the natural exit and the skip exit. Start the first step after the group by clearing all character_restrictions applied in the scene, before gameplay or a choice. Add a cleanup step if the scene would otherwise end the run with restrictions active. The server derives the skip target from the step order. An editor_data-only marker never creates a runtime vote.',
            'when_to_use' => 'Reserve this marker for self-contained, longer cinematic sequences that players may reasonably want to skip. Keep brief camera moves, dialogue, stingers and transitions between combat phases as normal steps without a skip vote. Never make combat, objectives, state changes or reward logic skippable.',
            'see' => ['example_32_court_verdict_cutscene.json (group_cutscene)'],
        ],
        'group_vote_choice' => 'choice {mode: vote, tie_break: first|random|fail_step, timeout >= 5 (integer seconds)}: participants answer and may change their answer until the timeout; the majority wins, a tie uses tie_break (fail_step needs fail_step_id). Use for verdicts and route votes; first/all modes answer immediately.',
        'pitfalls' => ['camera_keys_order', 'cinematic_unbalanced', 'cutscene_group_order', 'cutscene_weapon_fire', 'sound_unknown_id'],
    ];
}

function ai_scenario_guide_event_blocks(): array
{
    return [
        'items' => [
            'on_got' => 'item received — greeting, lore line, quest hint',
            'on_lost' => 'item lost — warning, cleanup',
            'on_equip' => 'equipped — buff message, vision cutscene',
            'on_unequip' => 'unequipped',
            'on_use' => 'used — universal effect, or a world event when items.Data.use_scenario is set',
        ],
        'quest_bots' => [
            'on_recieve_objectives' => 'player accepted the step dialog — camera tour, briefing, spawn helpers (spelling "recieve" is the server key)',
            'on_complete_objectives' => 'objectives handed in — reward cutscene',
            'on_end' => 'quest step finished — travel cutscene, teleport, next quest hook',
        ],
        'dungeons' => ['base steps' => 'the whole dungeon run; on_* keys are not used'],
        'rules' => [
            'Each block is its own run: own steps, triggers, variables, tags, actors and editor_data.groups.',
            'Step ids must be unique across the file; links stay inside the block.',
            'A block runs as universal for quest bots and non-world items, so group_* components affect only that player.',
        ],
        'see' => ['example_13_quest_bot_events.json (3 quest-bot blocks)', 'example_14_item_aether_events.json (5 item blocks)'],
    ];
}

function ai_scenario_guide_patterns(): array
{
    return [
        'linear_intro' => [
            'goal' => 'Set-up then presentation: flags, lives, spawn, restore, teleport; then camera + messages.',
            'recipe' => ['step "initialize" (sequential): group_set_flags, group_set_spawn, group_set_lives, restore_resources, teleport', 'step "briefing" (sequential): follow_camera execution_time 150, message full execution_time 120'],
            'seen_in' => ['items#415', 'items#433', 'dungeons#1'],
        ],
        'cutscene' => [
            'goal' => 'Ordered shots that players cannot interrupt or shoot through.',
            'recipe' => ['sequential step: character_restrictions (movement_disabled true, fire_disabled true) → message (execution_time) → follow_camera A (execution_time) → follow_camera B → actor_action talk/move_to with follow_camera → character_restrictions (all flags false, including fire_disabled false)', 'Apply character_restrictions with fire_disabled true before the first shot and keep it active until the last shot; clear all flags on the end of the cutscene and on every exit branch.'],
            'avoid' => 'Several cameras in an all_of step start at once — only one shot is visible. Never allow weapon shots during a cutscene: movement_disabled alone does not stop firing.',
            'seen_in' => ['example_06_pass_ambush_cutscene.json', 'quest_bots#91', 'quest_bots#286'],
        ],
        'gated_fight' => [
            'goal' => 'Lock the arena, fight, open the way.',
            'recipe' => ['sequential: door_control create (key) → follow_camera on the door → defeat_mobs annihilation → follow_camera → door_control remove (key) with next_step_id'],
            'seen_in' => ['dungeons#1 (every room)', 'dungeons#3', 'dungeons#4'],
        ],
        'waves' => [
            'goal' => 'Escalating waves and a boss.',
            'recipe' => ['one step per wave: message "Wave n/3" → wait 2–3 → defeat_mobs wave kill_target (untagged mobs respawn)', 'boss step: defeat_mobs annihilation with boss:true, then scenario_complete'],
            'dynamic' => 'Or one looping step: set_variable wave add 1, defeat_mobs with count "2 + ${wave} + players", route_variable wave < 5 → same step (example_10).',
            'seen_in' => ['items#415', 'items#433', 'example_10_lighthouse_waves.json'],
        ],
        'boss_phases' => [
            'goal' => 'Boss changes behaviour at health thresholds.',
            'recipe' => ['spawn_mobs tag boss keep=scenario', 'phase step: mob_condition tag boss hp_below_percent 66 (or check "hp(@boss) <= 66" with timeout) → next phase', 'phase 2: mob_control invulnerable true + shootmarkers to break the shield → mob_control invulnerable false', 'trigger BossDeath once goto victory as a safety exit'],
            'seen_in' => ['example_08_boss_prism_titan_phases.json', 'example_12_echo_arena_triggers.json', 'dynamic_boss.json'],
        ],
        'random_branch' => [
            'goal' => 'Different encounter each visit.',
            'recipe' => ['random_variable spell 1..3 → branch_variable route_value 2: less/equal/greater → three steps → all link back to a common step', 'two-way: branch_random chance_percent 30 true/false'],
            'seen_in' => ['example_09_boss_witch_random_spells.json', 'example_11_odd_even_logic.json', 'example_14_item_aether_events.json'],
        ],
        'counter_loop' => [
            'goal' => 'Repeat N times or until a condition.',
            'recipe' => ['set_variable rounds add 1 with route_variable rounds, route_value 3, less_step_id <same step>, equal_step_id <exit>', 'the looping step must take time (objective or wait)'],
            'seen_in' => ['example_08 (overload retry limit)', 'example_10', 'example_11'],
        ],
        'objective_vs_timer' => [
            'goal' => 'Win if done in time, else fail branch.',
            'recipe' => ['any_of step: objective with next_step_id win + wait duration with next_step_id fail', 'or objective with timeout + fail_step_id', 'or step timeout + timeout_step_id'],
            'seen_in' => ['items#437 (alive_players_count ≤ 1 vs wait 200)', 'example_09 (spell_frogs step timeout)'],
        ],
        'choice_menu' => [
            'goal' => 'Player makes a visible choice that routes the run and stores the selected value.',
            'recipe' => ['prefer choice with 2–4 options [{label, variable, value, step_id}]; keep at least one unconditional option and set timeout + fail_step_id for no answer', 'use any_of with separate activate_point/use_chat_code/condition_movement only for a physical or spatial choice, not as a substitute for the chat choice menu'],
            'seen_in' => ['example_16_choice_rank.json', 'example_05_campfire_dispute.json', 'dungeons#4 path_choosing'],
        ],
        'ranked_ending' => [
            'goal' => 'Resolve accumulated performance into a clear ending/rank.',
            'recipe' => ['accumulate score with set_variable or relevant triggers', 'after the score is final, use rank_ending with ascending ranks[{min_score, step_id}] and a default_step_id; inspect result_variable only if later text/logic needs the selected rank'],
            'seen_in' => ['example_16_choice_rank.json', 'items#412 Big Pig'],
        ],
        'objective_control' => [
            'goal' => 'Give players a non-kill objective such as defending, escorting or reaching a boss phase target.',
            'recipe' => ['use world_objective with the documented mode and required position/destination/tag/duration/radius/hp_target fields', 'defend/escort need duration and radius; escort needs destination; defend and boss HP targets need a mob tag; use timeout/fail path when the objective can expire'],
            'seen_in' => ['example_03_bridge_escort.json', 'example_04_signal_tower.json', 'example_07_mercenary_squad.json'],
        ],
        'telegraphed_area_attacks' => [
            'goal' => 'Create readable spatial threats that reward movement and positioning.',
            'recipe' => ['spawn a tagged mob group, then use mob_attack with circle/ring/rectangle/line/cone and a valid anchor', 'set prepare to give players a response window; the danger outline and jittering projectile fill mark the exact hit area and switch to an urgent outline before impact; vary strikes/interval/simultaneous only when the phase requires it'],
            'seen_in' => ['example_17_mob_attack_basics.json', 'example_18_mob_attack_boss_combo.json'],
        ],
        'dodge_phase' => [
            'goal' => 'A boss dodge phase: damage on the mob is disabled and players survive by reading the telegraphed hit area.',
            'recipe' => ['open the phase with mob_control (tag, invulnerable true) — damage on the mob is disabled for the whole dodge phase; keep ordinary mob attacks out with mob_attack freeze:true or mob_control behavior idle', 'run mob_attack with prepare >= 1.5 seconds and finite strikes (usually 1–3), interval >= 0.5 seconds: the danger outline plus jittering projectile fill show where damage will land, the urgent outline marks imminent impact, and players stand outside the shape (or in the safe center of a ring)', 'close the phase on every branch with mob_control (same tag, invulnerable false) before normal damage resumes'],
            'avoid' => 'Leaving the mob invulnerable on a phase exit, stacking untelegraphed mob damage over the marked strike, or freezing player movement (character_restrictions movement_disabled) instead of letting them dodge.',
            'seen_in' => ['example_17_mob_attack_basics.json', 'example_18_mob_attack_boss_combo.json', 'items#412'],
        ],
        'item_fork' => [
            'goal' => 'Branch on owning an item or a quest state.',
            'recipe' => ['dynamic_condition condition_type item_count (or quest_state) check_once:true pass_step_id/fail_step_id'],
            'seen_in' => ['example_13_quest_bot_events.json'],
        ],
        'event_scoring' => [
            'goal' => 'Count kills/damage/loot/deaths and react.',
            'recipe' => ['triggers with do add (value 1 or event_value)', 'check "${kills} >= 10 + 5 * players" with timeout, or a trigger with when + once + goto'],
            'seen_in' => ['example_12_echo_arena_triggers.json', 'example_04_signal_tower.json'],
        ],
        'escort_and_roles' => [
            'goal' => 'NPC companions with roles.',
            'recipe' => ['actor_create behavior follow target group / patrol points loop / idle; fight:true fight_tag wolves power "20 + 5 * players"', 'actor_action move_to wait:false for background walks, wait_move to sync'],
            'seen_in' => ['example_03_bridge_escort.json', 'example_07_mercenary_squad.json'],
        ],
        'camera_tour' => [
            'goal' => 'Show the arena before a fight: a camera track over fixed points, optionally handing off to an actor follow.',
            'recipe' => ['sequential step: character_restrictions (movement+fire disabled) \u2192 camera track keys [{pos,t:0,ease_out},{pos,t:3,ease_in_out},{pos,t:6,ease_in}] \u2192 camera with follow_tag on the speaker \u2192 actor talk', 'end the cutscene with cinematic on:false and all restriction flags false'],
            'seen_in' => ['example_32_court_verdict_cutscene.json', 'example_06_pass_ambush_cutscene.json'],
        ],
        'skippable_cutscene' => [
            'goal' => 'Long opening cutscene players can skip without breaking the flow.',
            'recipe' => ['put consecutive scene steps in a runtime group with cutscene:true; put the shared continuation immediately after the group', 'close cinematic/restrictions in the skip target step as well, so a skip never leaks restrictions'],
            'seen_in' => ['example_32_court_verdict_cutscene.json'],
        ],
        'group_vote' => [
            'goal' => 'Let the whole group decide an outcome, with a fair tie rule.',
            'recipe' => ['choice {mode: vote, tie_break: fail_step, timeout: 15, fail_step_id: tie_step} with 2 options storing the verdict variable', 'give the tie its own ending step that also releases cutscene restrictions'],
            'seen_in' => ['example_32_court_verdict_cutscene.json'],
        ],
        'multi_actor_cast' => [
            'goal' => 'A scene with several named NPCs who are visibly different people with different jobs.',
            'recipe' => ['cast first: one distinct bots_info bot_id per named actor (search the pool or create new bots_info) — never one bot_id for the whole cast', 'give each actor a role: patrol points / follow group / fight_tag helper / stationary speaker', 'stage movement beats: background move_to (wait:false) + wait_move, teleport between beats, look_at reactions', 'distribute talk lines among speakers (actor_action talk with per-line tags; dialog windows per actor) instead of one monologue'],
            'seen_in' => ['example_05_campfire_dispute.json', 'example_06_pass_ambush_cutscene.json', 'example_07_mercenary_squad.json', 'example_15_village_night_watch.json', 'example_38_lantern_relay.json'],
        ],
        'quest_npc_relay' => [
            'goal' => 'A multi-step quest hands off between distinct NPCs at distinct places instead of one standing bot playing every step.',
            'recipe' => ['quest_bots Step 1: giver NPC A (own BotID, verified point A) — DialogData offer, TasksData objective 1', 'Step 2: witness/guide NPC B (different BotID, verified point B) — new dialog lines, a different task verb (inspect, escort, collect, deliver)', 'Step 3: turn-in NPC C (different BotID, verified point C) — reward/handoff dialog; each step carries its own ScenarioData on_* blocks', 'stage ScenarioData actors with movement (move_to/teleport/patrol) and distributed talk instead of rooted idle figures', 'check_points for every distinct PosX/PosY; create missing bots_info/bots_npc in the same batch via ref aliases'],
            'seen_in' => ['example_38_lantern_relay.json', 'example_13_quest_bot_events.json', 'example_26_quest_contract_cutscenes.json'],
        ],
        'world_event_from_item' => [
            'goal' => 'A summon item starts a world event with rewards.',
            'recipe' => ['items.Data.use_scenario {name, world_id, single:false, duration, rewards}', 'items.ScenarioData.on_use.steps: initialize → briefing → waves/boss → scenario_complete successful:true'],
            'seen_in' => ['items#411', 'items#412', 'items#415', 'items#417', 'items#433', 'items#434'],
        ],
    ];
}

/** Mistakes that the JSON validator does not (fully) catch. Keys are stable codes. */
/**
 * Creative design guidance built only from mechanics supported by the live component registry.
 * It separates experience design from JSON/runtime correctness.
 */
function ai_scenario_guide_experience_design(): array
{
    return [
        'principle' => 'Design the player experience first and assemble it from verified runtime mechanics. Variety comes from different player verbs, decisions, pressure patterns and consequences—not from adding more components.',
        'design_brief' => [
            'promise' => 'One sentence describing what the players will experience and why it matters in the game world.',
            'host_and_audience' => 'Resolve the host, scenario mode, solo/group behavior, world and participating players before choosing mechanics.',
            'primary_player_verb' => 'Choose the main action players perform: investigate, travel, escort, protect, capture, solve, choose, collect, survive, fight, dodge, coordinate or rescue.',
            'core_loop' => 'Describe the repeatable or central loop as player action -> feedback/pressure -> changed situation -> next decision or payoff.',
            'signature_moment' => 'Name one memorable mechanic or scene that distinguishes this scenario from the closest examples.',
            'agency_and_consequence' => 'State which decisions are available and what actually changes: route, encounter, ally state, score/rank or ending. Do not promise consequences the host cannot implement.',
            'pacing' => 'Plan the rhythm (quiet/setup, action, reversal, recovery, climax, resolution) only as needed; vary the rhythm rather than forcing every beat into every scenario.',
            'failure_and_recovery' => 'Define timeout, failure, retreat, retry or partial-success behavior where the design needs it.',
        ],
        'archetypes' => [
            'social_investigation' => [
                'experience' => 'Uncover a disagreement, clue, deception or request through characters and dialogue rather than a default combat opener.',
                'components' => ['actor_create', 'actor_action', 'choice', 'check', 'dynamic_condition', 'message'],
                'variation' => 'Use different speakers, evidence, optional questions and a meaningful final decision; actors and dialogue should reveal or change something.',
            ],
            'exploration_and_discovery' => [
                'experience' => 'Move through a place, notice a landmark, find a route or reveal a hidden area.',
                'components' => ['condition_movement', 'actor_action', 'follow_camera', 'message', 'activate_point', 'door_control'],
                'variation' => 'Change the spatial route, clue order, landmark or traversal constraint; verify every point on the correct map.',
            ],
            'logic_and_route_puzzle' => [
                'experience' => 'Interpret clues, activate mechanisms, select a route or satisfy a condition before a gate opens.',
                'components' => ['choice', 'check', 'branch_variable', 'dynamic_condition', 'activate_point', 'shootmarkers', 'door_control'],
                'variation' => 'Let observations or actions determine the solution; use branches that rejoin only when the consequences are genuinely equivalent.',
            ],
            'escort_and_delivery' => [
                'experience' => 'Move a character or cargo through a changing route while players protect, guide or make route decisions.',
                'components' => ['actor_create', 'actor_action', 'world_objective', 'spawn_mobs', 'mob_condition', 'mob_attack'],
                'variation' => 'Vary route pressure, companion role, optional detours or delivery condition. Keep escort movement and combat readable as separate responsibilities.',
            ],
            'defend_and_capture' => [
                'experience' => 'Hold, recover or defend a place while pressure changes over time.',
                'components' => ['world_objective', 'activate_point', 'spawn_mobs', 'mob_control', 'mob_attack', 'check'],
                'variation' => 'Change the protected target, attack direction, control-reset behavior or phase objective rather than merely increasing enemy count.',
            ],
            'precision_and_skill_challenge' => [
                'experience' => 'Use aim, movement, timing, positioning or area awareness to complete a clear task.',
                'components' => ['shootmarkers', 'activate_point', 'condition_movement', 'mob_attack', 'wait', 'choice'],
                'variation' => 'Vary the skill being tested and provide readable preparation/feedback; do not make failure depend on an invisible or unavoidable condition.',
            ],
            'survival_and_resource_pressure' => [
                'experience' => 'Stay alive, manage limited time/lives or protect a group through a pressure window.',
                'components' => ['defeat_mobs', 'dynamic_condition', 'group_set_lives', 'group_set_spawn', 'restore_resources', 'wait', 'check'],
                'variation' => 'Change pressure cadence, safe windows, recovery decisions or survival objective; avoid an endless unchanging wave loop.',
            ],
            'dynamic_encounter' => [
                'experience' => 'Replay an encounter with a controlled variation in enemy behavior, route, hazard or objective.',
                'components' => ['random_variable', 'branch_random', 'branch_variable', 'spawn_mobs', 'mob_control', 'mob_attack', 'world_objective'],
                'variation' => 'Randomize a small number of bounded, legible alternatives. Every branch must be valid, completable and reasonably comparable in difficulty.',
            ],
            'boss_with_counterplay' => [
                'experience' => 'A boss changes its behavior and asks players to respond differently in each phase.',
                'components' => ['spawn_mobs', 'mob_condition', 'mob_control', 'mob_attack', 'world_objective', 'shootmarkers', 'check'],
                'supporting_features' => ['run-level triggers for phase transitions and event-driven state changes'],
                'variation' => 'Give each phase a distinct threat and player answer (dodge, break shield, control space, interrupt or survive). Telegraph attacks with prepare time and make phase exits explicit.',
            ],
            'choice_and_ranked_outcome' => [
                'experience' => 'Players make a tactical/story choice or build a score that changes the ending.',
                'components' => ['choice', 'set_variable', 'rank_ending', 'message', 'actor_action'],
                'supporting_features' => ['run-level triggers for score accumulation and state changes'],
                'variation' => 'Options should be mutually understandable and change route, state, score or ending. Accumulate the score before rank_ending; provide a default/timeout path.',
            ],
            'world_event' => [
                'experience' => 'A summoned or timed group activity with shared objectives and an explicit completion result.',
                'components' => ['group_set_flags', 'group_set_lives', 'group_set_spawn', 'world_objective', 'spawn_mobs', 'mob_attack', 'scenario_complete'],
                'variation' => 'Use the actual item.Data.use_scenario host settings and reward contract; vary the shared objective, encounter rhythm and group coordination.',
            ],
        ],
        'variety_dimensions' => [
            'primary_verb' => 'Do not default to kill unless combat is the requested purpose; choose a different central player action when it fits.',
            'pacing' => 'Rotate between exploration, dialogue, puzzle, timed action, combat, recovery and choice; avoid repeating the same beat order.',
            'agency' => 'Vary solo decision, group decision, route fork, optional objective, score threshold or no-choice linear flow according to the host.',
            'encounter_shape' => 'Use one strong encounter, multiple short encounters, timed defense, escort pressure, spatial hazard, puzzle gate or boss phases as appropriate.',
            'character_roles' => 'Actors may be guides, witnesses, rivals, escorts, guards or combat helpers; do not add decorative actors without a job. Cast a distinct bots_info identity per named NPC (search the live pool or create one) — one bot_id reused everywhere gives every character the same face and name.',
            'staging_and_movement' => 'Who moves, who waits, who arrives: rotate stationary speakers, patrolling guards, following companions and NPCs who walk or teleport between beats. A scene or quest where every NPC stands idle at a single point reads as one person in one place; give speaking/guiding characters a patrol, follow, move_to, teleport or behavior-change beat.',
            'world_use' => 'Use landmarks, doors, routes, points and arena geometry as mechanics, not only as coordinates for spawning enemies.',
            'resolution' => 'Vary clean success, rescue, retreat, partial success or ranked ending where the scenario supports it.',
            'replayability' => 'Use bounded random branches or player-count-aware variation only when it improves replay value and remains fair.',
        ],
        'composition_rules' => [
            'Choose one primary archetype and at most one or two supporting mechanics; do not combine every available archetype.',
            'A small event may be a single distinctive interaction. A long dungeon/event can alternate several beats, but every beat must advance the same promise.',
            'Use an uncommon mechanic because it supports the concept, not to maximize component count or novelty for its own sake.',
            'Before drafting, compare the primary verb, encounter shape and beat order with the closest file and DB examples. Change at least one meaningful dimension when the task allows it; do not disguise a copied flow with renamed IDs or dialogue.',
            'Make every branch matter. If outcomes rejoin immediately with no state, route, score or later consequence difference, prefer one clear path.',
            'For boss phases, change player counterplay, not only mob count, power or message text. Every hazard needs warning, response window and a resolved state.',
            'Scale counts or timing to players only where the mechanic benefits from it; use live formulas and run the balance checks when numeric outcomes change.',
            'Cast before drafting: list each named NPC in the brief with a distinct BotID, a verified place and a job verb per step. Multi-step quests relay between different NPCs at different points (giver → witness/guide → turn-in); one BotID at one coordinate playing every step is acceptable only for an explicitly requested single-step errand.',
            'Stage movement, do not root the cast: actors who speak, guide or escort get a movement/role beat (patrol, follow, move_to, teleport, behavior change) across the run; keep an idle actor only as a deliberate stationary speaker/guard.',
        ],
        'anti_patterns' => [
            'dialogue_then_three_waves_then_boss by default, regardless of the requested theme',
            'choices with different labels but the same downstream result and no tracked state',
            'actors that do not speak, move, guide, escort, fight or otherwise affect the experience',
            'the same bot_id reused for every actor or quest NPC (one skin and name for the whole cast)',
            'a quest chain whose every step is the same NPC standing at the same coordinates (one static bot, no handoff)',
            'idle actors created and then never given a move, talk, dialog or fight beat',
            'random branches that can create a dead end, missing target or materially unfair encounter',
            'boss phases that only repeat the same spawn-and-kill loop with a new message',
            'long cutscenes that freeze players without a clear release on every exit',
            'cutscenes that allow weapon shots because fire_disabled was omitted from character_restrictions',
            'dodge phases that leave the mob invulnerable after the phase or let ordinary mob attacks deal damage outside the telegraphed area',
            'extra components, variables or triggers that do not contribute to player-visible behavior',
        ],
        'reference_method' => [
            'Read patterns and the indexed examples. Select two or three closest examples by mechanic and host, not just by theme.',
            'Read only the closest example files and live DB records; use them to verify exact JSON shape and real behavior, not to copy their full structure.',
            'When examples overlap strongly, choose a different player verb or encounter structure if the requested goal permits it.',
            'Treat DB example summaries as leads only; re-read live records before reuse.',
        ],
        'acceptance' => [
            'The brief names a distinct player experience, primary verb and signature mechanic.',
            'The sequence has clear player feedback, meaningful progression and a deliberate resolution.',
            'The design is not a renamed copy of the closest existing example; selected mechanics fit the theme and host.',
            'All selected mechanics and fields exist in the current component catalogue and host contract.',
            'Every branch has a valid outcome; choices have meaningful consequences; random branches are bounded and fair.',
            'Boss hazards are telegraphed and have counterplay; loops have a timed action and an exit.',
            'Every cutscene keeps weapon fire disabled (character_restrictions fire_disabled true) for its entire duration and clears all restrictions on every exit.',
            'Every dodge phase disables damage on the mob (mob_control invulnerable true), deals player damage only through telegraphed mob_attack areas with a response window, and restores invulnerable false on every exit.',
            'Every named NPC/actor has a distinct bots_info identity unless clones are intended, and multi-step quests vary NPC and place per step (or the single-NPC single-step scope is explicit in the brief).',
            'Actors who speak or guide have a movement/role beat (patrol/follow/move_to/teleport/behavior) or a justified stationary role; no created actor is left completely unused.',
            'The final analyzer reports zero errors; all design_hints/warnings are resolved or explicitly justified with evidence.',
        ],
        'non_goals' => [
            'Do not invent new component types, fields, trigger events, expression functions or runtime behavior.',
            'Do not add complexity merely to appear creative; preserve the intended scope and runtime cost.',
            'Do not promise that analysis alone proves the scenario enjoyable; report what was validated and what remains a design judgment.',
        ],
    ];
}

function ai_scenario_guide_pitfalls(): array
{
    return [
        'parallel_cutscene' => ['problem' => 'Several follow_camera/message lines in an all_of or any_of step run at the same time.', 'fix' => 'completion_logic "sequential" and an execution_time on each shot.'],
        'missing_fail_timeout' => ['problem' => 'An objective with fail_step_id and no timeout never fails; a condition with a fail link and no timeout decides immediately.', 'fix' => 'Give a positive timeout (seconds) when failure should come from time; omit it for an instant decision.'],
        'tagged_wave_kill_target' => ['problem' => 'defeat_mobs wave with a tag: tagged mobs do not respawn, so kill_target above the spawned count never completes.', 'fix' => 'kill_target ≤ total count, or remove the tag (untagged mobs respawn).'],
        'unknown_mob_tag' => ['problem' => 'Тег мобов используется в @tag, hp(@tag), mob_condition/mob_control/mob_attack или фильтре триггера, но в этом же запуске нет spawn_mobs/defeat_mobs с этим тегом (теги актёров не считаются).', 'fix' => 'Создайте группу через spawn_mobs/defeat_mobs с тем же тегом в этом же блоке запуска.'],
        'actor_tag_in_formula' => ['problem' => '@tag never counts actors.', 'fix' => 'Use mob tags in formulas; track actors with variables.'],
        'unknown_actor_tag' => ['problem' => 'An actor action, target or speaker names a tag that no actor_create in the same run creates; the action is skipped.', 'fix' => 'actor_create with that tag in the same block (every on_* block is its own run).'],
        'cross_block_link' => ['problem' => 'A link or trigger goto points to a step of another on_* block.', 'fix' => 'Each block is a separate run — duplicate the step or restructure.'],
        'instant_loop' => ['problem' => 'A loop through steps that take no time spins every tick.', 'fix' => 'Put a wait, objective or execution_time into the loop and give it an exit.'],
        'route_after_action' => ['problem' => 'Routing on an ordinary component compares after it ran (set_variable add 1 then compare).', 'fix' => 'Use branch_variable to decide on entry.'],
        'item_condition_check_once' => ['problem' => 'item_condition has no check_once.', 'fix' => 'For an immediate "has item?" fork use dynamic_condition item_count with check_once.'],
        'ticks_vs_seconds' => ['problem' => 'execution_time/delay are ticks, wait/timeout are seconds.', 'fix' => '50 ticks = 1 second: a 3-second title is execution_time 150.'],
        'camera_zero' => ['problem' => 'follow_camera with execution_time 0 (or an old component-level "delay", which components do not read) does not lock the camera.', 'fix' => 'Give execution_time > 0 (ticks).'],
        'variable_shadows_builtin' => ['problem' => 'In texts ${name} prints a variable first and falls back to a formula, so a variable called players/alive/max_level hides the built-in value.', 'fix' => 'Never name variables like built-ins.'],
        'frozen_players' => ['problem' => 'Character restrictions without a later release.', 'fix' => 'Clear the character restrictions (including fire_disabled: false) at the end of the cutscene and on every exit branch.'],
        'cutscene_weapon_fire' => ['problem' => 'Players can shoot from every weapon during a cutscene when only movement_disabled is set.', 'fix' => 'Weapon fire must be disabled explicitly for the whole cutscene: start every cutscene with character_restrictions (movement_disabled true, fire_disabled true), keep it active through all shots, and clear all flags including fire_disabled: false at the end and on every exit branch.'],
        'dodge_phase_invulnerable_stuck' => ['problem' => 'A dodge phase sets mob_control invulnerable true but never clears it (or an exit skips the release), so the boss can no longer be damaged.', 'fix' => 'Put mob_control invulnerable false for the same tag at the end of the dodge phase and on every exit branch.'],
        'shield_in_spawn_step' => ['problem' => 'Щит или поведение в шаге спавна через mob_control могут примениться раньше, чем персонаж моба появится (spawn_mobs асинхронный).', 'fix' => 'Используйте spawn_mobs.on_spawn ({invulnerable, behavior}) или дождитесь появления группы через mob_condition {spawned: true} перед mob_control.'],
        'pin_conflict' => ['problem' => 'Две и более mob_attack с одинаковым тегом в одном шаге. Сервер (S2) ведёт счётчик пинов (PinMob/UnpinMob), поэтому это допустимо (предупреждение, не ошибка).', 'fix' => 'Проверьте, что рисунок телеграмм читается; при необходимости разнесите атаки по отдельным шагам.'],
        'dodge_phase_untelegraphed_damage' => ['problem' => 'Players cannot tell where a dodge-phase attack lands, or ordinary mob hits stack with the telegraphed strike.', 'fix' => 'Use mob_attack with prepare >= 1.5 seconds and finite strikes: its danger outline plus jittering projectile fill mark the exact damage area and switch to an urgent outline before impact; pin or idle the attackers during the phase.'],
        'base_steps_on_items' => ['problem' => 'Items and quest bots ignore base "steps".', 'fix' => 'Put the steps into on_use/on_got/... or on_recieve_objectives/on_end.'],
        'no_completion' => ['problem' => 'A world or dungeon run without scenario_complete/dungeon_complete grants no rewards / does not finish the dungeon.', 'fix' => 'End the success branch with scenario_complete {successful:true} (world) or dungeon_complete (dungeon).'],
        'teleport_other_world' => ['problem' => 'teleport moves only within the current world.', 'fix' => 'Pick coordinates on the scenario world (analyze_map).'],
        'event_groups' => ['problem' => 'Editor groups of event steps placed in the base editor_data.', 'fix' => 'editor_data.groups of a block live inside that block; generate steps in group order (the editor re-sorts steps by groups and order is the default transition).'],
        'unknown_ids' => ['problem' => 'bot_id/item_id/quest_id that do not exist in the DB.', 'fix' => 'analyze_scenario resolves references; use find_similar/get_record or "$alias" for new records.'],
        'camera_keys_order' => ['problem' => 'Camera track keys must have strictly increasing t (seconds from the component start), 1..128 keys.', 'fix' => 'Sort keys by t ascending; equal or decreasing times are rejected by the validator.'],
        'cinematic_unbalanced' => ['problem' => 'cinematic on:true levels without a matching on:false on some exit keep the restriction active for the rest of the run.', 'fix' => 'Close every opened level on the normal end and on every failure/tie exit.'],
        'cutscene_group_order' => ['problem' => 'Mixed or non-consecutive steps make the cutscene exit ambiguous.', 'fix' => 'Keep the cinematic steps consecutive in one run and put the shared continuation immediately after the group.'],
        'sound_unknown_id' => ['problem' => 'sound.id that is not in the server sound.manifest is rejected.', 'fix' => 'Use an existing SOUND_... manifest name; check analyze/validation output for sound_manifest errors.'],
        'same_bot_for_all_actors' => ['problem' => 'Every actor_create in a run uses the same bot_id: different named characters share one face, name and equipment.', 'fix' => 'Cast a distinct bots_info identity per named actor — pick from the live pool or create new bots_info records in the same batch; reuse one bot_id only for intended clones/twins.'],
        'actor_never_acts' => ['problem' => 'An idle actor is created but never used in this run: no actor_action, talk line, dialog or fight role involves it, so it only stands there.', 'fix' => 'Give the actor a job (move, talk, dialog, fight, behavior change) or remove the actor_create.'],
        'static_actor' => ['problem' => 'An actor never moves in this run (idle role, no patrol/follow, no move_to/teleport/behavior action): rooted at its spawn point for the whole scene.', 'fix' => 'Add a movement beat — patrol points, follow, background move_to + wait_move, teleport between beats or a mid-scene behavior change — or keep the rooted staging only when a stationary speaker/guard is intended and say so.'],
    ];
}

/** Hand-written topics for the files; the live part (mode, steps, components) is read from disk. */
function ai_scenario_guide_example_topics(): array
{
    return [
        'example_01_waystation.json' => ['level' => 'easy', 'topic' => 'Branching NPC introduction: choose a clue or direct password attempt, then use a bounded retry loop and alternate completion path.'],
        'example_02_two_routes.json' => ['level' => 'easy', 'topic' => 'any_of races a pressure plate against a chat code; a stored alarm state changes the route, target challenge, and ending.'],
        'example_03_bridge_escort.json' => ['level' => 'medium', 'topic' => 'Staged actor scene with background movement, patrol/follow roles, camera-led dialogue, group escort, ambush pressure, and a retreat outcome.'],
        'example_04_signal_tower.json' => ['level' => 'medium', 'topic' => 'Dungeon objective chain: item recovery, group capture, respawn rules, tagged combat phases, event-driven loss counter, and trigger-based retreat.'],
        'example_05_campfire_dispute.json' => ['level' => 'medium', 'topic' => 'Social choice graph: multi-actor dialogue and emotes, three chat responses, four variable-driven outcomes, distinct rewards, and background actor movement.'],
        'example_06_pass_ambush_cutscene.json' => ['level' => 'medium', 'topic' => 'World cutscene with restrictions and camera choreography, companion roles, tagged combat, boss-health reinforcement, participant-loss trigger, and retreat.'],
        'example_07_mercenary_squad.json' => ['level' => 'hard', 'topic' => 'Companion squad state machine: four actor roles, shared lives and checkpoint, wave/capture/survival objectives, timed regrouping, boss behavior changes, and wipe trigger.'],
        'example_08_boss_prism_titan_phases.json' => ['level' => 'hard', 'topic' => 'Multi-phase boss with crystal counter-objective, overload retry loop, HP expressions, shield control, add waves, damage telemetry, and failure thresholds.'],
        'example_09_boss_witch_random_spells.json' => ['level' => 'hard', 'topic' => 'Random spell selection and loops, variable-capped fury, formula-scaled hazards, timed recovery, reflection phase, and BossDeath trigger from any cycle state.'],
        'example_10_lighthouse_waves.json' => ['level' => 'hard', 'topic' => 'Wave director alternates elimination and survival by modulo, scales mobs with expressions, offers early start, manages shared lives, and introduces a final boss.'],
        'example_11_odd_even_logic.json' => ['level' => 'easy', 'topic' => 'Reusable logic mini-game: random values, chat choice, modulo checks, score/streak/best record, bounded retries, and probabilistic bonus.'],
        'example_12_echo_arena_triggers.json' => ['level' => 'hard', 'topic' => 'Trigger reference: combat, death, spawn, loot, and boss events with tag/ID/participant filters; event_value counters and trigger-driven enrage/victory.'],
        'example_13_quest_bot_events.json' => ['level' => 'medium', 'topic' => 'Three isolated quest-bot event runs with a hint/retry loop, item check, quest-state branch, next-quest grant, actor camera, and graceful refusal.'],
        'example_14_item_aether_events.json' => ['level' => 'medium', 'topic' => 'Independent item lifecycle blocks plus a random-use decision tree, resource outcomes, a camera/restriction sequence, and a hidden riddle.'],
        'example_15_village_night_watch.json' => ['level' => 'medium', 'topic' => 'Parallel pickup objectives and lantern skill challenge alter the night state; peaceful mobs, sleep control, difficulty formulas, and a timed barn defense create alternate pressure.'],
        'example_16_choice_rank.json' => ['level' => 'easy', 'topic' => 'A consequential 2–4 option choice writes a score; rank_ending maps the settled score to different outcomes with a timeout fallback.'],
        'example_17_mob_attack_basics.json' => ['level' => 'medium', 'topic' => 'Interactive attack-pattern lab: select circle, cone, rectangle, or randomized zones; test three patterns and loop back to the menu. Demonstrates mob/position/random anchors and warnings.'],
        'example_18_mob_attack_boss_combo.json' => ['level' => 'hard', 'topic' => 'Adaptive boss state machine: random attacks loop across shapes, an HP trigger starts an invulnerable add phase, enrage uses faster patterns, and death/knockout triggers can interrupt any loop.'],
        'example_19_temple_switchboard.json' => ['level' => 'medium', 'topic' => 'Three-way temple decision: archive puzzle or keeper interaction can open the same vault by different mechanics; route variable preserves the consequence and timeout/leave has its own ending.'],
        'example_20_reactor_defense.json' => ['level' => 'hard', 'topic' => 'World defense objective with tagged raiders, participant-death and damage triggers, group combat rules, live telemetry, and stable/breach outcomes.'],
        'example_21_convoy_escort.json' => ['level' => 'medium', 'topic' => 'Choose an exposed bridge or forest switchback; each route has a different mob attack and escort geometry, then both converge on delivery or cargo-loss outcomes.'],
        'example_22_shadow_infiltration.json' => ['level' => 'hard', 'topic' => 'Stealth cutscene with camera and character restrictions; a player choice leads to silent infiltration, loud combat, or a detection failure with alarm state.'],
        'example_23_endless_training_arena.json' => ['level' => 'hard', 'topic' => 'Bounded wave loop with expression-scaled mob count/power and attacks, a counter-based exit, cleanup, and a distinct final boss encounter.'],
        'example_24_last_stand_checkpoint.json' => ['level' => 'medium', 'topic' => 'Co-op checkpoint with shared lives/spawn, death and respawn telemetry, immediate breach trigger, and clean-victory versus costly-victory branches.'],
        'example_25_relic_item_event_blocks.json' => ['level' => 'medium', 'topic' => 'Five independent item lifecycle events; use runs a random charge roll into three different resource outcomes.'],
        'example_26_quest_contract_cutscenes.json' => ['level' => 'medium', 'topic' => 'Separate receive/complete/end quest-bot runs demonstrate camera staging, actor dialog, turn-in feedback, resource restoration, and event-scope isolation.'],
        'example_27_colossus_counterplay.json' => ['level' => 'hard', 'topic' => 'Boss counterplay phases combine damage/death triggers, shield control, add waves, circle/line/cone attacks, HP gates, and a trigger-driven victory route.'],
        'example_28_expedition_ranked_choice.json' => ['level' => 'medium', 'topic' => 'Story choice changes renown and branch dialogue; rank_ending evaluates the final score and selects one of three distinct endings.'],
        'example_29_relic_recovery.json' => ['level' => 'medium', 'topic' => 'Item pickup trigger maintains a collection counter; an inventory objective consumes fragments, an expression verifies progress, and a gate has success/failure exits.'],
        'example_30_beacon_relay_raid.json' => ['level' => 'hard', 'topic' => 'Non-linear dungeon relay raid: choose which beacon to secure first, face route-specific sentinels, unlock the boss gate after both relays, and track the chosen order.'],
        'example_31_mob_distance_adaptive_boss.json' => ['level' => 'hard', 'topic' => 'Adaptive boss combat using live Mob Distance routing: close, medium and long-range patterns, separate no-target/out-of-range recovery, expression-driven target acquisition and dynamic re-evaluation after every attack.'],
        'example_32_court_verdict_cutscene.json' => ['level' => 'medium', 'topic' => 'Modern cutscene toolkit: cinematic levels with fire disabled, camera tracks over points and following an actor, a manifest sound, a skippable editor group, and a group-vote choice with a tie ending.'],
        'example_33_dispatch_rehearsal.json' => ['level' => 'medium', 'topic' => 'Two routes call one shared phase; the phase falls through to each caller’s own continuation, with a choice timeout exit.'],
        'example_34_signal_quorum.json' => ['level' => 'medium', 'topic' => 'A dungeon beacon begins with a unanimous objective and switches to living-roster quorum after fifteen seconds.'],
        'example_35_archive_projection.json' => ['level' => 'easy', 'topic' => 'An F3-skippable scene demonstrates ordered shots, a shared cleanup and state changes that always run.'],
        'example_36_repair_voucher_events.json' => ['level' => 'medium', 'topic' => 'Independent acquisition, use and loss events with a material exchange, timed failure and health restoration.'],
        'example_37_forge_pressure_trial.json' => ['level' => 'hard', 'topic' => 'A telegraphed player-anchored strike with HP-scaled damage and trigger-based scoring for clean dodges.'],
        'example_38_lantern_relay.json' => ['level' => 'medium', 'topic' => 'Multi-NPC relay cast: three distinct bots (patrolling keeper, following scout, herald who walks/teleports between beats) hand off a lantern token variable, talk lines are distributed among speakers, and a route choice feeds rank_ending — the anti-pattern opposite of one idle bot on one point.'],
        'dynamic_boss.json' => ['level' => 'medium', 'topic' => 'Two-phase boss: shield, reinforcements, three paths to victory (fixture of the editor tests — do not edit).'],
        'tutorial_data.json' => ['level' => 'reference', 'topic' => 'The live tutorial (server_data/tutorial_data.json on the server).'],
    ];
}

/**
 * Example index: topic + live mode, step count, component list and triggers of each file.
 *
 * @return array<string, array<string, mixed>>
 */
function ai_scenario_guide_examples(?string $scenariosDir = null): array
{
    $out = [];
    foreach (ai_scenario_guide_example_topics() as $file => $meta) {
        $entry = $meta;
        $read = scenario_read_file($file, $scenariosDir);
        if (($read['ok'] ?? false) && is_array($read['content'] ?? null)) {
            $content = $read['content'];
            $types = [];
            $steps = 0;
            $triggers = 0;
            $blocks = [];
            foreach (ai_scenario_runs($content) as $scope => $run) {
                $blocks[] = $scope;
                $triggers += is_array($run['triggers'] ?? null) ? count($run['triggers']) : 0;
                foreach ($run['steps'] as $step) {
                    $steps++;
                    foreach ((array)($step['components'] ?? []) as $c) {
                        if (is_array($c) && is_string($c['type'] ?? null)) {
                            $types[$c['type']] = true;
                        }
                    }
                }
            }
            ksort($types);
            $example = is_array($content['example'] ?? null) ? $content['example'] : [];
            $entry += [
                'title' => $example['title'] ?? null,
                'try' => $example['try'] ?? null,
                'mode' => (string)($content['scenario_mode'] ?? 'universal'),
                'runs' => $blocks,
                'steps' => $steps,
                'triggers' => $triggers,
                'components' => array_keys($types),
                'read' => "get_record(resource='scenarios', id='{$file}')",
            ];
        } else {
            $entry['available'] = false;
        }
        $out[$file] = $entry;
    }
    return $out;
}

/** Annotated scenarios that are live in the game DB (snapshot of the shared dump, December 2026). */
function ai_scenario_guide_db_examples(): array
{
    return [
        'how_to_read' => [
            'dungeons' => "get_record(resource='dungeons', id=N, fields=['Scenario','WorldID','TimeLimit'])",
            'items' => "get_record(resource='items', id=N, fields=['Name','ScenarioData','ScenarioMode','Data'])  — Data.use_scenario makes on_use a world event",
            'quest_bots' => "list_records(resource='quest_bots', filter={'QuestID': Q}, fields=['ID','Step','ScenarioData'])",
            'note' => 'JSON columns come back as strings; decode them. Always re-read live data: the annotations below describe the December 2026 dump.',
        ],
        'scenarios' => [
            ['source' => 'dungeons#1', 'world' => 2, 'mode' => 'dungeon', 'size' => '7 steps',
                'what' => 'Room-by-room dungeon: each step closes the room doors, shows them with the camera, clears the mobs, opens the doors and links to the next room; two boss rooms; ends with dungeon_complete.',
                'techniques' => ['gated_fight per step (sequential)', 'door keys reused per room', 'follow_camera execution_time 50 to show a door', 'defeat_mobs wave kill_target 50 with untagged respawning mobs', 'boss:true with high power'],
                'learn' => 'The cleanest template for linear dungeons.'],
            ['source' => 'dungeons#2', 'world' => 11, 'mode' => 'dungeon', 'size' => '3 steps',
                'what' => 'Three commanders at once: lives 3, title, wait 3 s, one annihilation step with three boss mobs and a huge activeradius, then dungeon_complete.',
                'techniques' => ['group_set_lives', 'message full + wait', 'several boss entries in one defeat_mobs'],
                'learn' => 'Minimal boss-rush dungeon.'],
            ['source' => 'dungeons#3', 'world' => 15, 'mode' => 'dungeon', 'size' => '31 steps',
                'what' => 'Abyssal dungeon with two key-and-door puzzles, many boss encounters (Drowned Sailor, Deep Sea Angler, Abyssal Crab waves, Tide Crusher, Sea Witch, Drowned Warden, Knights, Neptune) and story lines between rooms.',
                'techniques' => ['activate_point as "use the key" interaction', 'initialize_* / *_logic step pairs (prepare room → fight)', 'teleport + camera into each arena', 'messages as party banter', 'multi-wave fight inside one sequential step'],
                'learn' => 'How to pace a long dungeon: alternate story, puzzle and fight steps.'],
            ['source' => 'dungeons#4', 'world' => 18, 'mode' => 'dungeon', 'size' => '31 steps',
                'what' => 'Cave dungeon with a trap, "reach the area" goals, a left/right path choice by two activate_point in an any_of step, both paths rejoining Main, and a frozen-camera boss intro.',
                'techniques' => ['any_of choice with activate_point (path_choosing → Left/Right)', 'condition_movement as "go there" objective', 'character_restrictions for the boss intro', 'emote on fights', 'branches that rejoin a common step'],
                'learn' => 'Branching dungeon layout; the only DB scenario with a player choice.'],
            ['source' => 'items#415 (Sweet mint)', 'world' => 1, 'mode' => 'world (use_scenario, duration 600)', 'size' => '8 steps',
                'what' => 'Farm defence: initialize (flags, spawn, lives 3, restore, teleport) → story → three escalating waves (30/50/120 kills) → glowing-bear boss → thanks + emote → world_complete.',
                'techniques' => ['linear_intro', 'waves with untagged respawning mobs', 'message "Wave n / 3" + wait before each wave', 'wanderradius on the boss', 'rewards via use_scenario + world_complete successful'],
                'learn' => 'Reference world event from a summon item.'],
            ['source' => 'items#411/412/417/433/434', 'world' => 1, 'mode' => 'world (use_scenario)', 'size' => '4–7 steps',
                'what' => 'Summon events (Voodoo, Pig herder, Pirate King, Astral rift, Queen Bee): set-up, title + camera, one boss or two waves, finish message, world_complete.',
                'techniques' => ['all_of step with message + camera', 'restore before each wave', 'boss annihilation with long duration'],
                'learn' => 'Short variants of the same template.'],
            ['source' => 'items#437 (TEST PVP)', 'world' => 1, 'mode' => 'world (use_scenario)', 'size' => '5 steps',
                'what' => 'PvP last-man-standing: 10 s preparation with PvP off, then PvP on and an any_of race between dynamic_condition alive_players_count <= 1 (win) and wait 200 (fail).',
                'techniques' => ['objective_vs_timer', 'group_set_flags toggled between steps', 'two completion branches (successful true/false)', 'step order differs from flow (reset_flag listed last, reached by next_step_id)'],
                'learn' => 'Win/lose branches with explicit links.'],
            ['source' => 'items#330 on_got, items#480 on_equip', 'mode' => 'universal', 'size' => '1 step',
                'what' => 'One message when the item is received / equipped.',
                'techniques' => ['event block without base steps'],
                'learn' => 'Smallest item scenario.'],
            ['source' => 'quest_bots 86–93 (quest 1 "Meeting")', 'mode' => 'universal', 'size' => '1–2 steps',
                'what' => 'Tutorial quest chain: on_recieve_objectives shows the place of the next task — messages and camera tours (qb#91 shows the first house with four camera points).',
                'techniques' => ['sequential camera tour', 'chat message + camera'],
                'learn' => 'Guide the player after accepting a step.'],
            ['source' => 'quest_bots 1, 10, 22, 24, 111, 281', 'mode' => 'universal', 'size' => '1–2 steps',
                'what' => 'Briefings on accept / end of quest steps (help quest, Close to Home, Bannock, Passing Muster, Jail, Headcheese).',
                'techniques' => ['on_recieve_objectives / on_end camera + message'],
                'learn' => 'Short quest flavour.'],
            ['source' => 'quest_bots 286/289/292 (quest 24 "The Gridanian Envoy")', 'mode' => 'universal', 'size' => '2–3 steps',
                'what' => 'Story cutscenes on on_end: airship departure, a cut to an imperial castrum, arrival in Limsa Lominsa with teleport.',
                'techniques' => ['multi-step cutscene (sequential steps)', 'scene cut via a new step', 'teleport at the start of the arrival step', 'full-screen location titles'],
                'learn' => 'Story-driven quest transitions.'],
        ],
        'gaps' => 'Examples 03–15 cover triggers, variables, expression fields, mob tags and actors. Use the live library to find current DB scenarios using these techniques.',
    ];
}

function ai_scenario_guide_workflow(): array
{
    return [
        'Use the playbook for creation, revision, map placement, balancing and verification.',
        'Read the live scenario library and inspect matching examples and the target record when revising.',
        'Plan story and control flow, place the encounter on the map, and prepare required dependencies.',
        'Analyze the scenario draft, validate the full batch, preview the diff, and submit when requested and permitted.',
    ];
}

function ai_scenario_guide_checklist(): array
{
    return [
        'scenario_mode matches the host; item/quest scenarios use on_* blocks only.',
        'Every link target exists in the same run or is "::end"; no orphan steps.',
        'Cutscenes are sequential with execution_time; character_restrictions with movement_disabled true and fire_disabled true stay active for the entire cutscene and all flags are cleared at the end of the cutscene and on every exit.',
        'Every wait has an exit; every loop takes time; fail paths have timeouts.',
        'defeat_mobs.kill_target and survival duration accept expressions evaluated once on objective start. Tagged wave mobs do not respawn, so their evaluated kill_target must fit the initial tagged spawn count.',
        'Variables are initialised (set) before use and shown with ${var} where helpful.',
        'Success ends with scenario_complete (world rewards) or dungeon_complete; failure ends with scenario_complete successful:false or "::end".',
        'Positions verified on the right world; ids exist (analyze_scenario has no missing references).',
        'Use expressions in documented fields only. defeat_mobs.kill_target and survival duration support expressions and are evaluated once on objective start; mobs[].count/level/power also support expressions.',
        'The primary player verb and signature mechanic are explicit; the scenario does not simply reproduce the closest example.',
        'At least one meaningful gameplay beat changes the situation, player choice or objective; no component exists only to inflate complexity.',
    ];
}

/**
 * Runs of a scenario: '' => base, 'on_x' => block. Each has a list of steps and its triggers.
 *
 * @return array<string, array{steps: array<int, array<string, mixed>>, triggers: array<int, mixed>}>
 */
function ai_scenario_runs(array $content): array
{
    $runs = [];
    $add = static function (string $scope, mixed $run) use (&$runs): void {
        if (!is_array($run) || !is_array($run['steps'] ?? null) || $run['steps'] === []) {
            return;
        }
        $steps = array_values(array_filter($run['steps'], 'is_array'));
        $runs[$scope] = ['steps' => $steps, 'triggers' => is_array($run['triggers'] ?? null) ? array_values($run['triggers']) : []];
    };
    $add('', $content);
    foreach ($content as $key => $value) {
        if (is_string($key) && str_starts_with($key, 'on_')) {
            $add($key, $value);
        }
    }
    return $runs;
}

/**
 * Design hints for one scenario: mistakes that pass the JSON validator but play badly.
 * Each hint: code (pitfall key), severity (warning|hint), path, message.
 *
 * @return array<int, array{code:string, severity:string, path:string, message:string}>
 */
function ai_scenario_design_hints(array $content, int $limit = 60): array
{
    $hints = [];
    $push = static function (string $code, string $severity, string $path, string $message) use (&$hints, $limit): void {
        if (count($hints) < $limit) {
            $hints[] = ['code' => $code, 'severity' => $severity, 'path' => $path, 'message' => $message];
        }
    };
    $aliases = scenario_component_aliases();
    $mode = (string)($content['scenario_mode'] ?? 'universal');
    $linkFields = ['next_step_id', 'true_step_id', 'false_step_id', 'pass_step_id', 'fail_step_id', 'less_step_id', 'equal_step_id', 'greater_step_id'];
    $instantTypes = array_flip([
        'set_variable', 'random_variable', 'branch_variable', 'branch_random', 'check', 'message', 'emote',
        'group_set_flags', 'group_set_lives', 'group_set_spawn', 'restore_resources', 'door_control',
        'quest_action', 'mob_control', 'mob_attack', 'spawn_mobs', 'character_restrictions', 'teleport', 'actor_create', 'actor_remove',
    ]);
    // actor_action finishes at once unless it walks (and waits), talks or waits for readers
    $instantActorActions = ['teleport', 'look_at', 'say', 'emote', 'emoticon', 'hammer_dialog', 'behavior'];
    $builtins = ['players', 'alive', 'avg_level', 'max_level', 'step_time'];
    $varNamePattern = '/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/';
    $tagPattern = '/@([A-Za-z0-9_]+)/';

    $runs = ai_scenario_runs($content);

    foreach ($runs as $scope => $run) {
        $prefix = $scope === '' ? 'content' : "content.{$scope}";
        $steps = $run['steps'];
        $spawned = [];
        $written = [];
        $read = [];      // var => first path
        $tagReads = [];  // tag => first path
        $actors = [];    // actor tags created in this run
        $actorReads = []; // actor tag => first path
        $actorCreates = []; // list of ['tag','bot','behavior','fight','points','dialog','path'] per actor_create
        $actorUsed = [];  // actor tag => true (directed actor_action or a spoken talk/dialog line)
        $actorMoved = []; // actor tag => true (move_to/teleport/wait_move/behavior action)
        $hasCompletion = false;
        $cinematicBalance = 0;
        $ids = [];
        foreach ($steps as $i => $step) {
            $ids[(string)($step['id'] ?? '')] = $i;
        }

        $collectText = static function (mixed $text, string $path) use (&$read, $varNamePattern): void {
            if (!is_string($text) || $text === '') {
                return;
            }
            if (preg_match_all($varNamePattern, $text, $m)) {
                foreach ($m[1] as $v) {
                    $read[$v] ??= $path;
                }
            }
        };
        $collectExpr = static function (mixed $expr, string $path) use (&$read, &$tagReads, $varNamePattern, $tagPattern): void {
            if (!is_string($expr) || $expr === '') {
                return;
            }
            if (preg_match_all($varNamePattern, $expr, $m)) {
                foreach ($m[1] as $v) {
                    $read[$v] ??= $path;
                }
            }
            if (preg_match_all($tagPattern, $expr, $m)) {
                foreach ($m[1] as $t) {
                    $tagReads[$t] ??= $path;
                }
            }
        };
        $walkExprs = static function (mixed $value, string $path) use (&$walkExprs, $collectExpr): void {
            if (is_string($value)) {
                $collectExpr($value, $path);
            } elseif (is_array($value)) {
                foreach ($value as $k => $v) {
                    $walkExprs($v, "{$path}.{$k}");
                }
            }
        };

        $stepInstant = [];
        $edges = [];
        foreach ($steps as $i => $step) {
            $sPath = "{$prefix}.steps[{$i}]";
            $sid = (string)($step['id'] ?? '');
            $logic = (string)($step['completion_logic'] ?? 'all_of');
            $collectText($step['msg_info'] ?? null, "{$sPath}.msg_info");
            $collectExpr($step['timeout'] ?? null, "{$sPath}.timeout");
            $components = array_values(array_filter((array)($step['components'] ?? []), 'is_array'));
            $cameras = 0;
            $instant = !(is_int($step['delay'] ?? null) && $step['delay'] > 0) && !isset($step['timeout_step_id']);
            $hasOrdinaryLink = false;
            $edges[$sid] = [];
            if (is_string($step['timeout_step_id'] ?? null)) {
                $edges[$sid][] = $step['timeout_step_id'];
            }
            foreach ($components as $j => $c) {
                $cPath = "{$sPath}.components[{$j}]";
                $type = (string)($c['type'] ?? '');
                $type = $aliases[$type] ?? $type;
                foreach ($linkFields as $lf) {
                    if (is_string($c[$lf] ?? null) && $c[$lf] !== '') {
                        $edges[$sid][] = $c[$lf];
                        if ($lf === 'next_step_id') {
                            $hasOrdinaryLink = true;
                        }
                    }
                }
                foreach (['route_variable', 'route_source', 'source_variable', 'execution_time_variable'] as $vf) {
                    if (is_string($c[$vf] ?? null) && $c[$vf] !== '') {
                        $read[$c[$vf]] ??= "{$cPath}.{$vf}";
                    }
                }
                foreach (['text', 'chat', 'broadcast', 'action_text'] as $tf) {
                    $collectText($c[$tf] ?? null, "{$cPath}.{$tf}");
                }
                foreach (['lines', 'dialog'] as $lf2) {
                    foreach ((array)($c[$lf2] ?? []) as $k => $line) {
                        $collectText(is_array($line) ? ($line['text'] ?? null) : $line, "{$cPath}.{$lf2}[{$k}]");
                    }
                }
                foreach (['expr', 'value', 'duration', 'timeout', 'kill_target', 'power', 'minimum', 'maximum', 'chance_percent'] as $ef) {
                    $collectExpr($c[$ef] ?? null, "{$cPath}.{$ef}");
                }

                if (is_array($c['mobs'] ?? null)) {
                    $walkExprs($c['mobs'], "{$cPath}.mobs");
                    if (in_array($type, ['spawn_mobs', 'defeat_mobs'], true)) {
                        foreach ($c['mobs'] as $m => $mob) {
                            $power = is_array($mob) ? ($mob['power'] ?? null) : null;
                            if (is_string($power) && preg_match('/(?<![\w{])players\b/', $power)) {
                                $push('mob_power_party_stacking', 'warning', "{$cPath}.mobs[{$m}].power",
                                    'Group stats already scale the encounter. Keep Mob Power as a difficulty adjustment and use count if group size should change the number of enemies.');
                            }
                        }
                    }
                }
                if (in_array($type, ['set_variable', 'random_variable'], true) && is_string($c['variable'] ?? null)) {
                    $written[$c['variable']] = true;
                }
                // rank_ending samples the score variable once; choice stores the picked
                // option's value into the option's variable.
                if ($type === 'rank_ending') {
                    if (is_string($c['score_variable'] ?? null) && $c['score_variable'] !== '') {
                        $read[$c['score_variable']] ??= "{$cPath}.score_variable";
                    }
                    if (is_string($c['result_variable'] ?? null) && $c['result_variable'] !== '') {
                        $written[$c['result_variable']] = true;
                    }
                }
                if ($type === 'choice' && is_array($c['options'] ?? null)) {
                    foreach ($c['options'] as $index => $opt) {
                        $collectExpr($opt['when'] ?? null, "{$cPath}.options[{$index}].when");
                        if (is_array($opt) && is_string($opt['variable'] ?? null) && $opt['variable'] !== '') {
                            $written[$opt['variable']] = true;
                        }
                    }
                }
                if (in_array($type, ['spawn_mobs', 'defeat_mobs'], true) && is_string($c['tag'] ?? null) && $c['tag'] !== '') {
                    $spawned[$c['tag']] = true;
                }
                if ((in_array($type, ['mob_condition', 'mob_control', 'mob_attack'], true) || ($type === 'world_objective' && ($c['mode'] ?? '') !== 'escort')) && is_string($c['tag'] ?? null) && $c['tag'] !== '') {
                    $tagReads[$c['tag']] ??= "{$cPath}.tag";
                }
                $action = $type === 'actor_action' ? ($c['action'] ?? 'move_to') : null;
                if (in_array($type, ['actor_create', 'actor_action', 'actor_remove'], true)) {
                    $refs = [];
                    if ($type !== 'actor_create') {
                        $refs['tag'] = $c['tag'] ?? null;
                    } elseif (is_string($c['tag'] ?? null) && $c['tag'] !== '') {
                        $actors[$c['tag']] = true;
                        $actorCreates[] = [
                            'tag' => $c['tag'],
                            'bot' => $c['bot_id'] ?? null,
                            'behavior' => is_string($c['behavior'] ?? null) ? $c['behavior'] : null,
                            'fight' => ($c['fight'] ?? false) === true,
                            'points' => is_array($c['points'] ?? null) && count($c['points']) > 0,
                            'dialog' => is_array($c['dialog'] ?? null) && count($c['dialog']) > 0,
                            'path' => "{$cPath}.tag",
                            'bot_path' => "{$cPath}.bot_id",
                        ];
                    }
                    // the role (target of a follower, mobs a fighter attacks) is read by create and "behavior"
                    $role = $type === 'actor_create' || $action === 'behavior';
                    if (($c['target'] ?? null) === 'actor' && (in_array($action, ['move_to', 'teleport', 'look_at'], true) ||
                        ($role && ($c['behavior'] ?? null) === 'follow'))) {
                        $refs['target_tag'] = $c['target_tag'] ?? null;
                    }
                    if ($role && (($c['fight'] ?? false) === true || ($c['behavior'] ?? null) === 'fight') &&
                        is_string($c['fight_tag'] ?? null) && $c['fight_tag'] !== '') {
                        $tagReads[$c['fight_tag']] ??= "{$cPath}.fight_tag";
                    }
                    $speech = match (true) {
                        $action === 'talk' => 'lines',
                        $type === 'actor_create', $action === 'dialog', $action === 'hammer_dialog' => 'dialog',
                        default => null,
                    };
                    foreach ($speech !== null && is_array($c[$speech] ?? null) ? $c[$speech] : [] as $k => $line) {
                        if (is_array($line) && ($speech === 'lines' || ($line['speaker'] ?? 'actor') === 'actor')) {
                            $refs["{$speech}[{$k}].tag"] = $line['tag'] ?? null;
                        }
                    }
                    foreach ($refs as $field => $ref) {
                        if (is_string($ref) && $ref !== '') {
                            $actorReads[$ref] ??= "{$cPath}.{$field}";
                        }
                    }
                    // Staging bookkeeping for the cast hints below: an actor that is
                    // directed (actor_action) or speaks a talk/dialog line is used;
                    // walk/teleport/role actions count as movement. Being looked at
                    // or followed (target_tag) alone does not count as acting.
                    if ($type === 'actor_action' && is_string($c['tag'] ?? null) && $c['tag'] !== '') {
                        $actorUsed[$c['tag']] = true;
                        if (in_array($action, ['move_to', 'teleport', 'wait_move', 'behavior'], true)) {
                            $actorMoved[$c['tag']] = true;
                        }
                    }
                    if ($speech !== null && is_array($c[$speech] ?? null)) {
                        foreach ($c[$speech] as $line) {
                            if (is_array($line) && ($speech === 'lines' || ($line['speaker'] ?? 'actor') === 'actor')
                                && is_string($line['tag'] ?? null) && $line['tag'] !== '') {
                                $actorUsed[$line['tag']] = true;
                            }
                        }
                    }
                }
                if (in_array($type, ['scenario_complete', 'dungeon_complete'], true)) {
                    $hasCompletion = true;
                }
                if ($type === 'follow_camera') {
                    $cameras++;
                    $et = $c['execution_time'] ?? 0;
                    if (is_int($et) && $et <= 0 && !isset($c['execution_time_variable'])) {
                        $push('camera_zero', 'warning', "{$cPath}.execution_time", array_key_exists('delay', $c)
                            ? 'follow_camera has "delay" but no execution_time: components do not read "delay", so the camera is not locked. Rename it to execution_time (ticks).'
                            : 'follow_camera with execution_time 0 does not lock the camera; give it ticks (50 = 1 s).');
                    }
                }
                if ($type === 'camera' && ($c['mode'] ?? 'track') === 'track' && is_array($c['keys'] ?? null)) {
                    $lastT = -1.0;
                    $keysOk = count($c['keys']) >= 1 && count($c['keys']) <= 128;
                    foreach ($c['keys'] as $key) {
                        $t = is_array($key) ? ($key['t'] ?? null) : null;
                        if (!is_numeric($t) || (float)$t <= $lastT) { $keysOk = false; break; }
                        $lastT = (float)$t;
                    }
                    if (!$keysOk) {
                        $push('camera_keys_order', 'warning', "{$cPath}.keys", 'Camera keys need 1..128 entries with strictly increasing t (seconds from the component start).');
                    }
                }
                if ($type === 'cinematic' && is_bool($c['on'] ?? null)) {
                    $cinematicBalance += $c['on'] ? 1 : -1;
                }
                if ($type === 'defeat_mobs' && ($c['mode'] ?? '') === 'wave' && is_string($c['tag'] ?? null) && $c['tag'] !== '' && is_int($c['kill_target'] ?? null)) {
                    $total = 0;
                    $known = true;
                    foreach ((array)($c['mobs'] ?? []) as $mob) {
                        $cnt = is_array($mob) ? ($mob['count'] ?? 1) : 0;
                        if (!is_int($cnt)) {
                            $known = false;
                            break;
                        }
                        $total += $cnt;
                    }
                    if ($known && $c['kill_target'] > $total) {
                        $push('tagged_wave_kill_target', 'warning', "{$cPath}.kill_target", "Tagged wave mobs do not respawn: kill_target {$c['kill_target']} > spawned {$total}; the wave can never finish.");
                    }
                }
                $et = $c['execution_time'] ?? 0;
                $timed = (is_int($et) && $et > 0) || is_string($c['execution_time_variable'] ?? null);
                $waits = ($type === 'check' && ($c['timeout'] ?? 0) !== 0 && ($c['timeout'] ?? 0) !== null && ($c['timeout'] ?? 0) !== '');
                $quickActor = $action !== null && (in_array($action, $instantActorActions, true) ||
                    ($action === 'move_to' && ($c['wait'] ?? true) === false));
                if ((!isset($instantTypes[$type]) && !$quickActor) || $timed || $waits) {
                    $instant = false;
                }
            }
            if ($cameras >= 2 && $logic !== 'sequential') {
                $push('parallel_cutscene', 'warning', "{$sPath}.completion_logic", "Step «{$sid}» has {$cameras} camera shots in {$logic}: they start at once. Use completion_logic \"sequential\".");
            }
            $spawnWithoutOnSpawn = [];
            $spawnedGateTags = [];
            foreach ($components as $c) {
                $cType = (string)($c['type'] ?? '');
                $cType = $aliases[$cType] ?? $cType;
                $cTag = is_string($c['tag'] ?? null) ? trim($c['tag']) : '';
                if ($cType === 'spawn_mobs' && $cTag !== '') {
                    $onSpawn = $c['on_spawn'] ?? null;
                    $hasOnSpawn = is_array($onSpawn) && !array_is_list($onSpawn) && (
                        (array_key_exists('invulnerable', $onSpawn) && is_bool($onSpawn['invulnerable'])) ||
                        (is_string($onSpawn['behavior'] ?? null) && trim($onSpawn['behavior']) !== '') ||
                        (is_array($onSpawn['behavior'] ?? null) && count($onSpawn['behavior']) > 0)
                    );
                    if (!$hasOnSpawn) {
                        $spawnWithoutOnSpawn[$cTag] = true;
                    }
                }
                if ($cType === 'mob_condition' && $cTag !== '' && ($c['spawned'] ?? false) === true) {
                    $spawnedGateTags[$cTag] = true;
                }
            }
            $sequentialSeenGate = [];
            foreach ($components as $j => $c) {
                $cType = (string)($c['type'] ?? '');
                $cType = $aliases[$cType] ?? $cType;
                $cTag = is_string($c['tag'] ?? null) ? trim($c['tag']) : '';
                if ($logic === 'sequential' && $cType === 'mob_condition' && $cTag !== '') {
                    if (($c['spawned'] ?? false) === true || (is_int($c['hp_below_percent'] ?? null) && $c['hp_below_percent'] <= 100)) {
                        $sequentialSeenGate[$cTag] = true;
                    }
                }
                if ($cType !== 'mob_control' || $cTag === '' || ($c['despawn'] ?? false) === true) {
                    continue;
                }
                $hasInvulnerable = array_key_exists('invulnerable', $c) && $c['invulnerable'] !== null && $c['invulnerable'] !== '';
                $hasBehavior = (is_string($c['behavior'] ?? null) && trim($c['behavior']) !== '') || (is_array($c['behavior'] ?? null) && count($c['behavior']) > 0);
                if (!$hasInvulnerable && !$hasBehavior) {
                    continue;
                }
                if (isset($spawnWithoutOnSpawn[$cTag]) && !isset($spawnedGateTags[$cTag]) && !isset($sequentialSeenGate[$cTag])) {
                    $push('shield_in_spawn_step', 'warning', "{$sPath}.components[{$j}]", 'Щит или поведение в шаге спавна могут примениться раньше, чем моб появится; используйте `on_spawn`.');
                }
            }
            $mobAttackTags = [];
            foreach ($components as $j => $c) {
                $cType = (string)($c['type'] ?? '');
                $cType = $aliases[$cType] ?? $cType;
                if ($cType !== 'mob_attack') {
                    continue;
                }
                $cTag = is_string($c['tag'] ?? null) ? trim($c['tag']) : '';
                if ($cTag === '') {
                    continue;
                }
                if (isset($mobAttackTags[$cTag])) {
                    $push('pin_conflict', 'warning', "{$sPath}.components[{$j}]", 'Две и более атаки одного тега в шаге: сервер ведёт счётчик пинов, поэтому это допустимо; проверьте, что рисунок телеграмм читается.');
                } else {
                    $mobAttackTags[$cTag] = $j;
                }
            }
            if (!$hasOrdinaryLink && isset($steps[$i + 1]['id'])) {
                $edges[$sid][] = (string)$steps[$i + 1]['id'];
            }
            $stepInstant[$sid] = $instant && $components !== [];
        }

        foreach ($run['triggers'] as $k => $trigger) {
            if (!is_array($trigger)) {
                continue;
            }
            $tPath = "{$prefix}.triggers[{$k}]";
            if (is_array($trigger['filter'] ?? null) && is_string($trigger['filter']['tag'] ?? null) && $trigger['filter']['tag'] !== '') {
                $tagReads[$trigger['filter']['tag']] ??= "{$tPath}.filter.tag";
            }
            $collectExpr($trigger['when'] ?? null, "{$tPath}.when");
            if (is_array($trigger['do'] ?? null)) {
                if (is_string($trigger['do']['variable'] ?? null)) {
                    $written[$trigger['do']['variable']] = true;
                }
                $collectExpr($trigger['do']['value'] ?? null, "{$tPath}.do.value");
            }
        }

        foreach ($tagReads as $tag => $path) {
            if (!isset($spawned[$tag])) {
                $push('unknown_mob_tag', 'warning', $path, "Тег мобов «{$tag}» используется, но в этом же запуске не создаётся через spawn_mobs/defeat_mobs (теги актёров не считаются).");
            }
        }
        foreach ($actorReads as $tag => $path) {
            if (!isset($actors[$tag])) {
                $push('unknown_actor_tag', 'warning', $path, "Actor tag «{$tag}» is used but no actor_create in this run creates it: the server skips the action (a target falls back to its position).");
            }
        }
        // Cast & staging: distinct people who actually do something. The same
        // bot_id for every named actor, a created actor that is never used, and
        // an idle actor that never moves all play badly even when valid JSON.
        $castTags = [];
        $castBots = [];
        $firstBotPath = null;
        foreach ($actorCreates as $ac) {
            $castTags[$ac['tag']] = true;
            $firstBotPath ??= $ac['bot_path'];
            $botVal = $ac['bot'];
            $castBots[] = is_int($botVal) ? (string)$botVal
                : ((is_string($botVal) && is_numeric($botVal)) ? (string)(int)$botVal
                : ((is_string($botVal) && $botVal !== '') ? $botVal : null));
        }
        if (count($castTags) >= 2 && !in_array(null, $castBots, true) && count(array_unique($castBots)) === 1) {
            $push('same_bot_for_all_actors', 'warning', $firstBotPath ?? $prefix,
                "All " . count($castTags) . " actors in this run share bot_id {$castBots[0]}: different named characters get the same face and name. Cast a distinct bots_info per actor (search the pool or create new bots_info); keep one bot_id only for intended clones.");
        }
        $castSeen = [];
        foreach ($actorCreates as $ac) {
            $tag = $ac['tag'];
            if (isset($castSeen[$tag])) {
                continue;
            }
            $castSeen[$tag] = true;
            $idleRole = $ac['behavior'] === null || $ac['behavior'] === 'idle';
            if ($idleRole && !$ac['fight'] && !isset($actorUsed[$tag]) && !$ac['dialog']) {
                $push('actor_never_acts', 'warning', $ac['path'],
                    "Actor «{$tag}» is created but never acts in this run (no move, talk, dialog, fight or behavior targets it): give it a job or remove the actor_create.");
            }
            $roleMoves = $ac['behavior'] === 'follow' || $ac['behavior'] === 'fight'
                || ($ac['behavior'] === 'patrol' && $ac['points']);
            if (!$ac['fight'] && !$roleMoves && !isset($actorMoved[$tag])) {
                $push('static_actor', 'hint', $ac['path'],
                    "Actor «{$tag}» never moves in this run (role " . ($ac['behavior'] ?? 'idle') . ", no move_to/teleport/behavior): a rooted NPC. Add a movement beat (patrol, follow, move_to + wait_move, teleport, behavior change) or keep the stationary staging only as a deliberate speaker/guard.");
            }
        }
        foreach ($read as $var => $path) {
            // in a text "${players}" falls back to the built-in name when no variable has it
            if (!isset($written[$var]) && !in_array($var, $builtins, true)) {
                $push('variable_never_written', 'hint', $path, "Variable «{$var}» is read but never set in this run (it stays 0).");
            }
        }
        foreach (array_keys($written) as $var) {
            if (!isset($read[$var])) {
                $push('variable_never_read', 'hint', $prefix, "Variable «{$var}» is written but never read, shown or compared in this run.");
            }
        }

        // a cycle of steps that take no time
        $color = [];
        $loopReported = false;
        $dfs = static function (string $id, array $stack) use (&$dfs, &$color, $edges, $stepInstant, &$loopReported, $push, $prefix): void {
            if ($loopReported || !($stepInstant[$id] ?? false)) {
                return;
            }
            $color[$id] = 1;
            $stack[] = $id;
            foreach ($edges[$id] ?? [] as $next) {
                if (!($stepInstant[$next] ?? false)) {
                    continue;
                }
                if (($color[$next] ?? 0) === 1) {
                    $cycle = array_slice($stack, (int)array_search($next, $stack, true));
                    $push('instant_loop', 'warning', $prefix, 'Steps ' . implode(' → ', $cycle) . " → {$next} loop without anything that takes time (wait, objective, execution_time).");
                    $loopReported = true;
                    return;
                }
                if (($color[$next] ?? 0) === 0) {
                    $dfs($next, $stack);
                }
            }
            $color[$id] = 2;
        };
        foreach (array_keys($stepInstant) as $sid) {
            if (($color[$sid] ?? 0) === 0) {
                $dfs((string)$sid, []);
            }
        }

        // Only a surplus of opens leaks: closes on mutually exclusive exits (normal end, timeout/fail)
        // legitimately outnumber opens — each exit closes the level its own path opened.
        if ($cinematicBalance > 0) {
            $push('cinematic_unbalanced', 'warning', $prefix, "Cinematic levels opened {$cinematicBalance} more time(s) than closed in this run: the restriction leaks past the cutscene. Close every level on every exit.");
        }
        if ($scope === '' && in_array($mode, ['world', 'dungeon'], true) && !$hasCompletion) {
            $push('no_completion', 'hint', $prefix, $mode === 'world'
                ? 'World run has no scenario_complete: completion rewards (items.Data.use_scenario.rewards) are never granted.'
                : 'Dungeon run has no dungeon_complete/scenario_complete: the dungeon never completes.');
        }
    }

    $hasBlocks = false;
    foreach (array_keys($runs) as $scope) {
        if ($scope !== '') {
            $hasBlocks = true;
        }
    }
    if ($hasBlocks && isset($runs[''])) {
        $push('base_steps_on_items', 'hint', 'content.steps', 'The file has both base steps and on_* blocks: items and quest bots run only the on_* blocks, dungeons only the base steps.');
    }
    return $hints;
}
