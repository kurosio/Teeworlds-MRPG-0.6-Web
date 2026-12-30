<?php
declare(strict_types=1);

/**
 * Tile-bitmap geometry: floors, roofs, terrain profile, structure metrics.
 *
 * Works only on expanded tile bitmaps (1 byte per cell) and visual masks — no map
 * bytes, no database, no scoring. Everything here answers "where is the ground /
 * ceiling / how big is this shape", which both structure recognition and placement
 * build on.
 *
 * Boundaries:
 *   - no .map parsing (map-datafile.php), no layer classification beyond mask bits
 *     (map-tiles.php), no placement verdicts (map-placement.php).
 */

require_once __DIR__ . '/map-tiles.php';

/**
 * 2-pass O(w*h) vertical scan producing per-cell distToRoof (255=open sky),
 * distToFloor (255=void), and compact terrain elevation profile across columns.
 *
 * @return array{dist_roof:string,dist_floor:string,terrain_profile:array<int, array<string, mixed>>,composition:array<string, mixed>}
 */
function ai_map_scan_geometry(int $w, int $h, string $gameTiles, ?string $frontTiles, string $visMask): array
{
    static $chrTable = null;
    if ($chrTable === null) {
        $chrTable = '';
        for ($i = 0; $i < 256; $i++) {
            $chrTable .= chr($i);
        }
    }

    $n = $w * $h;
    $distRoof = str_repeat("\xff", $n);
    $distFloor = str_repeat("\xff", $n);
    $hasFront = ($frontTiles !== null && strlen($frontTiles) >= $n);

    $bands = min(20, max(1, intdiv($w, 16)));
    $bandW = max(1, (int)ceil($w / $bands));
    $bandInfo = [];
    for ($b = 0; $b < $bands; $b++) {
        $bandInfo[$b] = [
            'tx0' => $b * $bandW,
            'tx1' => min($w - 1, ($b + 1) * $bandW - 1),
            'surface_min_ty' => $h,
            'surface_max_ty' => -1,
            'surface_sum' => 0,
            'surface_cols' => 0,
            'arch_cells' => 0,
            'interior_cells' => 0,
            'terrain_cells' => 0,
            'water_cells' => 0,
            'hazard_cells' => 0,
        ];
    }

    $txBand = [];
    for ($tx = 0; $tx < $w; $tx++) {
        $txBand[$tx] = min($bands - 1, intdiv($tx, $bandW));
    }

    $counts = [
        'solid_ground' => 0,
        'solid_building' => 0,
        'interior_enclosed' => 0,
        'underground_cave' => 0,
        'sheltered_overhang' => 0,
        'outdoor_air' => 0,
        'water' => 0,
        'hazard' => 0,
        'void_air' => 0,
    ];

    $solidTable = str_repeat("\x00", 256);
    $solidTable[1] = $solidTable[3] = "\x01";
    $solidMask = strtr($gameTiles, $chrTable, $solidTable);
    if ($hasFront) $solidMask |= strtr($frontTiles, $chrTable, $solidTable);

    // Pass 1 (row-major top-down): dist_roof + outdoor surface height per column.
    // Ignore the top map border (ty === 0) so open sky below the top boundary wall
    // is never mistaken for an indoor ceiling/roof.
    $lastSolid = array_fill(0, $w, -1);
    $firstSurface = array_fill(0, $w, -1);
    $inTopBorder = array_fill(0, $w, true);

    for ($ty = 0; $ty < $h; $ty++) {
        $rowOff = $ty * $w;
        for ($tx = 0; $tx < $w; $tx++) {
            $cell = $rowOff + $tx;
            if ($solidMask[$cell] !== "\x00") {
                if (!$inTopBorder[$tx]) {
                    if ($firstSurface[$tx] === -1) {
                        $firstSurface[$tx] = $ty;
                    }
                    $lastSolid[$tx] = $ty;
                }
                $distRoof[$cell] = "\x00";
            } else {
                $inTopBorder[$tx] = false;
                $ls = $lastSolid[$tx];
                if ($ls >= 0) {
                    $d = $ty - $ls;
                    $distRoof[$cell] = $chrTable[$d > 254 ? 254 : $d];
                }
            }
        }
    }
    for ($tx = 0; $tx < $w; $tx++) {
        $fs = $firstSurface[$tx];
        if ($fs >= 0) {
            $bIdx = $txBand[$tx];
            $bandInfo[$bIdx]['surface_cols']++;
            $bandInfo[$bIdx]['surface_sum'] += $fs;
            if ($fs < $bandInfo[$bIdx]['surface_min_ty']) {
                $bandInfo[$bIdx]['surface_min_ty'] = $fs;
            }
            if ($fs > $bandInfo[$bIdx]['surface_max_ty']) {
                $bandInfo[$bIdx]['surface_max_ty'] = $fs;
            }
        }
    }

    // Pass 2 (row-major bottom-up): dist_floor + global semantic cell breakdown.
    $nextSolid = array_fill(0, $w, -1);
    $archOrIntMask = AI_VIS_ARCHITECTURE | AI_VIS_INTERIOR;
    $archIntBgMask = AI_VIS_ARCHITECTURE | AI_VIS_INTERIOR | AI_VIS_BG_VISUAL;

    for ($ty = $h - 1; $ty >= 0; $ty--) {
        $rowOff = $ty * $w;
        for ($tx = 0; $tx < $w; $tx++) {
            $cell = $rowOff + $tx;
            $vm = ord($visMask[$cell]);
            if ($solidMask[$cell] !== "\x00") {
                $nextSolid[$tx] = $ty;
                $distFloor[$cell] = "\x00";
                $bIdx = $txBand[$tx];
                if (($vm & $archOrIntMask) !== 0 && ($vm & AI_VIS_TERRAIN) === 0) {
                    $counts['solid_building']++;
                    $bandInfo[$bIdx]['arch_cells']++;
                } else {
                    $counts['solid_ground']++;
                    $bandInfo[$bIdx]['terrain_cells']++;
                }
                continue;
            }
            $ns = $nextSolid[$tx];
            $df = 255;
            if ($ns >= 0) {
                $d = $ns - $ty;
                $df = $d > 254 ? 254 : $d;
                $distFloor[$cell] = $chrTable[$df];
            }
            $dr = ord($distRoof[$cell]);
            $gb = $gameTiles[$cell];
            $fb = $hasFront ? $frontTiles[$cell] : "\x00";

            if ($gb === "\x02" || $fb === "\x02") {
                $counts['hazard']++;
                $bandInfo[$txBand[$tx]]['hazard_cells']++;
            } elseif ($gb === "\x06" || $fb === "\x06" || (($vm & AI_VIS_WATER) !== 0 && ($vm & $archOrIntMask) === 0)) {
                $counts['water']++;
                $bandInfo[$txBand[$tx]]['water_cells']++;
            } elseif ($dr < 36 && $df < 36) {
                $hasArch = ($vm & $archIntBgMask) !== 0;
                $onlyTerrain = ($vm & AI_VIS_TERRAIN) !== 0 && ($vm & $archOrIntMask) === 0;
                if ($hasArch && !$onlyTerrain) {
                    $counts['interior_enclosed']++;
                    $bIdx = $txBand[$tx];
                    $bandInfo[$bIdx]['interior_cells']++;
                    $bandInfo[$bIdx]['arch_cells']++;
                } elseif ($onlyTerrain) {
                    $counts['underground_cave']++;
                    $bandInfo[$txBand[$tx]]['terrain_cells']++;
                } else {
                    $counts['sheltered_overhang']++;
                }
            } elseif ($df === 255) {
                $counts['void_air']++;
            } else {
                $counts['outdoor_air']++;
            }
        }
    }

    $profile = [];
    foreach ($bandInfo as $b) {
        $dom = 'outdoor_terrain';
        if ($b['interior_cells'] >= 40 || $b['arch_cells'] > max(30, $b['terrain_cells'])) {
            $dom = 'built_up';
        } elseif ($b['water_cells'] > max(20, $b['terrain_cells'])) {
            $dom = 'water';
        } elseif ($b['surface_cols'] === 0) {
            $dom = 'open_void';
        }
        $profile[] = [
            'tx0' => $b['tx0'],
            'tx1' => $b['tx1'],
            'x0' => $b['tx0'] * 32,
            'x1' => ($b['tx1'] + 1) * 32,
            'avg_surface_ty' => $b['surface_cols'] > 0 ? round($b['surface_sum'] / $b['surface_cols'], 1) : null,
            'min_surface_ty' => $b['surface_cols'] > 0 ? $b['surface_min_ty'] : null,
            'max_surface_ty' => $b['surface_cols'] > 0 ? $b['surface_max_ty'] : null,
            'dominant' => $dom,
            'interior_tiles' => $b['interior_cells'],
            'architecture_tiles' => $b['arch_cells'],
            'water_tiles' => $b['water_cells'],
        ];
    }

    $composition = [];
    foreach ($counts as $k => $v) {
        $composition[$k . '_tiles'] = $v;
        $composition[$k . '_pct'] = $n > 0 ? round(($v * 100.0) / $n, 2) : 0.0;
    }

    return [
        'dist_roof' => $distRoof,
        'dist_floor' => $distFloor,
        'terrain_profile' => $profile,
        'composition' => $composition,
    ];
}

/**
 * Spatial connected-component clustering on a list of tile coordinates [tx, ty]
 * with Chebyshev gap tolerance `$gap` (e.g. gap=2 bridges doors/thin walls inside
 * one building while keeping separate buildings with the same switch ID apart).
 *
 * @param array<int, array{0:int,1:int}> $points
 * @return array<int, array{cells:array<int, array{0:int,1:int}>,tx0:int,ty0:int,tx1:int,ty1:int,count:int}>
 */
function ai_map_cluster_points(array $points, int $gap = 2): array
{
    if ($points === []) {
        return [];
    }
    $grid = [];
    foreach ($points as $idx => [$tx, $ty]) {
        $grid[($ty << 16) | $tx] = $idx;
    }
    $clusters = [];
    foreach ($points as $startIdx => $pt) {
        $startKey = ($pt[1] << 16) | $pt[0];
        if (!isset($grid[$startKey])) {
            continue;
        }
        unset($grid[$startKey]);
        $queue = [$startIdx];
        $qLen = 1;
        $cells = [];
        $tx0 = $pt[0];
        $ty0 = $pt[1];
        $tx1 = $pt[0];
        $ty1 = $pt[1];

        for ($qi = 0; $qi < $qLen; $qi++) {
            $cur = $points[$queue[$qi]];
            $cx = $cur[0];
            $cy = $cur[1];
            $cells[] = $cur;
            if ($cx < $tx0) {
                $tx0 = $cx;
            }
            if ($cx > $tx1) {
                $tx1 = $cx;
            }
            if ($cy < $ty0) {
                $ty0 = $cy;
            }
            if ($cy > $ty1) {
                $ty1 = $cy;
            }
            $yMin = max(0, $cy - $gap);
            $yMax = $cy + $gap;
            $xMin = max(0, $cx - $gap);
            $xMax = $cx + $gap;
            for ($ny = $yMin; $ny <= $yMax; $ny++) {
                $rowKey = $ny << 16;
                for ($nx = $xMin; $nx <= $xMax; $nx++) {
                    $key = $rowKey | $nx;
                    if (isset($grid[$key])) {
                        $queue[$qLen++] = $grid[$key];
                        unset($grid[$key]);
                    }
                }
            }
        }
        $clusters[] = [
            'cells' => $cells,
            'tx0' => $tx0,
            'ty0' => $ty0,
            'tx1' => $tx1,
            'ty1' => $ty1,
            'count' => $qLen,
        ];
    }
    usort($clusters, static fn(array $a, array $b): int => $b['count'] <=> $a['count']);
    return $clusters;
}

/**
 * Inspect a tile bounding box to measure enclosure, visual composition, floor levels,
 * and special tiles inside it.
 *
 * @return array<string, mixed>
 */
function ai_map_measure_bbox_features(
    int $w,
    int $h,
    int $tx0,
    int $ty0,
    int $tx1,
    int $ty1,
    string $gameTiles,
    ?string $frontTiles,
    string $visMask,
    string $distRoof,
    string $distFloor
): array {
    $tx0 = max(0, $tx0);
    $ty0 = max(0, $ty0);
    $tx1 = min($w - 1, $tx1);
    $ty1 = min($h - 1, $ty1);
    $hasFront = ($frontTiles !== null && strlen($frontTiles) >= $w * $h);
    $specialCatalog = ai_map_special_tile_catalog();

    $total = 0;
    $solid = 0;
    $roofedAir = 0;
    $openAir = 0;
    $arch = 0;
    $interior = 0;
    $terrain = 0;
    $water = 0;
    $bgVisual = 0;
    $specialCounts = [];
    $floorRows = [];

    for ($ty = $ty0; $ty <= $ty1; $ty++) {
        $rowSolidWithAirAbove = 0;
        $rowOff = $ty * $w;
        $aboveOff = $rowOff - $w;
        for ($tx = $tx0; $tx <= $tx1; $tx++) {
            $cell = $rowOff + $tx;
            $total++;
            $gb = $gameTiles[$cell];
            $fb = $hasFront ? $frontTiles[$cell] : "\x00";
            $vmb = $visMask[$cell];

            // Fast path: empty air with no visual overlay (60-75% of cells on typical maps).
            if ($gb === "\x00" && $fb === "\x00" && $vmb === "\x00") {
                $drb = $distRoof[$cell];
                if ($drb !== "\xff" && ord($drb) < 36) {
                    $dfb = $distFloor[$cell];
                    if ($dfb !== "\xff" && ord($dfb) < 36) {
                        $roofedAir++;
                    } else {
                        $openAir++;
                    }
                } else {
                    $openAir++;
                }
                continue;
            }

            if ($vmb !== "\x00") {
                $vm = ord($vmb);
                if (($vm & AI_VIS_ARCHITECTURE) !== 0) {
                    $arch++;
                }
                if (($vm & AI_VIS_INTERIOR) !== 0) {
                    $interior++;
                }
                if (($vm & AI_VIS_TERRAIN) !== 0) {
                    $terrain++;
                }
                if (($vm & AI_VIS_WATER) !== 0) {
                    $water++;
                } elseif ($gb === "\x06" || $fb === "\x06") {
                    $water++;
                }
                if (($vm & AI_VIS_BG_VISUAL) !== 0) {
                    $bgVisual++;
                }
            } elseif ($gb === "\x06" || $fb === "\x06") {
                $water++;
            }

            if ($gb !== "\x00" && $gb !== "\x01" && $gb !== "\x03") {
                $g = ord($gb);
                if (isset($specialCatalog[$g])) {
                    $sn = $specialCatalog[$g];
                    $specialCounts[$sn] = ($specialCounts[$sn] ?? 0) + 1;
                }
            }
            if ($fb !== "\x00" && $fb !== "\x01" && $fb !== "\x03") {
                $f = ord($fb);
                if (isset($specialCatalog[$f])) {
                    $sn = $specialCatalog[$f];
                    $specialCounts[$sn] = ($specialCounts[$sn] ?? 0) + 1;
                }
            }

            $isSolid = ($gb === "\x01" || $gb === "\x03" || $fb === "\x01" || $fb === "\x03");
            if ($isSolid) {
                $solid++;
                if ($ty > 0) {
                    $above = $aboveOff + $tx;
                    $gab = $gameTiles[$above];
                    if ($gab !== "\x01" && $gab !== "\x03") {
                        if (!$hasFront || ($frontTiles[$above] !== "\x01" && $frontTiles[$above] !== "\x03")) {
                            $rowSolidWithAirAbove++;
                        }
                    }
                }
            } else {
                $drb = $distRoof[$cell];
                if ($drb !== "\xff" && ord($drb) < 36) {
                    $dfb = $distFloor[$cell];
                    if ($dfb !== "\xff" && ord($dfb) < 36) {
                        $roofedAir++;
                    } else {
                        $openAir++;
                    }
                } else {
                    $openAir++;
                }
            }
        }
        $bw = $tx1 - $tx0 + 1;
        // Skip the top roof edge (ty <= ty0 + 2) so a building's outer roof isn't counted as an interior floor.
        if ($bw >= 4 && $ty > $ty0 + 2 && $rowSolidWithAirAbove >= max(3, (int)round($bw * 0.25))) {
            $floorRows[] = $ty;
        }
    }

    // Count distinct interior floor levels separated by >= 4 tiles vertically (min Teeworlds story height).
    $floors = 0;
    $prevRow = -10;
    foreach ($floorRows as $ry) {
        if ($ry - $prevRow >= 4) {
            $floors++;
            $prevRow = $ry;
        }
    }

    $airTotal = $roofedAir + $openAir;
    $enclosedRatio = $airTotal > 0 ? round($roofedAir / $airTotal, 3) : 0.0;
    $archRatio = $total > 0 ? round(($arch + $interior) / $total, 3) : 0.0;
    $terrainRatio = $total > 0 ? round($terrain / $total, 3) : 0.0;

    return [
        'total_tiles' => $total,
        'solid_tiles' => $solid,
        'roofed_air_tiles' => $roofedAir,
        'open_air_tiles' => $openAir,
        'enclosed_ratio' => $enclosedRatio,
        'arch_ratio' => $archRatio,
        'terrain_ratio' => $terrainRatio,
        'bg_visual_ratio' => $total > 0 ? round($bgVisual / $total, 3) : 0.0,
        'water_tiles' => $water,
        'estimated_floors' => max($roofedAir > 0 ? 1 : 0, $floors),
        'special_tiles' => $specialCounts,
        'is_enclosed' => $roofedAir >= 6 && $enclosedRatio >= 0.35,
        'has_architecture' => ($arch + $interior) >= 4 || ($bgVisual >= 8 && $enclosedRatio >= 0.45),
    ];
}

/**
 * Expand a seed bounding box outward to capture immediate surrounding walls/roof/floor
 * (bounded strictly by maxPad tiles so we don't bleed across whole towns).
 *
 * @return array{0:int,1:int,2:int,3:int}
 */
function ai_map_expand_to_shell(int $w, int $h, int $tx0, int $ty0, int $tx1, int $ty1, string $gameTiles, int $maxPad = 2): array
{
    $tx0 = max(0, $tx0 - $maxPad);
    $ty0 = max(0, $ty0 - $maxPad);
    $tx1 = min($w - 1, $tx1 + $maxPad);
    $ty1 = min($h - 1, $ty1 + $maxPad);
    return [$tx0, $ty0, $tx1, $ty1];
}

/** Find nearest standable tile (open air 1 tile directly above solid ground, not death/water). */
function ai_map_find_nearest_standable(
    int $w,
    int $h,
    int $tx,
    int $ty,
    string $gameTiles,
    ?string $frontTiles,
    string $distFloor,
    int $maxRadius = 24
): ?array {
    $hasFront = ($frontTiles !== null && strlen($frontTiles) >= $w * $h);
    $best = null;
    $bestD2 = PHP_INT_MAX;

    $x0 = max(0, $tx - $maxRadius);
    $x1 = min($w - 1, $tx + $maxRadius);
    $y0 = max(0, $ty - $maxRadius);
    $y1 = min($h - 1, $ty + $maxRadius);

    for ($y = $y0; $y <= $y1; $y++) {
        $dy = $y - $ty;
        $dy2 = $dy * $dy;
        if ($dy2 >= $bestD2) {
            continue;
        }
        for ($x = $x0; $x <= $x1; $x++) {
            $dx = $x - $tx;
            $d2 = $dx * $dx + $dy2;
            if ($d2 >= $bestD2) {
                continue;
            }
            $cell = $y * $w + $x;
            if (ord($distFloor[$cell]) !== 1) {
                continue;
            }
            $g = ord($gameTiles[$cell]);
            $f = $hasFront ? ord($frontTiles[$cell]) : 0;
            if ($g === 1 || $g === 2 || $g === 3 || $g === 6 || $f === 1 || $f === 2 || $f === 3 || $f === 6) {
                continue;
            }
            $bestD2 = $d2;
            $best = [
                'x' => $x * 32 + 16,
                'y' => $y * 32 + 16,
                'tile_x' => $x,
                'tile_y' => $y,
                'distance_tiles' => round(sqrt($d2), 1),
            ];
        }
    }
    return $best;
}

function ai_map_cardinal_direction(int $fromX, int $fromY, int $toX, int $toY): string
{
    $dx = $toX - $fromX;
    $dy = $toY - $fromY;
    if ($dx === 0 && $dy === 0) {
        return 'here';
    }
    $ns = $dy < -2 ? 'north' : ($dy > 2 ? 'south' : '');
    $ew = $dx < -2 ? 'west' : ($dx > 2 ? 'east' : '');
    if ($ns !== '' && $ew !== '') {
        return $ns . '-' . $ew;
    }
    return $ns !== '' ? $ns : ($ew !== '' ? $ew : 'nearby');
}
