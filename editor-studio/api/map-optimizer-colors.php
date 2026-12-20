<?php
/** Pixel transforms, independent quality validation and candidate selection for embedded DDNet textures. */
declare(strict_types=1);

require_once __DIR__ . '/map-optimizer-color-modes.php';
require_once __DIR__ . '/map-optimizer-color-palette.php';
require_once __DIR__ . '/map-optimizer-zlib.php';

/** Preserve alpha exactly; RGB under alpha=0 is invisible and may be canonicalized. */
function map_optimizer_color_transform(string $plain, int $channels, ?array $palette, ?int $bits, int $maxError, float $rmse): ?array
{
    map_optimizer_color_pixels($plain, $channels);
    if ($palette !== null && !$palette) return null;
    $out = $plain;
    $visible = 0; $changed = 0; $hidden = 0; $maximum = 0; $squares = 0;
    $cache = []; $exact = []; $colorCache = [];
    if ($palette !== null) foreach ($palette as $color) $exact[map_optimizer_color_key($color[0], $color[1], $color[2])] = $color;
    $length = strlen($plain);
    for ($i = 0; $i < $length; $i += $channels) {
        $r = ord($plain[$i]); $g = ord($plain[$i + 1]); $b = ord($plain[$i + 2]);
        if ($channels === 4 && ord($plain[$i + 3]) === 0) {
            if ($r !== 0 || $g !== 0 || $b !== 0) { $out[$i] = $out[$i + 1] = $out[$i + 2] = "\0"; $hidden++; }
            continue;
        }
        $visible++;
        if ($palette !== null) {
            if (isset($exact[map_optimizer_color_key($r, $g, $b)])) continue;
            $color = map_optimizer_color_lookup($r, $g, $b, $palette, $cache, $colorCache, $maxError);
            $delta = max(abs($r - $color[0]), abs($g - $color[1]), abs($b - $color[2]));
            if ($delta > $maxError) return null;
            $nr = $color[0]; $ng = $color[1]; $nb = $color[2];
        } elseif ($bits !== null) {
            $nr = map_optimizer_color_fixed($r, $bits); $ng = map_optimizer_color_fixed($g, $bits); $nb = map_optimizer_color_fixed($b, $bits);
        } else continue;
        $dr = abs($r - $nr); $dg = abs($g - $ng); $db = abs($b - $nb);
        $maximum = max($maximum, $dr, $dg, $db);
        $squares += $dr * $dr + $dg * $dg + $db * $db;
        if ($dr || $dg || $db) { $changed++; $out[$i] = chr($nr); $out[$i + 1] = chr($ng); $out[$i + 2] = chr($nb); }
    }
    $error = $visible > 0 ? sqrt($squares / (3 * $visible)) : 0.0;
    if ($maximum > $maxError || $error > $rmse) return null;
    return ['plain' => $out, 'changedPixels' => $changed, 'hiddenPixelsChanged' => $hidden, 'maxError' => $maximum, 'rmse' => round($error, 4), 'errorSquares' => $squares, 'visiblePixels' => $visible];
}

/**
 * Box-average pixelation of the RGB channels: every block becomes its visible
 * pixels' average so flat areas compress far better. Alpha is never touched,
 * fully transparent pixels are canonicalized to zero, and the grid is anchored
 * at (0, 0) with the image width, so a second pass over the result is a no-op.
 */
function map_optimizer_color_pixelate(string $plain, int $channels, int $block, int $width, int $height): string
{
    map_optimizer_color_pixels($plain, $channels);
    if ($block < 2 || $width < 1 || $height < 1 || $width * $height * $channels !== strlen($plain)) return $plain;
    $out = $plain;
    for ($top = 0; $top < $height; $top += $block) {
        $rows = min($block, $height - $top);
        for ($left = 0; $left < $width; $left += $block) {
            $cols = min($block, $width - $left);
            $sumR = 0; $sumG = 0; $sumB = 0; $count = 0;
            for ($y = $top; $y < $top + $rows; $y++) {
                $at = ($y * $width + $left) * $channels;
                for ($x = 0; $x < $cols; $x++, $at += $channels) {
                    if ($channels === 4 && ord($plain[$at + 3]) === 0) continue;
                    $sumR += ord($plain[$at]); $sumG += ord($plain[$at + 1]); $sumB += ord($plain[$at + 2]); $count++;
                }
            }
            $r = $count > 0 ? intdiv($sumR + intdiv($count, 2), $count) : 0;
            $g = $count > 0 ? intdiv($sumG + intdiv($count, 2), $count) : 0;
            $b = $count > 0 ? intdiv($sumB + intdiv($count, 2), $count) : 0;
            for ($y = $top; $y < $top + $rows; $y++) {
                $at = ($y * $width + $left) * $channels;
                for ($x = 0; $x < $cols; $x++, $at += $channels) {
                    if ($channels === 4 && ord($plain[$at + 3]) === 0) {
                        if ($out[$at] !== "\0" || $out[$at + 1] !== "\0" || $out[$at + 2] !== "\0") $out[$at] = $out[$at + 1] = $out[$at + 2] = "\0";
                        continue;
                    }
                    if ($out[$at] !== chr($r) || $out[$at + 1] !== chr($g) || $out[$at + 2] !== chr($b)) {
                        $out[$at] = chr($r); $out[$at + 1] = chr($g); $out[$at + 2] = chr($b);
                    }
                }
            }
        }
    }
    return $out;
}

/** Alpha-exact RGB distortion of an output against the original pixels (no gate). */
function map_optimizer_color_metrics(string $original, string $output, int $channels): array
{
    map_optimizer_color_pixels($original, $channels);
    if (strlen($original) !== strlen($output)) map_optimizer_fail('image_data', 'An optimized embedded image changed its pixel format.');
    $visible = 0; $changed = 0; $hidden = 0; $maximum = 0; $squares = 0;
    $length = strlen($original);
    for ($i = 0; $i < $length; $i += $channels) {
        if ($channels === 4 && $original[$i + 3] !== $output[$i + 3]) map_optimizer_fail('image_data', 'An optimized embedded image changed its transparency.');
        if ($channels === 4 && ord($original[$i + 3]) === 0) {
            if ($original[$i] !== $output[$i] || $original[$i + 1] !== $output[$i + 1] || $original[$i + 2] !== $output[$i + 2]) {
                if ($output[$i] !== "\0" || $output[$i + 1] !== "\0" || $output[$i + 2] !== "\0") map_optimizer_fail('image_data', 'An optimized embedded image changed its pixels.');
                $hidden++;
            }
            continue;
        }
        $visible++;
        $dr = abs(ord($original[$i]) - ord($output[$i])); $dg = abs(ord($original[$i + 1]) - ord($output[$i + 1])); $db = abs(ord($original[$i + 2]) - ord($output[$i + 2]));
        $maximum = max($maximum, $dr, $dg, $db); $squares += $dr * $dr + $dg * $dg + $db * $db;
        if ($dr || $dg || $db) $changed++;
    }
    $error = $visible > 0 ? sqrt($squares / (3 * $visible)) : 0.0;
    return ['changedPixels' => $changed, 'hiddenPixelsChanged' => $hidden, 'maxError' => $maximum, 'rmse' => round($error, 4), 'errorSquares' => $squares, 'visiblePixels' => $visible];
}

/** Validate alpha and actual RGB distortion, independently of stage-supplied metrics. */
function map_optimizer_color_validate(string $original, string $output, int $channels, string $mode, ?int $strength = null): array
{
    $mode = map_optimizer_mode($mode);
    $config = $mode === 'custom' ? map_optimizer_color_strength_config(map_optimizer_color_strength($strength)) : MAP_OPTIMIZER_COLOR_MODES[$mode];
    $metrics = map_optimizer_color_metrics($original, $output, $channels);
    $raw = $metrics['visiblePixels'] > 0 ? sqrt($metrics['errorSquares'] / (3 * $metrics['visiblePixels'])) : 0.0;
    if ($metrics['maxError'] > $config['maxError'] || $raw > $config['rmse'] || ($mode === 'lossless' && $original !== $output)) map_optimizer_fail('image_data', 'An optimized embedded image changed its pixels.');
    return $metrics + ['visualChanged' => $metrics['changedPixels'] > 0, 'alphaPreserved' => true];
}

/** Lossless baseline, invisible RGB cleanup, fixed quantization, weighted palette and pixelation compete by real bytes. */
function map_optimizer_color_compress(string $plain, int $channels, string $compressed, string $mode, ?int $strength = null, int $width = 0, int $height = 0): array
{
    $pixels = map_optimizer_color_pixels($plain, $channels);
    $mode = map_optimizer_mode($mode);
    if ($mode === 'custom') $strength = map_optimizer_color_strength($strength);
    else $strength = null;
    $config = $mode === 'custom' ? map_optimizer_color_strength_config($strength) : MAP_OPTIMIZER_COLOR_MODES[$mode];
    $best = map_optimizer_zlib_best($plain, $compressed);
    $out = $plain;
    $method = 'zlib'; $bits = null; $colorsBefore = null; $colorsAfter = null;
    $quality = ['changedPixels' => 0, 'hiddenPixelsChanged' => 0, 'maxError' => 0, 'rmse' => 0.0, 'errorSquares' => 0, 'visiblePixels' => $pixels, 'visualChanged' => false, 'alphaPreserved' => true];
    if ($mode !== 'lossless') {
        $info = map_optimizer_color_info($plain, $channels);
        $colorsBefore = $info['colors']; $colorsAfter = $colorsBefore;
        $quality['visiblePixels'] = $pixels - $info['hidden'];
        $consider = static function (string $candidate, string $name, array $metrics, ?int $depth = null) use (&$best, &$out, &$method, &$bits, &$quality): void {
            if ($candidate === $out) return;
            $blob = map_optimizer_zlib_best($candidate, $best);
            $minimum = $metrics['changedPixels'] > 0 ? max(8, (int)ceil(strlen($best) * 0.01)) : 1;
            if (strlen($blob) >= strlen($best) || strlen($best) - strlen($blob) < $minimum) return;
            unset($metrics['plain']);
            $best = $blob; $out = $candidate; $method = $name; $bits = $depth; $quality = $metrics + ['visualChanged' => $metrics['changedPixels'] > 0, 'alphaPreserved' => true];
        };
        // Gate a mapped candidate by its real error against the original pixels.
        $accept = static function (string $candidate, string $name, ?int $depth = null) use ($plain, $channels, $config, $consider): bool {
            $metrics = map_optimizer_color_metrics($plain, $candidate, $channels);
            if ($metrics['maxError'] > $config['maxError'] || $metrics['rmse'] > $config['rmse']) return false;
            if ($metrics['changedPixels'] < 1 && $metrics['hiddenPixelsChanged'] < 1) return false;
            $consider($candidate, $name, $metrics, $depth);
            return true;
        };
        if ($info['hiddenDirty'] > 0) {
            $clean = map_optimizer_color_transform($plain, $channels, null, null, 0, 0.0);
            $consider($clean['plain'], 'transparent', $clean);
        }
        if (($config['palette'] ?? null) !== null && $info['colors'] > 1) {
            // Palette and bit-depth reduction are alternatives. Even art below the target can contain close colors worth merging.
            $palette = map_optimizer_color_palette($info['histogram'], $config['palette'], $config['boxRange']);
            $paletteSafe = false;
            if ($palette) {
                $candidate = map_optimizer_color_transform($plain, $channels, $palette, null, $config['maxError'], $config['rmse']);
                if ($candidate !== null) { $paletteSafe = true; if ($candidate['changedPixels'] > 0) $consider($candidate['plain'], 'palette', $candidate); }
            }
            // Stronger candidates while the texture still holds more colors than the mode
            // target: SSE median-cut + bounded Lloyd palettes at the target and at the
            // smaller sweep caps. Same gates, same minimum-gain floor, paletteTarget
            // stays the ceiling — only the search space grows, and every candidate
            // still has to beat the current best by real bytes.
            if ($info['colors'] > $config['palette']) {
                $limits = array_values(array_unique(array_filter(array_merge([$config['palette']], $config['paletteSweep'] ?? []), static fn($limit): bool => is_int($limit) && $limit >= 16 && $limit <= $config['palette'])));
                foreach ($limits as $limit) {
                    $sweepPalette = map_optimizer_color_palette_refined($info['histogram'], $limit, $config['boxRange']);
                    if (!$sweepPalette) continue;
                    $candidate = map_optimizer_color_transform($plain, $channels, $sweepPalette, null, $config['maxError'], $config['rmse']);
                    if ($candidate !== null && $candidate['changedPixels'] > 0) $consider($candidate['plain'], 'palette', $candidate);
                }
            }
            // An unchanged, safe palette is already stable; fixed quantization must not perturb it on the next pass.
            if ($info['colors'] > $config['palette'] || !$paletteSafe) foreach ($config['bits'] as $depth) {
                $candidate = map_optimizer_color_transform($plain, $channels, null, $depth, $config['maxError'], $config['rmse']);
                if ($candidate !== null && $candidate['changedPixels'] > 0) $consider($candidate['plain'], 'quantized', $candidate, $depth);
            }
        }
        // Custom degree: flat blocks shrink zlib output a lot. The pixel family
        // mirrors the plain palette/bits search on the pixelated image so a
        // repeat pass over the result recomputes the same candidates and stays
        // a no-op; every candidate is still gated by its error vs the original.
        if (($config['pixel'] ?? 1) > 1) {
            $pixelated = map_optimizer_color_pixelate($plain, $channels, $config['pixel'], $width, $height);
            if ($pixelated !== $plain && $accept($pixelated, 'pixelated')) {
                $pixelInfo = map_optimizer_color_info($pixelated, $channels);
                if (($config['palette'] ?? null) !== null && $pixelInfo['colors'] > 1) {
                    $pixelPaletteSafe = false;
                    $pixelPalette = map_optimizer_color_palette($pixelInfo['histogram'], $config['palette'], $config['boxRange']);
                    if ($pixelPalette) {
                        $candidate = map_optimizer_color_transform($pixelated, $channels, $pixelPalette, null, $config['maxError'], $config['rmse']);
                        if ($candidate !== null) { $pixelPaletteSafe = true; if ($candidate['changedPixels'] > 0) $accept($candidate['plain'], 'pixelated'); }
                    }
                    if ($pixelInfo['colors'] > $config['palette'] || !$pixelPaletteSafe) {
                        if ($pixelInfo['colors'] > $config['palette']) {
                            $limits = array_values(array_unique(array_filter(array_merge([$config['palette']], $config['paletteSweep'] ?? []), static fn($limit): bool => is_int($limit) && $limit >= 16 && $limit <= $config['palette'])));
                            foreach ($limits as $limit) {
                                $sweepPalette = map_optimizer_color_palette_refined($pixelInfo['histogram'], $limit, $config['boxRange']);
                                if (!$sweepPalette) continue;
                                $candidate = map_optimizer_color_transform($pixelated, $channels, $sweepPalette, null, $config['maxError'], $config['rmse']);
                                if ($candidate !== null && $candidate['changedPixels'] > 0) $accept($candidate['plain'], 'pixelated');
                            }
                        }
                        foreach ($config['bits'] as $depth) {
                            $candidate = map_optimizer_color_transform($pixelated, $channels, null, $depth, $config['maxError'], $config['rmse']);
                            if ($candidate !== null && $candidate['changedPixels'] > 0) $accept($candidate['plain'], 'pixelated', $depth);
                        }
                    }
                }
            }
        }
        if ($method !== 'zlib' && $method !== 'transparent') $colorsAfter = map_optimizer_color_count($out, $channels);
    }
    $originalHash = hash('sha256', $plain);
    $outputHash = $method === 'zlib' ? $originalHash : hash('sha256', $out);
    return ['compressed' => $best, 'raw_sha256' => $outputHash, 'original_raw_sha256' => $originalHash, 'raw_size' => strlen($out), 'before' => strlen($compressed), 'after' => strlen($best), 'changed' => strlen($best) < strlen($compressed), 'mode' => $mode, 'strength' => $strength, 'method' => $method, 'bits' => $bits, 'colorsBefore' => $colorsBefore, 'colorsAfter' => $colorsAfter, 'paletteTarget' => $config['palette']] + $quality;
}
