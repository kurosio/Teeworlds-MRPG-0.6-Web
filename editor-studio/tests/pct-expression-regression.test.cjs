'use strict';
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const studio = path.join(__dirname, '..');
const context = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(studio, 'editor-core/scenario/scenario-expr.js'), 'utf8'), context);
const E = context.window.EditorCore.ScenarioExpr;

test('pct evaluates integer percentage formulas', () => {
  const tests = [
    ['pct(25, target_max_hp)', 2500, {names:{target_max_hp:10000}}],
    ['pct(10, ${power})', 70, {vars:{power:700}}],
    ['pct(25, 400)', 100, {}],
    ['pct(25, 1000)', 250, {}]
  ];
  for (const [source, expected, ctx] of tests) {
    const parsed = E.parse(source, { allowMobAttackDamage: source.includes('target_') });
    assert.equal(parsed.ok, true, parsed.error);
    assert.equal(parsed.eval(ctx), expected, source);
  }
  const contextOnly = ['target_hp', 'target_max_hp', 'target_hp_pct'];
  for (const name of contextOnly) {
    assert.equal(E.parse(name).ok, false, name);
    assert.equal(E.parse(name, { allowMobAttackDamage: true }).ok, true, name);
  }
  assert.ok(E.functions.includes('pct'));
});

test('pct rejects invalid argument counts and malformed arguments', () => {
  for (const source of ['pct(25)', 'pct(1,2,3)', 'pct(,2)', 'pct(1,)']) {
    assert.equal(E.parse(source).ok, false, source);
  }
});

test('PHP validates pct expressions in mob_attack damage', t => {
  const script = `
require_once 'api/ai-schema.php';
require_once 'api/scenario-files.php';
$make = fn($damage) => ['scenario_mode'=>'universal', 'steps'=>[['id'=>'a', 'components'=>[[
  'type'=>'mob_attack', 'tag'=>'boss', 'damage'=>$damage
]]]]];
$cases = [
  'pct(25, target_max_hp)',
  'pct(10, 1000)',
  'max(10, pct(25, target_max_hp))',
  'target_hp',
  'target_max_hp',
  'target_hp_pct',
  42,
  'pct(25)',
  'unknown(25, 100)',
  'pct(25, target_max_hp) +'
];
$out = [];
foreach ($cases as $damage) {
  $errors = scenario_validate_content($make($damage))['errors'];
  $out[] = array_map(fn($e) => [$e['code'], $e['field']], $errors);
}
$outside = scenario_validate_content(['scenario_mode'=>'universal', 'steps'=>[['id'=>'a', 'components'=>[[
  'type'=>'check', 'expr'=>'target_max_hp'
]]]]])['errors'];
$out[] = array_map(fn($e) => [$e['code'], $e['field']], $outside);
echo json_encode($out);
`;
  const result = spawnSync('php', ['-r', script], { cwd: studio, encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') return t.skip('PHP CLI unavailable');
  assert.equal(result.status, 0, result.stderr);
  const cases = JSON.parse(result.stdout);
  assert.deepEqual(cases.slice(0, 7), [[], [], [], [], [], [], []]);
  assert.ok(cases[10].some(([code, field]) =>
    code === 'invalid_expression' && field.endsWith('.expr')
  ), JSON.stringify(cases[10]));
  for (const index of [7, 8, 9]) {
    assert.ok(cases[index].some(([code, field]) =>
      code === 'invalid_integer' && field.endsWith('.damage')
    ), JSON.stringify(cases[index]));
  }
});
