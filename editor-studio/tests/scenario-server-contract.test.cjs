'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const studio = path.join(__dirname, '..');
const context = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(studio, 'editor-core/registry.js'), 'utf8'), context);
const { componentSchemas, scenarioModeSchemas, normalizeComponent, applyDefaults, triggerEventIdFields } = context.window.EditorCore.schemas;

test('legacy dynamic condition fields survive form defaults', () => {
  const c = { type: 'dynamic_condition', required: 7, condition: 'finished' };
  assert.equal(normalizeComponent(c), true);
  applyDefaults(c, componentSchemas.dynamic_condition.fields);
  assert.equal(c.value, 7);
  assert.equal(c.quest_state, 'finished');
  assert.equal('required' in c, false);
  assert.equal('condition' in c, false);
  const explicit = { type: 'dynamic_condition', required: 7, value: 2, condition: 'finished', quest_state: 'accepted' };
  normalizeComponent(explicit);
  assert.equal(explicit.value, 2);
  assert.equal(explicit.quest_state, 'accepted');
});

test('directional mob attacks default to target and movement-only freeze', () => {
  const schema = componentSchemas.mob_attack;
  assert.equal(schema.fields.direction.ui.options.length, 2);
  assert.equal(schema.fields.direction.ui.options[0].value, 'angle');
  assert.equal(schema.fields.direction.ui.options[1].value, 'target');
  assert.equal(schema.fields.direction.default, 'target');
  assert.equal(schema.fields.freeze.default, false);
  assert.equal(typeof schema.fields.freeze.ui.showWhen, 'function');
  assert.equal(schema.fields.strikes.default, 1);
  assert.equal(schema.fields.interval.default, 1);

  for (const shape of ['rect', 'line', 'cone']) {
    const component = { type: 'mob_attack', shape };
    normalizeComponent(component);
    applyDefaults(component, schema.fields);
    assert.equal(component.direction, 'target');
    assert.equal(component.freeze, true);
    assert.equal(schema.fields.freeze.ui.showWhen(component), false);
    assert.equal(schema.fields.angle.ui.showWhen(component), false);
    assert.equal(schema.fields.angle.ui.showWhen({ ...component, direction: 'angle' }), true);
  }

  const explicitAngle = { type: 'mob_attack', shape: 'cone', direction: 'angle', angle: 180, freeze: false };
  normalizeComponent(explicitAngle);
  applyDefaults(explicitAngle, schema.fields);
  assert.equal(explicitAngle.direction, 'angle');
  assert.equal(explicitAngle.angle, 180);
  assert.equal(explicitAngle.freeze, true);

  const circle = { type: 'mob_attack', shape: 'circle', freeze: false };
  normalizeComponent(circle);
  applyDefaults(circle, schema.fields);
  assert.equal(circle.freeze, false);
  assert.equal(schema.fields.freeze.ui.showWhen(circle), true);
});

test('mob distance exposes ordered range routing and bounded target acquisition', () => {
  const schema = componentSchemas.mob_distance;
  assert.ok(schema, 'mob_distance is registered');
  assert.equal(schema.fields.tag.validate.required, true);
  assert.equal(schema.fields.target_mode.default, 'participants');
  assert.equal(schema.fields.target_tag.optional, true);
  assert.equal(schema.fields.ranges.type, 'list');
  assert.equal(schema.fields.ranges.default.length, 3);
  assert.equal(schema.linkTargets.length, 3);
  assert.equal(schema.linkTargets[0], 'out_of_range_step_id');
  assert.equal(schema.linkTargets[1], 'no_target_step_id');
  assert.equal(schema.linkTargets[2], 'fail_step_id');
  assert.ok(schema.fields.out_of_range_step_id);
  assert.ok(schema.fields.no_target_step_id);

  const attack = componentSchemas.mob_attack;
  assert.equal(attack.fields.target_range.default, 0);
  assert.equal(attack.fields.target_range.expr, true);
  assert.equal(attack.fields.target_range.ui.min, 0);
  assert.equal(attack.fields.target_range.ui.max, 99999);
  assert.equal(attack.fields.target_range.ui.showWhen({ shape: 'cone', direction: 'target' }), true);
  assert.equal(attack.fields.target_range.ui.showWhen({ shape: 'cone', direction: 'angle' }), false);
  assert.equal(attack.fields.target_range.ui.showWhen({ shape: 'circle', direction: 'target' }), false);
});

test('omitted quest action and wait duration retain server defaults', () => {
  for (const [type, field, expected] of [['quest_action', 'action', 'reset'], ['wait', 'duration', 0]]) {
    const c = { type };
    applyDefaults(c, componentSchemas[type].fields);
    assert.equal(c[field], expected);
  }
});

test('character restrictions preserve old movement values and have independent defaults', () => {
  for (const state of [undefined, true, false]) {
    const component = { type: 'moving_disable', state };
    assert.equal(normalizeComponent(component), true);
    assert.equal(component.type, 'character_restrictions');
    assert.equal('state' in component, false);
    applyDefaults(component, componentSchemas.character_restrictions.fields);
    assert.equal(component.movement_disabled, state ?? true);
    assert.equal(component.incoming_damage_disabled, false);
    assert.equal(component.outgoing_damage_disabled, false);
    assert.equal(component.fire_disabled, false);
  }
  const component = { type: 'character_restrictions', movement_disabled: false, outgoing_damage_disabled: true, fire_disabled: true };
  applyDefaults(component, componentSchemas.character_restrictions.fields);
  assert.equal(component.movement_disabled, false);
  assert.equal(component.incoming_damage_disabled, false);
  assert.equal(component.outgoing_damage_disabled, true);
  assert.equal(component.fire_disabled, true);
});

const server = process.env.MRPG_SERVER_ROOT;
test('trigger events and identifier filters match the server registry', { skip: !server && 'Set MRPG_SERVER_ROOT to a server checkout' }, () => {
  const source = fs.readFileSync(path.join(server, 'src/game/server/core/scenarios/base/scenario_events.cpp'), 'utf8');
  const serverEvents = Object.fromEntries([...source.matchAll(/\{"(\w+)", IEventListener::\w+(?:, "(\w+)")?\}/g)]
    .map(([, event, key]) => [event, key ?? null]));
  assert.deepEqual(serverEvents, { ...triggerEventIdFields });
});

test('PHP validates the same trigger IDs as the editor', t => {
  const result = require('node:child_process').spawnSync('php', ['-r', `
    require 'api/scenario-files.php';
    $cases = [
      ['PlayerCraftItem', ['item_id'=>412]],
      ['PlayerQuestChangeState', ['quest_id'=>7]],
      ['CharacterSpawn', ['participant'=>true]],
      ['PlayerEquipItem', ['quest_id'=>7]],
      ['PlayerQuestChangeState', ['item_id'=>412]],
      ['PlayerQuestChangeState', ['quest_id'=>'7']],
    ];
    $errors = [];
    foreach ($cases as [$event, $filter]) {
        $content = ['steps'=>[['id'=>'a']], 'triggers'=>[['event'=>$event, 'filter'=>$filter, 'goto'=>'a']]];
        $errors[] = array_column(scenario_validate_content($content)['errors'], 'code');
    }
    echo json_encode(['events'=>scenario_trigger_id_filters(), 'errors'=>$errors]);
  `], {cwd:studio, encoding:'utf8'});
  if (result.error?.code === 'ENOENT') return t.skip('PHP CLI unavailable');
  assert.equal(result.status, 0, result.stderr);
  const { events, errors } = JSON.parse(result.stdout);
  assert.deepEqual(events, { ...triggerEventIdFields });
  assert.deepEqual(errors, [[], [], [], ['invalid_trigger'], ['invalid_trigger'], ['invalid_integer']]);
});

test('PHP accepts expressions in defeat_mobs kill_target and survival duration', t => {
  const result = require('node:child_process').spawnSync('php', ['-r', `
    require 'api/scenario-files.php';
    $make = fn($target, $duration) => ['scenario_mode'=>'world', 'steps'=>[['id'=>'wave', 'components'=>[[
      'type'=>'defeat_mobs', 'mode'=>'wave', 'kill_target'=>$target, 'duration'=>$duration,
      'position'=>['x'=>0,'y'=>0], 'mobs'=>[['bot_id'=>1,'count'=>'min(6, 3 + players)']]
    ]]]]];
    $expressions = scenario_validate_content($make('min(16, 10 + 2 * players)', 'max(20, 30 - 2 * players)'));
    $static = scenario_validate_content($make(12, 30));
    $invalid = scenario_validate_content($make('min(', 30));
    echo json_encode([
      'expressions'=>array_map(fn($e)=>[$e['code'],$e['field']], $expressions['errors']),
      'static'=>array_map(fn($e)=>[$e['code'],$e['field']], $static['errors']),
      'invalid'=>array_map(fn($e)=>[$e['code'],$e['field']], $invalid['errors'])
    ]);
  `], { cwd: studio, encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') return t.skip('PHP CLI unavailable');
  assert.equal(result.status, 0, result.stderr);
  const cases = JSON.parse(result.stdout);
  assert.deepEqual(cases.expressions, []);
  assert.deepEqual(cases.static, []);
  assert.ok(cases.invalid.some(([code, field]) => code === 'invalid_integer' && field.endsWith('.kill_target')));
});


test('PHP warns about unsorted rank thresholds without rejecting or changing them', t => {
  const result = require('node:child_process').spawnSync('php', ['-r', `
    require 'api/scenario-files.php';
    $make = fn($values) => ['steps'=>[['id'=>'a', 'components'=>[[
      'type'=>'rank_ending', 'score_variable'=>'score',
      'ranks'=>array_map(fn($v) => ['min_score'=>$v, 'step_id'=>'a'], $values)
    ]]]]];
    echo json_encode(array_map(function ($values) use ($make) {
      $r = scenario_validate_content($make($values));
      return ['errors'=>array_column($r['errors'], 'code'), 'warnings'=>array_column($r['warnings'], 'code')];
    }, [[0, 5, 10], [10, 5], [5, 5], [0, 'bad', 1]]));
  `], {cwd:studio, encoding:'utf8'});
  if (result.error?.code === 'ENOENT') return t.skip('PHP CLI unavailable');
  assert.equal(result.status, 0, result.stderr);
  const cases = JSON.parse(result.stdout);
  assert.equal(cases[0].warnings.includes('rank_threshold_order'), false);
  assert.equal(cases[1].errors.length, 0);
  assert.ok(cases[1].warnings.includes('rank_threshold_order'));
  assert.equal(cases[2].warnings.includes('rank_threshold_order'), false);
  assert.ok(cases[3].errors.includes('invalid_field_type'));
});

test('mob_attack damage accepts formulas in the editor schema', () => {
  const damage = componentSchemas.mob_attack.fields.damage;
  assert.equal(damage.expr, true);
});

test('scenario catalogue matches the game server checkout', { skip: !server && 'Set MRPG_SERVER_ROOT to a server checkout' }, () => {
  const dir = path.join(server, 'src/game/server/core/scenarios/impl/components');
  const names = ['actions.h', 'attacks.h', 'conditions.h', 'objectives.h', 'actors.h'].flatMap(file =>
    [...fs.readFileSync(path.join(dir, file), 'utf8').matchAll(/static constexpr std::string_view Name = "([^"]+)";/g)].map(match => match[1]));
  const sort = list => Array.from(list).sort();
  assert.deepEqual(sort(Object.keys(componentSchemas)), sort(names));
  for (const mode of Object.values(scenarioModeSchemas)) {
    for (const type of mode.componentTypes) assert.ok(names.includes(type), `${type} must be registered by the server`);
  }
  const actions = fs.readFileSync(path.join(dir, 'actions.h'), 'utf8');
  const conditions = fs.readFileSync(path.join(dir, 'conditions.h'), 'utf8');
  assert.match(actions, /j\.value\("action", "reset"\)/);
  assert.match(conditions, /ParseNumberField\(j, "duration", 0\)/);
  assert.match(conditions, /j\.value\("value", j\.value\("required", 1\)\)/);
  assert.match(conditions, /j\.value\("quest_state", j\.value\("condition", "accepted"\)\)/);
});

test('dynamic components and expression fields are present on both sides', () => {
  for (const type of ['check', 'spawn_mobs', 'mob_condition', 'mob_distance', 'mob_control']) {
    assert.ok(componentSchemas[type], type);
  }
  for (const type of ['defeat_mobs', 'spawn_mobs']) {
    for (const key of ['count', 'power', 'level'])
      assert.equal(componentSchemas[type].fields.mobs.itemFields[key].expr, true);
  }
  for (const [type, key] of [['wait', 'duration'], ['set_variable', 'value'], ['check', 'timeout']])
    assert.equal(componentSchemas[type].fields[key].expr, true);
});

test('capture point alias and availability match the checked-out server', { skip: !server && 'Set MRPG_SERVER_ROOT to a server checkout' }, () => {
  const base = path.join(server, 'src/game/server/core/scenarios');
  const registry = fs.readFileSync(path.join(base, 'base/component_registry.h'), 'utf8');
  const objectives = fs.readFileSync(path.join(base, 'impl/components/objectives.h'), 'utf8');
  assert.match(registry, /\{"dungeon_activate_point",\s*"activate_point"\}/);
  const capture = objectives.slice(objectives.indexOf('class ActivatePointComponent'));
  assert.match(capture, /Name = "activate_point"/);
  assert.doesNotMatch(capture, /SceneKinds\s*=/);
  for (const mode of Object.values(scenarioModeSchemas)) assert.ok(mode.componentTypes.includes('activate_point'));
});

test('PHP accepts shared components, validates booleans and checks variable routes', t => {
  const result = require('node:child_process').spawnSync('php', ['-r', `
    require 'api/scenario-files.php';
    $make = fn($mode, $comp) => ['scenario_mode' => $mode, 'steps' => [['id' => 'a', 'components' => [$comp]]]];
    $cases = [
      $make('universal', ['type'=>'group_set_lives']),
      $make('world', ['type'=>'dungeon_complete']),
      $make('universal', ['type'=>'activate_point', 'entire_group'=>'false']),
      $make('universal', ['type'=>'dungeon_activate_point', 'next_step_id'=>'::end']),
      $make('world', ['type'=>'set_variable', 'variable'=>'points', 'operation'=>'add', 'value'=>5]),
      $make('universal', ['type'=>'branch_variable', 'route_variable'=>'1bad']),
      $make('world', ['type'=>'message', 'route_variable'=>'x', 'equal_step_id'=>'missing']),
      $make('dungeon', ['type'=>'branch_variable', 'route_variable'=>'points', 'greater_step_id'=>'::end']),
      $make('world', ['type'=>'set_variable', 'variable'=>'points', 'value'=>2147483648]),
      $make('world', ['type'=>'item_condition', 'pass_step_id'=>'a', 'fail_step_id'=>'::end']),
      $make('dungeon', ['type'=>'shootmarkers', 'fail_step_id'=>'a']),
      $make('universal', ['type'=>'use_chat_code', 'fail_step_id'=>'a', 'timeout'=>20]),
      $make('universal', ['type'=>'random_variable', 'variable'=>'die', 'minimum'=>6, 'maximum'=>1]),
      $make('world', ['type'=>'item_condition', 'fail_step_id'=>'absent']),
      $make('universal', ['type'=>'moving_disable', 'state'=>false]),
      $make('world', ['type'=>'character_restrictions', 'movement_disabled'=>false, 'incoming_damage_disabled'=>true]),
      $make('dungeon', ['type'=>'character_restrictions', 'outgoing_damage_disabled'=>'false']),
      $make('universal', ['type'=>'mob_distance', 'tag'=>'hunters', 'target_mode'=>'participants',
        'ranges'=>[['radius'=>150, 'step_id'=>'::end'], ['radius'=>320, 'step_id'=>'::end']],
        'no_target_step_id'=>'::end', 'out_of_range_step_id'=>'::end']),
      $make('universal', ['type'=>'mob_distance', 'tag'=>'hunters',
        'ranges'=>[['radius'=>150, 'step_id'=>'::end'], ['radius'=>150, 'step_id'=>'::end']]]),
      $make('universal', ['type'=>'mob_distance', 'tag'=>'hunters',
        'ranges'=>[['radius'=>150, 'step_id'=>'']]]),
      $make('universal', ['type'=>'mob_distance', 'tag'=>'hunters', 'target_mode'=>'mob_tag', 'target_tag'=>'hunters',
        'ranges'=>[['radius'=>150, 'step_id'=>'::end']]]),
      $make('universal', ['type'=>'mob_distance', 'tag'=>'hunters', 'target_mode'=>'participants', 'target_tag'=>'extra',
        'ranges'=>[['radius'=>150, 'step_id'=>'::end']]]),
      $make('universal', ['type'=>'mob_distance', 'tag'=>'hunters',
        'ranges'=>[['radius'=>150, 'step_id'=>'absent']]]),

      $make('universal', ['type'=>'mob_attack', 'tag'=>'boss', 'shape'=>'cone', 'target_range'=>'200 + 50 * players']),
      $make('universal', ['type'=>'mob_attack', 'tag'=>'boss', 'shape'=>'cone', 'target_range'=>'players + unknown(']),
      $make('universal', ['type'=>'mob_attack', 'tag'=>'boss', 'shape'=>'cone', 'target_range'=>-1]),
      $make('universal', ['type'=>'mob_attack', 'tag'=>'boss', 'shape'=>'cone', 'target_range'=>250]),
    ];
    echo json_encode(array_map(fn($c) => array_column(scenario_validate_content($c)['errors'], 'code'), $cases));
  `], {cwd:studio, encoding:'utf8'});
  if (result.error?.code === 'ENOENT') return t.skip('PHP CLI unavailable');
  assert.equal(result.status, 0, result.stderr);
  const codes = JSON.parse(result.stdout);
  assert.deepEqual(codes[0], []);
  assert.deepEqual(codes[1], []);
  assert.deepEqual(codes[4], []);
  assert.ok(codes[5].includes('invalid_variable'));
  assert.ok(codes[6].includes('broken_step_link'));
  assert.deepEqual(codes[7], []);
  assert.ok(codes[8].includes('invalid_integer'));
  assert.deepEqual(codes[9], []);
  assert.ok(codes[10].includes('missing_timeout'));
  assert.deepEqual(codes[11], []);
  assert.ok(codes[12].includes('out_of_range'));
  assert.ok(codes[13].includes('broken_step_link'));
  assert.ok(codes[2].includes('invalid_field_type'));
  assert.equal(codes[3].length, 0);
  assert.deepEqual(codes[14], []);
  assert.deepEqual(codes[15], []);
  assert.deepEqual(codes[16], ['invalid_field_type']);
  assert.deepEqual(codes[17], []);
  assert.ok(codes[18].includes('distance_range_order'));
  assert.ok(codes[19].includes('missing_required_field'));
  assert.ok(codes[20].includes('invalid_value'));
  assert.ok(codes[21].includes('invalid_value'));
  assert.ok(codes[22].includes('broken_step_link'));
  assert.deepEqual(codes[23], []);
  assert.ok(codes[24].includes('invalid_expression'));
  assert.ok(codes[25].includes('out_of_range'));
  assert.deepEqual(codes[26], []);
});


test('PHP rejects malformed step fields without PHP warnings', t => {
  const result = require('node:child_process').spawnSync('php', ['-d', 'display_errors=1', '-r', `
    require 'api/scenario-files.php';
    $cases = [
      ['id'=>'a', 'msg_info'=>[]],
      ['id'=>'a', 'delay'=>'5'],
      ['id'=>'a', 'completion_logic'=>[]],
      ['id'=>'a', 'completion_logic'=>'any_of'],
      ['id'=>'a', 'delay'=>2147483648],
      ['id'=>'a', 'completion_logic'=>'all_of', 'delay'=>0, 'msg_info'=>'ok'],
    ];
    echo json_encode(array_map(fn($step) => array_column(scenario_validate_content(['steps'=>[$step]])['errors'], 'field'), $cases));
  `], {cwd:studio, encoding:'utf8'});
  if (result.error?.code === 'ENOENT') return t.skip('PHP CLI unavailable');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [
    ['content.steps[0].msg_info'], ['content.steps[0].delay'],
    ['content.steps[0].completion_logic'], ['content.steps[0].components'], ['content.steps[0].delay'], [],
  ]);
});

test('PHP accepts actor timeout formulas and validates timeout policy and camera settings', t => {
  const result = require('node:child_process').spawnSync('php', ['-r', `
    require 'api/scenario-files.php';
    $move = ['type'=>'actor_action', 'tag'=>'guide', 'action'=>'move_to', 'timeout'=>'10 + players',
        'on_move_timeout'=>'stop', 'follow_camera'=>true, 'camera_smooth'=>false];
    $check = fn($component) => array_column(scenario_validate_content(
        ['steps'=>[['id'=>'walk', 'components'=>[$component]]]])['errors'], 'field');
    echo json_encode([$check($move), $check(array_replace($move, ['on_move_timeout'=>'invalid', 'camera_smooth'=>'false']))]);
  `], {cwd:studio, encoding:'utf8'});
  if (result.error?.code === 'ENOENT') return t.skip('PHP CLI unavailable');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [[], [
    'content.steps[0].components[0].on_move_timeout', 'content.steps[0].components[0].camera_smooth'
  ]]);
});

test('choice accepts old options and requires a fallback for conditional options', t => {
  const result = require('node:child_process').spawnSync('php', ['-r', `
    require 'api/scenario-files.php';
    $a = ['label'=>'A','variable'=>'vote','value'=>1,'step_id'=>'vote'];
    $b = ['label'=>'B','variable'=>'vote','value'=>2,'step_id'=>'vote'];
    $check = fn($x, $y) => array_column(scenario_validate_content(['steps'=>[
      ['id'=>'vote','components'=>[['type'=>'choice','options'=>[$x,$y]]]]
    ]])['errors'], 'code');
    $group = $a + ['when'=>'players >= 2'];
    echo json_encode([$check($a,$b), $check($group,$b + ['when'=>'']),
        $check($group,$b + ['when'=>'players == 1']),
        $check($a + ['when'=>'event_value'],$b), $check($a + ['when'=>1],$b)]);
  `], { cwd: studio, encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') return t.skip('PHP CLI unavailable');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [[], [], ['missing_unconditional_option'],
    ['invalid_expression'], ['invalid_expression']]);
});

test('random formulas use scenario expressions and keep static range validation', t => {
  const result = require('node:child_process').spawnSync('php', ['-r', `
    require 'api/scenario-files.php';
    $roll = fn($a,$b) => ['type'=>'random_variable','variable'=>'roll','minimum'=>$a,'maximum'=>$b];
    $chance = fn($p) => ['type'=>'branch_random','chance_percent'=>$p];
    $cases = [$roll(1,6), $roll('players * 2',1), $roll(1,'players * 6'), $chance('players * 5'),
      $roll(5,1), $roll('players +',1), $roll(1,2147483648), $chance('event_value'), $chance(0), $chance(100)];
    echo json_encode(array_map(fn($c) => array_column(scenario_validate_content(
      ['steps'=>[['id'=>'a','components'=>[$c]]]])['errors'], 'code'), $cases));
  `], { cwd: studio, encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') return t.skip('PHP CLI unavailable');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [[], [], [], [], ['out_of_range'],
    ['invalid_integer'], ['invalid_integer'], ['invalid_integer'], [], []]);
});

test('world objectives validate geometry, active mode and HP limits', t => {
  const result = require('node:child_process').spawnSync('php', ['-r', `
    require 'api/scenario-files.php';
    $pos = ['x'=>1,'y'=>2];
    $base = ['type'=>'world_objective','position'=>$pos];
    $near = $base + ['radius'=>50,'duration'=>10];
    $boss = $base + ['mode'=>'boss','tag'=>'boss'];
    $escort = $near + ['mode'=>'escort'];
    $cases = [$boss, $boss + ['hp_target'=>99], $near + ['mode'=>'defend','tag'=>'wave'],
        $escort + ['destination'=>['x'=>9,'y'=>2]], $escort + ['destination'=>$pos],
        $boss + ['hp_target'=>100], $near + ['mode'=>'defend'], $escort, $base + ['mode'=>'other']];
    echo json_encode(array_map(fn($c) => array_column(scenario_validate_content(
        ['steps'=>[['id'=>'a','components'=>[$c]]]])['errors'], 'field'), $cases));
  `], { cwd:studio, encoding:'utf8' });
  if (result.error?.code === 'ENOENT') return t.skip('PHP CLI unavailable');
  assert.equal(result.status, 0, result.stderr);
  const cases = JSON.parse(result.stdout);
  assert.deepEqual(cases.slice(0,4), [[],[],[],[]]);
  ['destination','hp_target','tag','destination','mode'].forEach((key,i) =>
    assert.ok(cases[i+4].includes('content.steps[0].components[0].'+key), key));
});

test('PHP refuses the blueprints the server refuses', t => {
  const wait = extra => ({ type: 'wait', duration: 1, ...extra });
  const call = (id, target, components = [wait()]) => ({ id, call_step_id: target, components });
  const cases = {
    phase: [call('a', 'b'), { id: 'c', components: [wait()] }, { id: 'b', components: [wait()] }],
    nested: [call('a', 'b'), call('b', 'c'), { id: 'c', components: [wait()] }],
    self: [call('a', 'a')],
    mutual: [call('a', 'b'), call('b', 'a')],
    longer: [call('a', 'b'), call('b', 'c'), call('c', 'a')],
    outsideCaller: [call('in', 'a'), call('a', 'b'), call('b', 'a')],
    end: [call('a', '::end')],
    parallel: [{ id: 'a', completion_logic: 'all_of', components: [wait({ next_step_id: 'b' }), wait({ next_step_id: 'b' })] }, { id: 'b', components: [wait()] }],
    sequential: [{ id: 'a', completion_logic: 'sequential', components: [wait({ next_step_id: 'b' }), wait({ next_step_id: 'b' })] }, { id: 'b', components: [wait()] }],
    type: [{ id: 'a', components: [{ type: 'no_such_component' }] }],
    oldName: [{ id: 'a', components: [{ type: 'moving_disable' }] }],
    logic: [{ id: 'a', completion_logic: 'first_of', components: [wait()] }],
  };
  const result = require('node:child_process').spawnSync('php', ['-r', `
    require 'api/scenario-files.php';
    $out = [];
    foreach (json_decode(stream_get_contents(STDIN), true) as $name => $steps) {
        $checked = scenario_validate_content(['steps'=>$steps]);
        $out[$name] = [array_column($checked['errors'], 'field', 'code'), array_column($checked['warnings'], 'code')];
    }
    echo json_encode($out);
  `], { cwd: studio, encoding: 'utf8', input: JSON.stringify(cases) });
  if (result.error?.code === 'ENOENT') return t.skip('PHP CLI unavailable');
  assert.equal(result.status, 0, result.stderr);
  const checked = JSON.parse(result.stdout);
  const errors = name => Object.keys(checked[name][0]);
  for (const name of ['phase', 'nested', 'sequential', 'end', 'oldName']) assert.deepEqual(errors(name), [], name);
  for (const name of ['self', 'mutual', 'longer', 'outsideCaller']) assert.deepEqual(errors(name), ['recursive_phase_call'], name);
  assert.doesNotMatch(checked.outsideCaller[0].recursive_phase_call, /steps\[0\]/, 'the caller that only leads into a loop is not the problem');
  assert.ok(checked.end[1].includes('phase_call_no_effect'));
  assert.deepEqual(errors('parallel'), ['parallel_branch_conflict']);
  assert.deepEqual(errors('type'), ['unknown_component_type']);
  assert.deepEqual(errors('logic'), ['unknown_completion_logic']);
});

test('shipped example scenarios pass the PHP validator', t => {
  const result = require('node:child_process').spawnSync('php', ['-r', `
    require 'api/scenario-files.php';
    $out = [];
    foreach (glob('scenarios/*.json') as $file) {
        $checked = scenario_validate_content(json_decode(file_get_contents($file), true));
        if ($checked['errors']) $out[basename($file)] = array_column($checked['errors'], 'code', 'field');
    }
    echo json_encode((object)$out);
  `], { cwd: studio, encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') return t.skip('PHP CLI unavailable');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {});
});

test('AI instructions keep literal ${var} placeholders and have no shadowed array keys', t => {
  const result = require('node:child_process').spawnSync('php', ['-r', `
    $out = [];
    foreach (glob('api/*.php') as $file) {
        $stack = [];
        $tokens = array_values(array_filter(token_get_all(file_get_contents($file)),
            fn($token) => !is_array($token) || !in_array($token[0], [T_WHITESPACE, T_COMMENT, T_DOC_COMMENT], true)));
        foreach ($tokens as $i => $token) {
            if (is_array($token) && $token[0] === T_DOLLAR_OPEN_CURLY_BRACES) $out[] = "$file:$token[2] interpolated placeholder";
            $text = is_array($token) ? $token[1] : $token;
            if (in_array($text, ['[', '(', '{', '\${', '{$'], true)) $stack[] = [];
            elseif (in_array($text, [']', ')', '}'], true)) array_pop($stack);
            elseif (is_array($token) && $token[0] === T_CONSTANT_ENCAPSED_STRING && $stack
                && is_array($tokens[$i + 1] ?? null) && $tokens[$i + 1][0] === T_DOUBLE_ARROW) {
                $top = array_key_last($stack);
                if (isset($stack[$top][$text])) $out[] = "$file:$token[2] duplicate key $text";
                $stack[$top][$text] = true;
            }
        }
    }
    echo json_encode($out);
  `], { cwd: studio, encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') return t.skip('PHP CLI unavailable');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), []);
});

test('AI bootstrap returns every workflow its task profiles name', t => {
  const result = require('node:child_process').spawnSync('php', ['-r', `
    require 'api/ai-lib.php';
    $boot = ai_build_bootstrap(EDITOR_ROLE_ADMIN, null, [], []);
    echo json_encode(['profiles'=>array_column($boot['task_profiles'], 'workflow'), 'workflows'=>array_keys($boot['workflows'] ?? [])]);
  `], { cwd: studio, encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') return t.skip('PHP CLI unavailable');
  assert.equal(result.status, 0, result.stderr);
  const { profiles, workflows } = JSON.parse(result.stdout);
  assert.ok(profiles.includes('scenario'));
  for (const name of profiles) assert.ok(workflows.includes(name), name);
});
