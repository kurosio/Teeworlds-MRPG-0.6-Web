<?php
/** Compression modes and shared color-analysis limits for DDNet embedded textures. */
declare(strict_types=1);

require_once __DIR__ . '/map-optimizer-core.php';

const MAP_OPTIMIZER_COLOR_EXACT_LIMIT = 4096;
const MAP_OPTIMIZER_COLOR_SAMPLE_LIMIT = 262144;
const MAP_OPTIMIZER_STAGE_METRICS = ['method', 'bits', 'colorsBefore', 'colorsAfter', 'paletteTarget', 'visualChanged', 'alphaPreserved', 'changedPixels', 'hiddenPixelsChanged', 'maxError', 'rmse', 'errorSquares', 'visiblePixels'];
const MAP_OPTIMIZER_COLOR_MODES = [
    'lossless' => ['palette' => null, 'bits' => [], 'maxError' => 0, 'rmse' => 0.0],
    'high' => ['palette' => 256, 'bits' => [6], 'maxError' => 8, 'rmse' => 2.5, 'boxRange' => 6],
    'balanced' => ['palette' => 128, 'bits' => [5], 'maxError' => 14, 'rmse' => 5.0, 'boxRange' => 10],
    'maximum' => ['palette' => 64, 'bits' => [4, 3], 'maxError' => 24, 'rmse' => 9.0, 'boxRange' => 16],
];

function map_optimizer_mode(mixed $mode): string
{
    if (!is_string($mode) || !isset(MAP_OPTIMIZER_COLOR_MODES[$mode])) {
        map_optimizer_fail('bad_options', 'Choose a supported compression mode.', 400);
    }
    return $mode;
}

function map_optimizer_step_mode(array $step, ?string $fallback = null): string
{
    $selected = map_optimizer_mode($fallback ?? $step['mode'] ?? 'lossless');
    if (isset($step['mode']) && map_optimizer_mode($step['mode']) !== $selected) map_optimizer_fail('bad_options', 'The compression mode changed after optimization started.', 409);
    return $selected;
}

/** A single pixel-layout check for all color operations. */
function map_optimizer_color_pixels(string $plain, int $channels): int
{
    if ($channels !== 3 && $channels !== 4) map_optimizer_fail('image_format', 'An embedded image uses an unsupported DDNet pixel format.');
    $length = strlen($plain);
    if ($length % $channels !== 0) map_optimizer_fail('image_data', 'An embedded image data block does not match its dimensions.');
    return intdiv($length, $channels);
}
