<?php
declare(strict_types=1);

/**
 * Visual layer scan: tileset coverage masks of a DDNet/MRPG map.
 *
 * Turns the visual tile layers of a parsed map into three 1-byte-per-cell masks
 * (`vis_mask` semantic bits, `fg_mask`/`bg_mask` "painted over / behind characters"),
 * plus per-layer metadata (category, depth, bbox, coverage).
 *
 * Boundaries:
 *   - input: raw .map bytes + the output of ddnet_parse_full_map();
 *   - output: masks and plain metadata, no scoring and no placement decisions
 *     (that is map-placement.php);
 *   - knows the painter order (layers after the game layer draw over entities) and
 *     nothing about the database.
 */

require_once __DIR__ . '/map-datafile.php';
require_once __DIR__ . '/map-tiles.php';

/**
 * Does the map's front tile layer actually render?
 *
 * The front layer is only drawn when it references a tileset (`image_index >= 0`).
 * Every shipped MRPG map keeps a "Front" layer with image -1 as a collision-only copy
 * of the game layer, so treating its tiles as visual cover would be wrong.
 *
 * @param array<string, mixed> $parsed Output of ddnet_parse_full_map()
 */
function ai_map_front_layer_rendered(array $parsed): bool
{
    $frontInfo = $parsed['front'] ?? null;
    if (!is_array($frontInfo)) {
        return false;
    }
    $layerIndex = (int)($frontInfo['layer_index'] ?? -1);
    foreach ($parsed['layers'] as $layer) {
        if ((int)($layer['index'] ?? -1) === $layerIndex) {
            return (int)($layer['image_index'] ?? -1) >= 0;
        }
    }
    return false;
}

/**
 * Scan all visual tile layers once to build:
 *  - 1-byte/cell world-aligned visual bitmask ($visMask)
 *  - per-layer metadata (category, depth, non_empty_tiles, bbox, coverage_pct)
 *
 * Uses C-speed strspn zero skipping on v3 flat layers and skip-RLE on v4.
 *
 * Also builds three 1-byte/cell coverage masks used by the placement model:
 *  - `fg_mask`: cells painted by world-aligned FOREGROUND visual tile layers of solid
 *    art (architecture, interior, props, water) — drawn after the game layer, i.e.
 *    over characters;
 *  - `sparse_mask`: cells painted by foreground DOODAD layers (nature category):
 *    grass tufts, leaves, small plants. Their sprites are small and transparent, so
 *    they never hide a character — they are decoration at the feet;
 *  - `bg_mask`: cells painted by world-aligned BACKGROUND visual tile layers
 *    (floor/background painting below characters).
 *
 * Only layers that actually have a tileset (`image_index >= 0`) are counted: a tile
 * layer without an image is never rendered by the game, so it cannot cover anything.
 *
 * @param array<string, mixed> $parsed Output of ddnet_parse_full_map()
 * @return array{vis_mask:string,fg_mask:string,sparse_mask:string,bg_mask:string,visual_layers:array<int, array<string, mixed>>,category_counts:array<string, int>,quad_layers:array<int, array<string, mixed>>}
 */
function ai_map_scan_visual_layers(string $bytes, array $parsed, int $maxUncompressed): array
{
    $gw = (int)$parsed['game']['width'];
    $gh = (int)$parsed['game']['height'];
    $gameLayerIdx = (int)($parsed['game']['layer_index'] ?? 0);
    $visMask = str_repeat("\x00", $gw * $gh);
    $fgMask = str_repeat("\x00", $gw * $gh);
    $sparseMask = str_repeat("\x00", $gw * $gh);
    $bgMask = str_repeat("\x00", $gw * $gh);

    $visualLayers = [];
    $quadLayers = [];
    $categoryCounts = [];
    $tables = $parsed['tables'];

    foreach ($parsed['layers'] as $layer) {
        $role = (string)($layer['role'] ?? '');
        if ($role !== 'visual_tiles' && $role !== 'visual_quads') {
            continue;
        }
        $cls = ai_map_classify_visual_layer($layer);
        $cat = $cls['category'];
        $categoryCounts[$cat] = ($categoryCounts[$cat] ?? 0) + 1;
        $depth = ((int)$layer['index'] < $gameLayerIdx) ? 'background' : 'foreground';

        if ($role === 'visual_quads') {
            $quadLayers[] = [
                'index' => (int)$layer['index'],
                'name' => (string)$layer['name'],
                'group' => (string)$layer['group_name'],
                'image' => $layer['image_name'],
                'num_quads' => (int)($layer['num_quads'] ?? 0),
                'category' => $cat,
                'depth' => $depth,
                'parallax' => [(int)$layer['parallax_x'], (int)$layer['parallax_y']],
            ];
            continue;
        }

        $lw = (int)($layer['width'] ?? 0);
        $lh = (int)($layer['height'] ?? 0);
        $dataIdx = (int)($layer['data_index'] ?? -1);
        $tileVer = (int)($layer['tile_version'] ?? 3);

        $nonEmpty = 0;
        $minX = $lw;
        $minY = $lh;
        $maxX = -1;
        $maxY = -1;

        if ($lw >= 1 && $lh >= 1 && $lw * $lh <= 4000000 && $dataIdx >= 0) {
            $plain = ddnet_read_data_block($bytes, $tables, $dataIdx, $maxUncompressed);
            if (is_string($plain) && $plain !== '') {
                // A tile layer with no tileset draws nothing, so it covers nothing.
                $rendered = (int)($layer['image_index'] ?? -1) >= 0;
                $writeMask = $cls['world_aligned'] && !$cls['is_lighting'] && $rendered;
                $bit = $cls['mask'];
                $coverTarget = null;
                if ($writeMask) {
                    $bit |= ($depth === 'background') ? AI_VIS_BG_VISUAL : AI_VIS_FG_VISUAL;
                    if ($depth === 'background') {
                        $coverTarget = 'bg';
                    } else {
                        // Doodads are tiny transparent sprites: decoration at the feet,
                        // they cannot hide the character body (verified on MRPG maps).
                        $coverTarget = $cat === 'nature' ? 'sparse' : 'fg';
                    }
                }
                $offTx = (int)round(((int)($layer['offset_x'] ?? 0)) / 32.0);
                $offTy = (int)round(((int)($layer['offset_y'] ?? 0)) / 32.0);
                $count = $lw * $lh;
                $len = strlen($plain);
                $bitChr = $bit !== 0 ? chr($bit) : "\x00";
                $orLut = null;
                if ($writeMask && $bit !== 0) {
                    $orLut = '';
                    for ($b = 0; $b < 256; $b++) {
                        $orLut .= chr($b | $bit);
                    }
                }

                if ($tileVer >= 4) {
                    $written = 0;
                    for ($off = 0; $off + 4 <= $len && $written < $count; $off += 4) {
                        $repeat = min(ord($plain[$off + 2]) + 1, $count - $written);
                        if ($plain[$off] === "\x00") {
                            $written += $repeat;
                            continue;
                        }
                        $nonEmpty += $repeat;
                        $endCell = $written + $repeat - 1;
                        $y0 = intdiv($written, $lw);
                        $y1 = intdiv($endCell, $lw);
                        if ($y0 < $minY) {
                            $minY = $y0;
                        }
                        if ($y1 > $maxY) {
                            $maxY = $y1;
                        }
                        if ($y0 === $y1) {
                            $x0 = $written % $lw;
                            $x1 = $endCell % $lw;
                            if ($x0 < $minX) {
                                $minX = $x0;
                            }
                            if ($x1 > $maxX) {
                                $maxX = $x1;
                            }
                        } else {
                            $minX = 0;
                            $maxX = $lw - 1;
                        }
                        if ($orLut !== null) {
                            for ($cell = $written; $cell <= $endCell; $cell++) {
                                $tx = ($cell % $lw) + $offTx;
                                $ty = intdiv($cell, $lw) + $offTy;
                                if ($tx >= 0 && $tx < $gw && $ty >= 0 && $ty < $gh) {
                                    $gCell = $ty * $gw + $tx;
                                    $cur = $visMask[$gCell];
                                    $visMask[$gCell] = $cur === "\x00" ? $bitChr : $orLut[ord($cur)];
                                    if ($coverTarget === 'fg') {
                                        $fgMask[$gCell] = "\x01";
                                    } elseif ($coverTarget === 'sparse') {
                                        $sparseMask[$gCell] = "\x01";
                                    } elseif ($coverTarget === 'bg') {
                                        $bgMask[$gCell] = "\x01";
                                    }
                                }
                            }
                        }
                        $written += $repeat;
                    }
                } else {
                    // v3 flat 4 bytes/cell: skip long zero runs with C strspn().
                    $rows = min($lh, intdiv($len, $lw * 4));
                    $rowBytes = $lw * 4;
                    for ($ty = 0; $ty < $rows; $ty++) {
                        $rowStart = $ty * $rowBytes;
                        $rowEnd = $rowStart + $rowBytes;
                        $pos = $rowStart;
                        $gTy = $ty + $offTy;
                        $gRowValid = $orLut !== null && $gTy >= 0 && $gTy < $gh;
                        $gRowOff = $gTy * $gw;
                        while ($pos < $rowEnd) {
                            if ($plain[$pos] === "\x00") {
                                $pos += strspn($plain, "\x00", $pos, $rowEnd - $pos) & ~3;
                                if ($pos >= $rowEnd) break;
                            }
                            if ($plain[$pos] !== "\x00") {
                                $tx = ($pos - $rowStart) >> 2;
                                $nonEmpty++;
                                if ($tx < $minX) {
                                    $minX = $tx;
                                }
                                if ($tx > $maxX) {
                                    $maxX = $tx;
                                }
                                if ($ty < $minY) {
                                    $minY = $ty;
                                }
                                if ($ty > $maxY) {
                                    $maxY = $ty;
                                }
                                if ($gRowValid) {
                                    $gTx = $tx + $offTx;
                                    if ($gTx >= 0 && $gTx < $gw) {
                                        $gCell = $gRowOff + $gTx;
                                        $cur = $visMask[$gCell];
                                        $visMask[$gCell] = $cur === "\x00" ? $bitChr : $orLut[ord($cur)];
                                        if ($coverTarget === 'fg') {
                                            $fgMask[$gCell] = "\x01";
                                        } elseif ($coverTarget === 'sparse') {
                                            $sparseMask[$gCell] = "\x01";
                                        } elseif ($coverTarget === 'bg') {
                                            $bgMask[$gCell] = "\x01";
                                        }
                                    }
                                }
                            }
                            $pos += 4;
                        }
                    }
                }
            }
        }

        $visualLayers[] = [
            'index' => (int)$layer['index'],
            'name' => (string)$layer['name'],
            'group' => (string)$layer['group_name'],
            'image' => $layer['image_name'],
            'category' => $cat,
            'depth' => $depth,
            'width' => $lw,
            'height' => $lh,
            'parallax' => [(int)$layer['parallax_x'], (int)$layer['parallax_y']],
            'world_aligned' => $cls['world_aligned'],
            'non_empty_tiles' => $nonEmpty,
            'coverage_pct' => ($lw * $lh > 0) ? round(($nonEmpty * 100.0) / ($lw * $lh), 2) : 0.0,
            'bbox_tiles' => $nonEmpty > 0 ? ['tx0' => $minX, 'ty0' => $minY, 'tx1' => $maxX, 'ty1' => $maxY] : null,
        ];
    }

    return [
        'vis_mask' => $visMask,
        'fg_mask' => $fgMask,
        'sparse_mask' => $sparseMask,
        'bg_mask' => $bgMask,
        'visual_layers' => $visualLayers,
        'category_counts' => $categoryCounts,
        'quad_layers' => $quadLayers,
    ];
}
