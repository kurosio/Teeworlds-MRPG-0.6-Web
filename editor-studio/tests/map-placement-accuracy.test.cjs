'use strict';

/**
 * tests/map-placement-accuracy.test.cjs — visual-aware placement model.
 *
 * Regression for the bug report "the AI picked a spot for an NPC, and in game the
 * NPC stood half-hidden inside crates": a position can pass every collision check
 * and still be visually broken, because the map's FRONT tile layer (and any
 * world-aligned foreground visual tile layer) is drawn *after* characters.
 *
 * This file is the fast static part (wiring, schema, docs). The behavioural part
 * renders the fixture through the wasm PHP runtime and lives in
 * tests/map-placement-accuracy.mjs (`npm run test:placement`), because that runtime
 * needs an explicit process.exit like tests/php-harness.mjs.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('модули анализа карт разделены по границам ответственности', () => {
  const readIf = (rel) => read(rel);
  const analysis = read('api/map-analysis.php');
  for (const module of ['map-tiles', 'map-visual', 'map-geometry', 'map-structures', 'map-world-objects']) {
    const source = readIf(`api/${module}.php`);
    assert.match(source, /^<\?php\ndeclare\(strict_types=1\);/, `${module} должен быть модулем PHP`);
    assert.match(analysis, new RegExp(`require_once __DIR__ \\. '/${module}\\.php';`),
      `map-analysis должен подключать ${module}`);
  }
  // Tile vocabulary knows no bytes and no database.
  const tiles = read('api/map-tiles.php');
  assert.ok(!tiles.includes('ddnet_read_data_block('), 'map-tiles не должен читать данные карты');
  assert.ok(!tiles.includes('mysqli'), 'map-tiles не должен знать о БД');
  // Geometry works on bitmaps only.
  const geometry = read('api/map-geometry.php');
  assert.ok(!geometry.includes('mysqli'), 'map-geometry не должен знать о БД');
  assert.ok(!geometry.includes('file_get_contents('), 'map-geometry не должен читать файлы');
  // The DB access lives in exactly one module.
  const objects = read('api/map-world-objects.php');
  assert.match(objects, /mysqli/, 'map-world-objects — единственный модуль с БД');
  assert.ok(!objects.includes('ddnet_parse_full_map('), 'map-world-objects не должен парсить карту');
  // The visual scan owns the coverage masks and the "is this layer drawn" rule.
  const visual = read('api/map-visual.php');
  assert.match(visual, /'sparse_mask' => \$sparseMask/, 'visual scan должен отдавать sparse_mask');
  assert.match(visual, /function ai_map_front_layer_rendered/, 'нужна проверка отрисовки front-слоя');
  assert.match(visual, /\$rendered = \(int\)\(\$layer\['image_index'\] \?\? -1\) >= 0;/,
    'слой без тайлсета не рисуется и не может ничего закрывать');
});

test('модель размещения подключена к анализу карт, API, MCP и документации', () => {
  const placement = read('api/map-placement.php');
  const analysis = read('api/map-analysis.php');
  const checker = read('api/placement.php');

  assert.match(analysis, /require_once __DIR__ \. '\/map-placement\.php';/, 'map-analysis должен подключать map-placement');
  assert.match(placement, /const AI_DECOR_FRONT_TILE = 0x01;/, 'front-слой должен иметь свой бит декора');
  assert.match(placement, /function ai_map_build_decor_map/, 'нужна функция построения карты декора');
  assert.match(placement, /function ai_map_placement_evaluate/, 'нужна оценка точки с учётом видимости');
  assert.match(placement, /function ai_map_placement_search/, 'нужен ранжированный поиск чистых точек');
  assert.match(placement, /'placement_covered_by_front_layer'/, 'код предупреждения о перекрытии front-слоем');
  assert.match(placement, /const AI_DECOR_SPARSE_TILES = 0x08;/, 'дoodad-слои должны иметь отдельный бит');
  assert.match(checker, /'visual_clear' => !\$frontVisible && \(\$decor & 0x02\) === 0/,
    'placement_check должен определять видимость точки с учётом отрисовки front-слоя');
  assert.match(checker, /'front_rendered' => ai_map_front_layer_rendered\(\$parsed\)/,
    'контекст placement_check обязан знать, рисуется ли front-слой');
  assert.match(checker, /'alternatives' => \$alternatives/, 'placement_check должен предлагать чистые альтернативы');
  assert.match(checker, /ai_map_placement_search\(\$ctx\['placement_world'\]/, 'поиск ближайшей точки должен учитывать декор');

  // Кэш статического анализа обязан инвалидироваться, иначе новый декор-слой не появится.
  assert.match(analysis, /'_cache_ver' => 5,/, 'декор в бандле => версия кэша 5');

  const mcp = read('api/mcp.php');
  assert.match(mcp, /'kind' => \['type' => 'string', 'enum' => \['npc', 'quest_bot', 'mob', 'warehouse', 'quest_board', 'point'\]/, 'analyze_map должен принимать kind');
  assert.match(mcp, /FRONT layer/, 'описание инструментов должно объяснять front-слой');

  const openapi = JSON.parse(read('api/ai-openapi.json'));
  const params = openapi.paths['/api/ai.php'].get.parameters.map((p) => p.name);
  for (const name of ['kind', 'candidate_radius', 'candidate_limit', 'x', 'y']) {
    assert.ok(params.includes(name), `OpenAPI должен описывать параметр ${name}`);
  }

  const docs = read('AI_API.md');
  assert.match(docs, /point_check\.placement/, 'AI_API.md должен описывать блок placement');
  assert.match(docs, /placement_covered_by_front_layer/, 'AI_API.md должен объяснять предупреждение front-слоя');
  const onboarding = read('ai/index.php');
  assert.match(onboarding, /placement\.candidates|nearest_standable_point/, 'онбординг ИИ должен вести к чистым точкам');
});
