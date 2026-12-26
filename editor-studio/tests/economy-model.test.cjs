const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'editor-core/economy-model.js'), 'utf8');

function loadModel() {
  const window = {};
  vm.runInNewContext(source, { window, console });
  return window.EditorCore.EconomyModel;
}

const plain = (value) => JSON.parse(JSON.stringify(value));

test('economy model: the documented baseline is valid', () => {
  const model = loadModel();
  const document = model.starterModel(1);
  const result = model.validateModel(document);
  assert.equal(result.ok, true);
  assert.deepEqual(plain(result.errors), []);
  assert.equal(model.validateModel(model.parseModel(JSON.stringify(document)).value).ok, true);
});

test('economy model: unknown keys and field paths are reported together', () => {
  const model = loadModel();
  const document = model.starterModel();
  document.unknown = true;
  document.curves.income_per_hour.value[2] = 'not-a-number';
  document.shares.sinks.shop = 0.9;
  const result = model.validateModel(document);
  assert.equal(result.ok, false);
  const paths = result.errors.map((error) => error.path);
  assert.ok(paths.includes('model.unknown'));
  assert.ok(paths.includes('curves.income_per_hour.value[2]'));
  assert.ok(paths.includes('shares.sinks'));
  assert.ok(result.errors.some((error) => error.message === 'must sum to 1.0 (+-0.01)'));
});

test('economy model: required keys, tiers and curve ordering are enforced', () => {
  const model = loadModel();
  const document = model.starterModel();
  delete document.currency.gold_item_id;
  delete document.value.tier_base[0];
  document.value.tier_map.Equipment = -1;
  document.curves.gold_hold.level = [1, 1, 30, 60, 100];
  document.tolerance_pct = 101;
  const result = model.validateModel(document);
  assert.equal(result.ok, false);
  const paths = result.errors.map((error) => error.path);
  assert.ok(paths.includes('currency.gold_item_id'));
  assert.ok(paths.includes('value.tier_base.0'));
  assert.ok(paths.includes('value.tier_map.Equipment'));
  assert.ok(paths.includes('curves.gold_hold.level'));
  assert.ok(paths.includes('tolerance_pct'));
});

test('economy model: malformed JSON and non-object documents do not throw', () => {
  const model = loadModel();
  const parsed = model.parseModel('{bad');
  assert.equal(parsed.ok, false);
  assert.equal(parsed.errors[0].path, 'model');
  assert.equal(model.validateModel(null).ok, false);
  assert.equal(model.validateModel([]).ok, false);
});

test('economy model: row codec accepts decoded and raw database JSON', () => {
  const model = loadModel();
  const document = model.starterModel();
  const decoded = model.rowDocument({ Doc: document });
  assert.equal(decoded.error, null);
  assert.deepEqual(plain(decoded.value), plain(document));
  const raw = model.rowDocument({ Doc: JSON.stringify(document) });
  assert.equal(raw.error, null);
  assert.deepEqual(plain(raw.value), plain(document));
  const broken = model.rowDocument({ Doc: '{bad' });
  assert.equal(broken.error.path, 'model');
  assert.equal(broken.raw, '{bad');
  const nullDocument = model.rowDocument({ Doc: 'null' });
  assert.equal(nullDocument.raw, 'null');
  assert.equal(nullDocument.error.message, 'must be an object');
});

test('economy model: next version and median price hints are deterministic', () => {
  const model = loadModel();
  assert.equal(model.nextVersion([]), 1);
  assert.equal(model.nextVersion([{ Version: 2 }, { Version: 7 }, { Version: '4' }]), 8);
  const document = model.starterModel();
  const rows = model.baselineByTier([
    { Group: 'Equipment', InitialPrice: '100' },
    { Group: 'Equipment', InitialPrice: 300 },
    { Group: 'Equipment', InitialPrice: 200 },
    { Group: 'Unknown', InitialPrice: 50 },
    { Group: 'Equipment', InitialPrice: 'not-a-number' },
    { Group: 'Equipment', InitialPrice: null },
    { Group: 'Equipment', InitialPrice: '' },
  ], document);
  const equipment = rows.find((row) => row.tier === '2');
  assert.equal(equipment.count, 3);
  assert.equal(equipment.median, 200);
  const currency = rows.find((row) => row.tier === '0');
  assert.equal(currency.count, 1);
  assert.equal(currency.unmapped, 1);
  assert.equal(currency.median, 50);
  assert.equal(rows.some((row) => row.tier === 'unmapped'), false);
  const leadingZero = model.baselineByTier([
    { Group: 'Equipment', InitialPrice: 100 },
  ], { value: { tier_map: { Equipment: '02' }, tier_base: { 2: 370 } } });
  assert.deepEqual(plain(leadingZero), [{ tier: '2', count: 1, unmapped: 0, median: 100 }]);
});
