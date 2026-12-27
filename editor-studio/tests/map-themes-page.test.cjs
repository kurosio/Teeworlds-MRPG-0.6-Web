const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const page = fs.readFileSync(path.join(root, 'map-themes-editor.html'), 'utf8');
const api = fs.readFileSync(path.join(root, 'api/map-theme.php'), 'utf8');
const dbCore = fs.readFileSync(path.join(root, 'api/db-core.php'), 'utf8');
const lib = fs.readFileSync(path.join(root, 'api/map-theme-lib.php'), 'utf8');
const templateLib = fs.readFileSync(path.join(root, 'api/map-template-lib.php'), 'utf8');
const styles = fs.readFileSync(path.join(root, 'editor-core/theme/editor-template.css'), 'utf8');
const layoutStyles = fs.readFileSync(path.join(root, 'editor-core/maps/map-themes-layout.css'), 'utf8');

test('new rules survive normalization and quad vertex color alpha controls serialize', () => {
  assert.match(page, /current\.rules\.push\(\{type:'tiles'\}\)/);
  assert.match(page, /data-quad-alpha=/);
  assert.match(page, /data-quad-alpha="\$\{index\}"/);
  assert.match(page, /map_theme_normalize_rule/);
});

test('rule layer choices retain group filtering and show map-preview draw order', () => {
  assert.match(page, /layer\.group === groupName/);
  assert.match(page, /!excludedLayer\(layer\)/);
  assert.match(page, /function visualLayerLabel\(layer, position, includeKind = true\)/);
  assert.match(page, /return `#\$\{position\} · \$\{groupName\} \/ \$\{layerName\}/);
  assert.match(page, /value = `@ordinal:\$\{Number\(layer\.ordinal\)\}`/);
  assert.match(page, /Page\.esc\(visualLayerLabel\(layer, index \+ 1\)\)/);
  assert.match(page, /positionByOrdinal = new Map\(layers\.map\(\(layer, index\) => \[Number\(layer\.ordinal\), index \+ 1\]\)\)/);
  assert.match(page, /renderLayer\(layer, excluded\)/);
  assert.match(page, /visualLayerLabel\(layer, position, false\)/);
  assert.doesNotMatch(page, /const seen = new Set\(\)/);
  assert.match(page, /Layer options are numbered in the map preview draw order/);
  assert.match(page, /select\.innerHTML=ruleLayerOptions\(group/);
  assert.match(lib, /'layerOrdinal'/);
  assert.match(lib, /\(int\)\$rule\['layerOrdinal'\] !== \(int\)\$layer\['ordinal'\]/);
  assert.match(page, /@ordinal:\\d\+/);
  assert.match(page, /out\.layerOrdinal=Number\(layerChoice\.slice\(9\)\)/);
  assert.match(page, /layers\.map\(\(\{ layer, index \}\) =>/);
});


test('saved themes can attach template plugins and run them before style rules', () => {
  assert.match(page, /id="theme-plugins"/);
  assert.match(page, /current\.plugins = \[\.\.\.\(current\.plugins \|\| \[\]\), \{id: currentTemplate\.id, position, layerOrdinal:/);
  assert.match(page, /plugins:current\.plugins\|\|\[\]/);
  assert.match(page, /if \(previewDraft\) \{[\s\S]*?body\.theme = payload;[\s\S]*?\} else \{[\s\S]*?api\('save-theme'/);
  assert.match(api, /if \(is_array\(\$themeInput\)\)[\s\S]*?map_theme_preview_png_loader/);
  assert.match(lib, /function map_theme_preview_png_loader/);
  assert.match(page, /if \(requestAction === 'preview' && result\.preview_url\)[\s\S]*?mapPreview\.setMap/);
  assert.match(api, /map_theme_resolve_plugins\(\$theme\['plugins'\] \?\? \[\]\)/);
  assert.match(api, /map_theme_build\([\s\S]*?\$resolvedPlugins(?:,|\))/);
  assert.match(lib, /map_template_apply_bytes\(\$sourceBytes/);
  assert.match(lib, /map_theme_apply_model\(\$target, \$themeForMergedMap/);
  assert.match(lib, /'plugins' => \$theme\['plugins'\]/);
  assert.match(page, /draggable="true" data-plugin-index="\$\{index\}"/);
  assert.match(page, /data-move-plugin="up"/);
  assert.match(page, /addEventListener\('drop'/);
  assert.match(page, /current\.plugins\.splice\(to, 0, plugin\)/);
  assert.match(lib, /foreach \(array_reverse\(\$plugins\) as \$priorityIndex => \$plugin\)/);
  assert.match(lib, /\$replaceNamedAssets = \$priorityIndex === count\(\$plugins\) - 1/);
  assert.match(lib, /map_template_apply_bytes\(\$sourceBytes,[\s\S]{0,240}\$replaceNamedAssets, \$protectedImageCount, \$protectedEnvelopeCount, count\(\$baselineAssets\['sounds'\]\)\)/);
});

test('theme exclusions are removed before template insertion and cannot target shifted template layers', () => {
  const build = lib.slice(lib.indexOf('function map_theme_build('), lib.indexOf('// ── State, locks, backups'));
  assert.ok(build.indexOf('map_theme_remove_visual_exclusions($sourceModel') < build.indexOf('map_template_apply_bytes($sourceBytes'));
  assert.ok(build.indexOf('map_template_apply_bytes($sourceBytes') < build.indexOf('map_theme_apply_model($target, $themeForMergedMap, $pngLoader, [], [])'));
  assert.match(build, /\$originalToCurrent\[\$originalOrdinal\] \+= \$inserted/);
  assert.match(build, /\$themeForMergedMap = \$theme/);
  assert.match(build, /\$rule\['layerOrdinal'\] = \$originalToCurrent\[\$baselineOrdinal\] \?\? -1/);
  assert.ok(build.indexOf('$themeForMergedMap') < build.indexOf('map_theme_apply_model($target, $themeForMergedMap'));
});

test('world controls have apply, preview, and reset in order and mark the applied theme', () => {
  const applyButton = page.indexOf('id="apply"');
  const previewButton = page.indexOf('id="preview"');
  const resetButton = page.indexOf('id="revert"');
  assert.ok(applyButton >= 0 && previewButton > applyButton && resetButton > previewButton);
  assert.match(page.slice(applyButton, previewButton), /data-i18n="Apply theme"/);
  assert.match(page.slice(previewButton, resetButton), /data-i18n="Preview changes"/);
  assert.match(page.slice(resetButton), /data-i18n="Reset preview"/);
  assert.match(page, /id="theme-active-indicator"/);
  assert.match(page, /Currently applied: \{0\}/);
  assert.match(page, /theme\.id === activeThemeId \? activeSuffix/);
});

test('Base is always listed, defaults for unthemed maps, previews baseline, and apply routes to revert', () => {
  assert.match(page, /option value="\$\{BASE_THEME_ID\}"\>\$\{t\('Base — original map'\)\}/);
  assert.match(page, /r\.data\.state\?\.\[String\(id\)\]\?\.theme/);
  assert.match(page, /baseSelected = selected === null/);
  assert.match(page, /action === 'apply' && baseSelected \? 'revert' : action/);
  assert.match(page, /if \(requestAction === 'preview' && result\.preview_url\)/);
});

test('reverting the applied map theme restores baseline without deleting its saved preset', () => {
  assert.match(page, /id="revert"[^>]*data-i18n="Reset preview"/);
  assert.match(page, /\$\('revert'\)\.addEventListener\('click',\(\)=>operate\('revert'\)\)/);
  assert.match(api, /if \(\$isRevert\) \{[\s\S]*?\$kept\['mapsSha256'\] = \$newHash/);
  assert.match(api, /\$result = map_theme_build\(\$currentBytes, \$baseline, \$theme/);
  assert.match(page, /api\('delete-theme'/);
});

test('group and layer exclusions are saved per world, removed on apply, and template positions are per template', () => {
  assert.match(page, /id="layer-exclusions"/);
  assert.match(page, /Map structure is unavailable\. Exclusions will appear after the map loads successfully\./);
  assert.match(page, /groupOrdinal === null \|\| layer\.groupOrdinal === undefined \? null : Number\(layer\.groupOrdinal\)/);
  assert.match(page, /layer\.groupOrdinal !== null && layer\.groupOrdinal !== undefined && Number\(layer\.groupOrdinal\) === ordinal/);
  assert.match(page, /save-exclusions/);
  assert.match(page, /templatePlacements\[currentTemplate\.id\]/);
  // Размещение шаблона на слое запоминается через общий помощник хранилища.
  assert.match(page, /templatePlacements\[currentTemplate\.id\][\s\S]*?Page\.storage\.writeJson/);
  assert.match(api, /if \(\$action === 'save-exclusions'\)/);
  assert.match(api, /exclude_groups/);
  assert.match(lib, /map_theme_remove_visual_exclusions/);
  assert.match(lib, /\$isExcluded\(\$layer\)/);
  assert.match(page, /exclude_layers:\s*exclusions\.layers/);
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

test('map preview sticks only inside the workspace and the template block remains below it', () => {
  assert.match(page, /<div class="map-theme-workspace">[\s\S]*?class="editor-panel-card map-theme-map-card"[\s\S]*?class="editor-panel-card map-theme-form-card"[\s\S]*?<div class="editor-panel-card map-template-card"/);
  assert.match(layoutStyles, /\.map-theme-workspace\{display:grid;grid-template-columns:minmax\(320px,\.78fr\) minmax\(0,1\.22fr\)/);
  assert.match(layoutStyles, /\.map-theme-map-card\{position:sticky;top:12px/);
  assert.match(layoutStyles, /@media\(max-width:1180px\)\{[\s\S]*?\.map-theme-map-card\{position:static/);
  assert.match(layoutStyles, /\.map-template-card\{grid-row:auto/);
});

test('map themes page loads the shared editor model and theme', () => {
  assert.match(page, /<body class="editor-theme" data-editor="map-themes">/);
  assert.match(page, /<script src="editor-core\/(?:[a-z]+\/)?map-themes\.js"><\/script>(?:\s*<script src="editor-core\/(?:[a-z]+\/)?map-templates\.js"><\/script>)?\s*<script>/);
  assert.match(page, /EditorCore\.MapThemes/);
});

test('map preview uses a generated map file, not the unchanged source map', () => {
  assert.match(page, /result\.preview_url/);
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
  // rejects oversized files before reading them into memory.
  assert.match(page, /if\(file\.size>4\*1024\*1024\)\{say\(t\('PNG image is too large \(max 4 MB\)\.'\)\)/);
  assert.doesNotMatch(page, /PNG snapshot is too large/);
});

test('replacing an external mapres image embeds its replacement texture', () => {
  assert.match(lib, /map_theme_payload_put_u32\(\$payload, 12, 0\)/);
  assert.match(lib, /Replacing a mapres\/external image must clear External/);
});

test('theme editor shows a persistent optimized-base prompt and refreshes only the installed preset', () => {
  assert.match(page, /id="theme-refresh-notice"[^>]*hidden/);
  assert.match(page, /id="theme-refresh"[^>]*data-i18n="Rebuild applied theme"/);
  assert.match(page, /mapInfo\?\.themeRefreshRequired \?\? mapInfo\?\.state\?\.themeRefreshRequired/);
  assert.match(page, /api\('refresh', \{ method: 'POST', body: \{ action: 'refresh', world, theme, base_sha256: hash \} \}\)/);
  assert.match(api, /\$refreshOnly/);
  assert.match(api, /\$saved = \$entryBefore\['exclusions'\]/);
});

test('apply asks for a short summary of consequences and marks an unsaved draft', () => {
  // Сводка перед применением: мир, тема, объём изменений и точка возврата.
  assert.match(page, /function applySummaryText\(\)/);
  for (const key of ['World: {0}', 'Theme: {0}', 'Textures: {0} · Layer rules: {1}',
    'Excluded groups: {0} · Excluded layers: {1}',
    'The current map is saved as a baseline: you can undo the theme with “Reset preview”.',
    'The theme installed on this map will be replaced.']) {
    assert.ok(page.includes(key), `в сводке нет строки «${key}»`);
  }
  assert.match(page, /if \(requestAction === 'apply'\) \{[\s\S]*?await Page\.confirm\(applySummaryText\(\)/);
  assert.match(page, /title: t\('Apply the theme to this map\?'\)/);

  // Черновик пресета: статус «Изменено — не сохранено» до сохранения.
  assert.match(page, /id="theme-status"[^>]*role="status" aria-live="polite"/);
  assert.match(page, /badge\.textContent = themeDirty \? t\('Modified — not saved'\) : ''/);
  assert.match(page, /\$\('theme-form'\)\.addEventListener\('input', \(\) => setThemeDirty\(true\)\)/);
  assert.match(page, /setThemeDirty\(false\);[\s\S]*?await refreshThemes\(theme\.id\)/);
  assert.match(styles, /\.map-theme-badge--status\[data-state="dirty"\]/);
});

test('base map and preview result can be compared without a second renderer', () => {
  assert.match(page, /id="preview-base-mode"[^>]*aria-pressed="true"/);
  assert.match(page, /id="preview-result-mode"[^>]*aria-pressed="false"[^>]*disabled/);
  assert.match(page, /let baseMapOptions = null;\s*let previewMapOptions = null;/);
  // Базовая карта запоминается при загрузке мира, результат — после preview.
  assert.match(page, /baseMapOptions = \{[\s\S]*?previewMapOptions = null;[\s\S]*?mapPreview\.setMap\(baseMapOptions\)/);
  assert.match(page, /previewMapOptions = \{[\s\S]*?mapPreview\.setMap\(previewMapOptions\)/);
  // Переключение не делает новых запросов: просто показывает сохранённый вариант.
  assert.match(page, /function showMapVersion\(kind\) \{[\s\S]*?mapPreview\.setMap\(options\)/);
  assert.match(page, /\$\('preview-base-mode'\)\?\.addEventListener\('click', \(\) => showMapVersion\('base'\)\)/);
  assert.match(page, /\$\('preview-result-mode'\)\?\.addEventListener\('click', \(\) => showMapVersion\('preview'\)\)/);
  assert.match(styles, /\.map-theme-preview-switch\{display:flex/);
});

test('excluded resources have category controls, persist by world, and are passed to map building', () => {
  assert.match(page, /data-exclude-asset/);
  assert.match(page, /t\('Excluded'\)/);
  assert.match(page, /exclude_assets: exclusions\.assets/);
  assert.match(page, /saved\.assets\?\.images/);
  assert.match(api, /exclude_assets/);
  assert.match(api, /\$entry\['exclusions'\].*assets/s);
  assert.match(api, /\$entryBefore\['exclusions'\]\['assets'\]/);
  assert.match(lib, /function map_theme_remove_resource_exclusions/);
});

test('DDNet animation names and quad envelope references use the actual map item layout', () => {
  // Envelope names decode through the shared DDNet name reader.
  assert.match(lib, /'name' => map_theme_envelope_name\(\$payload\)/);
  assert.match(templateLib, /map_theme_envelope_name\(/);
  assert.match(templateLib, /\$quadCount \* 152/);
  assert.match(templateLib, /map_theme_remap_quad_envelopes\(/);
  assert.match(templateLib, /usort\(\$ordered,[\s\S]*?\$a\['start'\] <=> \$b\['start'\]/);
  assert.doesNotMatch(templateLib, /\$quadCount \* 104|\$q \* 104|foreach \(\[88, 96\] as \$offset\)/);
  assert.match(lib, /\$quadCount \* 152/);
  assert.match(lib, /\$base = \$q \* 152/); // shared helper stride (152-byte CQuad)
  assert.match(lib, /foreach \(\[MAP_QUAD_POS_ENV_OFFSET, MAP_QUAD_COLOR_ENV_OFFSET\] as \$offset\)/);
});

test('API JSON preserves map metadata responses with legacy non-UTF-8 names', () => {
  assert.match(dbCore, /JSON_UNESCAPED_UNICODE \| JSON_INVALID_UTF8_SUBSTITUTE \| JSON_THROW_ON_ERROR/);
});

test('map theme world lookup does not depend on mysqli mysqlnd get_result support', () => {
  const worldLookup = api.match(/function map_theme_world_map[\s\S]*?function map_theme_baseline_file/)?.[0] || '';
  assert.match(worldLookup, /bind_result\(\$path\)/);
  assert.match(worldLookup, /\$stmt->fetch\(\)/);
  assert.doesNotMatch(worldLookup, /\$stmt->get_result\(\)/);
});

test('base preview loads the saved baseline and can open it in the tile editor', () => {
  assert.match(page, /new URL\('api\/map-theme\.php', document\.baseURI\)/);
  assert.doesNotMatch(page, /new URL\('\.\.\/\.\.\/api\/map-theme\.php'/);
  assert.match(page, /baselineUrl\.searchParams\.set\('action', 'baseline-file'\)/);
  assert.match(page, /url: baselineUrl\.href/);
  assert.match(page, /id="edit-base-map"/);
  assert.match(page, /picker\.searchParams\.set\('baselineEdit', '1'\)/);
  assert.match(page, /new URL\(result\.preview_url, document\.baseURI\)\.href/);
  assert.match(api, /\$action === 'baseline-file'[\s\S]*?map_theme_ensure_baseline/);
  const picker = fs.readFileSync(path.join(__dirname, '../vendor/ddnet-map/picker.js'), 'utf8');
  assert.match(picker, /qs\.get\('baselineEdit'\) === '1'[\s\S]*?searchParams\.set\('baseline', '1'\)/);
});

test('standalone base-map editor returns Apply and Cancel to its same-origin opener', () => {
  const picker = fs.readFileSync(path.join(__dirname, '../vendor/ddnet-map/picker.js'), 'utf8');
  assert.match(page, /baseMapEditorWindow = window\.open\(picker\.href, '_blank'\)/);
  assert.match(page, /event\.source !== baseMapEditorWindow/);
  assert.match(page, /data\.editSession !== baseMapEditorSession/);
  assert.match(page, /data\.type === 'editor-map:apply'[\s\S]*?loadMap\(\)/);
  assert.match(picker, /window\.opener\.postMessage\(payload, window\.location\.origin\)/);
  assert.match(picker, /editSession/);
  assert.match(picker, /window\.close\(\)/);
});

test('stale applied themes generate persistent universal editor notices from baseline hashes', () => {
  const loader = fs.readFileSync(path.join(root, 'editor-core/page-loader.js'), 'utf8');
  const notifications = fs.readFileSync(path.join(root, 'editor-core/foundation/system-notifications.js'), 'utf8');
  assert.match(loader, /editor-core\/(?:[a-z]+\/)?system-notifications\.js/);
  assert.match(api, /function map_theme_refresh_pending[\s\S]*?hash_file\('sha256', \$file\)[\s\S]*?appliedBaselineSha256/);
  assert.match(api, /'appliedBaselineSha256' => hash\('sha256', \(string\)\$baseline\)/);
  assert.match(api, /\$action === 'notifications'[\s\S]*?map_theme_notifications_payload/);
  assert.match(api, /kind'=>'theme-base-outdated'/);
  assert.match(api, /map-themes-editor\.html\?world=/);
  assert.match(notifications, /window\.setInterval\(refresh, 60000\)/);
  assert.match(notifications, /bulk-update-maps/);
  assert.match(notifications, /bulk-rebuild-themes/);
  assert.match(api, /function map_theme_bulk_repair/);
  assert.match(api, /'mapsSha256'/);
  assert.match(notifications, /Map theme needs rebuilding/);
  assert.match(notifications, /target = '_blank'/);
  assert.doesNotMatch(notifications, /setTimeout\([^)]*remove/);
  // Одна копия на окно: в iframe-вкладке шелл уже показывает уведомление,
  // а высота врезки компенсируется внутри не скроллящейся оболочки.
  assert.match(notifications, /window\.top !== window\.self/);
  assert.match(notifications, /has-system-notices/);
  assert.match(notifications, /--system-notices-h/);
  const noticesCss = fs.readFileSync(path.join(root, 'editor-core/foundation/system-notifications.css'), 'utf8');
  assert.match(noticesCss, /body\.has-system-notices \.studio-app/);
});

test('optimizer uses mirrored baseline and synchronizes its hash so installed themes go stale', () => {
  const optimizer = fs.readFileSync(path.join(__dirname, '../api/map-optimizer.php'), 'utf8');
  assert.match(optimizer, /function map_optimizer_api_baseline_path[\s\S]*?map_shared_baseline_file_for_map/);
  assert.match(optimizer, /map_shared_write_baseline_if_missing\(\$baselinePath/);
  assert.match(optimizer, /\$state\['worlds'\]\[\$key\]\['baselineSha256'\] = \$job\['result'\]\['sha256'\]/);
  assert.match(api, /appliedBaselineSha256/);
});

test('mirrored theme baseline is immutable and clean revert restores its exact bytes', () => {
  const shared = fs.readFileSync(path.join(__dirname, '../api/map-shared.php'), 'utf8');
  assert.match(api, /function map_theme_ensure_baseline/);
  assert.match(shared, /function map_shared_write_baseline_if_missing[\s\S]*?if \(file_exists\(\$destination\)\) return false/);
  assert.match(shared, /function map_shared_materialize_map_from_baseline[\s\S]*?ddnet_map_resolve\(\$baselineRoot, \$relative\)[\s\S]*?file_exists\(\$destination\)/);
  assert.match(api, /map_shared_materialize_map_from_baseline\(\$relative\)/);
  assert.match(api, /function map_theme_baseline_file[\s\S]*?map_shared_baseline_file_for_map/);
  assert.match(api, /map_shared_is_baseline_map_file\(\$file\)[\s\S]*?map_path_invalid/);
  const action = api.slice(api.indexOf('function map_theme_world_action'), api.indexOf('// ── Routing'));
  assert.match(action, /map_theme_atomic_replace\(\$file, \$newBytes\)/);
  assert.doesNotMatch(action, /map_theme_atomic_replace\(map_theme_baseline_file/);
  assert.match(shared, /True when a resolved map path points inside maps\/baseline/);
  assert.match(lib, /\$theme === null && \$useBaseline && !\$gameplayChanged[\s\S]*?\(string\)\$baselineBytes/);
  assert.match(api, /map_theme_backup\(\$backupDir, \$worldId, \$info\['relative'\], \$currentBytes\)/);
  assert.match(api, /'appliedBaselineSha256' => hash\('sha256', \(string\)\$baseline\)/);
  assert.match(api, /function map_theme_bulk_repair[\s\S]*?rebuild-themes[\s\S]*?update-maps/);
});

test('sounds are an excludable asset category with readable names', () => {
  assert.match(page, /category\('sounds', t\('Sounds'\), mapInfo\?\.sounds \|\| \[\]/);
  assert.match(api, /'sounds' => \$normalize\(\$body\['exclude_assets'\]\['sounds'\] \?\? \[\]\)/);
  assert.match(lib, /'kind' => 'sounds'/);
  assert.match(lib, /ddnet_i32\(\$payload, 8\)/);
  assert.match(templateLib, /\$soundOrdinalMap\[/);
  assert.match(templateLib, /'sounds_skipped_missing' => \$skippedMissingSounds/);
});
