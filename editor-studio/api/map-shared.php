<?php
/**
 * Shared helpers for the map theme and map template endpoints.
 *
 * Both endpoints needed the same small primitives (resolved maps dir,
 * worlds list, PNG headers, the shared "worlds" state file) — keeping them
 * here removes the near-identical copies in each endpoint and keeps the two
 * systems consistent by construction.
 */
declare(strict_types=1);

require_once __DIR__ . '/db-core.php';
require_once __DIR__ . '/map-datafile.php';

/** Resolved maps dir shared by every endpoint (env override → maps/ fallback). */
function map_shared_maps_dir(): ?string
{
    return ddnet_map_first_dir(load_cfg(), 'EDITOR_MAPS_DIR', ['maps', 'data/maps'], 'maps_dir');
}

/** World list for the editor's <select> (id/name/path). Strict writes may fail closed. */
function map_shared_worlds_for_ui(bool $strict = false): array
{
    try {
        $mysqli = db_connect();
        $result = $mysqli->query('SELECT ID, Name, Path FROM tw_worlds ORDER BY ID ASC');
        $rows = [];
        if ($result === false && $strict) throw new EditorUserError('Не удалось загрузить список миров.');
        if ($result !== false) {
            while ($row = $result->fetch_assoc()) {
                $rows[] = [
                    'id' => (int)$row['ID'],
                    'name' => (string)($row['Name'] ?? ''),
                    'path' => (string)($row['Path'] ?? ''),
                ];
            }
            $result->free();
        }
        $mysqli->close();
        return $rows;
    } catch (Throwable $e) {
        if ($strict) throw $e;
        editor_log_error($e);
        return [];
    }
}

/** Gallery mime + caching headers shared by thumbnail sends. */
function map_shared_png_mime_headers(): void
{
    header_remove('Pragma');
    header('Content-Type: image/png');
    header('Cache-Control: private, max-age=600');
    header('X-Content-Type-Options: nosniff');
}

/**
 * Serve a PNG from disk with gallery-friendly headers. Fails with HTTP 404
 * (code/message) when the file is missing/empty, mirroring the endpoints'
 * original behaviour.
 */
function map_shared_send_png(string $path, string $missingCode, string $missingMessage, callable $fail): never
{
    $bytes = @file_get_contents($path);
    if (!is_string($bytes) || $bytes === '') {
        $fail($missingCode, $missingMessage, 404);
    }
    map_shared_png_mime_headers();
    header('Content-Length: ' . (string)strlen($bytes));
    http_response_code(200);
    echo $bytes;
    exit;
}

/**
 * Read the shared "worlds" state file. A missing or malformed file degrades
 * to an empty state rather than an error, so the editor can always open.
 */
function map_shared_state_read(string $path): array
{
    if (is_link($path)) return ['worlds' => []];
    $raw = @file_get_contents($path);
    if (!is_string($raw) || $raw === '') {
        return ['worlds' => []];
    }
    $parsed = json_decode($raw, true);
    if (!is_array($parsed) || !isset($parsed['worlds']) || !is_array($parsed['worlds'])) {
        return ['worlds' => []];
    }
    return $parsed;
}

/** Fail closed on an unsafe or malformed existing state before a writer mutates a map. */
function map_shared_state_read_strict(string $path, string $label = 'состояние'): array
{
    clearstatcache(true, $path);
    if (is_link($path) || (file_exists($path) && !is_file($path))) throw new EditorUserError("Не удалось прочитать {$label}.");
    if (!file_exists($path)) return ['worlds' => []];
    $size = @filesize($path);
    if ($size === false || $size < 1 || $size > 4194304) throw new EditorUserError("Не удалось прочитать {$label}.");
    $raw = @file_get_contents($path, false, null, 0, 4194305);
    $parsed = is_string($raw) && strlen($raw) === $size ? json_decode($raw, true) : null;
    if (!is_array($parsed) || !isset($parsed['worlds']) || !is_array($parsed['worlds'])) throw new EditorUserError("Не удалось прочитать {$label}.");
    return $parsed;
}

/** Write state while the caller already holds its mutex. */
function map_shared_state_persist(string $path, array $state, string $label): void
{
    $dir = dirname($path);
    if (is_link($path)) throw new EditorUserError("Не удалось сохранить {$label}.");
    $json = json_encode($state, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    if (!is_string($json)) throw new EditorUserError("Не удалось сохранить {$label}.");
    $temp = @tempnam($dir, '.state-');
    if (!is_string($temp) || @file_put_contents($temp, $json, LOCK_EX) !== strlen($json)) {
        if (is_string($temp)) @unlink($temp);
        throw new EditorUserError("Не удалось записать {$label}.");
    }
    @chmod($temp, 0600);
    if (!@rename($temp, $path)) { @unlink($temp); throw new EditorUserError("Не удалось сохранить {$label}."); }
}

/** Lock the entire read/modify/write cycle, not just the final rename. */
function map_shared_state_update(string $path, callable $update, string $label = 'состояние', bool $strict = true): mixed
{
    $dir = dirname($path);
    if (!is_dir($dir) && !@mkdir($dir, 0700, true) && !is_dir($dir)) throw new EditorUserError("Не удалось создать каталог {$label}.");
    $lockPath = $path . '.lock';
    if (is_link($lockPath)) throw new EditorUserError("Не удалось заблокировать {$label}.");
    $lock = @fopen($lockPath, 'c');
    if (!is_resource($lock) || !flock($lock, LOCK_EX)) {
        if (is_resource($lock)) @fclose($lock);
        throw new EditorUserError("Не удалось заблокировать {$label}.");
    }
    try {
        $state = $strict ? map_shared_state_read_strict($path, $label) : map_shared_state_read($path);
        $original = $state;
        $result = $update($state);
        if ($state !== $original) map_shared_state_persist($path, $state, $label);
        return $result;
    } finally { @flock($lock, LOCK_UN); @fclose($lock); }
}

/** Replace a complete state file; prefer map_shared_state_update for a mutation. */
function map_shared_state_write(string $path, array $state, string $label = 'состояние'): void
{
    map_shared_state_update($path, static function (array &$current) use ($state): void { $current = $state; }, $label, false);
}

/** The same physical map must not be owned by multiple worlds (including aliases and hard links). */
function map_shared_file_world_conflicts(int $worldId, string $file, array $worlds): array
{
    clearstatcache(true, $file);
    $real = realpath($file);
    if ($real === false) return [];
    $stat = @stat($real);
    if (!is_array($stat)) return [];
    $conflicts = [];
    $root = map_shared_maps_dir();
    foreach ($worlds as $world) {
        if ((int)$world['id'] === $worldId) continue;
        $path = trim((string)($world['path'] ?? ''));
        if ($path === '' || $root === null) continue;
        $other = ddnet_map_resolve($root, $path) ?? ddnet_map_resolve($root, basename(str_replace('\\', '/', $path)));
        if ($other === null) continue;
        clearstatcache(true, $other);
        $otherStat = @stat($other);
        if ($other === $real || (is_array($stat) && is_array($otherStat) && (int)($stat['ino'] ?? 0) > 0 && (int)($otherStat['ino'] ?? 0) > 0 && $stat['dev'] === $otherStat['dev'] && $stat['ino'] === $otherStat['ino'])) $conflicts[] = (int)$world['id'];
    }
    sort($conflicts, SORT_NUMERIC);
    return $conflicts;
}

/** Refuse hard links even when only one world is known; another unlisted alias could exist. */
function map_shared_file_has_hardlinks(string $file): bool
{
    clearstatcache(true, $file);
    $stat = @stat($file);
    return is_array($stat) && (int)($stat['nlink'] ?? 1) > 1;
}
