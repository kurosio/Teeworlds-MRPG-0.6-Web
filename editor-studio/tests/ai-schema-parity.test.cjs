'use strict';
// AI-контракт сценариев не должен расходиться с реестром редактора:
//   • editor-core/forms/registry.js — что показывает редактор;
//   • api/ai-schema.php — что AI видит в get_schema (поля компонентов);
//   • api/ai-scenario-guide.php — каталог компонентов для AI;
//   • api/scenario-files.php — канонический список типов сервера.
// Исторически проверка существовала только для spawn_mobs/mob_condition и
// только при наличии PHP CLI, поэтому camera/sound/cinematic и voting-режим
// choice незаметно выпали из AI-документации. Этот тест проверяет все типы
// текстовым парсингом и работает без PHP.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { coreSource } = require('./helpers/core-file.cjs');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

function loadSchemas() {
  const dom = new JSDOM('<main></main>', { runScripts: 'outside-only' });
  const w = dom.window;
  for (const file of ['localization/index.js', 'localization/lang_ru.js']) w.eval(read(file));
  for (const file of ['registry.js', 'utils.js', 'defaults.js', 'field-renderer.js']) {
    w.eval(coreSource(file));
  }
  return w.EditorCore.schemas;
}

// Поля, которые реестр добавляет каждому компоненту: документируются один раз
// в shared-тексте ai-schema, а не в каждом блоке.
const UNIVERSAL = new Set(['execution_time', 'execution_time_s', 'at']);

function componentFieldsFunction(php) {
  const start = php.indexOf('function ai_schema_scenario_component_fields()');
  const end = php.indexOf('function ai_schema_scenario_definitions()');
  assert.ok(start !== -1 && end > start, 'ai_schema_scenario_component_fields not found');
  return php.slice(start, end);
}

function extractBlock(body, type) {
  const start = body.indexOf(`'${type}' =>`);
  if (start === -1) return null;
  const rest = body.slice(start + 10);
  const m = rest.match(/\n {8}'[a-z_]+' =>/);
  return m ? body.slice(start, start + 10 + m.index) : body.slice(start);
}

function documentedKeys(block) {
  const keys = new Set();
  if (!block) return keys;
  for (const m of block.matchAll(/'([A-Za-z0-9_\/| ]+)'\s*=>/g)) {
    const k = m[1].trim();
    if (k.includes('/')) k.split('/').forEach(x => keys.add(x.trim()));
    else if (k.includes('|')) k.split('|').forEach(x => keys.add(x.trim()));
    else keys.add(k);
  }
  return keys;
}

test('ai-schema documents every registry field of every component', () => {
  const schemas = loadSchemas();
  const body = componentFieldsFunction(read('api/ai-schema.php'));
  const shared = (body.match(/'shared'\s*=>\s*'([^']+)'/) || [])[1] || '';
  assert.ok(shared, 'shared field description exists');
  const sharedHas = k => new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(shared);

  const problems = [];
  for (const [type, schema] of Object.entries(schemas.componentSchemas)) {
    const block = extractBlock(body, type);
    if (!block) {
      problems.push(`${type}: no ai-schema block`);
      continue;
    }
    const keys = documentedKeys(block);
    const isDoc = k => keys.has(k) || sharedHas(k);
    for (const [k, f] of Object.entries(schema.fields || {})) {
      if (f.showWhen === false || k.startsWith('_')) continue;
      if (!isDoc(k)) problems.push(`${type}.${k} is not documented in ai-schema`);
    }
    for (const lt of schema.linkTargets || []) {
      if (!isDoc(lt)) problems.push(`${type}.${lt} (link target) is not documented in ai-schema`);
    }
    const walkNested = (flds, prefix) => {
      for (const [k, f] of Object.entries(flds || {})) {
        if (!f || UNIVERSAL.has(k) || k.startsWith('_')) continue;
        if (f.type === 'object' && f.fields) { walkNested(f.fields, `${prefix}${k}.`); continue; }
        if (f.itemFields) { walkNested(f.itemFields, `${prefix}${k}[].`); continue; }
        if (!new RegExp(`\\b${k}\\b`).test(block) && !sharedHas(k)) {
          problems.push(`${type}: nested field ${prefix}${k} is not mentioned in ai-schema`);
        }
      }
    };
    walkNested(schema.fields, '');
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

test('ai-schema publishes the seconds-alias fields and cutscene groups for every component', () => {
  const php = read('api/ai-schema.php');
  const body = componentFieldsFunction(php);
  const shared = (body.match(/'shared'\s*=>\s*'([^']+)'/) || [])[1] || '';
  for (const field of ['execution_time_s', 'pass_step_id']) {
    assert.match(shared, new RegExp(`\\b${field}\\b`), `shared documents ${field}`);
  }
  assert.ok(php.includes("'cutscene_groups'"), 'scenario definitions document cutscene_groups');
  for (const field of ['skippable', 'skip_mode', 'skip_to', 'invoke', 'awards']) {
    assert.ok(php.includes(`'${field}'`), `cutscene_groups documents ${field}`);
  }
  assert.ok(php.includes("'delay_s'"), 'step_fields documents delay_s');
});

test('scenario guide catalogue covers the registry with real field names', () => {
  const schemas = loadSchemas();
  const guide = read('api/ai-scenario-guide.php');
  const start = guide.indexOf('function ai_scenario_guide_components()');
  assert.ok(start !== -1, 'ai_scenario_guide_components not found');
  const segment = guide.slice(start, guide.indexOf('\nfunction ', start + 50));

  const entries = new Map();
  const starts = [...segment.matchAll(/\n {8}'([a-z_]+)' => \[/g)];
  starts.forEach((m, i) => {
    const from = m.index + m[0].length;
    const to = i + 1 < starts.length ? starts[i + 1].index : segment.length;
    entries.set(m[1], segment.slice(from, to));
  });
  assert.ok(entries.size >= 40, `parsed guide entries (got ${entries.size})`);

  const registryTypes = Object.keys(schemas.componentSchemas).sort();
  assert.deepEqual([...entries.keys()].sort(), registryTypes, 'one guide entry per registered component');

  const problems = [];
  for (const [type, entryBody] of entries) {
    const fieldsMatch = entryBody.match(/'fields'\s*=>\s*\[([^\]]*)\]/);
    if (!fieldsMatch) { problems.push(`${type}: guide entry without fields list`); continue; }
    const registryFields = Object.keys(schemas.componentSchemas[type].fields || {});
    for (const name of fieldsMatch[1].matchAll(/'([a-z_]+)'/g)) {
      if (!registryFields.includes(name[1])) problems.push(`${type}.${name[1]}: guide field is not a registry field`);
    }
  }
  assert.deepEqual(problems, [], problems.join('\n'));
});

test('server known component types match the registry exactly', () => {
  const schemas = loadSchemas();
  const php = read('api/scenario-files.php');
  const seg = php.slice(
    php.indexOf('function scenario_known_component_types()'),
    php.indexOf('function scenario_component_aliases()'),
  );
  const known = [...seg.matchAll(/^\s*'([a-z_]+)',$/gm)].map(m => m[1]).sort();
  assert.deepEqual(known, Object.keys(schemas.componentSchemas).sort());
});
