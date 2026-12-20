<?php
/** Compression modes and shared color-analysis limits for DDNet embedded textures.
 * Every lossy mode carries paletteTarget (hard ceiling), bitDepths[] (competing
 * fixed-depth candidates), maxError/rmse gates, boxRange and paletteSweep[] —
 * smaller palette caps the candidate search may also try below the target.
 * The gates and paletteTarget are unchanged; the sweep only adds candidates
 * that must still pass them before they can win on bytes.
 */
declare(strict_types=1);

require_once __DIR__ . '/map-optimizer-core.php';

const MAP_OPTIMIZER_COLOR_EXACT_LIMIT = 4096;
const MAP_OPTIMIZER_COLOR_SAMPLE_LIMIT = 262144;
const MAP_OPTIMIZER_STAGE_METRICS = ['method', 'bits', 'colorsBefore', 'colorsAfter', 'paletteTarget', 'visualChanged', 'alphaPreserved', 'changedPixels', 'hiddenPixelsChanged', 'maxError', 'rmse', 'errorSquares', 'visiblePixels'];
const MAP_OPTIMIZER_COLOR_MODES = [
    'lossless' => ['palette' => null, 'bits' => [], 'maxError' => 0, 'rmse' => 0.0],
    'high' => ['palette' => 256, 'bits' => [6, 5], 'maxError' => 8, 'rmse' => 2.5, 'boxRange' => 6, 'paletteSweep' => [192, 160, 128]],
    'balanced' => ['palette' => 128, 'bits' => [5, 4], 'maxError' => 14, 'rmse' => 5.0, 'boxRange' => 10, 'paletteSweep' => [96, 80, 64]],
    'maximum' => ['palette' => 64, 'bits' => [4, 3], 'maxError' => 24, 'rmse' => 9.0, 'boxRange' => 16, 'paletteSweep' => [48, 40, 32]],
    // The custom mode is driven by a strength (0-100) instead of fixed numbers:
    // map_optimizer_color_strength_config() derives palette, gates and pixelation.
    'custom' => ['palette' => null, 'bits' => [], 'maxError' => 0, 'rmse' => 0.0],
];

/** Validate the user-facing compression degree of the custom mode (0-100). */
function map_optimizer_color_strength(mixed $strength): int
{
    if (!is_int($strength) || $strength < 0 || $strength > 100) map_optimizer_fail('bad_options', 'Choose a compression degree between 0 and 100.', 400);
    return $strength;
}

/**
 * Derive the full custom-mode config from the compression degree.
 * Degree 0 stays visually untouched (only invisible cleanup can win); higher
 * degrees shrink the palette target, relax the maxError/rmse gates in step,
 * and switch on box pixelation (2, 4 then 8 px) so every image gets smaller
 * while the gates still bound what the user sees.
 */
function map_optimizer_color_strength_config(int $strength): array
{
    $s = max(0, min(100, $strength));
    if ($s === 0) return ['palette' => null, 'bits' => [], 'maxError' => 0, 'rmse' => 0.0, 'boxRange' => 6, 'paletteSweep' => [], 'pixel' => 1];
    $palette = max(16, (int)round(16 + 240 * pow(1 - $s / 100, 1.6)));
    $pixel = $s < 20 ? 1 : ($s < 45 ? 2 : ($s < 70 ? 4 : 8));
    return [
        'palette' => $palette,
        'bits' => [6, 5, 4, 3],
        'maxError' => 8 + (int)round($s * 0.24),
        'rmse' => round(2.5 + $s * 0.075, 4),
        'boxRange' => 6 + (int)round($s * 0.1),
        'paletteSweep' => array_values(array_unique([(int)round($palette * 0.75), (int)round($palette * 0.625), (int)round($palette * 0.5)])),
        'pixel' => $pixel,
    ];
}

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
