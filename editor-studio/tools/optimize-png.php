<?php
/** Standalone lossless PNG optimizer. Run: php tools/optimize-png.php [--check] [--recursive] <file|dir> */
declare(strict_types=1);

if (PHP_SAPI !== 'cli') { http_response_code(404); exit; }
require_once dirname(__DIR__) . '/api/map-optimizer-png.php';

function png_cli_usage(): void
{
    fwrite(STDOUT, "Usage: php tools/optimize-png.php [options] <file.png|directory> [...]\n"
        . "  --check          Report sizes without writing files\n"
        . "  --recursive      Include PNGs in subdirectories\n"
        . "  --keep-metadata  Preserve text and timestamp chunks too\n"
        . "  --output=PATH    Write one input to PATH instead of replacing it\n"
        . "  --json           Emit a machine-readable summary\n");
}

/** @return list<string> */
function png_cli_files(array $inputs, bool $recursive): array
{
    $files = [];
    foreach ($inputs as $input) {
        if (is_link($input)) throw new RuntimeException('Refusing a symbolic link: ' . $input);
        if (is_file($input)) {
            if (strtolower(pathinfo($input, PATHINFO_EXTENSION)) !== 'png') throw new RuntimeException('Not a PNG file: ' . $input);
            $files[] = $input;
            continue;
        }
        if (!is_dir($input)) throw new RuntimeException('File or directory not found: ' . $input);
        $iterator = $recursive
            ? new RecursiveIteratorIterator(new RecursiveDirectoryIterator($input, FilesystemIterator::SKIP_DOTS), RecursiveIteratorIterator::LEAVES_ONLY)
            : new DirectoryIterator($input);
        foreach ($iterator as $entry) {
            if ($entry->isFile() && !$entry->isLink() && strtolower($entry->getExtension()) === 'png') $files[] = $entry->getPathname();
        }
    }
    $unique = [];
    foreach ($files as $file) {
        $key = realpath($file);
        if (!is_string($key)) $key = $file;
        if (!isset($unique[$key])) $unique[$key] = $file;
    }
    $files = array_values($unique);
    sort($files, SORT_STRING);
    return $files;
}

function png_cli_write(string $target, string $source, string $bytes): void
{
    $dir = dirname($target);
    if (!is_dir($dir) || !is_writable($dir) || is_link($target) || (file_exists($target) && (!is_file($target) || !is_writable($target)))) {
        throw new RuntimeException('Output is not writable: ' . $target);
    }
    $temp = @tempnam($dir, '.png-opt-');
    if (!is_string($temp)) throw new RuntimeException('Could not create a temporary PNG: ' . $target);
    try {
        if (@file_put_contents($temp, $bytes, LOCK_EX) !== strlen($bytes)) throw new RuntimeException('Could not write the optimized PNG: ' . $target);
        $mode = @fileperms(file_exists($target) ? $target : $source);
        $group = @filegroup(file_exists($target) ? $target : $source);
        if ($group !== false) @chgrp($temp, $group);
        if ($mode !== false) @chmod($temp, $mode & 0777);
        if (!@rename($temp, $target)) throw new RuntimeException('Could not atomically replace the PNG: ' . $target);
    } finally {
        if (is_file($temp)) @unlink($temp);
    }
}

try {
    $options = [];
    $inputs = [];
    for ($i = 1; $i < $argc; $i++) {
        $arg = $argv[$i];
        if ($arg === '--') { $inputs = array_merge($inputs, array_slice($argv, $i + 1)); break; }
        if ($arg === '--output' || str_starts_with($arg, '--output=')) {
            if (isset($options['output'])) throw new RuntimeException('--output may only be specified once.');
            if ($arg === '--output') {
                if (!isset($argv[$i + 1]) || $argv[$i + 1] === '' || str_starts_with($argv[$i + 1], '--')) throw new RuntimeException('--output requires a path.');
                $options['output'] = $argv[++$i];
            } else {
                $options['output'] = substr($arg, 9);
                if ($options['output'] === '') throw new RuntimeException('--output requires a path.');
            }
            continue;
        }
        if (in_array($arg, ['--help', '--check', '--recursive', '--keep-metadata', '--json'], true)) { $options[substr($arg, 2)] = true; continue; }
        if (str_starts_with($arg, '--')) throw new RuntimeException('Unknown option: ' . $arg);
        $inputs[] = $arg;
    }
    if (isset($options['help']) || !$inputs) { png_cli_usage(); exit(isset($options['help']) ? 0 : 2); }
    $output = isset($options['output']) ? (string)$options['output'] : null;
    $check = isset($options['check']);
    if ($output !== null && $check) throw new RuntimeException('--output and --check cannot be used together.');
    $files = png_cli_files($inputs, isset($options['recursive']));
    if (!$files) throw new RuntimeException('No PNG files found.');
    if ($output !== null && count($files) !== 1) throw new RuntimeException('--output requires exactly one PNG input.');
    $report = ['files' => 0, 'changed' => 0, 'before' => 0, 'after' => 0, 'saved' => 0, 'errors' => [], 'results' => []];
    foreach ($files as $file) {
        try {
            $bytes = @file_get_contents($file, false, null, 0, MAP_OPTIMIZER_PNG_MAX_BYTES + 1);
            if (!is_string($bytes)) throw new RuntimeException('Could not read PNG: ' . $file);
            $result = map_optimizer_png_optimize($bytes, ['keep_metadata' => isset($options['keep-metadata'])]);
            $target = $output ?? $file;
            $same = $output === null || (realpath($target) !== false && realpath($target) === realpath($file));
            if (!$check && ($result['changed'] || !$same)) png_cli_write($target, $file, $result['bytes']);
            $report['files']++;
            $report['changed'] += $result['changed'] ? 1 : 0;
            $report['before'] += $result['original_bytes'];
            $report['after'] += $result['optimized_bytes'];
            $report['saved'] += $result['original_bytes'] - $result['optimized_bytes'];
            $row = ['file' => $file, 'before' => $result['original_bytes'], 'after' => $result['optimized_bytes'], 'saved' => $result['original_bytes'] - $result['optimized_bytes'], 'changed' => $result['changed']];
            $report['results'][] = $row;
            if (!isset($options['json'])) fwrite(STDOUT, $file . ': ' . $row['before'] . ' -> ' . $row['after'] . ' bytes (' . $row['saved'] . " saved)\n");
        } catch (Throwable $e) {
            $report['errors'][] = ['file' => $file, 'error' => $e->getMessage()];
        }
    }
    if (isset($options['json'])) fwrite(STDOUT, json_encode($report, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR) . "\n");
    else {
        foreach ($report['errors'] as $error) fwrite(STDERR, $error['file'] . ': ' . $error['error'] . "\n");
        fwrite(STDOUT, 'Total: ' . $report['before'] . ' -> ' . $report['after'] . ' bytes (' . $report['saved'] . " saved)\n");
    }
    exit($report['errors'] ? 1 : 0);
} catch (Throwable $e) {
    fwrite(STDERR, $e->getMessage() . "\n");
    exit(2);
}
