const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const cases = require('./fixtures/scenario/expr_cases.json');

const context = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../editor-core/scenario-expr.js'), 'utf8'), context);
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


test('target hit names and pct() damage formulas are supported', () => {
  const maxHealth = ScenarioExpr.parse('pct(25, target_max_hp)');
  assert.equal(maxHealth.ok, true, maxHealth.error);
  assert.equal(maxHealth.eval({ names: { target_max_hp: 1200 } }), 300);

  const variable = ScenarioExpr.parse('pct(10, ${power})');
  assert.equal(variable.ok, true, variable.error);
  assert.equal(variable.eval({ vars: { power: 500 } }), 50);

  const currentHealth = ScenarioExpr.parse('target_hp_pct > 0 && target_hp <= target_max_hp');
  assert.equal(currentHealth.ok, true, currentHealth.error);
  assert.equal(currentHealth.eval({ names: { target_hp: 50, target_max_hp: 100, target_hp_pct: 50 } }), 1);

  assert.equal(ScenarioExpr.parse('pct(25)').ok, false, 'pct requires exactly two arguments');
});

test('formulas report the mob groups they read', () => {
  const parsed = ScenarioExpr.parse('hp(@boss) < 50 || @wave == 0 && @boss');
  assert.equal(parsed.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(parsed.tags)), ['boss', 'wave']);
});
