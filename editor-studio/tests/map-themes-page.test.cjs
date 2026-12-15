const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const page = fs.readFileSync(path.join(root, 'map-themes-editor.html'), 'utf8');
const api = fs.readFileSync(path.join(root, 'api/map-theme.php'), 'utf8');
const lib = fs.readFileSync(path.join(root, 'api/map-theme-lib.php'), 'utf8');

test('new rules survive normalization and quad vertex color alpha controls serialize', () => {
  assert.match(page, /current\.rules\.push\(\{type:'tiles'\}\)/);
  assert.match(page, /data-quad-alpha=/);
  assert.match(page, /data-quad-alpha="\$\{index\}"/);
  assert.match(page, /map_theme_normalize_rule/);
});

test('layer choices are filtered by the selected rule group', () => {
  assert.match(page, /layer\.group===r\.group/);
  assert.match(page, /filter\(layer=>!excludedLayer\(layer\)&&\(!group\|\|layer\.group===group\)\)/);
  assert.match(page, /filter\(layer=>!excludedLayer\(layer\)&&\(!r\.group\|\|layer\.group===r\.group\)\)/);
});


test('group and layer exclusions are saved per world, removed on apply, and template positions are per template', () => {
  assert.match(page, /id="layer-exclusions"/);
  assert.match(page, /save-exclusions/);
  assert.match(page, /templatePlacements\[currentTemplate\.id\]/);
  assert.match(page, /save-placement/);
  assert.match(api, /if \(\$action === 'save-exclusions'\)/);
  assert.match(api, /exclude_groups/);
  assert.match(lib, /map_theme_remove_visual_exclusions/);
  assert.match(lib, /\$isExcluded\(\$layer\)/);
  assert.match(page, /exclude_layers:exclusions\.layers/);
});

test('render sanitizes persisted theme and map rows before reading names', () => {
  assert.match(page, /current = Core\.normalizeTheme\(current \|\| Core\.emptyTheme\(\)\)/);
  assert.match(page, /filter\(image => image && typeof image === 'object'/);
});

test('themes are listed, saved, and loaded in the selected world scope', () => {
  assert.match(page, /action=list&world=\$\{encodeURIComponent\(id\)\}/);
  assert.match(page, /body:\{action:'save-theme',world:Number\(\$\('world'\)\.value\),theme\}/);
  assert.match(api, /function map_theme_world_themes_dir/);
  assert.match(api, /map_theme_list\(map_theme_world_themes_dir\(\$worldId\)\)/);
});

test('map themes page loads the shared editor model and theme', () => {
  assert.match(page, /<body class="editor-theme" data-editor="map-themes">/);
  assert.match(page, /<script src="editor-core\/map-themes\.js"><\/script>(?:\s*<script src="editor-core\/map-templates\.js"><\/script>)?\s*<script>/);
  assert.match(page, /EditorCore\.MapThemes/);
});

test('map preview uses a generated map file, not the unchanged source map', () => {
  assert.match(page, /d\.preview_url/);
  assert.match(api, /'preview-file'/);
  assert.match(api, /'preview_url' => 'api\/map-theme\.php\?action=preview-file&token='/);
});

test('rules support saved names, collapse, reordering, replacement textures and per-vertex quad colors', () => {
  assert.match(page, /data-field="name" maxlength="80"/);
  assert.match(page, /data-toggle aria-expanded/);
  assert.match(page, /data-field="image"/);
  assert.match(page, /data-rule-body/);
  assert.match(page, /data-move="up"/);
  assert.match(page, /data-quad-color=/);
  assert.match(lib, /quadColors/);
  assert.match(lib, /layer\.quad_colors/);
});

test('texture rows select map textures and upload PNG replacements', () => {
  assert.match(page, /data-existing-texture/);
  assert.match(page, /Upload replacement PNG/);
  assert.doesNotMatch(page, /data-image-pick/);
});

test('texture replacement and thumbnail uploads both enforce the 4 MB PNG cap', () => {
  // Server caps uploads at MAP_THEME_MAX_IMAGE_BYTES (4 MiB); the client cap
  // rejects oversized files before reading them into memory, in each of the
  // two upload paths (thumbnails and texture replacement).
  assert.match(page, /if\(file\.size>4\*1024\*1024\)\{say\(t\('PNG image is too large \(max 4 MB\)\.'\)\)/);
  assert.match(page, /if \(file\.size > 4 \* 1024 \* 1024\) \{ templateStatus\(t\('PNG snapshot is too large \(max 4 MB\)\.'\)\); return false; \}/);
});

test('replacing an external mapres image embeds its replacement texture', () => {
  assert.match(lib, /map_theme_payload_put_u32\(\$payload, 12, 0\)/);
  assert.match(lib, /Replacing a mapres\/external image must clear External/);
});
