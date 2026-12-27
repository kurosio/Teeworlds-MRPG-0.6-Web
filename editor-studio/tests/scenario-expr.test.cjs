const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const cases = require('./fixtures/scenario/expr_cases.json');

const context = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../editor-core/scenario/scenario-expr.js'), 'utf8'), context);
const { ScenarioExpr } = context.window.EditorCore;

for (const row of cases) {
  test(`expression: ${row.expr || '(empty)'}`, () => {
    const parsed = ScenarioExpr.parse(row.expr, { allowEventValue: row.event });
    assert.equal(parsed.ok, !row.error, parsed.error);
    if (row.error) {
      assert.equal(typeof parsed.pos, 'number');
      return;
    }
    const queue = [...(row.rand ?? [])];
    assert.equal(parsed.eval({
      names: row.names,
      vars: row.vars,
      tags: row.tags,
      hp: row.hp,
      random(a, b) {
        const value = queue.shift();
        assert.ok(value >= a && value <= b);
        return value;
      }
    }), row.result);
    assert.deepEqual(queue, []);
  });
}

test('formulas report the mob groups they read', () => {
  const parsed = ScenarioExpr.parse('hp(@boss) < 50 || @wave == 0 && @boss');
  assert.equal(parsed.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(parsed.tags)), ['boss', 'wave']);
});


test('pct computes integer percentages and is a supported formula function', () => {
  for (const [expr, expected] of [
    ['pct(25, 1000)', 250],
    ['pct(10, 999)', 99],
    ['pct(25, target_max_hp)', 2500],
    ['pct(10, ${power})', 70],
    ['pct(50, 100) + 5', 55]
  ]) {
    const parsed = ScenarioExpr.parse(expr, { allowMobAttackDamage: expr.includes('target_') });
    assert.equal(parsed.ok, true, parsed.error);
    assert.equal(parsed.eval({ names: { target_max_hp: 10000 }, vars: { power: 700 } }), expected, expr);
  }
  assert.ok(ScenarioExpr.functions.includes('pct'));
});

test('pct rejects missing or extra arguments and supports nested expressions', () => {
  for (const expr of ['pct(25)', 'pct(1, 2, 3)', 'pct(, 2)', 'pct(1, )']) {
    const parsed = ScenarioExpr.parse(expr);
    assert.equal(parsed.ok, false, expr);
    assert.match(parsed.error, /argument|Expected|value/i);
  }
  const nested = ScenarioExpr.parse('pct(25, max(100, 4 * 10))');
  assert.equal(nested.ok, true, nested.error);
  assert.equal(nested.eval({}), 25);
});


test('mob attack target health names are valid only in the damage context', () => {
  for (const name of ['target_hp', 'target_max_hp', 'target_hp_pct']) {
    assert.equal(ScenarioExpr.parse(name).ok, false, name);
    const parsed = ScenarioExpr.parse(name, { allowMobAttackDamage: true });
    assert.equal(parsed.ok, true, parsed.error);
  }
  const formula = ScenarioExpr.parse('pct(25, target_max_hp)', { allowMobAttackDamage: true });
  assert.equal(formula.ok, true, formula.error);
});
