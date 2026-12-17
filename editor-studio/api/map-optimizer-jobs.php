<?php
/** Private, session-owned staged jobs for incremental Map optimizer progress. */
declare(strict_types=1);

require_once __DIR__ . '/map-optimizer-lib.php';

const MAP_OPTIMIZER_JOB_VERSION = 2;
const MAP_OPTIMIZER_JOB_TTL = 7200;
const MAP_OPTIMIZER_JOB_LIMIT = 16;

function map_optimizer_jobs_root(): string
{
    $root = dirname(__DIR__) . '/data/map-optimizer';
    if (!is_dir($root) && !@mkdir($root, 0700, true) && !is_dir($root)) map_optimizer_fail('job_storage', 'Could not create the map optimizer working directory.', 500);
    if (!is_file($root . '/.htaccess')) @file_put_contents($root . '/.htaccess', "Require all denied\n");
    return $root;
}

function map_optimizer_job_dir(string $root, string $token): string
{
    if (preg_match('/^[a-f0-9]{32}$/D', $token) !== 1) map_optimizer_fail('job_invalid', 'Invalid map optimizer job.', 400);
    $path = $root . '/' . $token;
    if (is_link($path)) map_optimizer_fail('job_invalid', 'Invalid map optimizer job.', 400);
    $base = realpath($root);
    $real = realpath($path);
    if ($base === false || $real === false || !is_dir($real) || !str_starts_with($real, $base . DIRECTORY_SEPARATOR)) {
        map_optimizer_fail('job_missing', 'The optimization job expired or was not found.', 404);
    }
    return $real;
}

function map_optimizer_job_owner(): string
{
    $id = session_id();
    if ($id === '' && (PHP_SAPI === 'cli' || getenv('EDITOR_STUDIO_TEST') === '1')) {
        $user = $_SESSION['editor_studio_user'] ?? 'admin';
        $id = 'cli:' . (is_scalar($user) ? (string)$user : 'admin');
    }
    if ($id === '') map_optimizer_fail('job_session', 'The optimization session is unavailable. Reload the editor.', 401);
    return hash('sha256', $id);
}

function map_optimizer_jobs_lock(string $root)
{
    $lock = @fopen($root . '/.jobs.lock', 'c');
    if (!is_resource($lock) || !flock($lock, LOCK_EX)) {
        if (is_resource($lock)) @fclose($lock);
        map_optimizer_fail('job_busy', 'The optimization queue is busy. Try again.', 409);
    }
    return $lock;
}

function map_optimizer_job_lock(string $dir, bool $wait = false)
{
    $lock = @fopen($dir . '/job.lock', 'c');
    if (!is_resource($lock) || !flock($lock, $wait ? LOCK_EX : LOCK_EX | LOCK_NB)) {
        if (is_resource($lock)) @fclose($lock);
        map_optimizer_fail('job_busy', 'The optimization job is busy. Try again.', 409);
    }
    return $lock;
}

function map_optimizer_job_unlock($lock): void
{
    if (is_resource($lock)) { @flock($lock, LOCK_UN); @fclose($lock); }
}

function map_optimizer_job_write(string $dir, array $job): void
{
    $job['updated_at'] = time();
    $json = json_encode($job, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
    $temp = @tempnam($dir, '.job-');
    if (!is_string($temp) || @file_put_contents($temp, $json, LOCK_EX) !== strlen($json)) {
        if (is_string($temp)) @unlink($temp);
        map_optimizer_fail('job_storage', 'Could not save the optimization job.', 500);
    }
    @chmod($temp, 0600);
    if (!@rename($temp, $dir . '/job.json')) { @unlink($temp); map_optimizer_fail('job_storage', 'Could not save the optimization job.', 500); }
}

function map_optimizer_job_read(string $root, string $token, string $owner): array
{
    $dir = map_optimizer_job_dir($root, $token);
    $file = $dir . '/job.json';
    if (is_link($file) || !is_file($file)) map_optimizer_fail('job_missing', 'The optimization job expired or was not found.', 404);
    $raw = @file_get_contents($file);
    $job = is_string($raw) ? json_decode($raw, true) : null;
    if (!is_array($job) || ($job['token'] ?? '') !== $token || !is_array($job['steps'] ?? null)) map_optimizer_fail('job_invalid', 'The optimization job is invalid.', 400);
    if (!hash_equals((string)($job['owner'] ?? ''), $owner)) map_optimizer_fail('job_forbidden', 'This optimization job belongs to another session.', 403);
    if (($job['version'] ?? 0) !== MAP_OPTIMIZER_JOB_VERSION) {
        map_optimizer_job_cleanup($dir);
        map_optimizer_fail('job_version', 'This optimization used an older workflow and cannot be applied. Start again; the map was not changed.', 410);
    }
    foreach ($job['steps'] as $step) if (($step['kind'] ?? '') !== 'embedded') map_optimizer_fail('job_invalid', 'Only embedded images can be optimized.', 400);
    if (time() - (int)($job['updated_at'] ?? 0) > MAP_OPTIMIZER_JOB_TTL) map_optimizer_fail('job_missing', 'The optimization job expired or was not found.', 404);
    return $job;
}

function map_optimizer_job_create(string $root, array $job, string $bytes): string
{
    $dir = $root . '/' . $job['token'];
    if (is_link($dir) || file_exists($dir)) map_optimizer_fail('job_storage', 'Could not create the optimization job.', 500);
    if (!@mkdir($dir, 0700) && !is_dir($dir)) map_optimizer_fail('job_storage', 'Could not create the optimization job.', 500);
    $temp = @tempnam($dir, '.source-');
    if (!is_string($temp) || @file_put_contents($temp, $bytes, LOCK_EX) !== strlen($bytes)) {
        if (is_string($temp)) @unlink($temp);
        @rmdir($dir);
        map_optimizer_fail('job_storage', 'Could not snapshot the map for optimization.', 500);
    }
    @chmod($temp, 0600);
    if (!@rename($temp, $dir . '/source.map')) { @unlink($temp); @rmdir($dir); map_optimizer_fail('job_storage', 'Could not snapshot the map for optimization.', 500); }
    try { map_optimizer_job_write($dir, $job); }
    catch (Throwable $e) { @unlink($dir . '/source.map'); @rmdir($dir); throw $e; }
    return $dir;
}

function map_optimizer_job_source(string $dir, string $expected): string
{
    $path = $dir . '/source.map';
    if (is_link($path) || !is_file($path)) map_optimizer_fail('job_missing', 'The map snapshot for this optimization expired.', 404);
    $bytes = @file_get_contents($path, false, null, 0, MAP_OPTIMIZER_MAX_BYTES + 1);
    if (!is_string($bytes) || strlen($bytes) > MAP_OPTIMIZER_MAX_BYTES || !hash_equals($expected, hash('sha256', $bytes))) {
        map_optimizer_fail('job_invalid', 'The map snapshot for this optimization is invalid.', 409);
    }
    return $bytes;
}

function map_optimizer_stage_path(string $dir, int $index): string
{
    if ($index < 0 || $index >= MAP_OPTIMIZER_MAX_IMAGES) map_optimizer_fail('job_step', 'Invalid optimization step.', 400);
    return $dir . '/stage-' . $index . '.zlib';
}

function map_optimizer_stage_write(string $dir, int $index, string $compressed): void
{
    $target = map_optimizer_stage_path($dir, $index);
    $temp = @tempnam($dir, '.stage-');
    if (!is_string($temp) || @file_put_contents($temp, $compressed, LOCK_EX) !== strlen($compressed)) {
        if (is_string($temp)) @unlink($temp);
        map_optimizer_fail('job_storage', 'Could not stage an optimized image.', 500);
    }
    @chmod($temp, 0600);
    if (!@rename($temp, $target)) { @unlink($temp); map_optimizer_fail('job_storage', 'Could not stage an optimized image.', 500); }
}

function map_optimizer_stage_read(string $dir, int $index): string
{
    $path = map_optimizer_stage_path($dir, $index);
    if (is_link($path) || !is_file($path)) map_optimizer_fail('job_stage', 'A staged image is missing. Restart the optimization.', 409);
    $bytes = @file_get_contents($path, false, null, 0, MAP_OPTIMIZER_MAX_BYTES + 1);
    if (!is_string($bytes) || $bytes === '' || strlen($bytes) > MAP_OPTIMIZER_MAX_BYTES) map_optimizer_fail('job_stage', 'A staged image is invalid. Restart the optimization.', 409);
    return $bytes;
}

/** Keep the verified candidate separate from the live map until explicit apply. */
function map_optimizer_job_candidate_write(string $dir, string $bytes): void
{
    $temp = @tempnam($dir, '.candidate-');
    if (!is_string($temp) || @file_put_contents($temp, $bytes, LOCK_EX) !== strlen($bytes)) {
        if (is_string($temp)) @unlink($temp);
        map_optimizer_fail('job_storage', 'Could not stage the optimized map for preview.', 500);
    }
    @chmod($temp, 0600);
    if (!@rename($temp, $dir . '/candidate.map')) { @unlink($temp); map_optimizer_fail('job_storage', 'Could not stage the optimized map for preview.', 500); }
}

function map_optimizer_job_candidate(string $dir, string $expected, int $size): string
{
    $path = $dir . '/candidate.map';
    if (is_link($path) || !is_file($path)) map_optimizer_fail('job_missing', 'The optimized map preview expired. Restart the optimization.', 404);
    $bytes = @file_get_contents($path, false, null, 0, MAP_OPTIMIZER_MAX_BYTES + 1);
    if (!is_string($bytes) || $bytes === '' || strlen($bytes) !== $size || strlen($bytes) > MAP_OPTIMIZER_MAX_BYTES || !hash_equals($expected, hash('sha256', $bytes))) {
        map_optimizer_fail('job_invalid', 'The optimized map preview failed validation. Restart the optimization.', 409);
    }
    return $bytes;
}

function map_optimizer_job_clear_stages(string $dir): void
{
    foreach (glob($dir . '/stage-*.zlib') ?: [] as $file) if (is_file($file) && !is_link($file)) @unlink($file);
    foreach (glob($dir . '/.stage-*') ?: [] as $file) if (is_file($file) && !is_link($file)) @unlink($file);
}

/** Remove only known files; never follow symlinks or delete arbitrary user data. */
function map_optimizer_job_cleanup(string $dir, bool $removeState = false): void
{
    map_optimizer_job_clear_stages($dir);
    foreach (glob($dir . '/.source-*') ?: [] as $file) if (is_file($file) && !is_link($file)) @unlink($file);
    foreach (glob($dir . '/.candidate-*') ?: [] as $file) if (is_file($file) && !is_link($file)) @unlink($file);
    foreach (glob($dir . '/.job-*') ?: [] as $file) if (is_file($file) && !is_link($file)) @unlink($file);
    foreach (['source.map', 'candidate.map'] as $name) if (is_file($dir . '/' . $name) && !is_link($dir . '/' . $name)) @unlink($dir . '/' . $name);
    if ($removeState) {
        foreach (['job.json', 'job.lock'] as $name) if (is_file($dir . '/' . $name) && !is_link($dir . '/' . $name)) @unlink($dir . '/' . $name);
        @rmdir($dir);
    }
}

function map_optimizer_jobs_prune(string $root): int
{
    $entries = [];
    foreach (glob($root . '/*') ?: [] as $dir) {
        if (!is_dir($dir) || is_link($dir) || preg_match('/^[a-f0-9]{32}$/D', basename($dir)) !== 1) continue;
        $mtime = @filemtime($dir . '/job.json');
        $raw = @file_get_contents($dir . '/job.json');
        $job = is_string($raw) ? json_decode($raw, true) : null;
        $entries[] = ['dir' => $dir, 'mtime' => is_int($mtime) ? $mtime : 0, 'status' => is_array($job) ? (string)($job['status'] ?? '') : '', 'old' => is_array($job) && ($job['version'] ?? 0) !== MAP_OPTIMIZER_JOB_VERSION];
    }
    usort($entries, static fn($a, $b) => $a['mtime'] <=> $b['mtime']);
    $count = count($entries);
    foreach ($entries as $entry) {
        $expired = $entry['old'] || time() - $entry['mtime'] > MAP_OPTIMIZER_JOB_TTL;
        if (!$expired && ($count < MAP_OPTIMIZER_JOB_LIMIT || in_array($entry['status'], ['running', 'ready'], true))) continue;
        $lock = @fopen($entry['dir'] . '/job.lock', 'c');
        if (!is_resource($lock) || !flock($lock, LOCK_EX | LOCK_NB)) { if (is_resource($lock)) fclose($lock); continue; }
        map_optimizer_job_cleanup($entry['dir']);
        @unlink($entry['dir'] . '/job.json');
        @flock($lock, LOCK_UN); @fclose($lock);
        @unlink($entry['dir'] . '/job.lock');
        @rmdir($entry['dir']);
        $count--;
    }
    return $count;
}

/** Called under the global queue lock; prevents simultaneous writers for a physical map. */
function map_optimizer_jobs_active(string $root, string $file): ?array
{
    foreach (glob($root . '/*/job.json') ?: [] as $path) {
        if (is_link($path)) continue;
        $raw = @file_get_contents($path);
        $job = is_string($raw) ? json_decode($raw, true) : null;
        if (!is_array($job) || ($job['version'] ?? 0) !== MAP_OPTIMIZER_JOB_VERSION || !in_array($job['status'] ?? '', ['running', 'ready'], true) || time() - (int)($job['updated_at'] ?? 0) > MAP_OPTIMIZER_JOB_TTL) continue;
        if (($job['target_file'] ?? '') === $file) return $job;
    }
    return null;
}

function map_optimizer_job_public(array $job): array
{
    $steps = [];
    $completed = 0;
    foreach ($job['steps'] as $index => $step) {
        $status = (string)($step['status'] ?? 'pending');
        if ($status === 'done') $completed++;
        $steps[] = [
            'index' => $index, 'kind' => $step['kind'], 'name' => $step['name'], 'ordinals' => $step['ordinals'],
            'status' => $status, 'error' => $step['error'] ?? null, 'code' => $step['code'] ?? null,
            'width' => $step['width'] ?? null, 'height' => $step['height'] ?? null,
            'rawBytes' => $step['raw_size'] ?? null,
            'compressedBefore' => $step['compressed_before'] ?? null, 'compressedBytes' => $step['compressed_size'] ?? $step['compressed_bytes'] ?? null, 'changed' => $step['changed'] ?? null,
        ];
    }
    return [
        'token' => $job['token'], 'world' => $job['world'], 'baseSha256' => $job['base_sha256'], 'status' => $job['status'],
        'embedded' => true, 'steps' => $steps, 'completed' => $completed, 'total' => count($steps),
        'error' => $job['error'] ?? null, 'code' => $job['code'] ?? null, 'result' => $job['result'] ?? null,
        'preview' => $job['status'] === 'ready' && isset($job['result']['sha256']) && ($job['result']['after'] ?? 0) < ($job['result']['before'] ?? 0),
    ];
}
