<?php
// File API for scenarios (list / load / save JSON in scenarios/).
// Admin only: guests and anonymous users have no access to scenario files.

declare(strict_types=1);

require_once __DIR__ . '/api/db-core.php';
require_once __DIR__ . '/api/scenario-files.php';

const SCENARIO_EDITOR_MAX_BYTES = 8 * 1024 * 1024;

bootstrap_editor_api(true);

// Директория для хранения файлов сценариев
$scenariosDir = __DIR__ . '/scenarios/';
$method = strtoupper((string)($_SERVER['REQUEST_METHOD'] ?? 'GET'));

if (!is_dir($scenariosDir)) {
    mkdir($scenariosDir, 0755, true);
}

/**
 * Безопасное имя файла: только basename из букв/цифр/[_ .-], всегда с расширением .json.
 * Возвращает '' если имя некорректно.
 */
function sanitize_filename(string $filename): string
{
    $name = basename(str_replace('\\', '/', trim($filename)));
    if (str_ends_with(strtolower($name), '.json')) {
        $name = substr($name, 0, -5);
    }
    $name = preg_replace('/[^\p{L}\p{N}_\-. ]/u', '_', $name) ?? '';
    $name = trim($name, '.');
    if ($name === '' || strlen($name) > 200) {
        return '';
    }
    return $name . '.json';
}

/** Atomic replacement: readers see either the old JSON or the complete new one. */
function write_scenario_atomic(string $path, string $content): bool
{
    $temp = @tempnam(dirname($path), '.scenario-');
    if ($temp === false) {
        return false;
    }
    try {
        if (@file_put_contents($temp, $content, LOCK_EX) === false) {
            return false;
        }
        @chmod($temp, 0640);
        return @rename($temp, $path);
    } finally {
        if (is_file($temp)) {
            @unlink($temp);
        }
    }
}

// ОБРАБОТКА GET-ЗАПРОСОВ (получение данных)
if ($method === 'GET') {
    if (isset($_GET['action']) && $_GET['action'] === 'list') {
        $files = glob($scenariosDir . '*.json') ?: [];
        $filenames = array_map('basename', $files);
        echo json_encode(['success' => true, 'files' => $filenames], JSON_UNESCAPED_UNICODE);
        exit;
    }

    if (isset($_GET['file']) && ($_GET['revision'] ?? '') === '1') {
        $resolved = scenario_resolve_path($_GET['file'], $scenariosDir, true);
        if (!$resolved['ok']) {
            respond(['success' => false, 'error' => $resolved['error']], ($resolved['code'] ?? '') === 'scenario_not_found' ? 404 : 400);
        }
        $bytes = @file_get_contents($resolved['path'], false, null, 0, SCENARIO_EDITOR_MAX_BYTES + 1);
        if ($bytes === false) respond(['success' => false, 'error' => 'Не удалось прочитать файл.'], 500);
        if (strlen($bytes) > SCENARIO_EDITOR_MAX_BYTES) respond(['success' => false, 'error' => 'Сценарий слишком большой.'], 413);
        try {
            $content = json_decode($bytes, false, 512, JSON_THROW_ON_ERROR);
        } catch (JsonException) {
            respond(['success' => false, 'error' => 'Файл сценария содержит некорректный JSON.'], 400);
        }
        respond(['success' => true, 'content' => $content, 'sha256' => hash('sha256', $bytes)]);
    }

    if (isset($_GET['file'])) {
        $safe = sanitize_filename((string)$_GET['file']);
        $file = $scenariosDir . $safe;
        if ($safe !== '' && is_file($file)) {
            echo file_get_contents($file);
        } else {
            http_response_code(404);
            echo json_encode(['success' => false, 'error' => 'Файл не найден'], JSON_UNESCAPED_UNICODE);
        }
    } else {
        http_response_code(400);
        echo json_encode(['success' => false, 'error' => 'Файл не указан'], JSON_UNESCAPED_UNICODE);
    }
    exit;
}

// ОБРАБОТКА POST-ЗАПРОСОВ (сохранение и удаление данных)
if ($method === 'POST') {
    // Только JSON-POST с этого же узла: иначе запрос можно подделать с чужого сайта.
    require_same_origin_json_post();

    $raw = editor_request_raw_body(SCENARIO_EDITOR_MAX_BYTES + 1);
    if (strlen($raw) > SCENARIO_EDITOR_MAX_BYTES) {
        http_response_code(413);
        echo json_encode(['success' => false, 'error' => 'Сценарий слишком большой (больше 8 МБ)'], JSON_UNESCAPED_UNICODE);
        exit;
    }

    $data = json_decode($raw, true);

    if (json_last_error() !== JSON_ERROR_NONE || !is_array($data)) {
        http_response_code(400);
        echo json_encode(['success' => false, 'error' => 'Некорректные данные'], JSON_UNESCAPED_UNICODE);
        exit;
    }

    // Проверка содержимого сценария без сохранения: тот же валидатор, что и при save.
    if (($data['action'] ?? '') === 'validate') {
        if (!array_key_exists('content', $data)) {
            http_response_code(400);
            echo json_encode(['success' => false, 'error' => 'Не передано содержимое сценария'], JSON_UNESCAPED_UNICODE);
            exit;
        }
        $result = scenario_validate_content($data['content'], maxBytes: SCENARIO_EDITOR_MAX_BYTES);
        echo json_encode([
            'success' => true,
            'valid' => empty($result['errors']),
            'errors' => $result['errors'],
            'warnings' => $result['warnings'],
            'summary' => $result['summary'],
            'references' => $result['references'],
        ], JSON_UNESCAPED_UNICODE);
        exit;
    }

    if (!isset($data['filename'])) {
        http_response_code(400);
        echo json_encode(['success' => false, 'error' => 'Некорректные данные'], JSON_UNESCAPED_UNICODE);
        exit;
    }

    $revisioned = array_key_exists('baseHash', $data);
    $expected = $data['baseHash'] ?? null;
    $deleting = ($data['action'] ?? '') === 'delete';
    if ($revisioned && (($expected === null && $deleting)
        || ($expected !== null && (!is_string($expected) || !preg_match('/^[a-f0-9]{64}$/D', $expected))))) {
        respond(['success' => false, 'error' => 'Некорректная версия файла.'], 400);
    }
    $filename = $revisioned ? $data['filename'] : sanitize_filename((string)$data['filename']);
    $resolved = scenario_resolve_path($filename, $scenariosDir);
    if (!$resolved['ok']) {
        respond(['success' => false, 'error' => $resolved['error']], 400);
    }

    if (!$deleting) {
        if (!array_key_exists('content', $data)) {
            respond(['success' => false, 'error' => 'Не передано содержимое сценария'], 400);
        }
        $decoded = $data['content'];
        if ($revisioned) {
            $check = scenario_validate_content($decoded, maxBytes: SCENARIO_EDITOR_MAX_BYTES);
            $errors = $check['errors'];
            $warnings = $check['warnings'];
        } else {
            [$errors, $warnings] = is_array($decoded) ? scenario_cutscene_document_issues($decoded) : [[], []];
        }
        if ($errors !== []) {
            respond(['success' => false, 'error' => 'Исправьте ошибки сценария.',
                'errors' => $errors, 'warnings' => $warnings], 422);
        }
        // The validator uses associative arrays. Serialize the submitted JSON shape so empty objects stay objects.
        $submitted = $decoded;
        if ($revisioned) {
            $submitted = is_string($decoded) ? json_decode($decoded) : json_decode($raw)->content;
        }
        $content = json_encode($submitted, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE);
        if ($content === false) {
            respond(['success' => false, 'error' => 'Не удалось сериализовать сценарий.'], 400);
        }
        if ($revisioned && strlen($content) > SCENARIO_EDITOR_MAX_BYTES) {
            respond(['success' => false, 'error' => 'Сценарий слишком большой (больше 8 МБ)'], 413);
        }
    }

    try {
        $lock = scenario_lock_directory($resolved['dir']);
    } catch (RuntimeException $error) {
        respond(['success' => false, 'error' => $error->getMessage()], 503);
    }
    // Read the revision under the same lock used by change requests.
    $path = $resolved['path'];
    clearstatcache(true, $path);
    if (is_link($path)) respond(['success' => false, 'error' => 'Символические ссылки запрещены.'], 400);
    $exists = is_file($path);
    if ($revisioned) {
        $actual = $exists ? @hash_file('sha256', $path) : null;
        if ($actual === false) respond(['success' => false, 'error' => 'Не удалось прочитать файл.'], 500);
        if ($expected !== $actual) {
            $code = $expected === null ? 'scenario_exists' : 'version_conflict';
            respond(['success' => false, 'code' => $code, 'error' => 'Файл уже существует или его версия изменилась.'], 409);
        }
    }

    if ($deleting) {
        if (!$exists) respond(['success' => false, 'error' => 'Файл не найден'], 404);
        if (!@unlink($path)) respond(['success' => false, 'error' => 'Не удалось удалить файл на сервере.'], 500);
        fclose($lock);
        respond(['success' => true, 'message' => 'Сценарий ' . $filename . ' удалён.']);
    }
    if (!write_scenario_atomic($path, $content)) {
        respond(['success' => false, 'error' => 'Не удалось сохранить файл на сервере.'], 500);
    }
    fclose($lock);
    respond(['success' => true, 'sha256' => hash('sha256', $content), 'warnings' => $warnings,
        'message' => 'Файл ' . $filename . ' успешно сохранен.']);
}

http_response_code(405);
echo json_encode(['success' => false, 'error' => 'Method not allowed']);
