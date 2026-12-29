'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { scenarioEditorSource } = require('./helpers/core-file.cjs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function catalogue() {
  const context = { window: {} };
  vm.runInNewContext(read('editor-core/forms/registry.js'), context);
  return context.window.EditorCore.schemas.componentSchemas;
}

test('every scenario component has a full description, Russian translation, and catalogue entry', () => {
  let localization;
  vm.runInNewContext(read('localization/lang_ru.js'), {
    window: { EditorCoreLocalization: { register: value => { localization = value; } } },
  });
  const translations = localization.messages || localization.strings;
  assert.ok(translations, 'Russian localization dictionary exists');
  const documentation = read('SCENARIO_LOGIC.md');
  for (const [type, schema] of Object.entries(catalogue())) {
    assert.ok(schema.desc && schema.desc.length > 25, `${type} needs a descriptive summary`);
    assert.ok(translations[schema.desc], `${type} needs a Russian translation`);
    assert.ok(documentation.includes(`| \`${type}\` |`), `${type} needs a catalogue entry`);
  }
});

test('component picker does not truncate the description', () => {
  const html = scenarioEditorSource();
  assert.match(html, /editor-muted-text">\$\{escape\(translate\(info\.desc \|\| ''\)\)\}/);
  const css = fs.readFileSync(path.join(root, 'editor-core/scenario/scenario-editor.css'), 'utf8');
  assert.match(css, /#add-component-menu \.context-menu-item span \{[^}]*overflow-wrap: anywhere/);
});
