const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const window = { EditorCore: {} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../editor-core/maps/map-themes.js'), 'utf8'), { window });
const Core = window.EditorCore.MapThemes;

test('themes normalize and validate ordered template plugins with insertion settings', () => {
  const theme = Core.normalizeTheme({
    id: 'plugin_theme',
    name: 'Plugin theme',
    plugins: [
      { id: 'forest', position: 'bottom' },
      { id: 'clouds', position: 'above', layerOrdinal: 3 },
    ],
  });
  assert.equal(JSON.stringify(theme.plugins.map((plugin) => [plugin.id, plugin.position, plugin.layerOrdinal])), JSON.stringify([
    ['forest', 'bottom', null],
    ['clouds', 'above', 3],
  ]));
  assert.equal(Core.validateTheme(theme), '');
  assert.match(Core.validateTheme({...theme, plugins: [{id: 'forest', position: 'below'}]}), /valid insertion position/);
});

test('map theme rule model preserves exact visual layer ordinal selectors', () => {
  const theme = Core.normalizeTheme({
    id: 'visual_layers',
    name: 'Visual layers',
    rules: [{ layerOrdinal: 17, color: [10, 20, 30, 255] }],
  });
  assert.equal(theme.rules[0].layerOrdinal, 17);
  assert.equal(Core.validateTheme(theme), '');
  const form = Core.ruleToForm(theme.rules[0]);
  assert.equal(form.layerOrdinal, 17);
  assert.equal(Core.formToRule(form).layerOrdinal, 17);
});

test('legacy layer-name rules remain valid alongside exact ordinal rules', () => {
  const legacy = Core.normalizeTheme({
    id: 'legacy_layers',
    name: 'Legacy layers',
    rules: [{ layer: 'Background', color: [255, 255, 255, 255] }],
  });
  assert.equal(legacy.rules[0].layer, 'Background');
  assert.equal(Object.hasOwn(legacy.rules[0], 'layerOrdinal'), false);
});
