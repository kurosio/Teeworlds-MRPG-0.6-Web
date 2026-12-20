<?php
/** Deterministic histogram, median-cut palette and nearest-color search. No filesystem access. */
declare(strict_types=1);

require_once __DIR__ . '/map-optimizer-color-modes.php';

function map_optimizer_color_key(int $r, int $g, int $b): int
{
    return ($r << 16) | ($g << 8) | $b;
}

function map_optimizer_color_bin(int $r, int $g, int $b): int
{
    return (($r >> 3) << 10) | (($g >> 3) << 5) | ($b >> 3);
}

/** Count exact visible RGB colors without allocating a PHP array per unique color. */
function map_optimizer_color_count(string $plain, int $channels): int
{
    map_optimizer_color_pixels($plain, $channels);
    $seen = '';
    $count = 0;
    $last = -1;
    $length = strlen($plain);
    for ($i = 0; $i < $length; $i += $channels) {
        if ($channels === 4 && ord($plain[$i + 3]) === 0) continue;
        $key = map_optimizer_color_key(ord($plain[$i]), ord($plain[$i + 1]), ord($plain[$i + 2]));
        if ($key === $last) continue;
        $last = $key;
        if ($seen === '') $seen = str_repeat("\0", 2097152); // 24-bit RGB bitset: 2 MiB
        $offset = $key >> 3;
        $mask = 1 << ($key & 7);
        $old = ord($seen[$offset]);
        if (($old & $mask) === 0) { $seen[$offset] = chr($old | $mask); $count++; }
    }
    return $count;
}

/** A bounded sampled histogram plus exact colors for low-color art. */
function map_optimizer_color_info(string $plain, int $channels): array
{
    $pixels = map_optimizer_color_pixels($plain, $channels);
    $stride = max(1, intdiv($pixels + MAP_OPTIMIZER_COLOR_SAMPLE_LIMIT - 1, MAP_OPTIMIZER_COLOR_SAMPLE_LIMIT));
    $seen = '';
    $colors = 0;
    $last = -1;
    $hidden = 0;
    $hiddenDirty = 0;
    $exact = [];
    $bins = [];
    for ($pixel = 0, $i = 0; $pixel < $pixels; $pixel++, $i += $channels) {
        $r = ord($plain[$i]); $g = ord($plain[$i + 1]); $b = ord($plain[$i + 2]);
        if ($channels === 4 && ord($plain[$i + 3]) === 0) {
            $hidden++;
            if ($r !== 0 || $g !== 0 || $b !== 0) $hiddenDirty++;
            continue;
        }
        $key = map_optimizer_color_key($r, $g, $b);
        if ($key !== $last) {
            $last = $key;
            if ($seen === '') $seen = str_repeat("\0", 2097152);
            $offset = $key >> 3;
            $mask = 1 << ($key & 7);
            $old = ord($seen[$offset]);
            if (($old & $mask) === 0) { $seen[$offset] = chr($old | $mask); $colors++; }
        }
        if (is_array($exact)) {
            if (isset($exact[$key])) $exact[$key][3]++;
            elseif (count($exact) < MAP_OPTIMIZER_COLOR_EXACT_LIMIT) $exact[$key] = [$r, $g, $b, 1];
            else $exact = null;
        }
        if ($pixel % $stride !== 0) continue;
        $bin = map_optimizer_color_bin($r, $g, $b);
        if (isset($bins[$bin])) { $bins[$bin][0] += $r; $bins[$bin][1] += $g; $bins[$bin][2] += $b; $bins[$bin][3]++; }
        else $bins[$bin] = [$r, $g, $b, 1];
    }
    if (is_array($exact)) $histogram = array_values($exact);
    else {
        $histogram = [];
        foreach ($bins as $entry) {
            $n = $entry[3];
            $histogram[] = [intdiv($entry[0] + intdiv($n, 2), $n), intdiv($entry[1] + intdiv($n, 2), $n), intdiv($entry[2] + intdiv($n, 2), $n), $n];
        }
    }
    return ['colors' => $colors, 'hidden' => $hidden, 'hiddenDirty' => $hiddenDirty, 'histogram' => $histogram, 'exact' => is_array($exact)];
}

function map_optimizer_color_box(array $items): array
{
    $min = [255, 255, 255]; $max = [0, 0, 0]; $weight = 0;
    foreach ($items as $entry) {
        $weight += $entry[3];
        for ($c = 0; $c < 3; $c++) { $min[$c] = min($min[$c], $entry[$c]); $max[$c] = max($max[$c], $entry[$c]); }
    }
    $ranges = [$max[0] - $min[0], $max[1] - $min[1], $max[2] - $min[2]];
    $channel = 0;
    $score = 0.0;
    foreach ([0 => 3, 1 => 5, 2 => 2] as $c => $factor) {
        $value = $ranges[$c] * $factor;
        if ($value > $score) { $score = $value; $channel = $c; }
    }
    return ['items' => $items, 'weight' => $weight, 'channel' => $channel, 'score' => $score * sqrt(max(1, $weight)), 'range' => max($ranges)];
}

/** Deterministic weighted median cut, with a bounded histogram and palette size. */
function map_optimizer_color_palette(array $histogram, int $limit, int $maxRange = 0): array
{
    if (!$histogram || $limit < 1) return [];
    $boxes = [map_optimizer_color_box($histogram)];
    while (count($boxes) < $limit) {
        $best = -1; $score = 0.0;
        foreach ($boxes as $i => $box) if (count($box['items']) > 1 && $box['range'] > $maxRange && $box['score'] > $score) { $score = $box['score']; $best = $i; }
        if ($best < 0) break;
        $box = $boxes[$best]; $items = $box['items']; $channel = $box['channel'];
        usort($items, static function (array $a, array $b) use ($channel): int {
            $result = $a[$channel] <=> $b[$channel];
            if ($result !== 0) return $result;
            for ($c = 0; $c < 3; $c++) { $result = $a[$c] <=> $b[$c]; if ($result !== 0) return $result; }
            return 0;
        });
        $left = 0; $cut = 1; $distance = PHP_INT_MAX;
        foreach ($items as $i => $entry) {
            $left += $entry[3];
            if ($i === count($items) - 1) break;
            $delta = abs($box['weight'] - 2 * $left);
            if ($delta < $distance) { $distance = $delta; $cut = $i + 1; }
        }
        $boxes[$best] = map_optimizer_color_box(array_slice($items, 0, $cut));
        $boxes[] = map_optimizer_color_box(array_slice($items, $cut));
    }
    $palette = []; $weights = [];
    foreach ($boxes as $box) {
        $sums = [0, 0, 0]; $weight = 0;
        foreach ($box['items'] as $entry) { $weight += $entry[3]; for ($c = 0; $c < 3; $c++) $sums[$c] += $entry[$c] * $entry[3]; }
        if ($weight < 1) continue;
        $color = [intdiv($sums[0] + intdiv($weight, 2), $weight), intdiv($sums[1] + intdiv($weight, 2), $weight), intdiv($sums[2] + intdiv($weight, 2), $weight)];
        $key = map_optimizer_color_key($color[0], $color[1], $color[2]);
        $palette[$key] = $color; $weights[$key] = ($weights[$key] ?? 0) + $weight;
    }
    $palette = array_values($palette);
    usort($palette, static fn(array $a, array $b): int => map_optimizer_color_key($a[0], $a[1], $a[2]) <=> map_optimizer_color_key($b[0], $b[1], $b[2]));
    if ($maxRange > 0 && count($palette) > 1) $palette = map_optimizer_color_merge_close($palette, $weights, $maxRange);
    return $palette;
}

/** Merge close centers from separate median-cut boxes; a spatial grid avoids scanning unrelated colors. */
function map_optimizer_color_merge_close(array $palette, array $weights, int $range): array
{
    if ($range < 1 || count($palette) < 2) return $palette;
    $clusters = [];
    foreach ($palette as $color) $clusters[] = ['color' => $color, 'weight' => $weights[map_optimizer_color_key($color[0], $color[1], $color[2])], 'min' => $color, 'max' => $color];
    $cell = static fn(array $color): array => [intdiv($color[0], $range + 1), intdiv($color[1], $range + 1), intdiv($color[2], $range + 1)];
    $key = static fn(int $x, int $y, int $z): int => ($x << 16) | ($y << 8) | $z;
    while (count($clusters) > 1) {
        $grid = [];
        foreach ($clusters as $i => $cluster) { [$x, $y, $z] = $cell($cluster['color']); $grid[$key($x, $y, $z)][] = $i; }
        $best = null; $score = PHP_INT_MAX;
        foreach ($clusters as $i => $a) {
            [$x, $y, $z] = $cell($a['color']);
            for ($dx = -1; $dx <= 1; $dx++) for ($dy = -1; $dy <= 1; $dy++) for ($dz = -1; $dz <= 1; $dz++) {
                if ($x + $dx < 0 || $y + $dy < 0 || $z + $dz < 0) continue;
                $neighbors = $grid[$key($x + $dx, $y + $dy, $z + $dz)] ?? [];
                foreach ($neighbors as $j) {
                    if ($j <= $i) continue;
                    $b = $clusters[$j]; $distance = 0; $allowed = true;
                    for ($c = 0; $c < 3; $c++) {
                        $distance = max($distance, abs($a['color'][$c] - $b['color'][$c]));
                        if (max($a['max'][$c], $b['max'][$c]) - min($a['min'][$c], $b['min'][$c]) > $range) { $allowed = false; break; }
                    }
                    if (!$allowed || $distance > $range) continue;
                    $weighted = map_optimizer_color_distance($a['color'][0], $a['color'][1], $a['color'][2], $b['color']);
                    if ($weighted < $score || ($weighted === $score && ($best === null || $i < $best[0] || ($i === $best[0] && $j < $best[1])))) { $score = $weighted; $best = [$i, $j]; }
                }
            }
        }
        if ($best === null) break;
        [$i, $j] = $best; $a = $clusters[$i]; $b = $clusters[$j]; $weight = $a['weight'] + $b['weight'];
        $color = []; $min = []; $max = [];
        for ($c = 0; $c < 3; $c++) {
            $color[] = intdiv($a['color'][$c] * $a['weight'] + $b['color'][$c] * $b['weight'] + intdiv($weight, 2), $weight);
            $min[] = min($a['min'][$c], $b['min'][$c]); $max[] = max($a['max'][$c], $b['max'][$c]);
        }
        $clusters[$i] = ['color' => $color, 'weight' => $weight, 'min' => $min, 'max' => $max];
        unset($clusters[$j]); $clusters = array_values($clusters);
    }
    $palette = array_column($clusters, 'color');
    usort($palette, static fn(array $a, array $b): int => map_optimizer_color_key($a[0], $a[1], $a[2]) <=> map_optimizer_color_key($b[0], $b[1], $b[2]));
    return $palette;
}

function map_optimizer_color_distance(int $r, int $g, int $b, array $color): int
{
    $dr = $r - $color[0]; $dg = $g - $color[1]; $db = $b - $color[2];
    return 3 * $dr * $dr + 5 * $dg * $dg + 2 * $db * $db;
}

function map_optimizer_color_nearest(int $r, int $g, int $b, array $palette): array
{
    $best = $palette[0]; $distance = PHP_INT_MAX;
    foreach ($palette as $color) {
        $value = map_optimizer_color_distance($r, $g, $b, $color);
        if ($value < $distance) { $distance = $value; $best = $color; if ($value === 0) break; }
    }
    return $best;
}

/** Bounded exact and bin caches avoid repeated full scans for non-palette colors. */
function map_optimizer_color_lookup(int $r, int $g, int $b, array $palette, array &$bins, array &$colors, int $maxError): array
{
    $key = map_optimizer_color_key($r, $g, $b);
    if (isset($colors[$key])) return $colors[$key];
    $bin = map_optimizer_color_bin($r, $g, $b);
    if (!isset($bins[$bin])) {
        $bins[$bin] = map_optimizer_color_nearest((($bin >> 10) & 31) * 8 + 4, (($bin >> 5) & 31) * 8 + 4, ($bin & 31) * 8 + 4, $palette);
    }
    $color = $bins[$bin];
    $delta = max(abs($r - $color[0]), abs($g - $color[1]), abs($b - $color[2]));
    if (count($colors) < MAP_OPTIMIZER_COLOR_EXACT_LIMIT || $delta > max(2, intdiv($maxError, 2))) {
        $color = map_optimizer_color_nearest($r, $g, $b, $palette);
        if (count($colors) < MAP_OPTIMIZER_COLOR_EXACT_LIMIT) $colors[$key] = $color;
    }
    return $color;
}

function map_optimizer_color_fixed(int $value, int $bits): int
{
    $shift = 8 - $bits;
    $step = 1 << $shift;
    return min(255, intdiv($value + intdiv($step, 2), $step) * $step);
}

/**
 * A stronger palette build for the compress candidate search: variance-driven
 * (SSE) median-cut splitting followed by a bounded, fully deterministic Lloyd
 * refinement over the histogram. It keeps every guard rail of
 * map_optimizer_color_palette — box selection by weighted score, the
 * box-range gate, the final close-cluster merge — so results stay comparable
 * and byte-stable; the caller still gates every candidate on the mode's
 * maxError/rmse before it can win.
 */
function map_optimizer_color_palette_refined(array $histogram, int $limit, int $maxRange = 0): array
{
    if (!$histogram || $limit < 1) return [];
    $boxes = [map_optimizer_color_box($histogram)];
    while (count($boxes) < $limit) {
        $best = -1;
        $score = 0.0;
        foreach ($boxes as $i => $box) if (count($box['items']) > 1 && $box['range'] > $maxRange && $box['score'] > $score) { $score = $box['score']; $best = $i; }
        if ($best < 0) break;
        $box = $boxes[$best];
        $items = $box['items'];
        $channel = $box['channel'];
        usort($items, static function (array $a, array $b) use ($channel): int {
            $result = $a[$channel] <=> $b[$channel];
            if ($result !== 0) return $result;
            for ($c = 0; $c < 3; $c++) { $result = $a[$c] <=> $b[$c]; if ($result !== 0) return $result; }
            return 0;
        });
        $cut = map_optimizer_color_cut($items);
        $boxes[$best] = map_optimizer_color_box(array_slice($items, 0, $cut));
        $boxes[] = map_optimizer_color_box(array_slice($items, $cut));
    }
    $palette = [];
    $weights = [];
    foreach ($boxes as $box) {
        $sums = [0, 0, 0];
        $weight = 0;
        foreach ($box['items'] as $entry) { $weight += $entry[3]; for ($c = 0; $c < 3; $c++) $sums[$c] += $entry[$c] * $entry[3]; }
        if ($weight < 1) continue;
        $color = [intdiv($sums[0] + intdiv($weight, 2), $weight), intdiv($sums[1] + intdiv($weight, 2), $weight), intdiv($sums[2] + intdiv($weight, 2), $weight)];
        $key = map_optimizer_color_key($color[0], $color[1], $color[2]);
        $palette[$key] = $color;
        $weights[$key] = ($weights[$key] ?? 0) + $weight;
    }
    ksort($palette);
    ksort($weights);

    // Bounded deterministic Lloyd refinement; skipped when entries×centers
    // would exceed the cost cap (the variance cut alone still applies).
    $entries = count($histogram);
    if (count($palette) > 1 && $entries * count($palette) <= 2000000) {
        $centers = array_values($palette);
        for ($iteration = 0; $iteration < 3; $iteration++) {
            $sums = array_fill(0, count($centers), [0, 0, 0, 0]);
            foreach ($histogram as $entry) {
                $best = 0;
                $bestDistance = null;
                foreach ($centers as $index => $center) {
                    $distance = map_optimizer_color_distance($entry[0], $entry[1], $entry[2], $center);
                    if ($bestDistance === null || $distance < $bestDistance) { $bestDistance = $distance; $best = $index; }
                }
                $sums[$best][0] += $entry[0] * $entry[3];
                $sums[$best][1] += $entry[1] * $entry[3];
                $sums[$best][2] += $entry[2] * $entry[3];
                $sums[$best][3] += $entry[3];
            }
            $moved = false;
            foreach ($centers as $index => $center) {
                if ($sums[$index][3] <= 0) continue;
                $weight = $sums[$index][3];
                $new = [intdiv($sums[$index][0] + intdiv($weight, 2), $weight), intdiv($sums[$index][1] + intdiv($weight, 2), $weight), intdiv($sums[$index][2] + intdiv($weight, 2), $weight)];
                if ($new !== $center) { $moved = true; $centers[$index] = $new; }
            }
            if (!$moved) break;
        }
        // Final assignment pass: cluster weights for the close-merge step.
        $keyed = [];
        foreach ($centers as $center) {
            $key = map_optimizer_color_key($center[0], $center[1], $center[2]);
            if (!isset($keyed[$key])) $keyed[$key] = $center;
        }
        $finalWeights = array_fill_keys(array_keys($keyed), 0);
        $values = array_values($keyed);
        foreach ($histogram as $entry) {
            $best = 0;
            $bestDistance = null;
            foreach ($values as $index => $center) {
                $distance = map_optimizer_color_distance($entry[0], $entry[1], $entry[2], $center);
                if ($bestDistance === null || $distance < $bestDistance) { $bestDistance = $distance; $best = $index; }
            }
            $finalWeights[map_optimizer_color_key($values[$best][0], $values[$best][1], $values[$best][2])] += $entry[3];
        }
        ksort($keyed);
        ksort($finalWeights);
        $palette = $keyed;
        $weights = $finalWeights;
    }

    $palette = array_values($palette);
    usort($palette, static fn(array $a, array $b): int => map_optimizer_color_key($a[0], $a[1], $a[2]) <=> map_optimizer_color_key($b[0], $b[1], $b[2]));
    if ($maxRange > 0 && count($palette) > 1) $palette = map_optimizer_color_merge_close($palette, $weights, $maxRange);
    return $palette;
}

/** SSE-optimal split position along the box's channel order (deterministic, first minimum wins). */
function map_optimizer_color_cut(array $items): int
{
    $count = count($items);
    if ($count < 2) return 1;
    $weight = 0.0;
    $sum = [0.0, 0.0, 0.0];
    $square = [0.0, 0.0, 0.0];
    $prefixWeight = [0.0];
    $prefixSum = [[0.0, 0.0, 0.0]];
    $prefixSquare = [[0.0, 0.0, 0.0]];
    foreach ($items as $entry) {
        $weight += $entry[3];
        for ($c = 0; $c < 3; $c++) {
            $value = $entry[$c];
            $sum[$c] += $value * $entry[3];
            $square[$c] += $value * $value * $entry[3];
        }
        $prefixWeight[] = $weight;
        $prefixSum[] = $sum;
        $prefixSquare[] = $square;
    }
    $sse = static function (int $from, int $to) use ($prefixWeight, $prefixSum, $prefixSquare): float {
        $weight = $prefixWeight[$to] - $prefixWeight[$from];
        if ($weight <= 0) return 0.0;
        $total = 0.0;
        for ($c = 0; $c < 3; $c++) {
            $sum = $prefixSum[$to][$c] - $prefixSum[$from][$c];
            $square = $prefixSquare[$to][$c] - $prefixSquare[$from][$c];
            $total += $square - ($sum * $sum) / $weight;
        }
        return $total;
    };
    $best = 1;
    $bestScore = null;
    for ($cut = 1; $cut < $count; $cut++) {
        $score = $sse(0, $cut) + $sse($cut, $count);
        if ($bestScore === null || $score < $bestScore) { $bestScore = $score; $best = $cut; }
    }
    return $best;
}
