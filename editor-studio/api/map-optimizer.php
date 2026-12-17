<?php
/** Administrator-only, staged optimizer for embedded DDNet map images only. */
declare(strict_types=1);

require_once __DIR__ . '/db-core.php';
require_once __DIR__ . '/map-shared.php';
require_once __DIR__ . '/map-theme-lib.php'; // Shared map lock, backup and atomic replacement.
require_once __DIR__ . '/map-optimizer-jobs.php';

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
    return $file ?? ddnet_map_resolve($root, basename(str_replace('\\', '/', $path)));
}

function map_optimizer_api_bridge(array $cfg, array $query, int $limit): array
{
    $base = trim((string)($cfg['map_api'] ?? ''));
    if ($base === '') return [];
    $query = array_filter($query, static fn($value) => $value !== '' && $value !== null);
    return map_api_request($base . (str_contains($base, '?') ? '&' : '?') . http_build_query($query), (string)($cfg['map_api_token'] ?? ''), $limit);
}

function map_optimizer_api_summary(array $world, ?array $worlds = null): array
{
    $path = trim($world['path']);
    $file = map_optimizer_api_local($path);
    $cfg = load_cfg();
    $remote = trim((string)($cfg['map_api'] ?? '')) !== '';
    $size = $file !== null ? @filesize($file) : false;
    $source = $file !== null ? 'local' : ($path !== '' && $remote ? 'remote' : 'unavailable');
    $conflicts = $file !== null ? map_shared_file_world_conflicts($world['id'], $file, $worlds ?? map_optimizer_api_worlds()) : [];
    $hardlinks = $file !== null && map_shared_file_has_hardlinks($file);
    $writable = $file !== null && $size !== false && $size <= MAP_OPTIMIZER_MAX_BYTES && is_writable($file) && is_writable(dirname($file)) && !$conflicts && !$hardlinks;
    $code = null;
    if ($path === '') $code = 'map_path_missing';
    elseif ($file === null && !$remote) $code = 'map_missing';
    elseif ($file !== null && $size === false) $code = 'map_unreadable';
    elseif ($file !== null && $size > MAP_OPTIMIZER_MAX_BYTES) $code = 'map_too_large';
    elseif ($conflicts || $hardlinks) $code = 'map_shared';
    elseif ($file !== null && !$writable) $code = 'map_readonly';
    elseif ($source === 'remote') $code = 'map_remote_readonly';
    return [
        'id' => $world['id'], 'name' => $world['name'], 'path' => $path,
        'fileName' => $path === '' ? '' : basename(str_replace('\\', '/', $path)),
        'size' => is_int($size) ? $size : null, 'writable' => $writable, 'source' => $source, 'code' => $code, 'conflicts' => $conflicts, 'hardlinks' => $hardlinks,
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

function map_optimizer_api_bytes(array $world, bool $requireWritable = false): array
{
    $target = map_optimizer_api_target($world, $requireWritable);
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

/** Read strict theme metadata without modifying the theme or its pristine baseline. */
function map_optimizer_api_theme_context(int $world, ?string $knownBaseline = null): array
{
    $data = map_optimizer_api_data_dir();
    $statePath = $data . '/map-theme-state.json';
    $state = ['worlds' => []];
    if (is_link($statePath)) map_optimizer_fail('theme_state_invalid', 'The map theme state is unsafe or unreadable. The map was not changed.', 409);
    if (file_exists($statePath)) {
        $raw = @file_get_contents($statePath, false, null, 0, 1048577);
        $parsed = is_string($raw) && strlen($raw) <= 1048576 ? json_decode($raw, true) : null;
        if (!is_array($parsed) || !isset($parsed['worlds']) || !is_array($parsed['worlds'])) map_optimizer_fail('theme_state_invalid', 'The map theme state is unsafe or unreadable. The map was not changed.', 409);
        $state = $parsed;
    }
    $entry = $state['worlds'][(string)$world] ?? null;
    if ($entry !== null && !is_array($entry)) map_optimizer_fail('theme_state_invalid', 'The map theme state is unsafe or unreadable. The map was not changed.', 409);
    $entry = is_array($entry) ? $entry : [];
    $active = trim((string)($entry['theme'] ?? '')) !== '';
    $baselinePath = $data . '/map-themes/baselines/' . $world . '.map';
    if (is_link($baselinePath) || (file_exists($baselinePath) && (!is_file($baselinePath) || map_shared_file_has_hardlinks($baselinePath)))) map_optimizer_fail('theme_baseline_invalid', 'The theme baseline is unsafe or unreadable. The map was not changed.', 409);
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
    if ($active && $baseline === null) map_optimizer_fail('theme_baseline_missing', 'The applied theme has no baseline. Restore it before optimizing this map.', 409);
    if ($active && isset($entry['baselineSha256']) && (!is_string($entry['baselineSha256']) || !hash_equals($entry['baselineSha256'], (string)$baseline))) map_optimizer_fail('theme_conflict', 'The theme baseline changed. Refresh the map and restart optimization.', 409);
    $signature = map_optimizer_api_theme_signature($entry, $baseline);
    return ['entry' => $entry, 'active' => $active, 'baseline' => $baseline, 'signature' => $signature];
}

function map_optimizer_api_theme_signature(array $entry, ?string $baseline): string
{
    $sort = static function (&$value) use (&$sort): void { if (is_array($value)) { ksort($value); foreach ($value as &$child) $sort($child); unset($child); } };
    $sort($entry);
    return hash('sha256', json_encode([$entry, $baseline], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR));
}

function map_optimizer_api_theme_guard(array $job, ?string $currentHash = null): array
{
    $context = map_optimizer_api_theme_context((int)$job['world'], $job['theme_baseline_sha256'] ?? null);
    $expected = $job['theme_signature'] ?? null;
    if (!is_string($expected)) map_optimizer_fail('theme_conflict', 'The theme changed after optimization. Refresh the map and restart optimization.', 409);
    if (hash_equals($expected, $context['signature'])) return $context;
    // A retry after atomic replacement may see only our own mapSha256 update.
    if ($currentHash !== null && isset($job['result']['sha256']) && hash_equals($job['result']['sha256'], $currentHash) && $context['active']) {
        $entry = $context['entry'];
        $entry['mapSha256'] = $job['base_sha256'];
        if (hash_equals($expected, map_optimizer_api_theme_signature($entry, $context['baseline']))) return $context;
        unset($entry['mapSha256']);
        if (hash_equals($expected, map_optimizer_api_theme_signature($entry, $context['baseline']))) return $context;
    }
    map_optimizer_fail('theme_conflict', 'The theme changed after optimization. Refresh the map and restart optimization.', 409);
}

function map_optimizer_api_map(int $world): array
{
    $info = map_optimizer_api_world_info($world);
    $result = map_optimizer_api_bytes($info);
    $inspection = map_optimizer_inspect($result['bytes']);
    $images = map_optimizer_public_images($inspection);
    $external = count(array_filter($images, static fn($image) => $image['external']));
    $theme = null;
    try { $theme = map_optimizer_api_theme_context($world); }
    catch (MapOptimizerException $e) { $theme = ['error' => $e->codeName, 'message' => $e->getMessage()]; }
    $payload = $result['summary'] + [
        'worldId' => $world, 'sha256' => hash('sha256', $result['bytes']), 'images' => $images,
        'external' => $external, 'embedded' => count($images) - $external,
        'theme' => $theme['active'] ?? false, 'themeName' => $theme['entry']['themeName'] ?? $theme['entry']['theme'] ?? '', 'themeError' => $theme['error'] ?? null, 'themeMessage' => $theme['message'] ?? null,
    ];
    if (isset($theme['error'])) { $payload['writable'] = false; if ($payload['code'] === null) $payload['code'] = $theme['error']; }
    return $payload;
}

function map_optimizer_api_start(int $world, string $expected, bool $embedded = true): array
{
    if (!$embedded) map_optimizer_fail('bad_options', 'Only embedded images can be optimized.', 400);
    if (preg_match('/^[a-f0-9]{64}$/D', $expected) !== 1) map_optimizer_fail('map_hash', 'Не передана контрольная сумма текущей карты.', 400);
    $info = map_optimizer_api_world_info($world);
    $root = map_optimizer_jobs_root();
    $data = map_optimizer_api_data_dir();
    $lock = null;
    $jobsLock = null;
    try {
        $target = map_optimizer_api_target($info, true);
        $lock = map_theme_lock($data . '/map-locks', $target['file']);
        $latestTarget = map_optimizer_api_target($info, true);
        if ($latestTarget['file'] !== $target['file']) map_optimizer_fail('map_conflict', 'Путь карты мира изменился. Обновите карту и повторите оптимизацию.', 409);
        $bytes = map_optimizer_api_local_bytes($target['file']);
        if (!hash_equals($expected, hash('sha256', $bytes))) map_optimizer_fail('map_conflict', 'Карта изменилась после открытия. Обновите её и повторите оптимизацию.', 409);
        $inspection = map_optimizer_inspect($bytes);
        $theme = map_optimizer_api_theme_context($world);
        $steps = map_optimizer_preflight($bytes, $inspection);
        $jobsLock = map_optimizer_jobs_lock($root);
        if (map_optimizer_jobs_prune($root) >= MAP_OPTIMIZER_JOB_LIMIT) map_optimizer_fail('job_limit', 'Too many optimization jobs are active. Try again after an existing job expires.', 429);
        $active = map_optimizer_jobs_active($root, $target['file']);
        if ($active !== null) {
            if ($active['owner'] === map_optimizer_job_owner() && $active['world'] === $world) {
                if ($active['base_sha256'] === $expected) return map_optimizer_job_public($active);
                map_optimizer_fail('map_conflict', 'Карта изменилась после открытия. Обновите её и повторите оптимизацию.', 409);
            }
            map_optimizer_fail('map_busy', 'Another optimization is already active for this map. Finish or cancel it before starting another.', 409);
        }
        foreach ($steps as &$step) $step['status'] = 'pending';
        unset($step);
        $job = [
            'version' => MAP_OPTIMIZER_JOB_VERSION, 'token' => bin2hex(random_bytes(16)), 'owner' => map_optimizer_job_owner(), 'world' => $world,
            'base_sha256' => $expected, 'map_path' => $info['path'], 'target_file' => $target['file'], 'theme_signature' => $theme['signature'], 'theme_baseline_sha256' => $theme['baseline'], 'status' => 'running', 'embedded' => true, 'steps' => $steps,
            'source_bytes' => strlen($bytes), 'created_at' => time(), 'updated_at' => time(),
        ];
        $dir = map_optimizer_job_create($root, $job, $bytes);
        if (is_dir($dir) && function_exists('editor_audit')) editor_audit('map.optimizer.start', '', ['world_id' => $world, 'images' => count($steps)]);
        return map_optimizer_job_public($job);
    } finally { map_optimizer_job_unlock($jobsLock); map_theme_unlock($lock); }
}

function map_optimizer_api_job(string $token): array
{
    $root = map_optimizer_jobs_root();
    $owner = map_optimizer_job_owner();
    $dir = map_optimizer_job_dir($root, $token);
    $lock = map_optimizer_job_lock($dir);
    try { return map_optimizer_job_public(map_optimizer_job_read($root, $token, $owner)); }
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
        if ($step['status'] === 'done') return map_optimizer_job_public($job);
        foreach ($job['steps'] as $position => $prior) if ($position < $index && $prior['status'] !== 'done') map_optimizer_fail('job_step', 'Предыдущий этап оптимизации ещё не завершён.', 409);
        try {
            $dataIndex = (int)$step['data_index'];
            $rawSize = $step['raw_bytes'];
            $compressedSize = $step['compressed_bytes'];
            $offset = $step['raw_offset'] ?? null;
            $start = $step['data_start'] ?? null;
            if (($step['kind'] ?? '') !== 'embedded' || $dataIndex < 0 || $rawSize === null || $compressedSize === null || $offset === null || $start === null) map_optimizer_fail('image_data', 'Встроенная текстура ссылается на отсутствующий блок данных.');
            $source = $dir . '/source.map';
            if (is_link($source) || !is_file($source)) map_optimizer_fail('job_missing', 'Снимок карты для оптимизации не найден.', 404);
            $handle = @fopen($source, 'rb');
            if (!is_resource($handle)) map_optimizer_fail('job_missing', 'Снимок карты для оптимизации не найден.', 404);
            try {
                if (@fseek($handle, $start + $offset) !== 0) map_optimizer_fail('image_data', 'Не удалось прочитать блок встроенной текстуры.');
                $compressed = @stream_get_contents($handle, $compressedSize);
            } finally { @fclose($handle); }
            if (!is_string($compressed) || strlen($compressed) !== $compressedSize) map_optimizer_fail('image_data', 'Блок встроенной текстуры повреждён.');
            $stage = map_optimizer_embedded_compress($compressed, (int)$rawSize, $step);
            unset($compressed);
            if (isset($step['preflight_raw_sha256']) && !hash_equals($step['preflight_raw_sha256'], $stage['raw_sha256'])) map_optimizer_fail('image_data', 'An image changed after preflight. Restart the optimization.');
            $step['status'] = 'done';
            $step['compressed_before'] = $step['compressed_before'] ?? $step['compressed_bytes'];
            $step['width'] = $step['variants'][0]['width'] ?? null;
            $step['height'] = $step['variants'][0]['height'] ?? null;
            $step['raw_size'] = $stage['raw_size'];
            $step['raw_sha256'] = $stage['raw_sha256'];
            $step['compressed_size'] = strlen($stage['compressed']);
            $step['changed'] = $stage['changed'];
            $job['steps'][$index] = $step;
            if ($stage['changed']) map_optimizer_stage_write($dir, $index, $stage['compressed']);
            map_optimizer_job_write($dir, $job);
        } catch (Throwable $e) {
            map_optimizer_api_failure($job, $dir, $e, $index);
            throw $e;
        }
        return map_optimizer_job_public($job);
    } finally { map_optimizer_job_unlock($lock); }
}

function map_optimizer_api_job_target(array $job): array
{
    $info = map_optimizer_api_world_info((int)$job['world']);
    if (isset($job['map_path']) && $job['map_path'] !== $info['path']) map_optimizer_fail('map_conflict', 'Путь карты мира изменился. Обновите карту и повторите оптимизацию.', 409);
    $target = map_optimizer_api_target($info, true);
    if (isset($job['target_file']) && $job['target_file'] !== $target['file']) map_optimizer_fail('map_conflict', 'Путь карты мира изменился. Обновите карту и повторите оптимизацию.', 409);
    return ['info' => $info, 'target' => $target];
}

/** Finish only stages and validates a candidate; it never writes the live map. */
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
            return map_optimizer_job_public($job);
        }
        if ($job['status'] === 'done') return map_optimizer_job_public($job);
        if ($job['status'] === 'failed') map_optimizer_fail((string)($job['code'] ?? 'optimizer_error'), (string)($job['error'] ?? 'Оптимизация завершилась с ошибкой.'), 400);
        if ($job['status'] !== 'running') map_optimizer_fail('job_closed', 'Это задание оптимизации уже завершено.', 409);
        foreach ($job['steps'] as $step) if ($step['status'] !== 'done') map_optimizer_fail('job_incomplete', 'Ещё не все изображения обработаны.', 409);
        try {
            $context = map_optimizer_api_job_target($job);
            $file = $context['target']['file'];
            $data = map_optimizer_api_data_dir();
            $mapLock = map_theme_lock($data . '/map-locks', $file);
            $latestTarget = map_optimizer_api_target($context['info'], true);
            if ($latestTarget['file'] !== $file) map_optimizer_fail('map_conflict', 'Путь карты мира изменился. Обновите карту и повторите оптимизацию.', 409);
            $current = map_optimizer_api_local_bytes($file);
            if (!hash_equals($job['base_sha256'], hash('sha256', $current))) map_optimizer_fail('map_conflict', 'Карта изменилась после начала оптимизации. Обновите её и повторите.', 409);
            map_optimizer_api_theme_guard($job);
            unset($current);
            $bytes = map_optimizer_job_source($dir, $job['base_sha256']);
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
            $changed = strlen($out) < strlen($bytes) && !hash_equals($job['base_sha256'], hash('sha256', $out));
            $embedded = 0;
            foreach ($job['steps'] as $step) if ($step['changed']) $embedded++;
            $job['result'] = ['changed' => $changed, 'before' => strlen($bytes), 'after' => strlen($out), 'saved' => strlen($bytes) - strlen($out), 'sha256' => hash('sha256', $out), 'embedded' => $embedded];
            if (!$changed) {
                $job['status'] = 'cancelled';
                $job['code'] = 'nothing_to_optimize';
                $job['error'] = 'No images can be optimized safely. The map was not changed.';
                map_optimizer_job_write($dir, $job);
                map_optimizer_job_cleanup($dir);
                return map_optimizer_job_public($job);
            }
            map_optimizer_job_candidate_write($dir, $out);
            $job['status'] = 'ready';
            map_optimizer_job_write($dir, $job);
            map_optimizer_job_clear_stages($dir);
            if (function_exists('editor_audit')) editor_audit('map.optimizer.ready', '', ['world_id' => (int)$job['world'], 'before' => strlen($bytes), 'after' => strlen($out), 'embedded' => $embedded]);
            return map_optimizer_job_public($job);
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

/** Only explicit apply can back up and atomically replace the live map. */
function map_optimizer_api_apply(string $token): array
{
    $root = map_optimizer_jobs_root();
    $owner = map_optimizer_job_owner();
    $dir = map_optimizer_job_dir($root, $token);
    $jobLock = map_optimizer_job_lock($dir);
    $mapLock = null;
    try {
        $job = map_optimizer_job_read($root, $token, $owner);
        if ($job['status'] === 'done') return map_optimizer_job_public($job);
        if ($job['status'] !== 'ready' || empty($job['result']['changed'])) map_optimizer_fail('job_closed', 'Finish optimization before applying the map.', 409);
        $out = map_optimizer_job_candidate($dir, $job['result']['sha256'], $job['result']['after']);
        if (strlen($out) >= (int)$job['result']['before']) map_optimizer_fail('nothing_to_optimize', 'No images can be optimized safely. The map was not changed.');
        $context = map_optimizer_api_job_target($job);
        $info = $context['info'];
        $file = $context['target']['file'];
        $data = map_optimizer_api_data_dir();
        $mapLock = map_theme_lock($data . '/map-locks', $file);
        $latestTarget = map_optimizer_api_target($info, true);
        if ($latestTarget['file'] !== $file) map_optimizer_fail('map_conflict', 'Путь карты мира изменился. Обновите карту и повторите оптимизацию.', 409);
        $current = map_optimizer_api_local_bytes($file);
        $currentHash = hash('sha256', $current);
        if (!hash_equals($job['base_sha256'], $currentHash) && !hash_equals($job['result']['sha256'], $currentHash)) map_optimizer_fail('map_conflict', 'Карта изменилась после начала оптимизации. Обновите её и повторите.', 409);
        if (hash_equals($job['base_sha256'], $currentHash)) map_optimizer_assert_candidate($current, map_optimizer_inspect($current), $out, $job['steps']);
        $replaced = false;
        try {
            map_shared_state_update($data . '/map-theme-state.json', static function (array &$state) use ($job, $file, $data, $info, $current, $currentHash, $out, &$replaced): void {
                $theme = map_optimizer_api_theme_guard($job, $currentHash);
                clearstatcache(true, $file);
                $latest = @hash_file('sha256', $file);
                if (!is_string($latest) || !hash_equals($currentHash, $latest)) map_optimizer_fail('map_conflict', 'Карта изменилась во время сохранения. Обновите её и повторите.', 409);
                if (hash_equals($job['base_sha256'], $currentHash)) {
                    map_theme_backup($data . '/map-backups', (int)$job['world'], $info['path'], $current);
                    clearstatcache(true, $file);
                    $latest = @hash_file('sha256', $file);
                    if (!is_string($latest) || !hash_equals($currentHash, $latest)) map_optimizer_fail('map_conflict', 'Карта изменилась во время сохранения. Обновите её и повторите.', 409);
                    map_theme_atomic_replace($file, $out);
                    $replaced = true;
                }
                if ($theme['active']) {
                    $key = (string)$job['world'];
                    $state['worlds'][$key]['mapSha256'] = $job['result']['sha256'];
                }
            }, 'состояние тем');
        } catch (Throwable $e) {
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
        map_optimizer_job_write($dir, $job);
        map_optimizer_job_cleanup($dir);
        if (function_exists('editor_audit')) editor_audit('map.optimizer.apply', '', ['world_id' => (int)$job['world'], 'before' => $job['result']['before'], 'after' => $job['result']['after'], 'embedded' => $job['result']['embedded']]);
        return map_optimizer_job_public($job);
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
        return map_optimizer_job_public($job);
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
        map_optimizer_fail('bad_action', 'Неизвестное действие.', 400);
    }
    if ($method !== 'POST') map_optimizer_fail('method_not_allowed', 'Метод запроса не поддерживается.', 405);
    require_same_origin_json_post();
    editor_release_session_lock();
    $body = editor_read_json_body(65536);
    if (!in_array($action, ['start', 'step', 'finish', 'apply', 'cancel'], true)) map_optimizer_fail('bad_action', 'Неизвестное действие.', 400);
    if ($action === 'start') {
        $embedded = $body['embedded'] ?? true;
        if (!is_bool($embedded) || !$embedded) map_optimizer_fail('bad_options', 'Only embedded images can be optimized.', 400);
        respond(['ok' => true, 'job' => map_optimizer_api_start(map_optimizer_api_world($body['world'] ?? null), strtolower(trim((string)($body['base_sha256'] ?? ''))), $embedded)]);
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
    if ($action === 'preview') header('X-Map-Error: ' . $e->codeName);
    $cancelled = $action === 'start' && in_array($e->codeName, ['nothing_to_optimize', 'image_dimensions', 'image_format', 'image_data', 'map_invalid', 'map_too_large', 'too_many_images', 'map_shared', 'theme_state_invalid', 'theme_baseline_invalid', 'theme_baseline_missing', 'theme_conflict'], true);
    respond(['ok' => false, 'code' => $e->codeName, 'error' => $e->getMessage(), 'cancelled' => $cancelled], $e->httpStatus);
} catch (EditorUserError $e) {
    if ($action === 'preview') header('X-Map-Error: map_write');
    respond(['ok' => false, 'code' => 'map_write', 'error' => $e->getMessage()], 400);
} catch (Throwable $e) {
    if ($action === 'preview') header('X-Map-Error: optimizer_error');
    editor_internal_error($e, 'Не удалось выполнить оптимизацию карты. Попробуйте ещё раз; если ошибка повторится — сообщите администратору.');
}
