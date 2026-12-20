<?php
/** Administrator-only, staged optimizer for embedded images in DDNet base maps only. */
declare(strict_types=1);

require_once __DIR__ . '/db-core.php';
require_once __DIR__ . '/map-shared.php';
require_once __DIR__ . '/map-theme-lib.php'; // Shared map lock, backup and atomic replacement.
require_once __DIR__ . '/map-optimizer-jobs.php';
require_once __DIR__ . '/map-optimizer-structure.php'; // Opt-in quad/animation cleanup pass.

bootstrap_editor_api_roles([EDITOR_ROLE_ADMIN]);

function map_optimizer_api_data_dir(): string
{
    return dirname(__DIR__) . '/data';
}

function map_optimizer_api_world(mixed $raw): int
{
    if (!is_int($raw) && !is_string($raw)) map_optimizer_fail('bad_world', 'Выберите мир из списка.', 400);
    $value = filter_var((string)$raw, FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
    if ($value === false) map_optimizer_fail('bad_world', 'Некорректный номер мира.', 400);
    return (int)$value;
}

/** @return list<array{id:int,name:string,path:string}> */
function map_optimizer_api_worlds(): array
{
    $db = db_connect();
    try {
        $result = $db->query('SELECT ID, Name, Path FROM tw_worlds ORDER BY ID ASC');
        if ($result === false) throw new EditorUserError('Не удалось загрузить список миров.');
        $worlds = [];
        while ($row = $result->fetch_assoc()) {
            $worlds[] = ['id' => (int)$row['ID'], 'name' => (string)($row['Name'] ?? ''), 'path' => (string)($row['Path'] ?? '')];
        }
        $result->free();
        return $worlds;
    } finally { $db->close(); }
}

function map_optimizer_api_local(?string $path): ?string
{
    if ($path === null || trim($path) === '') return null;
    $root = map_shared_maps_dir();
    if ($root === null) return null;
    $file = ddnet_map_resolve($root, $path);
    if ($file === null) $file = map_shared_materialize_map_from_baseline($path);
    if ($file === null) {
        $fallback = basename(str_replace('\\', '/', $path));
        $file = ddnet_map_resolve($root, $fallback) ?? map_shared_materialize_map_from_baseline($fallback);
    }
    return $file !== null && !map_shared_is_baseline_map_file($file) ? $file : null;
}

function map_optimizer_api_bridge(array $cfg, array $query, int $limit): array
{
    $base = trim((string)($cfg['map_api'] ?? ''));
    if ($base === '') return [];
    $query = array_filter($query, static fn($value) => $value !== '' && $value !== null);
    return map_api_request($base . (str_contains($base, '?') ? '&' : '?') . http_build_query($query), (string)($cfg['map_api_token'] ?? ''), $limit);
}

function map_optimizer_api_baseline_path(int $world): string
{
    $info = map_optimizer_api_world_info($world);
    $liveFile = map_optimizer_api_local($info['path']);
    if ($liveFile === null) return '';
    $path = map_shared_baseline_file_for_map($liveFile, false);
    if ($path !== null) return $path;
    $path = map_shared_baseline_file_for_map($liveFile, true);
    if ($path === null) map_optimizer_fail('theme_baseline_invalid', 'Не удалось безопасно разрешить зеркальный путь baseline.', 409);
    return $path;
}

function map_optimizer_api_baseline_unsafe(string $path): bool
{
    clearstatcache(true, $path);
    $dir = dirname($path);
    return is_link(dirname($dir)) || is_link($dir) || is_link($path)
        || (file_exists($path) && (!is_file($path) || map_shared_file_has_hardlinks($path)));
}

function map_optimizer_api_summary(array $world, ?array $worlds = null): array
{
    $path = trim($world['path']);
    $file = map_optimizer_api_local($path);
    $cfg = load_cfg();
    $remote = trim((string)($cfg['map_api'] ?? '')) !== '';
    $size = $file !== null ? @filesize($file) : false;
    $baseline = map_optimizer_api_baseline_path((int)$world['id']);
    $hasBaseline = is_link($baseline) || file_exists($baseline);
    $baselineUnsafe = map_optimizer_api_baseline_unsafe($baseline);
    $baselineWritable = $hasBaseline && !$baselineUnsafe && is_writable($baseline) && is_writable(dirname($baseline));
    if ($hasBaseline) $size = $baselineUnsafe ? false : @filesize($baseline);
    $source = $file !== null ? 'local' : ($path !== '' && $remote ? 'remote' : 'unavailable');
    $conflicts = $file !== null ? map_shared_file_world_conflicts($world['id'], $file, $worlds ?? map_optimizer_api_worlds()) : [];
    $hardlinks = $file !== null && map_shared_file_has_hardlinks($file);
    $writable = $file !== null && $size !== false && $size <= MAP_OPTIMIZER_MAX_BYTES && is_writable($file) && is_writable(dirname($file)) && !$conflicts && !$hardlinks && !$baselineUnsafe && (!$hasBaseline || $baselineWritable);
    $code = null;
    if ($path === '') $code = 'map_path_missing';
    elseif ($file === null && !$remote) $code = 'map_missing';
    elseif ($baselineUnsafe) $code = 'theme_baseline_invalid';
    elseif ($hasBaseline && $size === false) $code = 'theme_baseline_invalid';
    elseif ($file !== null && $size === false) $code = 'map_unreadable';
    elseif ($file !== null && $size > MAP_OPTIMIZER_MAX_BYTES) $code = 'map_too_large';
    elseif ($conflicts || $hardlinks) $code = 'map_shared';
    elseif ($hasBaseline && !$baselineWritable && $file !== null) $code = 'theme_baseline_invalid';
    elseif ($file !== null && !$writable) $code = 'map_readonly';
    elseif ($source === 'remote') $code = 'map_remote_readonly';
    return [
        'id' => $world['id'], 'name' => $world['name'], 'path' => $path,
        'fileName' => $path === '' ? '' : basename(str_replace('\\', '/', $path)),
        'size' => is_int($size) ? $size : null, 'writable' => $writable, 'source' => $source, 'code' => $code, 'conflicts' => $conflicts, 'hardlinks' => $hardlinks, 'baseTarget' => $hasBaseline ? 'baseline' : 'world',
    ];
}

function map_optimizer_api_world_info(int $world): array
{
    foreach (map_optimizer_api_worlds() as $entry) if ($entry['id'] === $world) return $entry;
    map_optimizer_fail('world_missing', 'Мир не найден в базе данных.', 404);
}

function map_optimizer_api_target(array $world, bool $requireWritable = false): array
{
    $summary = map_optimizer_api_summary($world);
    if ($summary['code'] === 'map_path_missing') map_optimizer_fail('map_path_missing', 'У мира не задан файл карты.', 404);
    $file = map_optimizer_api_local($world['path']);
    if ($file !== null) {
        if ($requireWritable && $summary['code'] === 'map_shared') map_optimizer_fail('map_shared', 'This map file is shared by multiple worlds or aliases. Optimization is disabled to protect each world.', 409);
        if ($requireWritable && (!is_writable($file) || !is_writable(dirname($file)))) map_optimizer_fail('map_readonly', 'У веб-сервера нет права записи в папку карты.', 403);
        return ['file' => $file, 'summary' => $summary];
    }
    $cfg = load_cfg();
    if (trim((string)($cfg['map_api'] ?? '')) === '') map_optimizer_fail('map_missing', 'Файл карты мира не найден в локальной папке карт.', 404);
    if ($requireWritable) map_optimizer_fail('map_remote_readonly', 'Удалённый map-api доступен только для чтения. Для оптимизации подключите локальную папку карт с правом записи.', 409);
    return ['file' => null, 'summary' => $summary];
}

function map_optimizer_api_local_bytes(string $file): string
{
    clearstatcache(true, $file);
    $bytes = @file_get_contents($file, false, null, 0, MAP_OPTIMIZER_MAX_BYTES + 1);
    if (!is_string($bytes) || $bytes === '') map_optimizer_fail('map_unreadable', 'Не удалось прочитать локальный файл карты.', 404);
    if (strlen($bytes) > MAP_OPTIMIZER_MAX_BYTES) map_optimizer_fail('map_too_large', 'Карта превышает лимит 48 МиБ.', 413);
    return $bytes;
}

function map_optimizer_api_bytes(array $world, bool $requireWritable = false, ?array $target = null): array
{
    $target = $target ?? map_optimizer_api_target($world, $requireWritable);
    if ($target['file'] !== null) return $target + ['bytes' => map_optimizer_api_local_bytes($target['file'])];
    $cfg = load_cfg();
    $summary = $target['summary'];
    $response = map_optimizer_api_bridge($cfg, ['action' => 'file', 'world' => (string)$world['id'], 'path' => $world['path']], MAP_OPTIMIZER_MAX_BYTES + 1);
    if (empty($response['ok'])) map_optimizer_fail('map_remote_unavailable', 'Карта недоступна через map-api.', 502);
    $bytes = (string)($response['body'] ?? '');
    if (strlen($bytes) > MAP_OPTIMIZER_MAX_BYTES || (int)($response['headers']['content-length'] ?? 0) > MAP_OPTIMIZER_MAX_BYTES) {
        map_optimizer_fail('map_too_large', 'Карта превышает лимит 48 МиБ.', 413);
    }
    if ($bytes === '') map_optimizer_fail('map_missing', 'map-api вернул пустой файл карты.', 404);
    $summary['size'] = strlen($bytes);
    return ['file' => null, 'bytes' => $bytes, 'summary' => $summary];
}

/** Read strict theme metadata and validate the stored base without modifying it. */
function map_optimizer_api_theme_context(int $world, ?string $knownBaseline = null, ?string $allowedNext = null): array
{
    $data = map_optimizer_api_data_dir();
    $statePath = $data . '/map-theme-state.json';
    try { $state = map_shared_state_read_strict($statePath, 'состояние тем'); }
    catch (Throwable $e) { map_optimizer_fail('theme_state_invalid', 'The map theme state is unsafe or unreadable. The map was not changed.', 409); }
    $entry = $state['worlds'][(string)$world] ?? null;
    if ($entry !== null && !is_array($entry)) map_optimizer_fail('theme_state_invalid', 'The map theme state is unsafe or unreadable. The map was not changed.', 409);
    $entry = is_array($entry) ? $entry : [];
    if ((isset($entry['theme']) && !is_string($entry['theme'])) || (isset($entry['themeName']) && !is_string($entry['themeName'])) || (isset($entry['themeRefreshRequired']) && !is_bool($entry['themeRefreshRequired']))) map_optimizer_fail('theme_state_invalid', 'The map theme state is unsafe or unreadable. The map was not changed.', 409);
    $active = trim((string)($entry['theme'] ?? '')) !== '';
    $baselinePath = map_optimizer_api_baseline_path($world);
    if ($baselinePath === '') map_optimizer_fail('map_remote_readonly', 'Baseline optimization requires a local maps directory.', 409);
    if (!file_exists($baselinePath)) {
        $legacy = map_optimizer_api_data_dir() . '/map-themes/baselines/' . $world . '.map';
        if (is_link($legacy) || (file_exists($legacy) && !is_file($legacy))) map_optimizer_fail('theme_baseline_invalid', 'The legacy baseline is unsafe. The map was not changed.', 409);
        $source = is_file($legacy) ? @file_get_contents($legacy) : null;
        if (!is_string($source)) {
            if ($active) map_optimizer_fail('theme_baseline_missing', 'The applied theme has no baseline. The live themed map was not used as a replacement.', 409);
            $liveFile = map_optimizer_api_local(map_optimizer_api_world_info($world)['path']);
            $source = $liveFile !== null ? @file_get_contents($liveFile) : false;
        }
        if (!is_string($source) || $source === '' || strlen($source) > MAP_OPTIMIZER_MAX_BYTES) map_optimizer_fail('theme_baseline_invalid', 'Could not safely initialize the map baseline.', 409);
        try { map_optimizer_inspect($source); } catch (Throwable) { map_optimizer_fail('theme_baseline_invalid', 'The map is invalid; no baseline was created.', 409); }
        try { map_shared_write_baseline_if_missing($baselinePath, $source); }
        catch (Throwable) { map_optimizer_fail('theme_baseline_invalid', 'Could not safely initialize the map baseline.', 409); }
        if (is_file($legacy) && hash_equals(hash('sha256', $source), (string)@hash_file('sha256', $baselinePath))) @unlink($legacy);
    }
    if (map_optimizer_api_baseline_unsafe($baselinePath)) map_optimizer_fail('theme_baseline_invalid', 'The theme baseline is unsafe or unreadable. The map was not changed.', 409);
    $baseline = null;
    if (file_exists($baselinePath)) {
        clearstatcache(true, $baselinePath);
        $size = @filesize($baselinePath);
        if (!is_file($baselinePath) || $size === false || $size < 1 || $size > MAP_OPTIMIZER_MAX_BYTES) map_optimizer_fail('theme_baseline_invalid', 'The theme baseline is unsafe or unreadable. The map was not changed.', 409);
        $hash = @hash_file('sha256', $baselinePath);
        if (!is_string($hash)) map_optimizer_fail('theme_baseline_invalid', 'The theme baseline is unsafe or unreadable. The map was not changed.', 409);
        $baseline = $hash;
        if ($knownBaseline !== $baseline) {
            $bytes = @file_get_contents($baselinePath, false, null, 0, MAP_OPTIMIZER_MAX_BYTES + 1);
            if (!is_string($bytes) || strlen($bytes) !== $size || !hash_equals($baseline, hash('sha256', $bytes))) map_optimizer_fail('theme_baseline_invalid', 'The theme baseline is unsafe or unreadable. The map was not changed.', 409);
            try {
                $inspection = map_optimizer_inspect($bytes);
                map_optimizer_validate_raw($bytes, $inspection['header'], $inspection['raw']);
                foreach ($inspection['images'] as $image) {
                    if ($image['external']) continue;
                    $raw = $inspection['raw'][$image['data_index']] ?? null;
                    if ($raw === null) map_optimizer_fail('image_data', 'An embedded image has no valid data block.');
                    $step = ['variants' => [['width' => $image['width'], 'height' => $image['height'], 'format' => $image['format']]]];
                    map_optimizer_embedded_validate(map_optimizer_raw_compressed($bytes, $inspection['header'], $inspection['raw'], $image['data_index']), $raw['size'], $step);
                }
            } catch (Throwable $e) { map_optimizer_fail('theme_baseline_invalid', 'The theme baseline is unsafe or unreadable. The map was not changed.', 409); }
            unset($bytes);
        }
    }
    if (($active || isset($entry['baselineSha256'])) && $baseline === null) map_optimizer_fail('theme_baseline_missing', 'The applied theme has no baseline. Restore it before optimizing this map.', 409);
    if ($baseline !== null && isset($entry['baselineSha256']) && (!is_string($entry['baselineSha256']) || !hash_equals($entry['baselineSha256'], $baseline))) {
        $ownCandidate = $allowedNext !== null && $knownBaseline !== null && is_string($entry['baselineSha256']) && hash_equals($knownBaseline, $entry['baselineSha256']) && hash_equals($allowedNext, $baseline);
        if (!$ownCandidate) map_optimizer_fail('theme_conflict', 'The theme baseline changed. Refresh the map and restart optimization.', 409);
    }
    $signature = map_optimizer_api_theme_signature($entry, $baseline);
    return ['entry' => $entry, 'active' => $active, 'baseline' => $baseline, 'path' => $baselinePath, 'signature' => $signature];
}

function map_optimizer_api_theme_signature(array $entry, ?string $baseline): string
{
    $sort = static function (&$value) use (&$sort): void { if (is_array($value)) { ksort($value); foreach ($value as &$child) $sort($child); unset($child); } };
    $sort($entry);
    return hash('sha256', json_encode([$entry, $baseline], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR));
}

function map_optimizer_api_theme_guard(array $job, ?string $currentHash = null): array
{
    $context = map_optimizer_api_theme_context((int)$job['world'], $job['theme_baseline_sha256'] ?? null, $currentHash === ($job['result']['sha256'] ?? null) ? $currentHash : null);
    $expected = $job['theme_signature'] ?? null;
    if (!is_string($expected)) map_optimizer_fail('theme_conflict', 'The theme changed after optimization. Refresh the map and restart optimization.', 409);
    if (hash_equals($expected, $context['signature'])) return $context;
    // A retry after a baseline replacement may see only our own state update.
    // Compare the complete entry to the snapshot plus exactly those fields.
    if ($currentHash !== null && isset($job['result']['sha256']) && hash_equals($job['result']['sha256'], $currentHash)
        && ($job['base_target'] ?? 'world') === 'baseline' && $context['baseline'] === $currentHash) {
        $entry = $job['theme_entry'] ?? [];
        if (hash_equals($expected, map_optimizer_api_theme_signature($context['entry'], $job['theme_baseline_sha256'] ?? null))) return $context;
        if (!empty($job['theme_active']) || array_key_exists('baselineSha256', $entry)) $entry['baselineSha256'] = $currentHash;
        if (!empty($job['theme_active'])) $entry['themeRefreshRequired'] = true;
        if (hash_equals(map_optimizer_api_theme_signature($entry, $currentHash), $context['signature'])) return $context;
    }
    map_optimizer_fail('theme_conflict', 'The theme changed after optimization. Refresh the map and restart optimization.', 409);
}

function map_optimizer_api_file_hash(string $file): string
{
    clearstatcache(true, $file);
    $hash = @hash_file('sha256', $file);
    if (!is_string($hash)) map_optimizer_fail('map_unreadable', 'Не удалось прочитать локальный файл карты.', 404);
    return $hash;
}

/** The stored baseline is authoritative whenever it exists; never inspect a themed live map as the base. */
function map_optimizer_api_base(array $world, bool $requireWritable = false, ?array $theme = null, ?array $target = null, ?string $knownBaseline = null, ?string $allowedNext = null): array
{
    $target = $target ?? map_optimizer_api_target($world, $requireWritable);
    $theme = $theme ?? map_optimizer_api_theme_context((int)$world['id'], $knownBaseline, $allowedNext);
    $liveFile = $target['file'];
    $liveHash = $liveFile !== null ? map_optimizer_api_file_hash($liveFile) : null;
    $baseTarget = $theme['baseline'] === null ? 'world' : 'baseline';
    $baseFile = $baseTarget === 'baseline' ? $theme['path'] : $liveFile;
    if ($baseTarget === 'baseline') {
        if (map_optimizer_api_baseline_unsafe($baseFile) || ($liveFile !== null && realpath($liveFile) === realpath($baseFile))) map_optimizer_fail('theme_baseline_invalid', 'The theme baseline is unsafe or unreadable. The map was not changed.', 409);
        if ($requireWritable && (!is_writable($baseFile) || !is_writable(dirname($baseFile)))) map_optimizer_fail('theme_baseline_invalid', 'The theme baseline is unsafe or unreadable. The map was not changed.', 409);
        $bytes = map_optimizer_api_local_bytes($baseFile);
        if (!hash_equals($theme['baseline'], hash('sha256', $bytes))) map_optimizer_fail('theme_conflict', 'The theme baseline changed. Refresh the map and restart optimization.', 409);
        $target['summary']['size'] = strlen($bytes);
    } else {
        $result = map_optimizer_api_bytes($world, $requireWritable, $target);
        $bytes = $result['bytes'];
        $target['summary'] = $result['summary'];
    }
    $baseHash = hash('sha256', $bytes);
    return [
        'file' => $liveFile, 'base_file' => $baseFile, 'base_target' => $baseTarget, 'bytes' => $bytes, 'base_sha256' => $baseHash,
        'live_sha256' => $liveHash, 'base_is_live' => $baseTarget === 'world' || (!$theme['active'] && $liveHash !== null && hash_equals($liveHash, $baseHash)),
        'summary' => $target['summary'], 'theme' => $theme,
    ];
}

function map_optimizer_api_map(int $world): array
{
    $info = map_optimizer_api_world_info($world);
    $target = map_optimizer_api_target($info);
    try { $theme = map_optimizer_api_theme_context($world); }
    catch (MapOptimizerException $e) {
        return array_replace($target['summary'], [
            'worldId' => $world, 'sha256' => '', 'size' => null, 'images' => [], 'external' => null, 'embedded' => null,
            'writable' => false, 'code' => $e->codeName, 'theme' => false, 'themeId' => '', 'themeName' => '', 'themeRefreshRequired' => false,
            'themeError' => $e->codeName, 'themeMessage' => $e->getMessage(),
        ]);
    }
    $result = map_optimizer_api_base($info, false, $theme, $target);
    $inspection = map_optimizer_inspect($result['bytes']);
    $images = map_optimizer_public_images($inspection);
    $external = count(array_filter($images, static fn($image) => $image['external']));
    $entry = $theme['entry'];
    $baselineError = $result['summary']['code'] === 'theme_baseline_invalid';
    return $result['summary'] + [
        'worldId' => $world, 'sha256' => $result['base_sha256'], 'liveSha256' => $result['live_sha256'], 'baseIsLive' => $result['base_is_live'],
        'images' => $images, 'external' => $external, 'embedded' => count($images) - $external,
        'theme' => $theme['active'], 'themeId' => $theme['active'] ? (string)($entry['theme'] ?? '') : '',
        'themeName' => $theme['active'] ? (string)($entry['themeName'] ?? $entry['theme'] ?? '') : '',
        'themeRefreshRequired' => $theme['active'] && ($entry['themeRefreshRequired'] ?? false) === true, 'themeError' => $baselineError ? 'theme_baseline_invalid' : null,
        'themeMessage' => $baselineError ? 'The theme baseline is unsafe or unreadable. The map was not changed.' : null,
    ];
}

/** The custom mode requires an explicit degree; the preset modes never carry one. */
function map_optimizer_api_mode_strength(string $mode, mixed $raw): ?int
{
    if ($raw === null) {
        if ($mode === 'custom') map_optimizer_fail('bad_options', 'Choose a compression degree between 0 and 100.', 400);
        return null;
    }
    if (!is_int($raw) || $raw < 0 || $raw > 100) map_optimizer_fail('bad_options', 'Choose a compression degree between 0 and 100.', 400);
    if ($mode !== 'custom') map_optimizer_fail('bad_options', 'The compression degree applies only to the custom mode.', 400);
    return $raw;
}

function map_optimizer_api_existing_job(?array $active, int $world, string $expected, string $mode, ?bool $cleanup = null, ?int $strength = null): ?array
{
    if ($active === null) return null;
    if ($active['owner'] !== map_optimizer_job_owner() || $active['world'] !== $world) map_optimizer_fail('map_busy', 'Another optimization is already active for this map. Finish or cancel it before starting another.', 409);
    if ($active['base_sha256'] !== $expected) map_optimizer_fail('map_conflict', 'Карта изменилась после открытия. Обновите её и повторите оптимизацию.', 409);
    if (map_optimizer_mode($active['mode'] ?? 'lossless') !== $mode) map_optimizer_fail('job_mode_conflict', 'An optimization with another compression mode is already active. Cancel it before choosing a different mode.', 409);
    if ($cleanup !== null && (bool)($active['cleanup'] ?? false) !== $cleanup) map_optimizer_fail('job_options_conflict', 'An optimization with other settings is already active. Cancel it before changing the options.', 409);
    if ($mode === 'custom' && ($active['strength'] ?? null) !== $strength) map_optimizer_fail('job_options_conflict', 'An optimization with another compression degree is already active. Cancel it before changing the degree.', 409);
    map_optimizer_api_theme_guard($active, $active['result']['sha256'] ?? null);
    return map_optimizer_api_public_job($active);
}

function map_optimizer_api_start(int $world, string $expected, bool $embedded = true, string $mode = 'lossless', bool $cleanup = false, mixed $strength = null): array
{
    $mode = map_optimizer_mode($mode);
    $strength = map_optimizer_api_mode_strength($mode, $strength);
    if (!$embedded) map_optimizer_fail('bad_options', 'Only embedded images can be optimized.', 400);
    if (preg_match('/^[a-f0-9]{64}$/D', $expected) !== 1) map_optimizer_fail('map_hash', 'Не передана контрольная сумма текущей карты.', 400);
    $info = map_optimizer_api_world_info($world);
    $root = map_optimizer_jobs_root();
    $data = map_optimizer_api_data_dir();
    $lock = null;
    $jobsLock = null;
    $workspace = null;
    $workspaceLock = null;
    try {
        $target = map_optimizer_api_target($info, true);
        $lock = map_theme_lock($data . '/map-locks', $target['file']);
        $latestTarget = map_optimizer_api_target($info, true);
        if ($latestTarget['file'] !== $target['file']) map_optimizer_fail('map_conflict', 'Путь карты мира изменился. Обновите карту и повторите оптимизацию.', 409);
        $theme = map_optimizer_api_theme_context($world);
        $base = map_optimizer_api_base($info, true, $theme, $latestTarget);
        $bytes = $base['bytes'];
        if (!hash_equals($expected, hash('sha256', $bytes))) map_optimizer_fail('map_conflict', 'Карта изменилась после открытия. Обновите её и повторите оптимизацию.', 409);
        // The map lock serializes starts for this file; the global queue lock is never held while compressing.
        $existing = map_optimizer_api_existing_job(map_optimizer_jobs_active($root, $target['file']), $world, $expected, $mode, $cleanup, $strength);
        if ($existing !== null) return $existing;
        $jobsLock = map_optimizer_jobs_lock($root);
        $count = map_optimizer_jobs_prune($root);
        if ($count + map_optimizer_jobs_workspace_count($root) >= MAP_OPTIMIZER_JOB_LIMIT) map_optimizer_fail('job_limit', 'Too many optimization jobs are active. Try again after an existing job expires.', 429);
        $existing = map_optimizer_api_existing_job(map_optimizer_jobs_active($root, $target['file']), $world, $expected, $mode, $cleanup, $strength);
        if ($existing !== null) return $existing;
        $token = bin2hex(random_bytes(16));
        $workspace = map_optimizer_job_workspace($root, $token);
        $workspaceLock = map_optimizer_job_lock($workspace);
        map_optimizer_job_unlock($jobsLock); $jobsLock = null;
        $inspection = map_optimizer_inspect($bytes);
        // The structural pass is planned up front so a cleanup-only job with
        // no image savings at all can still start; finish re-runs it on the
        // patched candidate.
        $structuralPlan = $cleanup ? map_optimizer_structural_cleanup($bytes) : null;
        $steps = map_optimizer_preflight($bytes, $inspection, $mode, static function (int $index, string $compressed) use ($workspace): void { map_optimizer_stage_write($workspace, $index, $compressed); }, !empty($structuralPlan['changed']), $strength);
        $jobsLock = map_optimizer_jobs_lock($root);
        $count = map_optimizer_jobs_prune($root, $workspace);
        if ($count + map_optimizer_jobs_workspace_count($root, $workspace) >= MAP_OPTIMIZER_JOB_LIMIT) map_optimizer_fail('job_limit', 'Too many optimization jobs are active. Try again after an existing job expires.', 429);
        $existing = map_optimizer_api_existing_job(map_optimizer_jobs_active($root, $target['file']), $world, $expected, $mode, $cleanup, $strength);
        if ($existing !== null) return $existing;
        foreach ($steps as &$step) $step['status'] = 'pending';
        unset($step);
        $job = [
            'version' => MAP_OPTIMIZER_JOB_VERSION, 'token' => $token, 'owner' => map_optimizer_job_owner(), 'world' => $world,
            'base_sha256' => $expected, 'map_path' => $info['path'], 'target_file' => $target['file'], 'base_target' => $base['base_target'], 'base_file' => $base['base_file'],
            'live_sha256' => $base['live_sha256'], 'sync_live' => $base['base_is_live'], 'theme_signature' => $theme['signature'], 'theme_baseline_sha256' => $theme['baseline'],
            'theme_entry' => $theme['entry'], 'theme_active' => $theme['active'], 'theme_id' => $theme['active'] ? (string)($theme['entry']['theme'] ?? '') : '',
            'theme_name' => $theme['active'] ? (string)($theme['entry']['themeName'] ?? $theme['entry']['theme'] ?? '') : '', 'status' => 'running', 'embedded' => true, 'mode' => $mode, 'strength' => $strength, 'cleanup' => (bool)$cleanup, 'steps' => $steps,
            'source_bytes' => strlen($bytes), 'created_at' => time(), 'updated_at' => time(),
        ];
        map_optimizer_job_unlock($workspaceLock); $workspaceLock = null;
        $dir = map_optimizer_job_create($root, $job, $bytes, $workspace);
        if (is_dir($dir) && function_exists('editor_audit')) editor_audit('map.optimizer.start', '', ['world_id' => $world, 'images' => count($steps), 'structural' => (bool)$cleanup]);
        return map_optimizer_api_public_job($job);
    } finally {
        map_optimizer_job_unlock($workspaceLock);
        if ($workspace !== null) map_optimizer_job_cleanup($workspace, true);
        map_optimizer_job_unlock($jobsLock); map_theme_unlock($lock);
    }
}

/**
 * Optimize an uploaded .map file without ever touching a world map: the bytes
 * become the job's private snapshot, the same preflight plans the steps, and
 * the finished candidate is downloaded instead of applied.
 */
function map_optimizer_api_upload(string $name, string $data, string $mode = 'lossless', mixed $strength = null, bool $cleanup = false): array
{
    $mode = map_optimizer_mode($mode);
    $strength = map_optimizer_api_mode_strength($mode, $strength);
    if (!is_bool($cleanup)) map_optimizer_fail('bad_options', 'Invalid structural cleanup option.', 400);
    $name = str_replace(["\r", "\n", '"', '\\'], '', basename(trim($name)));
    if ($name === '' || strlen($name) > 200) map_optimizer_fail('bad_options', 'Choose a .map file to optimize.', 400);
    if (!is_string($data) || $data === '') map_optimizer_fail('bad_options', 'Choose a .map file to optimize.', 400);
    $bytes = base64_decode($data, true);
    if ($bytes === false || $bytes === '') map_optimizer_fail('bad_options', 'The uploaded file is not valid base64 data.', 400);
    if (strlen($bytes) > MAP_OPTIMIZER_MAX_BYTES) map_optimizer_fail('map_too_large', 'Карта превышает лимит 48 МиБ.', 413);
    $root = map_optimizer_jobs_root();
    $jobsLock = null;
    $workspace = null;
    $workspaceLock = null;
    try {
        $jobsLock = map_optimizer_jobs_lock($root);
        $count = map_optimizer_jobs_prune($root);
        if ($count + map_optimizer_jobs_workspace_count($root) >= MAP_OPTIMIZER_JOB_LIMIT) map_optimizer_fail('job_limit', 'Too many optimization jobs are active. Try again after an existing job expires.', 429);
        $token = bin2hex(random_bytes(16));
        $workspace = map_optimizer_job_workspace($root, $token);
        $workspaceLock = map_optimizer_job_lock($workspace);
        map_optimizer_job_unlock($jobsLock); $jobsLock = null;
        $inspection = map_optimizer_inspect($bytes);
        $structuralPlan = $cleanup ? map_optimizer_structural_cleanup($bytes) : null;
        $steps = map_optimizer_preflight($bytes, $inspection, $mode, static function (int $index, string $compressed) use ($workspace): void { map_optimizer_stage_write($workspace, $index, $compressed); }, !empty($structuralPlan['changed']), $strength);
        $jobsLock = map_optimizer_jobs_lock($root);
        $count = map_optimizer_jobs_prune($root, $workspace);
        if ($count + map_optimizer_jobs_workspace_count($root, $workspace) >= MAP_OPTIMIZER_JOB_LIMIT) map_optimizer_fail('job_limit', 'Too many optimization jobs are active. Try again after an existing job expires.', 429);
        foreach ($steps as &$step) $step['status'] = 'pending';
        unset($step);
        $job = [
            'version' => MAP_OPTIMIZER_JOB_VERSION, 'token' => $token, 'owner' => map_optimizer_job_owner(), 'world' => null,
            'upload' => true, 'file_name' => $name, 'base_sha256' => hash('sha256', $bytes), 'target_file' => '',
            'base_target' => 'upload', 'sync_live' => false, 'live_sha256' => null,
            'status' => 'running', 'embedded' => true, 'mode' => $mode, 'strength' => $strength, 'cleanup' => (bool)$cleanup, 'steps' => $steps,
            'source_bytes' => strlen($bytes), 'created_at' => time(), 'updated_at' => time(),
        ];
        map_optimizer_job_unlock($workspaceLock); $workspaceLock = null;
        $dir = map_optimizer_job_create($root, $job, $bytes, $workspace);
        $images = map_optimizer_public_images($inspection);
        $external = count(array_filter($images, static fn(array $image): bool => $image['external']));
        $summary = [
            'worldId' => null, 'sha256' => $job['base_sha256'], 'size' => strlen($bytes), 'images' => $images,
            'external' => $external, 'embedded' => count($images) - $external, 'writable' => false, 'source' => 'upload',
            'baseTarget' => 'upload', 'baseIsLive' => false, 'liveSha256' => null, 'fileName' => $name,
            'theme' => false, 'themeId' => '', 'themeName' => '', 'themeRefreshRequired' => false, 'themeError' => null, 'themeMessage' => null,
        ];
        if (is_dir($dir) && function_exists('editor_audit')) editor_audit('map.optimizer.upload', '', ['images' => count($steps), 'mode' => $mode, 'strength' => $strength, 'structural' => (bool)$cleanup]);
        return ['job' => map_optimizer_api_public_job($job), 'map' => $summary];
    } finally {
        map_optimizer_job_unlock($workspaceLock);
        if ($workspace !== null) map_optimizer_job_cleanup($workspace, true);
        map_optimizer_job_unlock($jobsLock);
    }
}

/** Reflect a later explicit theme refresh/revert without leaking a private job token into theme state. */
function map_optimizer_api_public_job(array $job): array
{
    $public = map_optimizer_job_public($job);
    if ($job['status'] === 'done' && !empty($job['theme_active'])) {
        try {
            $context = map_optimizer_api_theme_context((int)$job['world'], $job['result']['sha256'] ?? null);
            $public['themeRefreshRequired'] = $context['active'] && (string)($context['entry']['theme'] ?? '') === (string)($job['theme_id'] ?? '') && ($context['entry']['themeRefreshRequired'] ?? false) === true;
        } catch (MapOptimizerException $e) { /* Keep the last known flag if theme state is temporarily unsafe. */ }
    }
    return $public;
}

function map_optimizer_api_job(string $token): array
{
    $root = map_optimizer_jobs_root();
    $owner = map_optimizer_job_owner();
    $dir = map_optimizer_job_dir($root, $token);
    $lock = map_optimizer_job_lock($dir);
    try { return map_optimizer_api_public_job(map_optimizer_job_read($root, $token, $owner)); }
    finally { map_optimizer_job_unlock($lock); }
}

function map_optimizer_api_failure(array &$job, string $dir, Throwable $e, ?int $index = null): void
{
    $code = $e instanceof MapOptimizerException ? $e->codeName : ($e instanceof EditorUserError ? 'map_write' : 'optimizer_error');
    $message = $e instanceof MapOptimizerException || $e instanceof EditorUserError ? $e->getMessage() : 'Не удалось выполнить оптимизацию. Карта не изменена.';
    $job['status'] = $code === 'nothing_to_optimize' ? 'cancelled' : 'failed';
    $job['error'] = $message;
    $job['code'] = $code;
    if ($index !== null && isset($job['steps'][$index])) {
        $job['steps'][$index]['status'] = 'failed';
        $job['steps'][$index]['error'] = $message;
        $job['steps'][$index]['code'] = $code;
    }
    map_optimizer_job_write($dir, $job);
    map_optimizer_job_cleanup($dir);
    if (!$e instanceof MapOptimizerException && !$e instanceof EditorUserError) editor_log_error($e);
}

function map_optimizer_api_step(string $token, int $index): array
{
    $root = map_optimizer_jobs_root();
    $owner = map_optimizer_job_owner();
    $dir = map_optimizer_job_dir($root, $token);
    $lock = map_optimizer_job_lock($dir);
    try {
        $job = map_optimizer_job_read($root, $token, $owner);
        if ($job['status'] === 'failed') map_optimizer_fail((string)($job['code'] ?? 'optimizer_error'), (string)($job['error'] ?? 'Оптимизация завершилась с ошибкой.'), 400);
        if ($job['status'] !== 'running') map_optimizer_fail('job_closed', 'Это задание оптимизации уже завершено.', 409);
        if (!isset($job['steps'][$index])) map_optimizer_fail('job_step', 'Некорректный этап оптимизации.', 400);
        $step = $job['steps'][$index];
        if ($step['status'] === 'done') return map_optimizer_api_public_job($job);
        foreach ($job['steps'] as $position => $prior) if ($position < $index && $prior['status'] !== 'done') map_optimizer_fail('job_step', 'Предыдущий этап оптимизации ещё не завершён.', 409);
        try {
            $dataIndex = (int)($step['data_index'] ?? -1);
            $rawSize = $step['raw_bytes'] ?? null;
            $compressedSize = $step['compressed_bytes'] ?? null;
            $offset = $step['raw_offset'] ?? null;
            $start = $step['data_start'] ?? null;
            if (($step['kind'] ?? '') !== 'embedded' || !is_int($step['data_index'] ?? null) || $dataIndex < 0 || !is_int($rawSize) || $rawSize < 1 || !is_int($compressedSize) || $compressedSize < 1 || !is_int($offset) || $offset < 0 || !is_int($start) || $start < 0) map_optimizer_fail('image_data', 'Встроенная текстура ссылается на отсутствующий блок данных.');
            $compressed = map_optimizer_job_source_block($dir, $start + $offset, $compressedSize);
            $cached = isset($step['preflight_output_compressed_sha256']);
            $stage = $cached
                ? map_optimizer_embedded_cached($step, $compressed, map_optimizer_stage_read($dir, $index))
                : map_optimizer_embedded_compress($compressed, (int)$rawSize, $step, map_optimizer_mode($job['mode'] ?? 'lossless')); // Resume jobs created before disk spooling.
            unset($compressed);
            if (isset($step['preflight_raw_sha256']) && !hash_equals($step['preflight_raw_sha256'], $stage['original_raw_sha256'])) map_optimizer_fail('image_data', 'An image changed after preflight. Restart the optimization.');
            if (isset($step['preflight_output_sha256']) && !hash_equals($step['preflight_output_sha256'], $stage['raw_sha256'])) map_optimizer_fail('image_data', 'An image changed after preflight. Restart the optimization.');
            $step['status'] = 'done';
            $step['compressed_before'] = $step['compressed_before'] ?? $step['compressed_bytes'];
            $step['width'] = $step['variants'][0]['width'] ?? null;
            $step['height'] = $step['variants'][0]['height'] ?? null;
            $step['raw_size'] = $stage['raw_size'];
            $step['raw_sha256'] = $stage['raw_sha256'];
            $step['compressed_size'] = strlen($stage['compressed']);
            $step['changed'] = $stage['changed'];
            if (isset($stage['mode'])) $step['mode'] = $stage['mode'];
            foreach (MAP_OPTIMIZER_STAGE_METRICS as $metric) if (array_key_exists($metric, $stage)) $step[$metric] = $stage[$metric];
            $job['steps'][$index] = $step;
            if ($stage['changed'] && !$cached) map_optimizer_stage_write($dir, $index, $stage['compressed']);
            map_optimizer_job_write($dir, $job);
        } catch (Throwable $e) {
            map_optimizer_api_failure($job, $dir, $e, $index);
            throw $e;
        }
        return map_optimizer_api_public_job($job);
    } finally { map_optimizer_job_unlock($lock); }
}

function map_optimizer_api_job_target(array $job): array
{
    $info = map_optimizer_api_world_info((int)$job['world']);
    if (isset($job['map_path']) && $job['map_path'] !== $info['path']) map_optimizer_fail('map_conflict', 'Путь карты мира изменился. Обновите карту и повторите оптимизацию.', 409);
    $target = map_optimizer_api_target($info, true);
    if (isset($job['target_file']) && $job['target_file'] !== $target['file']) map_optimizer_fail('map_conflict', 'Путь карты мира изменился. Обновите карту и повторите оптимизацию.', 409);
    $base = map_optimizer_api_base($info, true, null, $target, $job['theme_baseline_sha256'] ?? null, $job['result']['sha256'] ?? null);
    if (($job['base_target'] ?? 'world') !== $base['base_target'] || ($job['base_file'] ?? $target['file']) !== $base['base_file']) map_optimizer_fail('theme_conflict', 'The theme changed after optimization. Refresh the map and restart optimization.', 409);
    return ['info' => $info, 'target' => $target, 'base' => $base];
}

function map_optimizer_api_live_guard(array $job, array $base, bool $retry = false): void
{
    $live = $base['live_sha256'];
    if ($live !== null && hash_equals((string)($job['live_sha256'] ?? ''), $live)) return;
    if ($retry && !empty($job['sync_live']) && $live !== null && isset($job['result']['sha256']) && hash_equals($job['result']['sha256'], $live) && $base['base_sha256'] === $live) return;
    map_optimizer_fail('map_conflict', 'Карта изменилась после начала оптимизации. Обновите её и повторите.', 409);
}

/** Finish only stages and validates a candidate; it never writes a base or live map. */
function map_optimizer_api_finish(string $token): array
{
    $root = map_optimizer_jobs_root();
    $owner = map_optimizer_job_owner();
    $dir = map_optimizer_job_dir($root, $token);
    $jobLock = map_optimizer_job_lock($dir);
    $mapLock = null;
    try {
        $job = map_optimizer_job_read($root, $token, $owner);
        if ($job['status'] === 'ready') {
            map_optimizer_job_candidate($dir, $job['result']['sha256'], $job['result']['after']);
            return map_optimizer_api_public_job($job);
        }
        if ($job['status'] === 'done') return map_optimizer_api_public_job($job);
        if ($job['status'] === 'failed') map_optimizer_fail((string)($job['code'] ?? 'optimizer_error'), (string)($job['error'] ?? 'Оптимизация завершилась с ошибкой.'), 400);
        if ($job['status'] !== 'running') map_optimizer_fail('job_closed', 'Это задание оптимизации уже завершено.', 409);
        foreach ($job['steps'] as $step) if ($step['status'] !== 'done') map_optimizer_fail('job_incomplete', 'Ещё не все изображения обработаны.', 409);
        try {
            if (!empty($job['upload'])) {
                // Uploaded maps have no world file: the private snapshot is the
                // only source of truth, so no live/theme/hash guards apply.
                $bytes = map_optimizer_job_source($dir, $job['base_sha256']);
            } else {
                $context = map_optimizer_api_job_target($job);
                $file = $context['target']['file'];
                $data = map_optimizer_api_data_dir();
                $mapLock = map_theme_lock($data . '/map-locks', $file);
                $latestTarget = map_optimizer_api_target($context['info'], true);
                if ($latestTarget['file'] !== $file) map_optimizer_fail('map_conflict', 'Путь карты мира изменился. Обновите карту и повторите оптимизацию.', 409);
                $current = $context['base']['bytes'];
                if (!hash_equals($job['base_sha256'], hash('sha256', $current))) map_optimizer_fail('map_conflict', 'Карта изменилась после начала оптимизации. Обновите её и повторите.', 409);
                map_optimizer_api_live_guard($job, $context['base']);
                map_optimizer_api_theme_guard($job);
                unset($current);
                $bytes = map_optimizer_job_source($dir, $job['base_sha256']);
            }
            $inspection = map_optimizer_inspect($bytes);
            $stages = [];
            foreach ($job['steps'] as $index => $step) {
                $stages[$index] = ['done' => true, 'changed' => $step['changed'], 'raw_size' => $step['raw_size'], 'raw_sha256' => $step['raw_sha256'], 'width' => $step['width'], 'height' => $step['height']];
                if ($step['changed']) {
                    $stages[$index]['compressed_size'] = $step['compressed_size'];
                    $stages[$index]['loader'] = static fn(): string => map_optimizer_stage_read($dir, $index);
                }
            }
            $out = map_optimizer_patch($bytes, $inspection, $job['steps'], $stages);
            // Opt-in structural cleanup: cull quads that never reach the game
            // zone (animation-aware), drop the empty quad layers behind the
            // game layer and the envelopes they orphaned. Accepted only when
            // it actually shrinks the candidate, so the "never grow the map"
            // contract of preview/apply stays intact.
            $structural = null;
            if (!empty($job['cleanup'])) {
                $trial = map_optimizer_structural_cleanup($out);
                if (!empty($trial['changed']) && strlen($trial['bytes']) < strlen($out)) {
                    $out = $trial['bytes'];
                    $structural = $trial['stats'];
                }
            }
            $changed = strlen($out) < strlen($bytes) && !hash_equals($job['base_sha256'], hash('sha256', $out));
            $embedded = 0; $quantized = 0; $hidden = 0; $pixels = 0; $maximum = 0; $squares = 0; $visible = 0;
            foreach ($job['steps'] as $step) {
                if (!$step['changed']) continue;
                $embedded++;
                if (!empty($step['visualChanged'])) $quantized++;
                $hidden += (int)($step['hiddenPixelsChanged'] ?? 0); $pixels += (int)($step['changedPixels'] ?? 0);
                $maximum = max($maximum, (int)($step['maxError'] ?? 0)); $squares += ($step['errorSquares'] ?? 0); $visible += (int)($step['visiblePixels'] ?? 0);
            }
            $job['result'] = ['changed' => $changed, 'before' => strlen($bytes), 'after' => strlen($out), 'saved' => strlen($bytes) - strlen($out), 'sha256' => hash('sha256', $out), 'embedded' => $embedded, 'mode' => map_optimizer_mode($job['mode'] ?? 'lossless'), 'structural' => $structural, 'visualChanged' => $quantized > 0, 'quantized' => $quantized, 'hiddenPixelsChanged' => $hidden, 'changedPixels' => $pixels, 'maxError' => $maximum, 'rmse' => $visible > 0 ? round(sqrt($squares / (3 * $visible)), 4) : 0.0, 'alphaPreserved' => true];
            if (!$changed) {
                $job['status'] = 'cancelled';
                $job['code'] = 'nothing_to_optimize';
                $job['error'] = 'No images can be optimized safely. The map was not changed.';
                map_optimizer_job_write($dir, $job);
                map_optimizer_job_cleanup($dir);
                return map_optimizer_api_public_job($job);
            }
            map_optimizer_job_candidate_write($dir, $out);
            $job['status'] = 'ready';
            map_optimizer_job_write($dir, $job);
            map_optimizer_job_clear_stages($dir);
            if (function_exists('editor_audit')) editor_audit('map.optimizer.ready', '', ['world_id' => (int)$job['world'], 'before' => strlen($bytes), 'after' => strlen($out), 'embedded' => $embedded, 'structural' => $structural !== null]);
            return map_optimizer_api_public_job($job);
        } catch (Throwable $e) {
            map_optimizer_api_failure($job, $dir, $e);
            throw $e;
        }
    } finally { map_theme_unlock($mapLock); map_optimizer_job_unlock($jobLock); }
}

/** Binary preview of a verified, session-owned candidate; no live map is read or written. */
function map_optimizer_api_preview(string $token): array
{
    $root = map_optimizer_jobs_root();
    $owner = map_optimizer_job_owner();
    $dir = map_optimizer_job_dir($root, $token);
    $lock = map_optimizer_job_lock($dir);
    try {
        $job = map_optimizer_job_read($root, $token, $owner);
        if ($job['status'] !== 'ready' || empty($job['result']['changed']) || $job['result']['after'] >= $job['result']['before']) map_optimizer_fail('job_preview', 'The optimized map preview is not available. Finish optimization first.', 409);
        $bytes = map_optimizer_job_candidate($dir, $job['result']['sha256'], $job['result']['after']);
        return ['bytes' => $bytes, 'sha256' => $job['result']['sha256']];
    } finally { map_optimizer_job_unlock($lock); }
}

/** The verified candidate as a download; session-owned like preview, never a world file. */
function map_optimizer_api_download(string $token): array
{
    $root = map_optimizer_jobs_root();
    $owner = map_optimizer_job_owner();
    $dir = map_optimizer_job_dir($root, $token);
    $lock = map_optimizer_job_lock($dir);
    try {
        $job = map_optimizer_job_read($root, $token, $owner);
        if ($job['status'] !== 'ready' || empty($job['result']['changed']) || $job['result']['after'] >= $job['result']['before']) map_optimizer_fail('job_preview', 'The optimized map is not available. Finish optimization first.', 409);
        $bytes = map_optimizer_job_candidate($dir, $job['result']['sha256'], $job['result']['after']);
        $name = is_string($job['file_name'] ?? null) && $job['file_name'] !== '' ? $job['file_name'] : 'optimized.map';
        $ascii = preg_replace('/[^A-Za-z0-9._-]+/', '_', $name);
        if (!is_string($ascii) || $ascii === '') $ascii = 'optimized.map';
        return ['bytes' => $bytes, 'name' => $name, 'ascii' => $ascii, 'sha256' => $job['result']['sha256']];
    } finally { map_optimizer_job_unlock($lock); }
}

/** The uploaded original for the side-by-side preview; never leaves the session. */
function map_optimizer_api_source(string $token): array
{
    $root = map_optimizer_jobs_root();
    $owner = map_optimizer_job_owner();
    $dir = map_optimizer_job_dir($root, $token);
    $lock = map_optimizer_job_lock($dir);
    try {
        $job = map_optimizer_job_read($root, $token, $owner);
        if (!empty($job['upload']) && !in_array($job['status'], ['running', 'ready'], true)) map_optimizer_fail('job_preview', 'The uploaded map preview is not available.', 409);
        $bytes = map_optimizer_job_source($dir, $job['base_sha256']);
        return ['bytes' => $bytes, 'sha256' => $job['base_sha256']];
    } finally { map_optimizer_job_unlock($lock); }
}

/** Only explicit apply can back up and atomically replace the base (never an active themed live map). */
function map_optimizer_api_apply(string $token): array
{
    $root = map_optimizer_jobs_root();
    $owner = map_optimizer_job_owner();
    $dir = map_optimizer_job_dir($root, $token);
    $jobLock = map_optimizer_job_lock($dir);
    $mapLock = null;
    try {
        $job = map_optimizer_job_read($root, $token, $owner);
        if (!empty($job['upload'])) map_optimizer_fail('job_upload', 'Uploaded maps are downloaded instead of applied.', 409);
        if ($job['status'] === 'done') return map_optimizer_api_public_job($job);
        if ($job['status'] !== 'ready' || empty($job['result']['changed'])) map_optimizer_fail('job_closed', 'Finish optimization before applying the map.', 409);
        $out = map_optimizer_job_candidate($dir, $job['result']['sha256'], $job['result']['after']);
        if (strlen($out) >= (int)$job['result']['before']) map_optimizer_fail('nothing_to_optimize', 'No images can be optimized safely. The map was not changed.');
        $context = map_optimizer_api_job_target($job);
        $info = $context['info'];
        $liveFile = $context['target']['file'];
        $base = $context['base'];
        $file = $base['base_file'];
        $data = map_optimizer_api_data_dir();
        $mapLock = map_theme_lock($data . '/map-locks', $liveFile);
        $latestTarget = map_optimizer_api_target($info, true);
        if ($latestTarget['file'] !== $liveFile) map_optimizer_fail('map_conflict', 'Путь карты мира изменился. Обновите карту и повторите оптимизацию.', 409);
        $base = map_optimizer_api_base($info, true, null, $latestTarget, $job['theme_baseline_sha256'] ?? null, $job['result']['sha256'] ?? null);
        if ($base['base_target'] !== ($job['base_target'] ?? 'world') || $base['base_file'] !== $file) map_optimizer_fail('theme_conflict', 'The theme changed after optimization. Refresh the map and restart optimization.', 409);
        $current = $base['bytes'];
        $currentHash = hash('sha256', $current);
        if (!hash_equals($job['base_sha256'], $currentHash) && !hash_equals($job['result']['sha256'], $currentHash)) map_optimizer_fail('map_conflict', 'Карта изменилась после начала оптимизации. Обновите её и повторите.', 409);
        map_optimizer_api_live_guard($job, $base, true);
        // A structural candidate legitimately differs in items: it was built
        // in-process at finish (image part still assert-checked inside patch)
        // and its bytes are hash-verified against result.sha256 on read.
        if (hash_equals($job['base_sha256'], $currentHash) && empty($job['result']['structural'])) map_optimizer_assert_candidate($current, map_optimizer_inspect($current), $out, $job['steps']);
        $replaced = false;
        $liveReplaced = false;
        $liveOriginal = null;
        $sync = $base['base_target'] === 'baseline' && !empty($job['sync_live']);
        if ($sync && $base['live_sha256'] !== null && hash_equals($job['live_sha256'], $base['live_sha256'])) $liveOriginal = map_optimizer_api_local_bytes($liveFile);
        try {
            map_shared_state_update($data . '/map-theme-state.json', static function (array &$state) use ($job, $file, $liveFile, $data, $info, $current, $currentHash, $out, $base, $sync, $liveOriginal, &$replaced, &$liveReplaced): void {
                $theme = map_optimizer_api_theme_guard($job, $currentHash);
                if ($base['base_target'] === 'baseline' && map_optimizer_api_baseline_unsafe($file)) map_optimizer_fail('theme_baseline_invalid', 'The theme baseline is unsafe or unreadable. The map was not changed.', 409);
                clearstatcache(true, $file);
                $latest = @hash_file('sha256', $file);
                if (!is_string($latest) || !hash_equals($currentHash, $latest)) map_optimizer_fail('map_conflict', 'Карта изменилась во время сохранения. Обновите её и повторите.', 409);
                $latestLive = map_optimizer_api_file_hash($liveFile);
                if (!hash_equals($base['live_sha256'], $latestLive)) map_optimizer_fail('map_conflict', 'Карта изменилась во время сохранения. Обновите её и повторите.', 409);
                $replaceBase = hash_equals($job['base_sha256'], $currentHash);
                $replaceLive = $sync && $latestLive !== $job['result']['sha256'];
                if ($replaceBase || $replaceLive) {
                    $backupName = $base['base_target'] === 'baseline' && !$sync ? basename(str_replace('\\', '/', $info['path'])) . '.baseline' : $info['path'];
                    map_theme_backup($data . '/map-backups', (int)$job['world'], $backupName, $replaceBase ? $current : (string)$liveOriginal);
                    clearstatcache(true, $file);
                    $latest = @hash_file('sha256', $file);
                    if (!is_string($latest) || !hash_equals($currentHash, $latest) || !hash_equals($base['live_sha256'], map_optimizer_api_file_hash($liveFile))) map_optimizer_fail('map_conflict', 'Карта изменилась во время сохранения. Обновите её и повторите.', 409);
                    if ($replaceBase) { map_theme_atomic_replace($file, $out); $replaced = true; }
                    if ($replaceLive) { map_theme_atomic_replace($liveFile, $out); $liveReplaced = true; }
                }
                if ($base['base_target'] === 'baseline') {
                    $key = (string)$job['world'];
                    if ($theme['active']) {
                        $state['worlds'][$key]['baselineSha256'] = $job['result']['sha256'];
                        $state['worlds'][$key]['themeRefreshRequired'] = true;
                    } else {
                        if (!isset($state['worlds'][$key]) || !is_array($state['worlds'][$key])) $state['worlds'][$key] = [];
                        $state['worlds'][$key]['baselineSha256'] = $job['result']['sha256'];
                        if ($sync) $state['worlds'][$key]['mapsSha256'] = $job['result']['sha256'];
                    }
                }
            }, 'состояние тем');
        } catch (Throwable $e) {
            if ($liveReplaced) {
                clearstatcache(true, $liveFile);
                $latest = @hash_file('sha256', $liveFile);
                if (is_string($latest) && hash_equals($job['result']['sha256'], $latest) && $liveOriginal !== null) {
                    try { map_theme_atomic_replace($liveFile, $liveOriginal); } catch (Throwable $rollback) { editor_log_error($rollback); }
                }
            }
            if ($replaced) {
                clearstatcache(true, $file);
                $latest = @hash_file('sha256', $file);
                if (is_string($latest) && hash_equals($job['result']['sha256'], $latest)) {
                    try { map_theme_atomic_replace($file, $current); } catch (Throwable $rollback) { editor_log_error($rollback); }
                }
            }
            throw $e;
        }
        map_theme_prune_backups($data . '/map-backups', (int)$job['world']);
        $job['status'] = 'done';
        $job['theme_refresh_required'] = !empty($job['theme_active']);
        map_optimizer_job_write($dir, $job);
        map_optimizer_job_cleanup($dir);
        if (function_exists('editor_audit')) editor_audit('map.optimizer.apply', '', ['world_id' => (int)$job['world'], 'before' => $job['result']['before'], 'after' => $job['result']['after'], 'embedded' => $job['result']['embedded'], 'mode' => map_optimizer_mode($job['mode'] ?? 'lossless'), 'visual_changed' => (bool)($job['result']['visualChanged'] ?? false), 'base_target' => $base['base_target'], 'theme_refresh_required' => $job['theme_refresh_required']]);
        return map_optimizer_api_public_job($job);
    } finally { map_theme_unlock($mapLock); map_optimizer_job_unlock($jobLock); }
}

function map_optimizer_api_cancel(string $token): array
{
    $root = map_optimizer_jobs_root();
    $owner = map_optimizer_job_owner();
    $dir = map_optimizer_job_dir($root, $token);
    $lock = map_optimizer_job_lock($dir, true);
    try {
        $job = map_optimizer_job_read($root, $token, $owner);
        if ($job['status'] === 'done') map_optimizer_fail('job_applied', 'The optimized map has already been applied and cannot be cancelled.', 409);
        if (in_array($job['status'], ['running', 'ready'], true)) {
            $job['status'] = 'cancelled';
            map_optimizer_job_write($dir, $job);
            map_optimizer_job_cleanup($dir);
            if (function_exists('editor_audit')) editor_audit('map.optimizer.cancel', '', ['world_id' => (int)$job['world']]);
        }
        return map_optimizer_api_public_job($job);
    } finally { map_optimizer_job_unlock($lock); }
}

$method = strtoupper((string)($_SERVER['REQUEST_METHOD'] ?? 'GET'));
$action = (string)($_GET['action'] ?? 'list');
try {
    if ($method === 'GET') {
        editor_release_session_lock();
        if ($action === 'list') {
            $worlds = map_optimizer_api_worlds();
            $worlds = array_map(static fn(array $world): array => map_optimizer_api_summary($world, $worlds), $worlds);
            respond(['ok' => true, 'worlds' => $worlds]);
        }
        if ($action === 'map') respond(['ok' => true] + map_optimizer_api_map(map_optimizer_api_world($_GET['world'] ?? null)));
        if ($action === 'status') respond(['ok' => true, 'job' => map_optimizer_api_job((string)($_GET['token'] ?? ''))]);
        if ($action === 'base') {
            $world = map_optimizer_api_world($_GET['world'] ?? null);
            $base = map_optimizer_api_base(map_optimizer_api_world_info($world));
            header_remove('Pragma');
            header('Content-Type: application/octet-stream');
            header('Content-Length: ' . (string)strlen($base['bytes']));
            header('Cache-Control: private, no-store');
            header('Content-Disposition: inline');
            header('ETag: "' . $base['base_sha256'] . '"');
            echo $base['bytes'];
            exit;
        }
        if ($action === 'preview') {
            $preview = map_optimizer_api_preview((string)($_GET['token'] ?? ''));
            header_remove('Pragma');
            header('Content-Type: application/octet-stream');
            header('Content-Length: ' . (string)strlen($preview['bytes']));
            header('Cache-Control: private, no-store');
            header('Content-Disposition: inline');
            header('ETag: "' . $preview['sha256'] . '"');
            echo $preview['bytes'];
            exit;
        }
        if ($action === 'download') {
            $file = map_optimizer_api_download((string)($_GET['token'] ?? ''));
            header_remove('Pragma');
            header('Content-Type: application/octet-stream');
            header('Content-Length: ' . (string)strlen($file['bytes']));
            header('Cache-Control: private, no-store');
            header('Content-Disposition: attachment; filename="' . $file['ascii'] . '"; filename*=UTF-8\'\'' . rawurlencode($file['name']));
            header('ETag: "' . $file['sha256'] . '"');
            echo $file['bytes'];
            exit;
        }
        if ($action === 'source') {
            $source = map_optimizer_api_source((string)($_GET['token'] ?? ''));
            header_remove('Pragma');
            header('Content-Type: application/octet-stream');
            header('Content-Length: ' . (string)strlen($source['bytes']));
            header('Cache-Control: private, no-store');
            header('Content-Disposition: inline');
            header('ETag: "' . $source['sha256'] . '"');
            echo $source['bytes'];
            exit;
        }
        map_optimizer_fail('bad_action', 'Неизвестное действие.', 400);
    }
    if ($method !== 'POST') map_optimizer_fail('method_not_allowed', 'Метод запроса не поддерживается.', 405);
    require_same_origin_json_post();
    editor_release_session_lock();
    // The upload action carries a base64 map, so it gets the full body budget.
    $bodyLimit = $action === 'upload' ? (int)(MAP_OPTIMIZER_MAX_BYTES / 3 * 4) + 65536 : 65536;
    $body = editor_read_json_body($bodyLimit);
    if (!in_array($action, ['start', 'upload', 'step', 'finish', 'apply', 'cancel'], true)) map_optimizer_fail('bad_action', 'Неизвестное действие.', 400);
    if ($action === 'start') {
        $embedded = $body['embedded'] ?? true;
        if (!is_bool($embedded) || !$embedded) map_optimizer_fail('bad_options', 'Only embedded images can be optimized.', 400);
        $mode = map_optimizer_mode(array_key_exists('mode', $body) ? $body['mode'] : 'lossless');
        $cleanup = $body['cleanup'] ?? false;
        if (!is_bool($cleanup)) map_optimizer_fail('bad_options', 'Invalid structural cleanup option.', 400);
        $strength = map_optimizer_api_mode_strength($mode, $body['strength'] ?? null);
        respond(['ok' => true, 'job' => map_optimizer_api_start(map_optimizer_api_world($body['world'] ?? null), strtolower(trim((string)($body['base_sha256'] ?? ''))), $embedded, $mode, $cleanup, $strength)]);
    }
    if ($action === 'upload') {
        $mode = map_optimizer_mode(array_key_exists('mode', $body) ? $body['mode'] : 'lossless');
        $cleanup = $body['cleanup'] ?? false;
        if (!is_bool($cleanup)) map_optimizer_fail('bad_options', 'Invalid structural cleanup option.', 400);
        $name = $body['name'] ?? null;
        $data = $body['data'] ?? null;
        if (!is_string($name) || !is_string($data)) map_optimizer_fail('bad_options', 'Choose a .map file to optimize.', 400);
        respond(['ok' => true] + map_optimizer_api_upload($name, $data, $mode, $body['strength'] ?? null, $cleanup));
    }
    $token = (string)($body['token'] ?? '');
    if ($action === 'step') {
        $raw = $body['index'] ?? null;
        $index = is_int($raw) || is_string($raw) ? filter_var((string)$raw, FILTER_VALIDATE_INT, ['options' => ['min_range' => 0, 'max_range' => MAP_OPTIMIZER_MAX_IMAGES - 1]]) : false;
        if ($index === false) map_optimizer_fail('job_step', 'Некорректный этап оптимизации.', 400);
        respond(['ok' => true, 'job' => map_optimizer_api_step($token, (int)$index)]);
    }
    if ($action === 'finish') respond(['ok' => true, 'job' => map_optimizer_api_finish($token)]);
    if ($action === 'apply') respond(['ok' => true, 'job' => map_optimizer_api_apply($token)]);
    respond(['ok' => true, 'job' => map_optimizer_api_cancel($token)]);
} catch (MapOptimizerException $e) {
    if (in_array($action, ['preview', 'base', 'download', 'source'], true)) header('X-Map-Error: ' . $e->codeName);
    $cancelled = in_array($action, ['start', 'upload'], true) && in_array($e->codeName, ['nothing_to_optimize', 'image_dimensions', 'image_format', 'image_data', 'map_invalid', 'map_too_large', 'too_many_images', 'map_shared', 'theme_state_invalid', 'theme_baseline_invalid', 'theme_baseline_missing', 'theme_conflict'], true);
    respond(['ok' => false, 'code' => $e->codeName, 'error' => $e->getMessage(), 'cancelled' => $cancelled], $e->httpStatus);
} catch (EditorUserError $e) {
    if (in_array($action, ['preview', 'base', 'download', 'source'], true)) header('X-Map-Error: map_write');
    respond(['ok' => false, 'code' => 'map_write', 'error' => $e->getMessage()], 400);
} catch (Throwable $e) {
    if (in_array($action, ['preview', 'base', 'download', 'source'], true)) header('X-Map-Error: optimizer_error');
    editor_internal_error($e, 'Не удалось выполнить оптимизацию карты. Попробуйте ещё раз; если ошибка повторится — сообщите администратору.');
}
