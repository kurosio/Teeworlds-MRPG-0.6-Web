<?php
// Map appearance themes for DDNet/Teeworlds .map files.
//
// Endpoint: api/map-theme.php (administrator only)
//   GET  ?action=list                       — themes, worlds, their theme state
//   GET  ?action=map&world=<ID>             — the map's visual structure for rules
//   GET  ?action=image&theme=<id>&file=<f>  — a PNG stored in a theme
//   POST ?action=save-theme                 — create/update a theme (JSON)
//   POST ?action=delete-theme               — delete a theme (JSON)
//   POST ?action=apply                      — apply a theme to a world's map
//   POST ?action=refresh                    — reload the installed theme from the updated base
//   POST ?action=revert                     — restore the pristine baseline map
//
// A theme changes appearance only: embedded texture PNGs, background colours,
// parallax/offsets of visual groups. Landscape and gameplay layers are checked
// byte-for-byte and gameplay edits made by api/map-edit.php are preserved.
// The immutable source map lives at maps/baseline/<relative map path>.
// Themes are applied only to the corresponding live maps/ file; optimizer and
// explicit baseline editing are separate write paths. Changed live maps are backed up.
declare(strict_types=1);
require_once __DIR__ . '/db-core.php';
require_once __DIR__ . '/map-datafile.php';
require_once __DIR__ . '/map-theme-lib.php';
require_once __DIR__ . '/map-template-lib.php';
require_once __DIR__ . '/map-shared.php';
require_once __DIR__ . '/map-optimizer-structure.php';

bootstrap_editor_api_roles([EDITOR_ROLE_ADMIN]);

const MAP_THEME_STATE_FILE = 'map-theme-state.json';

function map_theme_data_dir(): string
{
    return __DIR__ . '/../data';
}

function map_theme_resolve_plugins(array $plugins): array
{
    $root = map_theme_data_dir() . '/templates';
    $resolved = [];
    foreach ($plugins as $plugin) {
        $loaded = map_template_load($root, (string)$plugin['id']);
        if ($loaded === null) map_theme_http_fail('template_missing', 'Сохранённый в теме template-плагин не найден или повреждён: ' . (string)$plugin['id'], 404);
        $resolved[] = $plugin + ['sourceBytes' => $loaded['sourceBytes']];
    }
    return $resolved;
}

function map_theme_themes_dir(): string
{
    return map_theme_data_dir() . '/map-themes';
}

function map_theme_world_themes_dir(int $worldId): string
{
    if ($worldId < 0) {
        map_theme_http_fail('bad_world', 'Некорректный номер мира.', 400);
    }
    return map_theme_themes_dir() . '/worlds/' . $worldId;
}

function map_theme_state_path(): string
{
    return map_theme_data_dir() . '/' . MAP_THEME_STATE_FILE;
}

class MapThemeHttpException extends RuntimeException
{
    public function __construct(public string $codeName, string $message, public int $httpStatus)
    {
        parent::__construct($message);
    }
}

function map_theme_http_fail(string $code, string $message, int $status): never
{
    // Throw so writes can roll back even when a conflict is detected in a state callback.
    throw new MapThemeHttpException($code, $message, $status);
}

/**
 * World row + resolved local map file. Fails with clear HTTP codes; returns
 * `null` when the world has no map file (caller decides it is an error).
 *
 * @return array{worldId:int,path:string,file:string,relative:string}
 */
function map_theme_world_map(int $worldId, bool $requireWritable = true): array
{
    $mysqli = db_connect();
    $stmt = $mysqli->prepare('SELECT Path FROM tw_worlds WHERE ID = ? LIMIT 1');
    if ($stmt === false) {
        $mysqli->close();
        throw new EditorUserError('Не удалось найти путь карты мира.');
    }
    $stmt->bind_param('i', $worldId);
    if (!$stmt->execute()) {
        $stmt->close();
        $mysqli->close();
        throw new EditorUserError('Не удалось прочитать путь карты мира.');
    }
    // bind_result/fetch works on mysqli installations without mysqlnd too;
    // get_result() is not available on those builds and caused HTTP 500s for
    // every map-theme preview request.
    $path = null;
    if (!$stmt->bind_result($path)) {
        $stmt->close();
        $mysqli->close();
        throw new EditorUserError('Не удалось прочитать путь карты мира.');
    }
    $fetched = $stmt->fetch();
    $stmt->close();
    $mysqli->close();
    $relative = $fetched === true ? trim((string)$path) : '';
    if ($relative === '') {
        map_theme_http_fail('map_path_missing', 'У мира не задан файл карты.', 404);
    }
    $root = map_shared_maps_dir();
    if ($root === null) {
        map_theme_http_fail('map_remote_readonly', 'Оформление доступно только для локальной папки карт с правом записи; удалённый map-api пока доступен только для чтения.', 409);
    }
    $file = ddnet_map_resolve($root, $relative);
    if ($file === null) $file = map_shared_materialize_map_from_baseline($relative);
    if ($file === null) {
        $fallback = basename(str_replace('\\', '/', $relative));
        $file = ddnet_map_resolve($root, $fallback) ?? map_shared_materialize_map_from_baseline($fallback);
    }
    if ($file === null) {
        map_theme_http_fail('map_missing', 'Файл карты мира не найден в локальной папке карт.', 404);
    }
    if (map_shared_is_baseline_map_file($file)) map_theme_http_fail('map_path_invalid', 'Путь мира указывает на защищённый baseline; оформление применяется только к maps-копии.', 409);
    if ($requireWritable && (!is_writable($file) || !is_writable(dirname($file)))) {
        map_theme_http_fail('map_readonly', 'У веб-сервера нет права записи в папку карты.', 403);
    }
    return ['worldId' => $worldId, 'path' => $relative, 'file' => $file, 'relative' => $relative];
}

function map_theme_baseline_file(int $worldId, ?string $mapFile = null, bool $createDirectories = false): string
{
    if ($mapFile === null) $mapFile = map_theme_world_map($worldId, false)['file'];
    $file = map_shared_baseline_file_for_map($mapFile, $createDirectories);
    if (!is_string($file)) map_theme_http_fail('theme_baseline_invalid', 'Не удалось безопасно разрешить зеркальный путь baseline.', 409);
    return $file;
}

function map_theme_read_baseline(int $worldId, ?string $mapFile = null): ?string
{
    $file = map_theme_baseline_file($worldId, $mapFile);
    if (!is_file($file)) return null;
    $bytes = @file_get_contents($file, false, null, 0, MAP_THEME_MAX_BYTES + 1);
    if (!is_string($bytes) || $bytes === '' || strlen($bytes) > MAP_THEME_MAX_BYTES) map_theme_http_fail('theme_baseline_invalid', 'Базовая карта небезопасна или повреждена; карта не изменена.', 409);
    return $bytes;
}

function map_theme_ensure_baseline(int $worldId, string $mapFile, array $worldState = []): string
{
    $file = map_theme_baseline_file($worldId, $mapFile, true);
    if (is_file($file)) return map_theme_read_baseline($worldId, $mapFile) ?? '';
    if (trim((string)($worldState['theme'] ?? '')) !== '') map_theme_http_fail('theme_baseline_missing', 'У установленной темы отсутствует baseline; live-карта не использована для его подмены.', 409);
    $legacy = map_theme_data_dir() . '/map-themes/baselines/' . $worldId . '.map';
    if (is_link($legacy) || (file_exists($legacy) && !is_file($legacy))) map_theme_http_fail('theme_baseline_invalid', 'Старый baseline небезопасен.', 409);
    $source = is_file($legacy) ? @file_get_contents($legacy) : @file_get_contents($mapFile);
    if (!is_string($source) || $source === '' || strlen($source) > MAP_THEME_MAX_BYTES) map_theme_http_fail('map_missing', 'Не удалось прочитать исходную карту.', 404);
    try { ddnet_parse_datafile($source, MAP_THEME_MAX_BYTES, MAP_THEME_MAX_UNCOMPRESSED, true); }
    catch (Throwable $e) { map_theme_http_fail('map_invalid', 'Карта не прошла проверку: ' . $e->getMessage(), 400); }
    map_shared_write_baseline_if_missing($file, $source, 0640);
    if (is_file($legacy) && !is_link($legacy) && hash_equals(hash('sha256', $source), (string)@hash_file('sha256', $file))) @unlink($legacy);
    return map_theme_read_baseline($worldId, $mapFile) ?? '';
}

function map_theme_refresh_pending(int $worldId, ?array $worldState, ?string $mapFile = null): bool
{
    if (!is_array($worldState) || trim((string)($worldState['theme'] ?? '')) === '') return false;
    try { $file = map_theme_baseline_file($worldId, $mapFile); } catch (Throwable) { return true; }
    $actual = @hash_file('sha256', $file);
    $expected = $worldState['appliedBaselineSha256'] ?? $worldState['baselineSha256'] ?? null;
    return !is_string($actual) || !is_string($expected) || !hash_equals($expected, $actual);
}

function map_theme_notifications_payload(): array
{
    $state = map_shared_state_read(map_theme_state_path()); $notices = []; $root = map_shared_maps_dir();
    if ($root === null) return ['notifications' => []];
    foreach (map_shared_worlds_for_ui() as $world) {
        $id = (int)($world['id'] ?? -1); $relative = trim((string)($world['path'] ?? ''));
        if ($id < 0 || $relative === '') continue;
        $live = ddnet_map_resolve($root, $relative) ?? map_shared_materialize_map_from_baseline($relative);
        if ($live === null) continue;
        $entry = is_array($state['worlds'][(string)$id] ?? null) ? $state['worlds'][(string)$id] : [];
        try { $base = map_theme_ensure_baseline($id, $live, $entry); } catch (Throwable) { continue; }
        $baseHash = hash('sha256', $base); $liveHash = @hash_file('sha256', $live); if (!is_string($liveHash)) continue;
        $active = trim((string)($entry['theme'] ?? '')) !== '';
        $themeStale = $active && map_theme_refresh_pending($id, $entry, $live);
        $expectedMaps = $entry['mapsSha256'] ?? $entry['mapSha256'] ?? null;
        $mapsStale = is_string($expectedMaps) ? !hash_equals($expectedMaps, $liveHash) : !hash_equals($baseHash, $liveHash);
        if ($themeStale) $notices[] = ['id'=>'base-'.$id,'kind'=>'theme-base-outdated','severity'=>'warning','worldId'=>$id,'worldName'=>(string)($world['name']??$relative),'themeName'=>(string)($entry['themeName']??$entry['theme']??''),'href'=>'map-themes-editor.html?world='.$id,'actionLabel'=>'Rebuild all'];
        elseif ($mapsStale) $notices[] = ['id'=>'maps-'.$id,'kind'=>'maps-outdated','severity'=>'warning','worldId'=>$id,'worldName'=>(string)($world['name']??$relative),'themeName'=>(string)($entry['themeName']??''),'href'=>'map-themes-editor.html?world='.$id,'actionLabel'=>'Update all'];
    }
    return ['notifications'=>$notices];
}

/** Apply one global, per-world repair pass. A failed world never aborts others. */
function map_theme_bulk_repair(string $operation): array
{
    if (!in_array($operation, ['update-maps', 'rebuild-themes'], true)) map_theme_http_fail('bad_action', 'Неизвестная операция синхронизации карт.', 400);
    $state = map_shared_state_read_strict(map_theme_state_path(), 'состояние тем');
    $results = [];
    foreach (map_shared_worlds_for_ui(true) as $world) {
        $id = (int)$world['id']; $key = (string)$id;
        $entry = is_array($state['worlds'][$key] ?? null) ? $state['worlds'][$key] : [];
        $active = trim((string)($entry['theme'] ?? '')) !== '';
        if ($operation === 'rebuild-themes' && !$active) continue;
        try {
            $info = map_theme_world_map($id);
            $live = $info['file']; $liveHash = (string)@hash_file('sha256', $live);
            if (preg_match('/^[a-f0-9]{64}$/', $liveHash) !== 1) throw new EditorUserError('Не удалось проверить live-карту.');
            if ($operation === 'rebuild-themes') {
                map_theme_world_action($id, (string)$entry['theme'], $liveHash, false, [], [], true);
                $results[] = ['worldId'=>$id,'ok'=>true,'operation'=>'rebuilt'];
                continue;
            }
            if ($active) {
                map_theme_world_action($id, null, $liveHash, true);
                $results[] = ['worldId'=>$id,'ok'=>true,'operation'=>'reset-to-base'];
                continue;
            }
            $baseline = map_theme_ensure_baseline($id, $live, $entry); $baseHash = hash('sha256', $baseline);
            if (hash_equals($liveHash, $baseHash)) {
                map_shared_state_update(map_theme_state_path(), static function(array &$s) use($key,$baseHash): void { $e=is_array($s['worlds'][$key]??null)?$s['worlds'][$key]:[]; $e['baselineSha256']=$baseHash; $e['mapsSha256']=$baseHash; $s['worlds'][$key]=$e; }, 'кэш хешей карт');
                $results[]=['worldId'=>$id,'ok'=>true,'operation'=>'already-current']; continue;
            }
            $lock = map_theme_lock(map_theme_data_dir().'/map-locks', $live);
            try {
                if (!hash_equals($liveHash, (string)@hash_file('sha256',$live))) throw new EditorUserError('Карта изменилась во время синхронизации.');
                $original = @file_get_contents($live);
                if (!is_string($original) || !hash_equals($liveHash, hash('sha256', $original))) throw new EditorUserError('Live-карта изменилась во время синхронизации.');
                map_theme_backup(map_theme_data_dir().'/map-backups', $id, $info['relative'], $original);
                map_theme_atomic_replace($live, $baseline);
                try {
                    map_shared_state_update(map_theme_state_path(), static function(array &$s) use($key,$baseHash): void { $e=is_array($s['worlds'][$key]??null)?$s['worlds'][$key]:[]; $e['baselineSha256']=$baseHash; $e['mapsSha256']=$baseHash; $e['mapSha256']=$baseHash; $s['worlds'][$key]=$e; }, 'кэш хешей карт');
                } catch (Throwable $stateError) {
                    try { map_theme_atomic_replace($live, $original); } catch (Throwable $rollback) { editor_log_error($rollback); }
                    throw $stateError;
                }
            } finally { map_theme_unlock($lock); }
            $results[]=['worldId'=>$id,'ok'=>true,'operation'=>'updated'];
        } catch (Throwable $e) { $results[]=['worldId'=>$id,'ok'=>false,'error'=>$e->getMessage()]; }
    }
    return ['ok'=>true,'operation'=>$operation,'results'=>$results,'succeeded'=>count(array_filter($results,static fn($r)=>$r['ok'])),'failed'=>count(array_filter($results,static fn($r)=>!$r['ok']))];
}

/** Themes with derived file previews; `theme` + `files` merged for the UI. */
function map_theme_list_payload(?int $worldId = null): array
{
    $themes = $worldId === null ? [] : map_theme_list(map_theme_world_themes_dir($worldId));
    $state = map_shared_state_read(map_theme_state_path());
    $worlds = map_shared_worlds_for_ui();
    $root = map_shared_maps_dir();
    $baselines = [];
    if ($root !== null) foreach ($worlds as $world) {
        $id = (int)($world['id'] ?? -1);
        $relative = trim((string)($world['path'] ?? ''));
        if ($id < 0 || $relative === '') continue;
        $fallback = basename(str_replace('\\', '/', $relative));
        $file = ddnet_map_resolve($root, $relative)
            ?? map_shared_materialize_map_from_baseline($relative)
            ?? ddnet_map_resolve($root, $fallback)
            ?? map_shared_materialize_map_from_baseline($fallback);
        if ($file === null || map_shared_is_baseline_map_file($file)) continue;
        try {
            map_theme_ensure_baseline($id, $file, is_array($state['worlds'][(string)$id] ?? null) ? $state['worlds'][(string)$id] : []);
            $baselines[] = $id;
        } catch (Throwable) { /* The map remains unavailable until its baseline is safe. */ }
    }
    return ['themes'=>$themes,'worlds'=>$worlds,'state'=>$state['worlds'],'baselines'=>$baselines];
}

/** Visual map structure used by the rule editor. Never exposes gameplay values. */
function map_theme_map_payload(int $worldId): array
{
    $info = map_theme_world_map($worldId, false);
    $bytes = @file_get_contents($info['file']);
    if (!is_string($bytes) || $bytes === '') {
        map_theme_http_fail('map_missing', 'Файл карты мира не найден в локальной папке карт.', 404);
    }
    if (strlen($bytes) > MAP_THEME_MAX_BYTES) {
        map_theme_http_fail('map_too_large', 'Карта превышает лимит 48 МиБ.', 413);
    }
    try {
        $model = map_theme_model_read($bytes);
        $desc = map_theme_describe_map($model);
    } catch (EditorUserError $e) {
        map_theme_http_fail('map_invalid', $e->getMessage(), 400);
    }
    $layers = [];
    foreach ($desc['layers'] as $layer) {
        if (!$layer['isVisual']) {
            continue;
        }
        $imageName = null;
        if ($layer['image'] >= 0 && isset($desc['images'][$layer['image']])) {
            $imageName = (string)$desc['images'][$layer['image']]['name'];
        }
        $layers[] = [
            'ordinal' => $layer['ordinal'],
            'kind' => $layer['kind'],
            'name' => $layer['name'],
            'group' => $layer['groupName'],
            'groupOrdinal' => $layer['groupOrdinal'],
            'image' => $imageName,
            'color' => $layer['color'],
            'numQuads' => $layer['numQuads'],
            'width' => $layer['width'],
            'height' => $layer['height'],
        ];
    }
    $groups = [];
    foreach ($desc['groups'] as $gIdx => $group) {
        $hasVisual = false;
        foreach ($desc['layers'] as $layer) {
            if ($layer['groupOrdinal'] === $gIdx) {
                $hasVisual = true;
                break;
            }
        }
        if (!$hasVisual) {
            continue;
        }
        $groups[] = [
            'ordinal' => $group['ordinal'],
            'name' => $group['name'],
            'gameplay' => isset($desc['gameplay_groups'][$gIdx]),
            'offsetX' => $group['offsetX'],
            'offsetY' => $group['offsetY'],
            'parallaxX' => $group['parallaxX'],
            'parallaxY' => $group['parallaxY'],
        ];
    }
    $images = [];
    foreach ($desc['images'] as $image) {
        $usedByGameplay = false;
        foreach ($desc['layers'] as $layer) {
            if (!$layer['isVisual'] && (int)$layer['image'] === (int)$image['ordinal']) $usedByGameplay = true;
        }
        $images[] = [
            'ordinal' => $image['ordinal'],
            'name' => $image['name'],
            'width' => $image['width'],
            'height' => $image['height'],
            'external' => $image['external'],
            'usedByGameplay' => $usedByGameplay,
        ];
    }
    $state = map_shared_state_read(map_theme_state_path());
    $worldState = $state['worlds'][(string)$worldId] ?? null;
    map_theme_ensure_baseline($worldId, $info['file'], is_array($worldState) ? $worldState : []);
    return [
        'worldId' => $worldId,
        'path' => $info['path'],
        'images' => $images,
        'sounds' => $desc['sounds'],
        'animations' => $desc['animations'],
        'hasExtendedAnimations' => $desc['has_extended_items'],
        'groups' => $groups,
        'layers' => $layers,
        'sha256' => hash('sha256', $bytes),
        'hasBaseline' => true,
        'themeRefreshRequired' => map_theme_refresh_pending($worldId, is_array($worldState) ? $worldState : null, $info['file']),
        'state' => is_array($worldState) ? $worldState : null,
    ];
}

/**
 * Apply (`$themeId !== null`) or revert (`null`) a theme on a world's map.
 *
 * @return array<string,mixed>
 */
function map_theme_world_action(int $worldId, ?string $themeId, string $expectedSha, bool $isRevert, array $excludeGroups = [], array $excludeLayers = [], bool $refreshOnly = false): array
{
    if (preg_match('/^[a-f0-9]{64}$/', $expectedSha) !== 1) {
        map_theme_http_fail('map_hash', 'Не передана контрольная сумма текущей карты.', 400);
    }
    $info = map_theme_world_map($worldId);
    $file = $info['file'];
    $dataDir = map_theme_data_dir();
    $lockDir = $dataDir . '/map-locks';
    $backupDir = $dataDir . '/map-backups';
    foreach ([$lockDir, $backupDir] as $dir) {
        if (!is_dir($dir) && !@mkdir($dir, 0700, true) && !is_dir($dir)) {
            throw new EditorUserError('Не удалось создать служебную папку оформления карты.');
        }
    }
    if (!is_file($backupDir . '/.htaccess')) {
        @file_put_contents($backupDir . '/.htaccess', "Require all denied\n");
    }
    $lock = map_theme_lock($lockDir, $file);
    try {
        $conflicts = map_shared_file_world_conflicts($worldId, $file, map_shared_worlds_for_ui(true));
        if ($conflicts || map_shared_file_has_hardlinks($file)) map_theme_http_fail('map_shared', 'This map file is shared by multiple worlds or aliases. Resolve the conflict before applying or reverting a theme.', 409);
        clearstatcache(true, $file);
        $currentBytes = @file_get_contents($file);
        if (!is_string($currentBytes) || $currentBytes === '') {
            throw new EditorUserError('Не удалось прочитать файл карты.');
        }
        if (strlen($currentBytes) > MAP_THEME_MAX_BYTES) {
            map_theme_http_fail('map_too_large', 'Карта превышает лимит 48 МиБ.', 413);
        }
        $currentHash = hash('sha256', $currentBytes);
        if (!hash_equals($expectedSha, $currentHash)) {
            map_theme_http_fail('map_conflict', 'Карта изменилась после открытия. Обновите данные мира и повторите применение.', 409);
        }

        $stateBefore = map_shared_state_read_strict(map_theme_state_path(), 'состояние тем');
        $entryBefore = $stateBefore['worlds'][(string)$worldId] ?? null;
        if ($entryBefore !== null && !is_array($entryBefore)) map_theme_http_fail('theme_state_invalid', 'The map theme state is unsafe or unreadable. The map was not changed.', 409);
        $entryBefore = is_array($entryBefore) ? $entryBefore : [];
        if ((isset($entryBefore['theme']) && !is_string($entryBefore['theme'])) || (isset($entryBefore['themeName']) && !is_string($entryBefore['themeName'])) || (isset($entryBefore['themeRefreshRequired']) && !is_bool($entryBefore['themeRefreshRequired']))) map_theme_http_fail('theme_state_invalid', 'The map theme state is unsafe or unreadable. The map was not changed.', 409);
        $active = trim((string)($entryBefore['theme'] ?? '')) !== '';
        if ($refreshOnly) {
            if (!$active) map_theme_http_fail('theme_missing', 'No theme is installed for this map.', 409);
            $installed = (string)$entryBefore['theme'];
            if ($themeId !== null && $themeId !== '' && $themeId !== $installed) map_theme_http_fail('theme_conflict', 'The installed theme changed. Reload the map and retry.', 409);
            $themeId = $installed;
            $saved = $entryBefore['exclusions'] ?? [];
            $excludeGroups = is_array($saved['groups'] ?? null) ? $saved['groups'] : [];
            $excludeLayers = is_array($saved['layers'] ?? null) ? $saved['layers'] : [];
        }
        $theme = null;
        if (!$isRevert) {
            $themeDir = map_theme_world_themes_dir($worldId);
            $theme = map_theme_load($themeDir, (string)$themeId);
            if ($theme === null) map_theme_http_fail('theme_missing', 'Тема оформления не найдена.', 404);
        }
        $baseline = map_theme_ensure_baseline($worldId, $file, $entryBefore);
        if (realpath($file) === realpath(map_theme_baseline_file($worldId, $file))) map_theme_http_fail('theme_baseline_invalid', 'Live map and baseline cannot be the same file.', 409);
        if (isset($entryBefore['baselineSha256']) && (!is_string($entryBefore['baselineSha256']) || !hash_equals($entryBefore['baselineSha256'], hash('sha256', $baseline))) && !$refreshOnly && !$isRevert) map_theme_http_fail('theme_conflict', 'The theme baseline changed. Refresh the map and retry.', 409);
        $pngLoader = $isRevert
            ? static fn(string $file): array => map_theme_fail('Тема не требуется для отката.')
            : map_theme_png_loader($themeDir, (string)$themeId);

        $resolvedPlugins = $isRevert ? [] : map_theme_resolve_plugins($theme['plugins'] ?? []);
        $appliedBaseline = $entryBefore['appliedBaselineSha256'] ?? $entryBefore['baselineSha256'] ?? null;
        $baselineStillMatchesApplied = is_string($appliedBaseline) && hash_equals($appliedBaseline, hash('sha256', $baseline));
        $preserveCurrentGameplay = $baselineStillMatchesApplied && !(bool)($entryBefore['baselineGameplayChanged'] ?? false);
        $result = map_theme_build($currentBytes, $baseline, $theme, $pngLoader, $excludeGroups, $excludeLayers, $resolvedPlugins, $entryBefore['exclusions']['assets'] ?? [], $preserveCurrentGameplay);
        $newBytes = $result['bytes'];
        // Every style edit ships the structurally cleaned result: quads no
        // player view can reach are stripped before hashing, validation and
        // the write. A revert is exempt — it restores the pristine baseline
        // byte-for-byte.
        if (!$isRevert) $newBytes = map_theme_structural_clean($newBytes);
        $newHash = hash('sha256', $newBytes);
        $changed = $newHash !== $currentHash;
        $baselineReset = (bool)$result['baseline_reset'];
        if ($baselineReset && $baseline !== null) map_theme_http_fail('theme_baseline_invalid', 'The theme baseline is unsafe or incompatible. The map was not changed.', 409);

        // Baseline has already been ensured and validated. Theme operations never write it.
        $replaced = false;
        if ($changed) {
            try {
                ddnet_parse_datafile($newBytes, MAP_THEME_MAX_BYTES, MAP_THEME_MAX_UNCOMPRESSED, true);
            } catch (Throwable $e) {
                map_theme_http_fail('map_invalid', 'Результат оформления не прошёл проверку: ' . $e->getMessage(), 400);
            }
            clearstatcache(true, $file);
            $latestHash = @hash_file('sha256', $file);
            if (!is_string($latestHash) || !hash_equals($expectedSha, $latestHash)) {
                map_theme_http_fail('map_conflict', 'Карта изменилась во время сохранения. Обновите данные мира и повторите попытку.', 409);
            }
        }
        try {
            if ($changed) {
                map_theme_backup($backupDir, $worldId, $info['relative'], $currentBytes);
                map_theme_prune_backups($backupDir, $worldId, 10);
                clearstatcache(true, $file);
                $latestHash = @hash_file('sha256', $file);
                if (!is_string($latestHash) || !hash_equals($expectedSha, $latestHash)) {
                    throw new EditorUserError('Карта изменилась во время сохранения. Обновите данные мира и повторите попытку.');
                }
                map_theme_atomic_replace($file, $newBytes);
                $replaced = true;
                clearstatcache(true, $file);
            }

            // State: which theme is applied and where the pristine baseline lives.
            // Revert always leaves the themed state even when the bytes matched.
            $now = gmdate('c');
            map_shared_state_update(map_theme_state_path(), static function (array &$state) use ($worldId, $isRevert, $excludeGroups, $excludeLayers, $theme, $changed, $now, $baseline, $newHash, $refreshOnly, $entryBefore): void {
                if (!$isRevert && map_theme_load(map_theme_world_themes_dir($worldId), (string)$theme['id']) === null) throw new EditorUserError('Тема оформления не найдена. Карта не изменена.');
                $prev = is_array($state['worlds'][(string)$worldId] ?? null) ? $state['worlds'][(string)$worldId] : [];
                if ($refreshOnly && ($prev !== $entryBefore || ($prev['theme'] ?? null) !== $theme['id'])) map_theme_http_fail('theme_conflict', 'The installed theme changed. Reload the map and retry.', 409);
                if ($isRevert) {
                    $kept = array_intersect_key($prev, array_flip(['baselineSha256','mapsSha256','mapSha256','baselineUpdatedAt']));
                    $kept['baselineSha256'] = hash('sha256', (string)$baseline); $kept['mapsSha256'] = $newHash; $kept['mapSha256'] = $newHash;
                    if (isset($prev['exclusions'])) $kept['exclusions'] = $prev['exclusions'];
                    $state['worlds'][(string)$worldId] = $kept;
                } else {
                    $state['worlds'][(string)$worldId] = array_replace($prev, [
                        'exclusions' => [
                            'groups' => $excludeGroups,
                            'layers' => $excludeLayers,
                            'assets' => is_array($entryBefore['exclusions']['assets'] ?? null) ? $entryBefore['exclusions']['assets'] : [],
                        ],
                        'theme' => $theme['id'],
                        'themeName' => $theme['name'],
                        'appliedAt' => $changed ? $now : ($prev['appliedAt'] ?? $now),
                        'baselineSha256' => hash('sha256', (string)$baseline),
                        'baselineCreatedAt' => $prev['baselineCreatedAt'] ?? $now,
                        'mapSha256' => $newHash,
                        'mapsSha256' => $newHash,
                        'appliedBaselineSha256' => hash('sha256', (string)$baseline),
                    ]);
                    unset($state['worlds'][(string)$worldId]['themeRefreshRequired'], $state['worlds'][(string)$worldId]['baselineGameplayChanged']);
                }
            }, 'состояние тем');
        } catch (Throwable $e) {
            if ($replaced) {
                clearstatcache(true, $file);
                $latest = @hash_file('sha256', $file);
                if (is_string($latest) && hash_equals($newHash, $latest)) {
                    try { map_theme_atomic_replace($file, $currentBytes); } catch (Throwable $rollback) { editor_log_error($rollback); }
                }
            }
            throw $e;
        }

        if ($changed && function_exists('editor_audit')) {
            editor_audit($isRevert ? 'map.theme.revert' : 'map.theme.apply', '', [
                'world_id' => $worldId,
                'theme' => $isRevert ? null : $theme['id'],
                'changes' => count($result['changes']),
                'bytes' => strlen($newBytes),
                'gameplay_preserved' => (bool)$result['gameplay_preserved'],
            ]);
        }
        return [
            'ok' => true,
            'changed' => $changed,
            'sha256' => $newHash,
            'changes' => $changed ? $result['changes'] : [],
            'warnings' => $result['warnings'],
            'baseline_reset' => $baselineReset,
            'gameplay_preserved' => (bool)$result['gameplay_preserved'],
            'gameplay_changed' => (bool)$result['gameplay_changed'],
            'theme' => $isRevert ? null : ($theme['id'] ?? null),
            'themeRefreshRequired' => false,
        ];
    } finally {
        map_theme_unlock($lock);
    }
}

// Structural cleanup shared by the apply/refresh and preview paths: quads
// outside the parallax-aware visibility window (animation travel included)
// never ship in a style-editor result. Idempotent, and a byte-identical
// no-op when there is nothing to clean.
function map_theme_structural_clean(string $bytes): string
{
    $structural = map_optimizer_structural_cleanup($bytes);
    return !empty($structural['changed']) ? $structural['bytes'] : $bytes;
}

// ── Routing ──────────────────────────────────────────────────────────────────

$method = strtoupper((string)($_SERVER['REQUEST_METHOD'] ?? 'GET'));
$action = (string)($_GET['action'] ?? '');

try {
    if ($method === 'GET') {
        if ($action === 'list' || $action === '') {
            editor_release_session_lock();
            $rawWorld = (string)($_GET['world'] ?? '');
            $worldId = $rawWorld === '' ? null : filter_var($rawWorld, FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
            if ($rawWorld !== '' && $worldId === false) {
                map_theme_http_fail('bad_world', 'Некорректный номер мира.', 400);
            }
            respond(['ok' => true, 'selectedWorld' => $worldId] + map_theme_list_payload($worldId === null ? null : (int)$worldId));
        }
        if ($action === 'notifications') {
            editor_release_session_lock();
            respond(['ok' => true] + map_theme_notifications_payload());
        }
        if ($action === 'baseline-file') {
            editor_release_session_lock();
            $worldId = filter_var((string)($_GET['world'] ?? ''), FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
            if ($worldId === false) map_theme_http_fail('bad_world', 'Некорректный номер мира.', 400);
            $info = map_theme_world_map((int)$worldId, false);
            $state = map_shared_state_read(map_theme_state_path());
            $entry = $state['worlds'][(string)$worldId] ?? [];
            $bytes = map_theme_ensure_baseline((int)$worldId, $info['file'], is_array($entry) ? $entry : []);
            header_remove('Pragma'); header('Content-Type: application/octet-stream');
            header('Content-Length: ' . strlen($bytes)); header('Cache-Control: no-store');
            header('X-Content-Type-Options: nosniff'); header('X-Map-Sha256: ' . hash('sha256', $bytes));
            http_response_code(200); echo $bytes; exit;
        }
        if ($action === 'preview-file') {
            editor_release_session_lock();
            $token = strtolower((string)($_GET['token'] ?? ''));
            if (!preg_match('/^[a-f0-9]{64}$/', $token)) {
                map_theme_http_fail('bad_name', 'Некорректный токен предпросмотра.', 400);
            }
            $previewDir = map_theme_themes_dir() . '/previews';
            $previewFile = $previewDir . '/' . $token . '.map';
            if (!is_file($previewFile) || (int)@filemtime($previewFile) < time() - 3600) {
                @unlink($previewFile);
                map_theme_http_fail('preview_expired', 'Предпросмотр истёк. Выполните его заново.', 404);
            }
            $previewBytes = @file_get_contents($previewFile);
            if (!is_string($previewBytes) || $previewBytes === '') {
                map_theme_http_fail('map_missing', 'Файл предпросмотра не найден.', 404);
            }
            header_remove('Pragma');
            header('Content-Type: application/octet-stream');
            header('Content-Length: ' . strlen($previewBytes));
            header('Cache-Control: no-store');
            header('X-Content-Type-Options: nosniff');
            http_response_code(200);
            echo $previewBytes;
            exit;
        }
        if ($action === 'map') {
            editor_release_session_lock();
            $worldId = filter_var((string)($_GET['world'] ?? ''), FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
            if ($worldId === false) {
                map_theme_http_fail('bad_world', 'Некорректный номер мира.', 400);
            }
            respond(['ok' => true] + map_theme_map_payload((int)$worldId));
        }
        if ($action === 'image') {
            editor_release_session_lock();
            $themeId = (string)($_GET['theme'] ?? '');
            $worldId = filter_var((string)($_GET['world'] ?? ''), FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
            $file = (string)($_GET['file'] ?? '');
            if ($worldId === false || !map_theme_valid_id($themeId) || !map_theme_valid_file($file)) {
                map_theme_http_fail('bad_name', 'Некорректное имя файла изображения.', 400);
            }
            // Only files declared by the theme itself (never arbitrary PNGs in
            // the directory, e.g. leftovers of an uploaded replacement).
            $themeDir = map_theme_world_themes_dir((int)$worldId);
            $theme = map_theme_load($themeDir, $themeId);
            if ($theme === null) {
                map_theme_http_fail('theme_missing', 'Тема оформления не найдена для этого мира.', 404);
            }
            $declared = false;
            foreach ($theme['images'] as $image) {
                if (map_theme_lower($image['file']) === map_theme_lower($file)) {
                    $declared = true;
                    break;
                }
            }
            if (!$declared) {
                map_theme_http_fail('theme_file_missing', 'Файл изображения темы не найден.', 404);
            }
            $path = map_theme_dir($themeDir, $themeId) . '/' . $file;
            if (!is_file($path)) {
                map_theme_http_fail('theme_file_missing', 'Файл изображения темы не найден.', 404);
            }
            map_shared_send_png($path, 'theme_file_missing', 'Файл изображения темы не найден.', 'map_theme_http_fail');
        }
        map_theme_http_fail('bad_action', 'Неизвестное действие.', 400);
    }

    if ($method !== 'POST') {
        header('Allow: GET, POST');
        map_theme_http_fail('method_not_allowed', 'Метод запроса не поддерживается.', 405);
    }
    require_same_origin_json_post();
    editor_release_session_lock();
    // Themes carry base64 PNG uploads: allow a larger body than the default 4 MiB.
    $body = editor_read_json_body(16 * 1024 * 1024);
    $action = (string)($body['action'] ?? $action);

    if ($action === 'bulk-update-maps' || $action === 'bulk-rebuild-themes') {
        respond(map_theme_bulk_repair($action === 'bulk-update-maps' ? 'update-maps' : 'rebuild-themes'));
    }

    if ($action === 'save-exclusions') {
        $worldId = filter_var((string)($body['world'] ?? ''), FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
        if ($worldId === false) map_theme_http_fail('bad_world', 'Выберите мир для сохранения исключений.', 400);
        $normalize = static function ($values): array {
            if (!is_array($values) || count($values) > 10000) return [];
            $out = [];
            foreach ($values as $value) {
                $ordinal = filter_var($value, FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
                if ($ordinal !== false) $out[$ordinal] = $ordinal;
            }
            return array_values($out);
        };
        $key = (string)(int)$worldId;
        $entry = [];
        map_shared_state_update(map_theme_state_path(), static function (array &$state) use ($key, $normalize, $body, &$entry): void {
            $entry = is_array($state['worlds'][$key] ?? null) ? $state['worlds'][$key] : [];
            $entry['exclusions'] = [
                'groups' => $normalize($body['exclude_groups'] ?? []),
                'layers' => $normalize($body['exclude_layers'] ?? []),
                'assets' => [
                    'images' => $normalize($body['exclude_assets']['images'] ?? []),
                    'sounds' => $normalize($body['exclude_assets']['sounds'] ?? []),
                    'animations' => $normalize($body['exclude_assets']['animations'] ?? []),
                ],
            ];
            $state['worlds'][$key] = $entry;
        }, 'исключения слоёв карты');
        respond(['ok' => true, 'exclusions' => $entry['exclusions']]);
    }

    if ($action === 'save-theme') {
        $worldId = filter_var((string)($body['world'] ?? ''), FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
        if ($worldId === false) map_theme_http_fail('bad_world', 'Для сохранения темы выберите мир.', 400);
        $themesRoot = map_theme_themes_dir();
        if (!is_dir($themesRoot) && !@mkdir($themesRoot, 0700, true) && !is_dir($themesRoot)) {
            throw new EditorUserError('Не удалось подготовить каталог тем оформления.');
        }
        if (!is_file($themesRoot . '/.htaccess')) @file_put_contents($themesRoot . '/.htaccess', "Require all denied\n");
        $themeDir = map_theme_world_themes_dir((int)$worldId);
        $theme = map_theme_save($themeDir, (array)($body['theme'] ?? []));
        if (function_exists('editor_audit')) {
            editor_audit('map.theme.save', '', ['world_id' => (int)$worldId, 'theme' => $theme['id'], 'name' => $theme['name']]);
        }
        respond(['ok' => true, 'theme' => $theme]);
    }

    if ($action === 'delete-theme') {
        $worldId = filter_var((string)($body['world'] ?? ''), FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
        if ($worldId === false) map_theme_http_fail('bad_world', 'Для удаления темы выберите мир.', 400);
        $themeId = (string)($body['theme'] ?? '');
        $themeDir = map_theme_world_themes_dir((int)$worldId);
        if (!map_theme_valid_id($themeId)) {
            map_theme_http_fail('bad_name', 'Некорректный идентификатор темы.', 400);
        }
        $state = map_shared_state_read(map_theme_state_path());
        $entry = $state['worlds'][(string)$worldId] ?? null;
        if (is_array($entry) && ($entry['theme'] ?? null) === $themeId) {
            map_theme_http_fail('theme_in_use', 'Сначала откатите тему этого мира к базовой карте.', 409);
        }
        $deleted = map_theme_delete($themeDir, $themeId);
        if (function_exists('editor_audit')) {
            editor_audit('map.theme.delete', '', ['world_id' => (int)$worldId, 'theme' => $themeId, 'deleted' => $deleted]);
        }
        respond(['ok' => true, 'deleted' => $deleted]);
    }

    if ($action === 'preview') {
        // Dry run: the same rewrite as apply, nothing is written to disk.
        $worldId = filter_var((string)($body['world'] ?? ''), FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
        if ($worldId === false) {
            map_theme_http_fail('bad_world', 'Некорректный номер мира.', 400);
        }
        $info = map_theme_world_map((int)$worldId, false);
        $bytes = @file_get_contents($info['file']);
        if (!is_string($bytes) || $bytes === '') {
            map_theme_http_fail('map_missing', 'Файл карты мира не найден в локальной папке карт.', 404);
        }
        if (strlen($bytes) > MAP_THEME_MAX_BYTES) {
            map_theme_http_fail('map_too_large', 'Карта превышает лимит 48 МиБ.', 413);
        }
        $themeState = map_shared_state_read(map_theme_state_path());
        $themeEntry = $themeState['worlds'][(string)$worldId] ?? [];
        $baseline = map_theme_ensure_baseline((int)$worldId, $info['file'], is_array($themeEntry) ? $themeEntry : []);
        $themeDir = map_theme_world_themes_dir((int)$worldId);
        $themeInput = $body['theme'] ?? null;
        if (is_array($themeInput)) {
            $themeInput['id'] = (string)($themeInput['id'] ?? 'preview_draft');
            $themeInput['name'] = trim((string)($themeInput['name'] ?? '')) ?: 'Preview draft';
            $theme = map_theme_normalize_theme($themeInput);
            $pngLoader = map_theme_preview_png_loader($themeDir, $theme, $themeInput);
        } else {
            $themeId = (string)$themeInput;
            $theme = map_theme_load($themeDir, $themeId);
            if ($theme === null) {
                map_theme_http_fail('theme_missing', 'Тема оформления не найдена.', 404);
            }
            $pngLoader = map_theme_png_loader($themeDir, $themeId);
        }
        $resolvedPlugins = map_theme_resolve_plugins($theme['plugins'] ?? []);
        $result = map_theme_build($bytes, $baseline, $theme, $pngLoader, (array)($body['exclude_groups'] ?? []), (array)($body['exclude_layers'] ?? []), $resolvedPlugins, (array)($body['exclude_assets'] ?? []));
        // The preview shows what apply would write: same structural cleanup,
        // so the style editor never previews quads no player view can reach.
        $previewBytes = map_theme_structural_clean($result['bytes']);
        try {
            ddnet_parse_datafile($previewBytes, MAP_THEME_MAX_BYTES, MAP_THEME_MAX_UNCOMPRESSED, false);
        } catch (Throwable $e) {
            map_theme_http_fail('map_invalid', 'Результат оформления не прошёл проверку: ' . $e->getMessage(), 400);
        }
        $previewDir = map_theme_themes_dir() . '/previews';
        if (!is_dir($previewDir) && !@mkdir($previewDir, 0700, true) && !is_dir($previewDir)) {
            throw new EditorUserError('Не удалось подготовить файл предпросмотра.');
        }
        $cutoff = time() - 3600;
        $previewFiles = glob($previewDir . '/*.map') ?: [];
        foreach ($previewFiles as $oldPreview) {
            if ((int)@filemtime($oldPreview) < $cutoff) { @unlink($oldPreview); continue; }
        }
        $previewFiles = glob($previewDir . '/*.map') ?: [];
        usort($previewFiles, static fn($a, $b) => (int)@filemtime($a) <=> (int)@filemtime($b));
        while (count($previewFiles) > 8) @unlink(array_shift($previewFiles));
        $previewToken = bin2hex(random_bytes(32));
        $previewTemp = @tempnam($previewDir, '.preview-');
        if (!is_string($previewTemp) || @file_put_contents($previewTemp, $previewBytes, LOCK_EX) !== strlen($previewBytes)) {
            if (is_string($previewTemp)) @unlink($previewTemp);
            throw new EditorUserError('Не удалось записать файл предпросмотра.');
        }
        @chmod($previewTemp, 0600);
        if (!@rename($previewTemp, $previewDir . '/' . $previewToken . '.map')) {
            @unlink($previewTemp);
            throw new EditorUserError('Не удалось сохранить файл предпросмотра.');
        }
        respond([
            'ok' => true,
            'preview_token' => $previewToken,
            'preview_url' => 'api/map-theme.php?action=preview-file&token=' . $previewToken,
            'changed' => hash('sha256', $previewBytes) !== hash('sha256', $bytes),
            'sha256' => hash('sha256', $bytes),
            'changes' => $result['changes'],
            'warnings' => $result['warnings'],
            'baseline_reset' => (bool)$result['baseline_reset'],
            'gameplay_preserved' => (bool)$result['gameplay_preserved'],
            'gameplay_changed' => (bool)$result['gameplay_changed'],
            'base_size' => strlen($bytes),
            'bytes' => strlen($previewBytes),
        ]);
    }

    if ($action === 'apply' || $action === 'revert' || $action === 'refresh') {
        $worldId = filter_var((string)($body['world'] ?? ''), FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
        if ($worldId === false) {
            map_theme_http_fail('bad_world', 'Некорректный номер мира.', 400);
        }
        $expectedSha = strtolower(trim((string)($body['base_sha256'] ?? '')));
        $isRevert = $action === 'revert';
        $refresh = $action === 'refresh';
        $themeId = $isRevert ? null : (string)($body['theme'] ?? '');
        if ($refresh && $themeId === '') $themeId = null;
        if (!$isRevert && !$refresh && !map_theme_valid_id($themeId)) {
            map_theme_http_fail('bad_name', 'Некорректный идентификатор темы.', 400);
        }
        if ($refresh && $themeId !== null && !map_theme_valid_id($themeId)) map_theme_http_fail('bad_name', 'Некорректный идентификатор темы.', 400);
        respond(map_theme_world_action((int)$worldId, $themeId, $expectedSha, $isRevert, (array)($body['exclude_groups'] ?? []), (array)($body['exclude_layers'] ?? []), $refresh));
    }

    map_theme_http_fail('bad_action', 'Неизвестное действие.', 400);
} catch (MapThemeHttpException $e) {
    respond(['ok' => false, 'code' => $e->codeName, 'error' => $e->getMessage()], $e->httpStatus);
} catch (EditorUserError $e) {
    editor_internal_error($e, $e->getMessage(), 400);
} catch (Throwable $e) {
    editor_internal_error($e, 'Не удалось выполнить операцию с оформлением карты. Попробуйте ещё раз; если ошибка повторится — сообщите администратору.', 500);
}
