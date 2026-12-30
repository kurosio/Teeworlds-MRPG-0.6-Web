'use strict';
// The scenario authoring guide (api/ai-scenario-guide.php) teaches AI clients how scenarios work.
// It must not drift from the editor and the server rules: every registered component is in the
// catalogue with real field names, the example index lists every example file, the samples parse,
// the design hints find the mistakes they promise and stay quiet on the curated examples, and the
// REST/MCP/OpenAPI entry points publish the same sections.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const { coreSource } = require('./helpers/core-file.cjs');

const dom = new JSDOM('<main></main>', { runScripts: 'outside-only' });
for (const file of ['registry', 'utils', 'defaults']) dom.window.eval(coreSource(file + '.js'));
const schemas = dom.window.EditorCore.schemas;

/** Runs PHP code with the guide loaded and returns the decoded JSON it echoes (null without PHP CLI). */
function php(t, code, prelude = '') {
  const result = spawnSync('php', ['-d', 'display_errors=stderr', '-r', `${prelude}\nrequire_once 'api/ai-scenario-guide.php';\n${code}`], { cwd: root, encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') {
    t.skip('PHP CLI unavailable');
    return null;
  }
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '', 'no PHP warnings');
  return JSON.parse(result.stdout);
}

test('the component catalogue covers the registry with real field names', t => {
  const guide = php(t, 'echo json_encode(["components" => ai_scenario_guide_components(), "known" => scenario_known_component_types()]);');
  if (!guide) return;
  const registry = schemas.componentSchemas;
  assert.deepEqual(Object.keys(guide.components).sort(), Object.keys(registry).sort(), 'one entry per registered component');
  assert.deepEqual(Object.keys(guide.components).sort(), [...guide.known].sort(), 'and per server component type');
  for (const [type, entry] of Object.entries(guide.components)) {
    assert.ok(entry.does && entry.kind && entry.category, `${type}: does/kind/category`);
    const fields = Object.keys(registry[type].fields || {});
    for (const field of entry.fields) assert.ok(fields.includes(field), `${type}.${field} is a registry field`);
  }
});

test('trigger, expression and host facts match the editor and the validator', t => {
  const data = php(t, `
    $g = ai_scenario_guide();
    $samples = [];
    foreach ($g['expressions']['samples'] as $s) $samples[$s] = scenario_expression_error($s, false, str_contains($s, 'target_'));
    $typical = [];
    foreach ($g['triggers']['typical'] as $name => $json) $typical[$name] = json_decode($json, true);
    echo json_encode(['triggers' => $g['triggers'], 'samples' => $samples, 'typical' => $typical,
      'schema' => ai_schema_scenario_definitions(), 'events' => $g['event_blocks']]);
  `, "require 'api/ai-schema.php';");
  if (!data) return;
  assert.deepEqual(Object.keys(data.triggers.events), [...schemas.triggerEvents]);
  assert.deepEqual(data.triggers.operations, [...schemas.triggerOperations]);
  for (const [sample, error] of Object.entries(data.samples)) assert.equal(error, null, `sample «${sample}» parses`);
  for (const [name, trigger] of Object.entries(data.typical)) {
    assert.ok(trigger && schemas.triggerEvents.includes(trigger.event), `${name}: valid JSON with a known event`);
    assert.ok(('do' in trigger) !== ('goto' in trigger), `${name}: exactly one action`);
  }
  const blocks = [...Object.keys(data.events.items), ...Object.keys(data.events.quest_bots)].sort();
  assert.deepEqual(blocks, [...data.schema.events].sort(), 'every server event block is explained');
  assert.deepEqual(data.schema.trigger_events, [...schemas.triggerEvents]);
  assert.ok(data.schema.authoring.read_full_guide.includes('scenario_guide'));
});

test('experience design framework covers distinct archetypes using only registered components', t => {
  const data = php(t, 'echo json_encode(["guide" => ai_scenario_guide(), "design" => ai_scenario_guide_experience_design(), "patterns" => ai_scenario_guide_patterns(), "section" => ai_scenario_guide_section("experience_design")]);');
  if (!data) return;
  const design = data.design;
  assert.equal(data.guide.version, '1.7');
  assert.ok(design.principle && design.design_brief && design.variety_dimensions);
  for (const archetype of [
    'social_investigation', 'exploration_and_discovery', 'logic_and_route_puzzle',
    'escort_and_delivery', 'defend_and_capture', 'precision_and_skill_challenge',
    'survival_and_resource_pressure', 'dynamic_encounter', 'boss_with_counterplay',
    'choice_and_ranked_outcome', 'world_event',
  ]) assert.ok(design.archetypes[archetype], `missing archetype ${archetype}`);
  const known = new Set(Object.keys(schemas.componentSchemas));
  for (const [archetype, entry] of Object.entries(design.archetypes)) {
    assert.ok(entry.experience && entry.variation, `${archetype} explains its experience and variation`);
    for (const component of entry.components) {
      assert.ok(known.has(component), `${archetype} recommends registered component ${component}`);
    }
    assert.ok(!entry.components.includes('triggers'), 'triggers are run-level features, not step components');
  }
  assert.ok(data.patterns.ranked_ending);
  assert.ok(data.patterns.objective_control);
  assert.ok(data.patterns.telegraphed_area_attacks);
  assert.match(data.patterns.choice_menu.recipe.join(' '), /choice/);
  assert.deepEqual(data.section, design, 'REST section and full guide use the same design contract');
});

test('the example index lists every example file and the patterns point at real files', t => {
  const data = php(t, 'echo json_encode(["examples" => ai_scenario_guide_examples(), "patterns" => ai_scenario_guide_patterns(), "actors" => ai_scenario_guide_actors()]);');
  if (!data) return;
  const files = fs.readdirSync(path.join(root, 'scenarios')).filter(name => /^example_\d+_[a-z0-9_]+\.json$/.test(name));
  for (const file of files) {
    const entry = data.examples[file];
    assert.ok(entry, `${file} is in the index`);
    assert.ok(entry.topic && entry.level, `${file}: topic and level`);
    assert.ok(entry.steps > 0 && entry.components.length > 0, `${file}: live summary read from disk`);
  }
  for (const [file, entry] of Object.entries(data.examples)) {
    assert.notEqual(entry.available, false, `${file} exists`);
  }
  const mentioned = [...Object.values(data.patterns).flatMap(p => p.seen_in), ...data.actors.see]
    .flatMap(ref => [...String(ref).matchAll(/([a-z0-9_]+\.json)/g)].map(m => m[1]));
  assert.ok(files.length >= 30, `the curated library contains at least 30 runnable examples (found ${files.length})`);
  for (const file of [
    'example_19_temple_switchboard.json', 'example_20_reactor_defense.json',
    'example_21_convoy_escort.json', 'example_22_shadow_infiltration.json',
    'example_23_endless_training_arena.json', 'example_24_last_stand_checkpoint.json',
    'example_25_relic_item_event_blocks.json', 'example_26_quest_contract_cutscenes.json',
    'example_27_colossus_counterplay.json', 'example_28_expedition_ranked_choice.json',
    'example_29_relic_recovery.json', 'example_30_beacon_relay_raid.json',
  ]) {
    assert.ok(data.examples[file]?.topic, `${file} is discoverable in the AI guide`);
    assert.ok(data.examples[file]?.steps > 0, `${file} exposes runnable steps`);
  }
  for (const file of mentioned) assert.ok(fs.existsSync(path.join(root, 'scenarios', file)), `pattern reference ${file}`);
});

test('experience design framework covers distinct archetypes using only registered components', t => {
  const data = php(t, 'echo json_encode(["design" => ai_scenario_guide_experience_design(), "patterns" => ai_scenario_guide_patterns(), "section" => ai_scenario_guide_section("experience_design")]);');
  if (!data) return;
  const design = data.design;
  assert.ok(design.principle && design.design_brief && design.variety_dimensions);
  assert.ok(design.archetypes.social_investigation);
  assert.ok(design.archetypes.exploration_and_discovery);
  assert.ok(design.archetypes.logic_and_route_puzzle);
  assert.ok(design.archetypes.escort_and_delivery);
  assert.ok(design.archetypes.defend_and_capture);
  assert.ok(design.archetypes.precision_and_skill_challenge);
  assert.ok(design.archetypes.survival_and_resource_pressure);
  assert.ok(design.archetypes.dynamic_encounter);
  assert.ok(design.archetypes.boss_with_counterplay);
  assert.ok(design.archetypes.choice_and_ranked_outcome);
  const known = new Set(Object.keys(schemas.componentSchemas));
  for (const [archetype, entry] of Object.entries(design.archetypes)) {
    for (const component of entry.components) {
      assert.ok(known.has(component), `${archetype} recommends registered component ${component}`);
    }
  }
  assert.ok(data.patterns.ranked_ending);
  assert.ok(data.patterns.objective_control);
  assert.ok(data.patterns.telegraphed_area_attacks);
  assert.match(data.patterns.choice_menu.recipe.join(' '), /choice/);
  assert.deepEqual(data.section, design, 'REST section and full guide use the same design contract');
});

test('design hints catch the documented mistakes', t => {
  const hints = php(t, `
    $bad = ['scenario_mode' => 'world', 'steps' => [
      ['id' => 'intro', 'components' => [
        ['type' => 'follow_camera', 'execution_time' => 50, 'position' => ['x' => 1, 'y' => 1]],
        ['type' => 'follow_camera', 'delay' => 50, 'position' => ['x' => 2, 'y' => 2]],
        ['type' => 'defeat_mobs', 'mode' => 'wave', 'tag' => 'wolves', 'kill_target' => 20, 'mobs' => [['bot_id' => 1, 'count' => 5]]],
      ]],
      ['id' => 'spin', 'components' => [
        ['type' => 'set_variable', 'variable' => 'turns', 'operation' => 'add', 'value' => 1],
        ['type' => 'check', 'expr' => '@ghost == 0 && \${missing} > 1', 'pass_step_id' => 'outro', 'fail_step_id' => 'spin'],
      ]],
      ['id' => 'outro', 'components' => [['type' => 'message', 'text' => 'Players: \${players}']]],
    ], 'on_use' => ['steps' => [['id' => 'use', 'components' => [['type' => 'message', 'text' => 'x']]]]]];
    echo json_encode(['hints' => ai_scenario_design_hints($bad), 'pitfalls' => array_keys(ai_scenario_guide_pitfalls())]);
  `);
  if (!hints) return;
  const codes = hints.hints.map(h => h.code);
  for (const code of ['parallel_cutscene', 'camera_zero', 'tagged_wave_kill_target', 'unknown_mob_tag',
    'variable_never_written', 'variable_never_read', 'instant_loop', 'no_completion', 'base_steps_on_items']) {
    assert.ok(codes.includes(code), `reports ${code}: ${JSON.stringify(hints.hints)}`);
  }
  for (const code of codes) assert.ok(hints.pitfalls.includes(code) || code.startsWith('variable_never_'), `${code} is documented`);
  assert.ok(!hints.hints.some(h => h.message.includes('«players»')), 'built-in names in texts are not variables');
  assert.ok(hints.hints.find(h => h.code === 'camera_zero').message.includes('delay'), 'explains the unread component delay');
  for (const hint of hints.hints) assert.match(hint.path, /^content/, 'hint paths point into the content');
});

test('design hints follow actor tags and count instant actor steps', t => {
  const hints = php(t, `
    $c = ['steps' => [
      ['id' => 'a', 'components' => [['type' => 'actor_create', 'tag' => 'guide', 'bot_id' => 1, 'fight' => true, 'fight_tag' => 'wolves',
        'dialog' => [['tag' => 'guide', 'text' => 'Hi'], ['speaker' => 'player', 'tag' => 'p', 'text' => 'Yo']]]]],
      ['id' => 'b', 'components' => [
        ['type' => 'actor_action', 'tag' => 'guid', 'action' => 'say', 'text' => 'x'],
        ['type' => 'actor_action', 'tag' => 'guide', 'target' => 'actor', 'target_tag' => 'ally'],
        ['type' => 'actor_action', 'tag' => 'guide', 'action' => 'talk', 'lines' => [['text' => 'own'], ['tag' => 'elder', 'text' => 'z']]]]],
      ['id' => 'spin', 'components' => [['type' => 'actor_action', 'tag' => 'guide', 'action' => 'emote'],
        ['type' => 'check', 'expr' => '1', 'pass_step_id' => 'spin', 'fail_step_id' => 'spin']]],
    ]];
    echo json_encode(array_map(fn($h) => [$h['code'], $h['path']], ai_scenario_design_hints($c)));
  `);
  if (!hints) return;
  assert.deepEqual(hints.filter(([code]) => code === 'unknown_actor_tag').map(([, path]) => path), [
    'content.steps[1].components[0].tag',
    'content.steps[1].components[1].target_tag',
    'content.steps[1].components[2].lines[1].tag',
  ]);
  assert.ok(hints.some(([code, path]) => code === 'unknown_mob_tag' && path === 'content.steps[0].components[0].fight_tag'));
  assert.ok(hints.some(([code]) => code === 'instant_loop'), JSON.stringify(hints));
});

test('design hints flag same-bot casts, unused actors and rooted NPCs', t => {
  const data = php(t, `
    $badCast = ['steps' => [
      ['id' => 'meet', 'completion_logic' => 'sequential', 'components' => [
        ['type' => 'actor_create', 'tag' => 'elder', 'bot_id' => 51],
        ['type' => 'actor_create', 'tag' => 'guard', 'bot_id' => 51],
        ['type' => 'actor_action', 'tag' => 'elder', 'action' => 'say', 'text' => 'hi'],
      ]],
      ['id' => 'end', 'components' => [['type' => 'message', 'text' => 'done']]],
    ]];
    $healthy = ['steps' => [
      ['id' => 'meet', 'completion_logic' => 'sequential', 'components' => [
        ['type' => 'actor_create', 'tag' => 'keeper', 'bot_id' => 1103, 'behavior' => 'patrol',
          'points' => [['position' => ['x' => 1, 'y' => 2], 'wait' => 1]]],
        ['type' => 'actor_create', 'tag' => 'scout', 'bot_id' => 1110, 'behavior' => 'follow', 'target' => 'group', 'distance' => 96],
        ['type' => 'actor_create', 'tag' => 'herald', 'bot_id' => 1108],
        ['type' => 'actor_action', 'tag' => 'herald', 'action' => 'move_to', 'target' => 'point', 'position' => ['x' => 3, 'y' => 4]],
        ['type' => 'actor_action', 'tag' => 'keeper', 'action' => 'talk', 'lines' => [
          ['tag' => 'keeper', 'text' => 'Go.'], ['tag' => 'herald', 'text' => 'I will carry it.']]],
      ]],
      ['id' => 'end', 'components' => [['type' => 'message', 'text' => 'done']]],
    ]];
    echo json_encode([
      'bad' => ai_scenario_design_hints($badCast),
      'healthy' => ai_scenario_design_hints($healthy),
      'pitfalls' => array_keys(ai_scenario_guide_pitfalls()),
    ]);
  `);
  if (!data) return;
  const castCodes = ['same_bot_for_all_actors', 'actor_never_acts', 'static_actor'];
  assert.ok(data.bad.some(h => h.code === 'same_bot_for_all_actors' && h.severity === 'hint'), 'cast notes are advisory, not errors: ' + JSON.stringify(data.bad));
  assert.ok(data.bad.some(h => h.code === 'actor_never_acts' && h.severity === 'hint' && h.message.includes('guard')), JSON.stringify(data.bad));
  assert.ok(data.bad.some(h => h.code === 'static_actor' && h.severity === 'hint'), JSON.stringify(data.bad));
  assert.ok(!data.bad.some(h => h.code === 'actor_never_acts' && h.message.includes('elder')), 'a speaking actor is used, not unused');
  assert.deepEqual(data.healthy.filter(h => castCodes.includes(h.code)), [], 'distinct moving cast raises no cast hints');
  for (const code of castCodes) assert.ok(data.pitfalls.includes(code), `${code} is documented`);
  for (const hint of data.bad.filter(h => castCodes.includes(h.code))) assert.match(hint.path, /^content/, 'cast hint paths point into the content');
});

test('cast and staging rules reach chat, bootstrap, validation and the relay example', () => {
  const authoring = read('api/ai-scenario-authoring.php');
  assert.ok(authoring.includes("'cast_and_quests'"), 'playbook has a cast section');
  assert.match(authoring, /Cast advice, not a gate/, 'playbook cast section is advisory, not a ban');
  assert.match(authoring, /Freedom first/, 'playbook leads with creative freedom');
  assert.match(authoring, /different bots_info/, 'playbook suggests distinct bots per named NPC as advice');
  const chat = read('api/ai-chat-lib.php');
  assert.ok(chat.includes('Cast/staging advice (not a gate)'), 'chat system prompt carries the cast advice');
  const lib = read('api/ai-lib.php');
  assert.ok(lib.includes('quest_same_npc_all_steps'), 'operation validation warns on same-NPC quest chains');
  assert.ok(lib.includes('quest_same_place_all_steps'), 'operation validation warns on same-place quest chains');
  assert.ok(lib.includes("'cast_and_staging'"), 'bootstrap diversity axes include cast/staging');
  const guide = read('api/ai-scenario-guide.php');
  for (const code of ['same_bot_for_all_actors', 'actor_never_acts', 'static_actor']) {
    assert.ok(guide.includes(`'${code}' =>`), `${code} documented as a pitfall`);
  }
  assert.ok(guide.includes('casting_and_staging'), 'actors guide explains casting');
  assert.ok(guide.includes("'quest_npc_relay'"), 'patterns include the quest relay');
  assert.ok(guide.includes('example_38_lantern_relay.json'), 'guide indexes the relay example');
  const relay = JSON.parse(read('scenarios/example_38_lantern_relay.json'));
  const creates = relay.steps.flatMap(s => s.components || []).filter(c => c.type === 'actor_create');
  assert.ok(creates.length >= 3, 'relay example casts several NPCs');
  assert.equal(new Set(creates.map(c => c.bot_id)).size, creates.length, 'relay casts distinct bots');
  const actions = relay.steps.flatMap(s => s.components || []).filter(c => c.type === 'actor_action');
  assert.ok(actions.some(c => c.action === 'move_to') && actions.some(c => c.action === 'teleport'), 'relay stages movement beats');
});

test('defeat_mobs kill_target and survival duration accept expressions', t => {
  const data = php(t, `
    $make = fn($target, $duration) => ['steps' => [['id' => 'wave', 'components' => [[
      'type' => 'defeat_mobs', 'mode' => 'wave', 'kill_target' => $target, 'duration' => $duration,
      'mobs' => [['bot_id' => 1, 'count' => 'min(6, 3 + players)']]
    ]]]]];
    echo json_encode([
      'hints' => ai_scenario_design_hints($make('min(16, 10 + 2 * players)', 'max(20, 30 - 2 * players)')),
      'guide' => ai_scenario_guide_components()['defeat_mobs']['tips'],
      'summary' => ai_scenario_guide_summary()['core_rules'],
    ]);
  `);
  if (!data) return;
  assert.ok(!data.hints.some(h => h.code === 'invalid_kill_target'));
  assert.match(data.guide, /kill_target and survival duration accept integer literals or expressions/i);
  assert.match(data.guide, /evaluated once/i);
  assert.ok(data.summary.some(rule => /defeat_mobs\.kill_target\/duration/i.test(rule)));
  assert.equal(schemas.componentSchemas.defeat_mobs.fields.kill_target.expr, true);
  assert.equal(schemas.componentSchemas.defeat_mobs.fields.duration.expr, true);
});


test('the curated examples raise no design warnings', t => {
  const files = fs.readdirSync(path.join(root, 'scenarios')).filter(name => /^example_\d+_[a-z0-9_]+\.json$/.test(name) || name === 'dynamic_boss.json');
  const result = php(t, `
    $out = [];
    foreach (json_decode('${JSON.stringify(files)}', true) as $f) {
      $c = json_decode(file_get_contents('scenarios/' . $f), true);
      $out[$f] = array_values(array_filter(ai_scenario_design_hints($c), fn($h) => $h['severity'] === 'warning'));
    }
    echo json_encode($out);
  `);
  if (!result) return;
  for (const [file, warnings] of Object.entries(result)) assert.deepEqual(warnings, [], file);
});

test('all curated examples use English and demonstrate non-linear mechanics', t => {
  const files = fs.readdirSync(path.join(root, 'scenarios')).filter(name => /^example_\d+_[a-z0-9_]+\.json$/.test(name));
  assert.equal(files.length, 38, 'the curated library has thirty-eight examples');
  for (const file of files) {
    const source = read(`scenarios/${file}`);
    assert.doesNotMatch(source, /[\u0400-\u04FF]/, `${file} contains English-only scenario text and editor notes`);
    const content = JSON.parse(source);
    const runs = [content, ...Object.entries(content).filter(([key, value]) => key.startsWith('on_') && value && typeof value === 'object').map(([, value]) => value)];
    const types = new Set();
    let nonLinear = Boolean(content.triggers?.length) || Object.keys(content).some(key => key.startsWith('on_'))
      || content.groups?.some(group => group.cutscene === true);
    for (const run of runs) {
      for (const step of run.steps || []) {
        nonLinear ||= step.completion_logic === 'any_of' || Boolean(step.timeout_step_id || step.call_step_id);
        for (const component of step.components || []) {
          types.add(component.type);
          nonLinear ||= ['choice', 'branch_variable', 'branch_random'].includes(component.type)
            || ['pass_step_id', 'fail_step_id', 'true_step_id', 'false_step_id', 'less_step_id', 'equal_step_id', 'greater_step_id'].some(key => Object.hasOwn(component, key));
        }
      }
    }
    assert.ok(nonLinear, `${file} demonstrates a branch, choice, trigger, event block, or loop`);
    assert.ok(types.size >= 3, `${file} combines multiple supported component types`);
  }
});

test('REST, MCP and OpenAPI publish the guide with the same sections', t => {
  const sections = php(t, 'echo json_encode(ai_scenario_guide_sections());');
  if (!sections) return;
  const openapi = JSON.parse(read('api/ai-openapi.json'));
  const params = openapi.paths['/api/ai.php'].get.parameters;
  assert.ok(params.find(p => p.name === 'action').schema.enum.includes('scenario_guide'));
  assert.deepEqual(params.find(p => p.name === 'section').schema.enum, sections);

  const mcp = read('api/mcp.php');
  for (const needle of ["'name' => 'get_scenario_guide'", "'name' => 'design_mrpg_scenario'", "'design_mrpg_scenario' =>",
    "'mrpg://scenario-guide'", "'source' => ['type' => 'string', 'enum' => ['scenarios', 'dungeons', 'items', 'quest_bots']"]) {
    assert.ok(mcp.includes(needle), `mcp.php: ${needle}`);
  }
  assert.ok(mcp.includes('implode("\\n", ai_scenario_authoring_rules())'));
  const playbook = php(t, 'echo json_encode(ai_scenario_guide_section("playbook"));');
  assert.match(playbook.balance_and_combat.join(' '), /defeat_mobs.kill_target and survival duration accept integer literals or scenario expressions/);
  assert.match(playbook.dependencies.join(' '), /same Change Request/);
  assert.match(playbook.study.join(' '), /live scenario library/);
  const ai = read('api/ai.php');
  assert.ok(ai.includes("$action === 'scenario_guide'") && ai.includes('ai_analyze_embedded_scenario('));
  assert.ok(read('ai/index.php').includes("'get_scenario_guide'"));
  assert.ok(read('AI_API.md').includes('action=scenario_guide'));

  const full = php(t, 'echo json_encode(array_keys(ai_scenario_guide()));');
  for (const section of sections) assert.ok(full.includes(section), `full guide has ${section}`);
  const none = php(t, 'echo json_encode(ai_scenario_guide_section("nope"));');
  assert.equal(none, null);
});

test('a scenario stored in the DB is analysed with its host rules', t => {
  // a tiny mysqli stand-in over SQLite: enough for crud_fetch_row, reference checks and the validator
  const prelude = `
    if (!class_exists('mysqli')) { class mysqli {} class mysqli_stmt {} class mysqli_result {} }
    class GuideResult extends mysqli_result {
      private int $pos = 0;
      public function __construct(private array $rows) {}
      public function fetch_assoc(): ?array { return $this->rows[$this->pos++] ?? null; }
      public function fetch_row(): ?array { $r = $this->fetch_assoc(); return $r === null ? null : array_values($r); }
      public function fetch_all(int $mode = 2): array { return $this->rows; }
      public function free(): void {}
    }
    class GuideStmt extends mysqli_stmt {
      private array $params = []; private array $rows = [];
      public function __construct(private PDO $pdo, private string $sql) {}
      public function bind_param(string $types, mixed &...$vars): bool { $this->params = $vars; return true; }
      public function execute(?array $params = null): bool {
        $s = str_replace(chr(96), '"', $this->sql);
        if (preg_match('/information_schema\\.tables/i', $s)) {
          $st = $this->pdo->prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?");
          $st->execute([end($this->params)]);
        } else {
          $s = preg_replace('/\\s+FOR\\s+UPDATE\\s*$/i', '', $s);
          $st = $this->pdo->prepare($s);
          $st->execute($params ?? $this->params);
        }
        $this->rows = $st->fetchAll(PDO::FETCH_ASSOC);
        return true;
      }
      public function get_result(): GuideResult|false { return new GuideResult($this->rows); }
      public function close(): true { return true; }
    }
    class GuideDb extends mysqli {
      public function __construct(public PDO $pdo) {}
      public function prepare(string $q): mysqli_stmt|false { return new GuideStmt($this->pdo, $q); }
      public function query(string $q, int $m = 0): GuideResult|bool { return new GuideResult($this->pdo->query(str_replace(chr(96), '"', $q))->fetchAll(PDO::FETCH_ASSOC)); }
      public function close(): true { return true; }
    }
    require 'api/ai-lib.php';`;
  const data = php(t, `
    $pdo = new PDO('sqlite::memory:');
    $pdo->exec("CREATE TABLE tw_items_list (ID INTEGER PRIMARY KEY, Comment TEXT, Name TEXT, Description TEXT, \\"Group\\" TEXT, Type TEXT, Flags TEXT, ScenarioMode TEXT, ScenarioData TEXT, InitialPrice INTEGER, RequiresProducts INTEGER, AT1 INTEGER, AT2 INTEGER, ATValue1 INTEGER, ATValue2 INTEGER, Data TEXT)");
    $pdo->exec("CREATE TABLE tw_bots_info (ID INTEGER PRIMARY KEY, Name TEXT)");
    $pdo->exec("INSERT INTO tw_bots_info (ID, Name) VALUES (7, 'Bear')");
    $scenario = json_encode(['steps' => [['id' => 'ignored', 'components' => [['type' => 'message', 'text' => 'x']]]],
      'on_use' => ['steps' => [['id' => 'fight', 'components' => [
        ['type' => 'defeat_mobs', 'mode' => 'wave', 'tag' => 'bears', 'kill_target' => 9, 'mobs' => [['bot_id' => 7, 'count' => 3], ['bot_id' => 999, 'count' => 1]]],
        ['type' => 'scenario_complete', 'successful' => true]]]]]]);
    $st = $pdo->prepare("INSERT INTO tw_items_list (ID, Name, ScenarioMode, ScenarioData, Data) VALUES (5, 'Horn', 'world', ?, ?)");
    $st->execute([$scenario, json_encode(['use_scenario' => ['name' => 'Bears', 'world_id' => 1, 'rewards' => []]])]);
    $res = ai_analyze_embedded_scenario(new GuideDb($pdo), 'items', '5', 'admin');
    $bad = null;
    try { ai_analyze_embedded_scenario(new GuideDb($pdo), 'worlds', '1', 'admin'); } catch (CrInputError $e) { $bad = $e->getMessage(); }
    $options = ['view' => 'mobs', 'limit' => '1', 'offset' => '1'];
    $page = ai_analyze_embedded_scenario(new GuideDb($pdo), 'items', '5', 'admin', null, $options);
    $denied = false;
    try { ai_analyze_embedded_scenario(new GuideDb($pdo), 'items', '5', 'guest', [], $options); }
    catch (CrInputError $e) { $denied = true; }
    echo json_encode(compact('res', 'bad', 'page', 'denied'));
  `, prelude);
  if (!data) return;
  const { res } = data;
  assert.equal(data.denied, true);
  assert.equal(data.page.total, 2);
  assert.equal(data.page.rows[0].scope, 'on_use');
  assert.equal(data.page.rows[0].executed_by_server, true);
  assert.equal(data.page.rows[0].mob.bot_id, 999);
  assert.equal(data.page.rows[0].kill_target, 9);
  assert.equal(data.page.rows[0].mob_index, 1);
  assert.equal(data.page.next_offset, null);
  assert.equal(res.column, 'ScenarioData');
  assert.match(res.runs_as, /^world on_use/);
  assert.equal(res.runs.steps.executed_by_server, false, 'items ignore base steps');
  assert.equal(res.runs.on_use.executed_by_server, true);
  assert.deepEqual(res.runs.on_use.steps, ['fight']);
  const codes = res.design_hints.map(h => h.code);
  assert.ok(codes.includes('tagged_wave_kill_target'), JSON.stringify(res.design_hints));
  assert.ok(codes.includes('base_steps_on_items'));
  assert.deepEqual(res.missing_references.map(r => r.id), [999], 'unknown bot is reported');
  assert.ok(data.bad, 'only dungeons, items and quest_bots hold DB scenarios');
});

test('mob pages preserve every wave and drop across the response budget', t => {
  const pages = php(t, `
    $steps = [];
    for ($i = 1; $i <= 24; ++$i) {
        $steps[] = ['id'=>"fight_$i", 'components'=>[
            ['type'=>'message', 'text'=>str_repeat('x', 5000)],
            ['type'=>'defeat_mobs', 'mode'=>$i === 1 ? 'wave' : 'annihilation', 'kill_target'=>18,
             'mobs'=>[['bot_id'=>$i, 'power'=>50 + $i, 'count'=>6, 'boss'=>false,
                       'drops'=>[['item_id'=>410,'count'=>1,'chance'=>4]]]]],
        ]];
    }
    $content = ['steps'=>$steps, 'on_use'=>['steps'=>[['id'=>'inactive','components'=>[
        ['type'=>'spawn_mobs', 'tag'=>'guards', 'mobs'=>[['bot_id'=>25]]],
    ]]]]];
    $offset = 0;
    $pages = [];
    do {
        $page = ai_scenario_mob_page($content, 'dungeons', ['offset'=>$offset,'limit'=>20]);
        $pages[] = $page;
        $offset = $page['next_offset'];
    } while ($offset !== null && count($pages) < 25);
    echo json_encode($pages);
  `, "require_once 'api/ai-lib.php';");
  if (!pages) return;
  assert.ok(pages[0].truncated && pages[0].has_more);
  assert.equal(pages[0].next_offset, pages[0].rows.length);
  assert.equal(pages.at(-1).next_offset, null);
  assert.ok(pages.every(p => p.total === 25 && p.bytes <= 4096 && p.scenario_hash === pages[0].scenario_hash));
  const rows = pages.flatMap(p => p.rows);
  assert.deepEqual(rows.map(r => r.mob.bot_id), Array.from({length: 25}, (_, i) => i + 1));
  assert.equal(rows[0].kill_target, 18);
  assert.equal(rows[1].kill_target, undefined);
  assert.equal(rows[23].component_index, 1);
  assert.equal(rows[23].mob.power, 74);
  assert.deepEqual(rows[23].mob.drops, [{item_id:410, count:1, chance:4}]);
  assert.equal(rows[24].executed_by_server, false);
  assert.equal(rows[24].tag, 'guards');
});
