
const fs = require('node:fs');
const vm = require('node:vm');
const context = { window: {} };
vm.runInNewContext(fs.readFileSync('editor-studio/editor-core/scenario-expr.js', 'utf8'), context);
const E = context.window.EditorCore.ScenarioExpr;
const tests = [
  ['pct(25, target_max_hp)', 2500, {names:{target_max_hp:10000}}],
  ['pct(10, ${power})', 70, {vars:{power:700}}],
  ['pct(25, max(100, 4 * players))', 100, {names:{players:10}}],
  ['pct(25, 1000)', 250, {}]
];
for (const [source, expected, ctx] of tests) {
  const parsed = E.parse(source);
  if (!parsed.ok || parsed.eval(ctx) !== expected) throw new Error(source + ': ' + (parsed.error || parsed.eval(ctx)));
}
for (const source of ['pct(25)', 'pct(1,2,3)', 'pct(,2)']) {
  if (E.parse(source).ok) throw new Error('accepted invalid: '+source);
}
console.log('JS expression tests passed');

<?php
require 'editor-studio/api/scenario-files.php';
$make = fn($damage) => ['scenario_mode'=>'universal', 'steps'=>[['id'=>'a', 'components'=>[[
  'type'=>'mob_attack', 'tag'=>'boss', 'damage'=>$damage
]]]]];
$cases = [
  'pct(25, target_max_hp)',
  'pct(10, 1000)',
  'max(10, pct(25, target_max_hp))',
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
echo json_encode($out);
