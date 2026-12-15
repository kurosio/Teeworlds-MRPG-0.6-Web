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

/** World list for the editor's <select> (id/name/path). Never throws. */
function map_shared_worlds_for_ui(): array
{
    try {
        $mysqli = db_connect();
        $result = $mysqli->query('SELECT ID, Name, Path FROM tw_worlds ORDER BY ID ASC');
        $rows = [];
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
    $raw = @file_get_contents($path);
    if (!is_string($raw) || $raw === '') {
        return ['worlds' => []];
    }
    $parsed = json_decode($raw, true);
    if (!is_array($parsed) || !isset($parsed['worlds']) || !is_array($parsed['worlds'])) {
        return ['worlds' => []];
    }
    return ['worlds' => $parsed['worlds']];
}

/**
 * Atomic write of the shared state file. The lock is an advisory mutex around
 * the whole read-modify-write cycle of the caller (the file is rewritten in
 * place via a temp file + rename, so readers never see a torn file).
 *
 * @param string $path   Target file.
 * @param array<string,mixed> $state  Full state (must carry a 'worlds' map).
 */
function map_shared_state_write(string $path, array $state, string $label = 'состояние'): void
{
    $dir = dirname($path);
    if (!is_dir($dir) && !@mkdir($dir, 0700, true) && !is_dir($dir)) {
        throw new EditorUserError("Не удалось создать каталог {$label}.");
    }
    $lockPath = $path . '.lock';
    $lock = @fopen($lockPath, 'c');
    if (!is_resource($lock) || !flock($lock, LOCK_EX)) {
        throw new EditorUserError("Не удалось заблокировать {$label}.");
    }
    try {
        $json = json_encode($state, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        if (!is_string($json)) {
            throw new EditorUserError("Не удалось сохранить {$label}.");
        }
        $temp = @tempnam($dir, '.state-');
        if (!is_string($temp) || !@file_put_contents($temp, $json, LOCK_EX)) {
            if (is_string($temp)) {
                @unlink($temp);
            }
            throw new EditorUserError("Не удалось записать {$label}.");
        }
        @chmod($temp, 0600);
        if (!@rename($temp, $path)) {
            @unlink($temp);
            throw new EditorUserError("Не удалось сохранить {$label}.");
        }
    } finally {
        @flock($lock, LOCK_UN);
        @fclose($lock);
    }
}
