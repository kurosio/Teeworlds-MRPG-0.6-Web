<?php
declare(strict_types=1);

require_once __DIR__ . '/scenario-cutscenes.php';

$sounds = scenario_sound_manifest();
header('X-Content-Type-Options: nosniff');
$id = $_GET['id'] ?? null;
if ($id === null) {
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode(array_keys($sounds));
    exit;
}
$directory = realpath(scenario_sound_directory());
$path = $directory !== false && is_string($id) && isset($sounds[$id])
    ? realpath($directory . DIRECTORY_SEPARATOR . $sounds[$id])
    : false;
if ($path === false || !str_starts_with($path, $directory . DIRECTORY_SEPARATOR) || !is_file($path) || !is_readable($path)) {
    http_response_code(404);
    exit;
}
header('Content-Type: audio/ogg');
header('Content-Length: ' . filesize($path));
readfile($path);
