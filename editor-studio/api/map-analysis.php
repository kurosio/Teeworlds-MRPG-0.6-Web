<?php
declare(strict_types=1);

/**
 * Semantic & structural DDNet/MRPG map analysis for Editor Studio AI.
 *
 * Goes beyond raw game/switch tile counts: inspects ALL layers (game, front,
 * switch, tele, speedup, visual tile layers, quad layers, images/tilesets,
 * INFO settings), correlates world DB entities (houses, guild halls, NPCs,
 * warehouses, aethers, quest boards, dungeons, world swaps), builds a compact
 * visual bitmask + vertical floor/roof geometry profile, clusters connected
 * architectural structures (castles, guild halls, houses, shops/services,
 * dungeons/ruins, caves, buildings), provides rich spatial point context + ranked
 * clean placement spots, and produces semantic region analysis with an ASCII minimap.
 *
 * This file is the orchestrator only: it owns the cached static-analysis bundle,
 * the full report, the point inspection and the viewport/region helpers.
 * The map pipeline is split into single-purpose modules:
 *
 *   map-datafile.php        bytes <-> parsed DDNet v4 datafile (no semantics)
 *   map-tiles.php           tile/tileset vocabulary, layer name classification
 *   map-visual.php          visual layer scan -> vis/fg/bg masks
 *   map-geometry.php        floor/roof distances, terrain profile, bbox metrics
 *   map-structures.php      structure kind recognition from those metrics
 *   map-world-objects.php   DB entities bound to the world
 *   map-placement.php       visual-aware placement model (verdicts, search)
 *   map-analysis.php        this file: cache, report, point/region inspection
 */

require_once __DIR__ . '/map-datafile.php';
require_once __DIR__ . '/map-tiles.php';
require_once __DIR__ . '/map-visual.php';
require_once __DIR__ . '/map-geometry.php';
require_once __DIR__ . '/map-structures.php';
require_once __DIR__ . '/map-world-objects.php';
require_once __DIR__ . '/map-placement.php';

/**
 * Compute & cache the deterministic static analysis bundle of a DDNet .map binary
 * (depends strictly on raw map bytes, NEVER on DB world_objects or actor ACL).
 *
 * Uses a small in-process LRU cache plus an atomic, bounded temp-dir disk cache
 * keyed by SHA-256 so repeated analyze_map / get_map_screenshot / point_check calls
 * on the same map skip re-parsing and full-map scanning.
 *
 * @return array<string, mixed>
 */
function ai_map_static_analysis_get(
    string $bytes,
    int $maxBytes,
    int $maxUncompressed,
    bool $useCache = true
): array {
    static $memCache = [];
    static $memOrder = [];

    // Regional queries often use identical bytes. Keep at most one small source for an exact match.
    static $lastBytes = null, $lastSha = null;
    $sha = $useCache && $bytes === $lastBytes ? $lastSha : hash('sha256', $bytes);
    if ($useCache && strlen($bytes) <= 4 * 1024 * 1024) {
        $lastBytes = $bytes;
        $lastSha = $sha;
    }
    $cacheKey = $sha . ':' . $maxBytes . ':' . $maxUncompressed;

    if ($useCache && isset($memCache[$cacheKey])) {
        return $memCache[$cacheKey];
    }

    $diskFile = null;
    $diskDir = null;
    if ($useCache && strlen($bytes) >= 16384) {
        $tmpRoot = sys_get_temp_dir();
        if (is_string($tmpRoot) && $tmpRoot !== '' && @is_writable($tmpRoot)) {
            $diskDir = rtrim($tmpRoot, '/\\') . DIRECTORY_SEPARATOR . 'mrpg_ai_map_cache';
            // Different callers can reuse the same analysis when every block fits both limits.
            $header = ddnet_parse_header($bytes, $maxBytes);
            $sizes = $header['tables']['data_sizes_start'];
            $largest = 0;
            for ($i = 0; $i < $header['num_data']; ++$i) {
                $largest = max($largest, ddnet_u32($bytes, $sizes + $i * 4));
            }
            $diskFile = $diskDir . DIRECTORY_SEPARATOR . 'static_v5_' . $sha . '_' . min($largest, $maxUncompressed) . '.z';
            if (@is_file($diskFile) && @filesize($diskFile) <= 8 * 1024 * 1024) {
                $compressed = @file_get_contents($diskFile);
                if (is_string($compressed) && $compressed !== '') {
                    $raw = @gzuncompress($compressed, 64 * 1024 * 1024);
                    if (is_string($raw) && $raw !== '') {
                        $decoded = @unserialize($raw, ['allowed_classes' => false]);
                        if (is_array($decoded) && ($decoded['_cache_ver'] ?? 0) === 5 && ($decoded['parsed']['sha256'] ?? '') === $sha) {
                            $memCache[$cacheKey] = $decoded;
                            $memOrder[] = $cacheKey;
                            if (count($memOrder) > 4) {
                                $evict = array_shift($memOrder);
                                if ($evict !== null && $evict !== $cacheKey) {
                                    unset($memCache[$evict]);
                                }
                            }
                            return $decoded;
                        }
                    }
                }
            }
        }
    }

    $parsed = ddnet_parse_full_map($bytes, $maxBytes, $maxUncompressed);
    $w = (int)$parsed['game']['width'];
    $h = (int)$parsed['game']['height'];
    $n = $w * $h;
    $gameTiles = $parsed['game_tiles'];
    $frontTiles = $parsed['front_tiles'];
    $switchTiles = $parsed['switch_tiles'];
    $teleTiles = $parsed['tele_tiles'];
    $settings = $parsed['info']['settings'] ?? ['zones' => [], 'texts' => [], 'action_zones' => [], 'nodes' => []];

    // 1. Scan visual layers once -> 1-byte/cell visual bitmask + layer catalog.
    $vis = ai_map_scan_visual_layers($bytes, $parsed, $maxUncompressed);
    $visMask = $vis['vis_mask'];

    // 1b. Decor overlay for placement: rendered front tile layer + foreground visual tiles.
    // A front layer without a tileset is never drawn by the game (a collision-only copy of
    // the game layer), so its tiles cannot hide an entity.
    $frontRendered = ai_map_front_layer_rendered($parsed);
    $decor = ai_map_build_decor_map(
        $frontRendered && is_string($parsed['front_tiles'] ?? null) ? (string)$parsed['front_tiles'] : null,
        (string)($vis['fg_mask'] ?? ''),
        (string)($vis['bg_mask'] ?? ''),
        $w,
        $h,
        (string)($vis['sparse_mask'] ?? '')
    );

    // 2. Vertical floor/roof geometry scan + terrain elevation profile.
    $geom = ai_map_scan_geometry($w, $h, $gameTiles, $frontTiles, $visMask);
    $distRoof = $geom['dist_roof'];
    $distFloor = $geom['dist_floor'];

    // 3. Collect gameplay stats, entities, special tiles, teleporters, switch zones (C-speed zero skipping).
    $defs = ai_schema_map_definitions();
    $entityNames = $defs['game_entity_tiles'];
    $switchNames = $defs['switch_tiles'];
    $specialCatalog = ai_map_special_tile_catalog();
    $teleCatalog = ai_map_tele_tile_catalog();
    $hasFront = ($frontTiles !== null && strlen($frontTiles) >= $n);

    $nonEmptyGame = 0;
    $solidCount = 0;
    $deathCount = 0;
    $nohookCount = 0;
    $entityCounts = [];
    $entitiesList = [];
    $spawnPoints = [];
    $specialPoints = []; // special_name => [[tx, ty], ...]
    $specialCounts = [];

    // Game layer scan: skip runs of 0x00 (air) and 0x01 (solid) in C via strspn().
    $cell = 0;
    while ($cell < $n) {
        $b = $gameTiles[$cell];
        if ($b === "\x00") {
            $cell += strspn($gameTiles, "\x00", $cell, $n - $cell);
            continue;
        }
        if ($b === "\x01") {
            $run = strspn($gameTiles, "\x01", $cell, $n - $cell);
            $nonEmptyGame += $run;
            $solidCount += $run;
            $cell += $run;
            continue;
        }
        $nonEmptyGame++;
        $g = ord($b);
        if ($g === 2) {
            $deathCount++;
        } elseif ($g === 3) {
            $nohookCount++;
        } elseif (isset($specialCatalog[$g])) {
            $sn = $specialCatalog[$g];
            $specialCounts[$sn] = ($specialCounts[$sn] ?? 0) + 1;
            if (count($specialPoints[$sn] ?? []) < 8000) {
                $specialPoints[$sn][] = [$cell % $w, intdiv($cell, $w)];
            }
        } elseif ($g >= 191) {
            $en = $entityNames[$g] ?? ('entity_' . $g);
            $entityCounts[$en] = ($entityCounts[$en] ?? 0) + 1;
            $tx = $cell % $w;
            $ty = intdiv($cell, $w);
            if ($g === 208 && count($spawnPoints) < 100) {
                $spawnPoints[] = ['x' => $tx * 32 + 16, 'y' => $ty * 32 + 16, 'tile_x' => $tx, 'tile_y' => $ty];
            }
            if (count($entitiesList) < 2000) {
                $entitiesList[] = [
                    'tile' => $g,
                    'name' => $en,
                    'x' => $tx * 32 + 16,
                    'y' => $ty * 32 + 16,
                    'tile_x' => $tx,
                    'tile_y' => $ty,
                ];
            }
        }
        $cell++;
    }

    if ($hasFront) {
        $cell = 0;
        while ($cell < $n) {
            $b = $frontTiles[$cell];
            if ($b === "\x00") {
                $cell += strspn($frontTiles, "\x00", $cell, $n - $cell);
                continue;
            }
            $f = ord($b);
            if (isset($specialCatalog[$f])) {
                $sn = $specialCatalog[$f];
                $specialCounts[$sn] = ($specialCounts[$sn] ?? 0) + 1;
                if (count($specialPoints[$sn] ?? []) < 8000) {
                    $specialPoints[$sn][] = [$cell % $w, intdiv($cell, $w)];
                }
            }
            $cell++;
        }
    }

    // Switch layer scan (4 bytes/cell: [number, type, flags, delay]; >95% zero -> strspn!).
    $switchCounts = [];
    $switchNonEmpty = 0;
    $swZonePts = [];
    $swHousePts = [];
    $swActionPts = [];
    $swTextPts = [];
    $swNodePts = ['plant' => [], 'ore' => [], 'fish' => []];

    if ($switchTiles !== null && $parsed['switch'] !== null) {
        $swW = (int)$parsed['switch']['width'];
        $swH = (int)$parsed['switch']['height'];
        $swEnd = min($swW * $swH, intdiv(strlen($switchTiles), 4)) * 4;
        $pos = 0;
        while ($pos < $swEnd) {
            $z = strspn($switchTiles, "\x00", $pos, $swEnd - $pos);
            $pos += ($z & ~3);
            if ($pos >= $swEnd) {
                break;
            }
            $type = ord($switchTiles[$pos + 1]);
            if ($type !== 0) {
                $switchNonEmpty++;
                $num = ord($switchTiles[$pos]);
                $name = $switchNames[$type] ?? ('switch_' . $type);
                $switchCounts[$name] = ($switchCounts[$name] ?? 0) + 1;
                $i = $pos >> 2;
                $tx = $i % $swW;
                $ty = intdiv($i, $swW);
                if ($type === 22) {
                    if (count($swZonePts[$num] ?? []) < 12000) {
                        $swZonePts[$num][] = [$tx, $ty];
                    }
                } elseif ($type === 24) {
                    if (count($swHousePts[$num] ?? []) < 12000) {
                        $swHousePts[$num][] = [$tx, $ty];
                    }
                } elseif ($type === 25) {
                    if (count($swActionPts[$num] ?? []) < 8000) {
                        $swActionPts[$num][] = [$tx, $ty];
                    }
                } elseif ($type === 23) {
                    if (count($swTextPts[$num] ?? []) < 4000) {
                        $swTextPts[$num][] = [$tx, $ty];
                    }
                } elseif ($type === 199) {
                    $swNodePts['plant'][$num][] = [$tx, $ty];
                } elseif ($type === 200) {
                    $swNodePts['ore'][$num][] = [$tx, $ty];
                } elseif ($type === 201) {
                    $swNodePts['fish'][$num][] = [$tx, $ty];
                }
            }
            $pos += 4;
        }
    }

    // Tele layer scan (2 bytes/cell: [number, type]; >98% zero -> strspn!).
    $teleCounts = [];
    $telePairs = [];
    if ($teleTiles !== null && $parsed['tele'] !== null) {
        $tW = (int)$parsed['tele']['width'];
        $tH = (int)$parsed['tele']['height'];
        $tEnd = min($tW * $tH, intdiv(strlen($teleTiles), 2)) * 2;
        $pos = 0;
        while ($pos < $tEnd) {
            $z = strspn($teleTiles, "\x00", $pos, $tEnd - $pos);
            $pos += ($z & ~1);
            if ($pos >= $tEnd) {
                break;
            }
            $type = ord($teleTiles[$pos + 1]);
            if ($type !== 0) {
                $num = ord($teleTiles[$pos]);
                $tName = $teleCatalog[$type] ?? ('tele_' . $type);
                $teleCounts[$tName] = ($teleCounts[$tName] ?? 0) + 1;
                if (!isset($telePairs[$num])) {
                    $telePairs[$num] = ['number' => $num, 'from' => [], 'out' => []];
                }
                $i = $pos >> 1;
                $tx = $i % $tW;
                $ty = intdiv($i, $tW);
                if ($type === 27) {
                    if (count($telePairs[$num]['out']) < 8) {
                        $telePairs[$num]['out'][] = ['x' => $tx * 32 + 16, 'y' => $ty * 32 + 16, 'tile_x' => $tx, 'tile_y' => $ty];
                    }
                } elseif (count($telePairs[$num]['from']) < 8) {
                    $telePairs[$num]['from'][] = ['x' => $tx * 32 + 16, 'y' => $ty * 32 + 16, 'tile_x' => $tx, 'tile_y' => $ty, 'confirm' => $type === 10];
                }
            }
            $pos += 2;
        }
    }

    // Precompute deterministic spatial clusters & features (independent of DB world_objects).
    $baseClaimed = str_repeat("\x00", $n);
    $markBase = static function (int $tx0, int $ty0, int $tx1, int $ty1) use ($w, $h, &$baseClaimed): void {
        $tx0 = max(0, $tx0);
        $ty0 = max(0, $ty0);
        $tx1 = min($w - 1, $tx1);
        $ty1 = min($h - 1, $ty1);
        for ($ty = $ty0; $ty <= $ty1; $ty++) {
            $rowOff = $ty * $w;
            for ($tx = $tx0; $tx <= $tx1; $tx++) {
                $baseClaimed[$rowOff + $tx] = "\x01";
            }
        }
    };

    $houseClusters = [];
    ksort($swHousePts);
    foreach ($swHousePts as $num => $pts) {
        foreach (ai_map_cluster_points($pts, 2) as $ci => $cl) {
            if ($cl['count'] < 2) {
                continue;
            }
            [$tx0, $ty0, $tx1, $ty1] = ai_map_expand_to_shell($w, $h, $cl['tx0'], $cl['ty0'], $cl['tx1'], $cl['ty1'], $gameTiles, 2);
            $feat = ai_map_measure_bbox_features($w, $h, $tx0, $ty0, $tx1, $ty1, $gameTiles, $frontTiles, $visMask, $distRoof, $distFloor);
            $markBase($tx0, $ty0, $tx1, $ty1);
            $houseClusters[] = [
                'num' => $num,
                'ci' => $ci,
                'count' => $cl['count'],
                'tx0' => $tx0,
                'ty0' => $ty0,
                'tx1' => $tx1,
                'ty1' => $ty1,
                'feat' => $feat,
            ];
        }
    }

    $zoneClusters = [];
    ksort($swZonePts);
    foreach ($swZonePts as $num => $pts) {
        $meta = $settings['zones'][$num] ?? null;
        $zName = $meta !== null && $meta['name'] !== '' ? (string)$meta['name'] : ('Zone #' . $num);
        $pvp = $meta !== null ? (bool)$meta['pvp'] : false;
        foreach (ai_map_cluster_points($pts, 3) as $ci => $cl) {
            [$tx0, $ty0, $tx1, $ty1] = [$cl['tx0'], $cl['ty0'], $cl['tx1'], $cl['ty1']];
            $feat = ai_map_measure_bbox_features($w, $h, $tx0, $ty0, $tx1, $ty1, $gameTiles, $frontTiles, $visMask, $distRoof, $distFloor);
            $bw = $tx1 - $tx0 + 1;
            $bh = $ty1 - $ty0 + 1;
            $shellBbox = null;
            if (($feat['is_enclosed'] || ($feat['has_architecture'] && $bw <= 90 && $bh <= 50)) && $bw >= 4 && $bh >= 3 && $bw * $bh <= 12000) {
                $shellBbox = ai_map_expand_to_shell($w, $h, $tx0, $ty0, $tx1, $ty1, $gameTiles, 1);
                // Mark tentative base claim only if not already >70% claimed by houses.
                $claimed = 0;
                $sample = 0;
                for ($sy = $ty0; $sy <= $ty1; $sy += 2) {
                    $rowOff = $sy * $w;
                    for ($sx = $tx0; $sx <= $tx1; $sx += 2) {
                        $sample++;
                        if ($baseClaimed[$rowOff + $sx] !== "\x00") {
                            $claimed++;
                        }
                    }
                }
                if ($sample === 0 || ($claimed / $sample) < 0.70) {
                    $markBase($shellBbox[0], $shellBbox[1], $shellBbox[2], $shellBbox[3]);
                }
            }
            $zoneClusters[] = [
                'num' => $num,
                'ci' => $ci,
                'name' => $zName,
                'pvp' => $pvp,
                'count' => $cl['count'],
                'tx0' => $tx0,
                'ty0' => $ty0,
                'tx1' => $tx1,
                'ty1' => $ty1,
                'feat' => $feat,
                'shell_bbox' => $shellBbox,
            ];
        }
    }

    $actionZones = [];
    ksort($swActionPts);
    foreach ($swActionPts as $num => $pts) {
        $meta = $settings['action_zones'][$num] ?? null;
        $aName = $meta !== null && $meta['name'] !== '' ? (string)$meta['name'] : ('Action Zone #' . $num);
        foreach (ai_map_cluster_points($pts, 2) as $cl) {
            $cx = intdiv($cl['tx0'] + $cl['tx1'], 2);
            $cy = intdiv($cl['ty0'] + $cl['ty1'], 2);
            $actionZones[] = [
                'number' => $num,
                'name' => $aName,
                'tiles_count' => $cl['count'],
                'bbox_tiles' => ['tx0' => $cl['tx0'], 'ty0' => $cl['ty0'], 'tx1' => $cl['tx1'], 'ty1' => $cl['ty1']],
                'center' => ['x' => $cx * 32 + 16, 'y' => $cy * 32 + 16, 'tile_x' => $cx, 'tile_y' => $cy],
            ];
        }
    }

    $textSigns = [];
    ksort($swTextPts);
    foreach ($swTextPts as $num => $pts) {
        $meta = $settings['texts'][$num] ?? null;
        $txt = $meta !== null ? (string)$meta['text'] : ('Text #' . $num);
        foreach (ai_map_cluster_points($pts, 2) as $cl) {
            $cx = intdiv($cl['tx0'] + $cl['tx1'], 2);
            $cy = intdiv($cl['ty0'] + $cl['ty1'], 2);
            $textSigns[] = [
                'number' => $num,
                'text' => $txt,
                'center' => ['x' => $cx * 32 + 16, 'y' => $cy * 32 + 16, 'tile_x' => $cx, 'tile_y' => $cy],
            ];
        }
    }

    $functionalSpecials = [
        'shop_zone' => 'Shop Building',
        'craft_zone' => 'Crafting Station',
        'bank_manager' => 'Bank',
        'auction' => 'Auction Hall',
        'jail_zone' => 'Jail',
        'quest_board' => 'Quest Board Area',
        'aether_teleport' => 'Aether Shrine',
    ];
    $specialClusters = [];
    foreach ($functionalSpecials as $specKey => $defaultTitle) {
        if (empty($specialPoints[$specKey])) {
            continue;
        }
        foreach (ai_map_cluster_points($specialPoints[$specKey], 3) as $ci => $cl) {
            $alreadyClaimed = false;
            foreach ($cl['cells'] as [$ptx, $pty]) {
                if ($baseClaimed[$pty * $w + $ptx] !== "\x00") {
                    $alreadyClaimed = true;
                    break;
                }
            }
            if ($alreadyClaimed) {
                continue;
            }
            [$tx0, $ty0, $tx1, $ty1] = ai_map_expand_to_shell($w, $h, $cl['tx0'], $cl['ty0'], $cl['tx1'], $cl['ty1'], $gameTiles, 2);
            $feat = ai_map_measure_bbox_features($w, $h, $tx0, $ty0, $tx1, $ty1, $gameTiles, $frontTiles, $visMask, $distRoof, $distFloor);
            $markBase($tx0, $ty0, $tx1, $ty1);
            $specialClusters[] = [
                'spec_key' => $specKey,
                'default_title' => $defaultTitle,
                'ci' => $ci,
                'tx0' => $tx0,
                'ty0' => $ty0,
                'tx1' => $tx1,
                'ty1' => $ty1,
                'feat' => $feat,
                'sample_cell' => $cl['cells'][0],
            ];
        }
    }

    // 5e. Unclaimed geometric/architectural enclosed buildings & caves (works with ZERO zones & ZERO DB!).
    // Fast BFS with explicit X/Y bounds (no horizontal wrap-around) and zero per-cell array allocations.
    $visitedGeo = str_repeat("\x00", $n);
    $geoCandidates = [];
    $archIntMask = AI_VIS_ARCHITECTURE | AI_VIS_INTERIOR;
    $archIntBgMask = AI_VIS_ARCHITECTURE | AI_VIS_INTERIOR | AI_VIS_BG_VISUAL;
    $geoAnyVisMask = AI_VIS_ARCHITECTURE | AI_VIS_INTERIOR | AI_VIS_BG_VISUAL | AI_VIS_TERRAIN;
    $maxGeoBw = min(140, max(48, intdiv($w * 45, 100)));

    for ($ty = 1; $ty < $h - 1; $ty++) {
        $rowOff = $ty * $w;
        for ($tx = 1; $tx < $w - 1; $tx++) {
            $cell = $rowOff + $tx;
            if ($visitedGeo[$cell] !== "\x00" || $baseClaimed[$cell] !== "\x00") {
                continue;
            }
            $gb = $gameTiles[$cell];
            if ($gb === "\x01" || $gb === "\x03" || $gb === "\x02") {
                continue;
            }
            if ($hasFront) {
                $fb = $frontTiles[$cell];
                if ($fb === "\x01" || $fb === "\x03") {
                    continue;
                }
            }
            $drb = $distRoof[$cell];
            if ($drb === "\xff") {
                continue;
            }
            $dr = ord($drb);
            if ($dr >= 30) {
                continue;
            }
            $dfb = $distFloor[$cell];
            if ($dfb === "\xff") {
                continue;
            }
            $df = ord($dfb);
            if ($df >= 30) {
                continue;
            }
            $vmb = $visMask[$cell];
            if ($vmb === "\x00") {
                continue;
            }
            $vm = ord($vmb);
            if (($vm & $archIntBgMask) === 0 && !(($vm & AI_VIS_TERRAIN) !== 0 && $dr <= 18 && $df <= 18)) {
                continue;
            }

            $queue = [$cell];
            $qLen = 1;
            $visitedGeo[$cell] = "\x01";
            $minX = $tx;
            $maxX = $tx;
            $minY = $ty;
            $maxY = $ty;
            $archHits = 0;

            for ($qi = 0; $qi < $qLen; $qi++) {
                $cur = $queue[$qi];
                $cx = $cur % $w;
                $cy = intdiv($cur, $w);
                if ($cx < $minX) {
                    $minX = $cx;
                }
                if ($cx > $maxX) {
                    $maxX = $cx;
                }
                if ($cy < $minY) {
                    $minY = $cy;
                }
                if ($cy > $maxY) {
                    $maxY = $cy;
                }
                if ((ord($visMask[$cur]) & $archIntMask) !== 0) {
                    $archHits++;
                }

                // 4-neighbors with strict X/Y bounds so left/right map edges never wrap across rows.
                for ($dir = 0; $dir < 4; $dir++) {
                    if ($dir === 0) {
                        if ($cx === 0) {
                            continue;
                        }
                        $nb = $cur - 1;
                    } elseif ($dir === 1) {
                        if ($cx + 1 >= $w) {
                            continue;
                        }
                        $nb = $cur + 1;
                    } elseif ($dir === 2) {
                        if ($cy === 0) {
                            continue;
                        }
                        $nb = $cur - $w;
                    } else {
                        if ($cy + 1 >= $h) {
                            continue;
                        }
                        $nb = $cur + $w;
                    }
                    if ($visitedGeo[$nb] !== "\x00" || $baseClaimed[$nb] !== "\x00") {
                        continue;
                    }
                    $ngb = $gameTiles[$nb];
                    if ($ngb === "\x01" || $ngb === "\x03" || $ngb === "\x02") {
                        continue;
                    }
                    if ($hasFront) {
                        $nfb = $frontTiles[$nb];
                        if ($nfb === "\x01" || $nfb === "\x03") {
                            continue;
                        }
                    }
                    $ndrb = $distRoof[$nb];
                    if ($ndrb === "\xff" || ord($ndrb) >= 30) {
                        continue;
                    }
                    $ndfb = $distFloor[$nb];
                    if ($ndfb === "\xff" || ord($ndfb) >= 30) {
                        continue;
                    }
                    $nvmb = $visMask[$nb];
                    if ($nvmb === "\x00" || (ord($nvmb) & $geoAnyVisMask) === 0) {
                        continue;
                    }
                    $visitedGeo[$nb] = "\x01";
                    $queue[$qLen++] = $nb;
                }
            }

            $bw = $maxX - $minX + 1;
            $bh = $maxY - $minY + 1;
            if ($qLen >= 18 && $bw >= 4 && $bh >= 3 && $bw <= $maxGeoBw) {
                $geoCandidates[] = [
                    'tx0' => $minX,
                    'ty0' => $minY,
                    'tx1' => $maxX,
                    'ty1' => $maxY,
                    'count' => $qLen,
                    'arch_hits' => $archHits,
                ];
            }
        }
    }

    usort($geoCandidates, static fn(array $a, array $b): int => $b['count'] <=> $a['count']);
    $titleMap = [
        'castle_or_guild_hall' => 'Castle / Large Hall',
        'house' => 'Building / House',
        'cave_or_underground' => 'Cave / Underground',
        'dungeon_or_ruins' => 'Ruins / Dungeon',
        'shop_or_service' => 'Service Building',
        'building' => 'Building',
    ];
    $geoPrecomputed = [];
    foreach (array_slice($geoCandidates, 0, 40) as $gc) {
        [$tx0, $ty0, $tx1, $ty1] = ai_map_expand_to_shell($w, $h, $gc['tx0'], $gc['ty0'], $gc['tx1'], $gc['ty1'], $gameTiles, 1);
        $feat = ai_map_measure_bbox_features($w, $h, $tx0, $ty0, $tx1, $ty1, $gameTiles, $frontTiles, $visMask, $distRoof, $distFloor);
        $archDensity = $gc['arch_hits'] / max(1, $gc['count']);
        if ($archDensity < 0.35 && empty($feat['special_tiles'])) {
            $kind = 'cave_or_underground';
        } else {
            $kind = ai_map_classify_structure_kind('', $feat, $tx1 - $tx0 + 1, $ty1 - $ty0 + 1);
        }
        $geoPrecomputed[] = [
            'tx0' => $tx0,
            'ty0' => $ty0,
            'tx1' => $tx1,
            'ty1' => $ty1,
            'kind' => $kind,
            'title_prefix' => $titleMap[$kind] ?? 'Structure',
            'feat' => $feat,
            'interior_tiles' => $gc['count'],
        ];
    }

    $fullBboxFeatures = ai_map_measure_bbox_features($w, $h, 0, 0, $w - 1, $h - 1, $gameTiles, $frontTiles, $visMask, $distRoof, $distFloor);

    $bundle = [
        '_cache_ver' => 5,
        'parsed' => $parsed,
        'vis' => $vis,
        'decor' => $decor,
        'geom' => $geom,
        'stats' => [
            'non_empty_game' => $nonEmptyGame,
            'solid_count' => $solidCount,
            'death_count' => $deathCount,
            'nohook_count' => $nohookCount,
            'entity_counts' => $entityCounts,
            'entities_list' => $entitiesList,
            'spawn_points' => $spawnPoints,
            'special_counts' => $specialCounts,
            'switch_counts' => $switchCounts,
            'switch_non_empty' => $switchNonEmpty,
            'tele_counts' => $teleCounts,
            'tele_pairs' => $telePairs,
        ],
        'house_clusters' => $houseClusters,
        'zone_clusters' => $zoneClusters,
        'action_zones' => $actionZones,
        'text_signs' => $textSigns,
        'special_clusters' => $specialClusters,
        'geo_precomputed' => $geoPrecomputed,
        'full_bbox_features' => $fullBboxFeatures,
    ];

    if ($useCache) {
        $memCache[$cacheKey] = $bundle;
        $memOrder[] = $cacheKey;
        if (count($memOrder) > 4) {
            $evict = array_shift($memOrder);
            if ($evict !== null && $evict !== $cacheKey) {
                unset($memCache[$evict]);
            }
        }
        if ($diskFile !== null && $diskDir !== null) {
            if (!@is_dir($diskDir)) {
                @mkdir($diskDir, 0700, true);
            }
            if (@is_dir($diskDir) && @is_writable($diskDir)) {
                $payload = @gzcompress(serialize($bundle), 1);
                if (is_string($payload) && strlen($payload) <= 8 * 1024 * 1024) {
                    $tmpPath = $diskFile . '.tmp.' . bin2hex(random_bytes(4));
                    if (@file_put_contents($tmpPath, $payload) !== strlen($payload) || !@rename($tmpPath, $diskFile)) {
                        @unlink($tmpPath);
                    }
                    // Keep cache directory strictly bounded (max 12 files).
                    $files = @glob($diskDir . DIRECTORY_SEPARATOR . 'static_v5_*.z');
                    if (is_array($files) && count($files) > 12) {
                        usort($files, static fn(string $a, string $b): int => (@filemtime($a) ?: 0) <=> (@filemtime($b) ?: 0));
                        foreach (array_slice($files, 0, count($files) - 12) as $oldFile) {
                            @unlink($oldFile);
                        }
                    }
                }
            }
        }
    }

    return $bundle;
}

/**
 * Full semantic map analysis: combines gameplay layers, visual layers, INFO settings,
 * vertical geometry, connected-component spatial clustering, and correlated DB objects
 * to identify buildings/structures (castles, houses, shops, dungeons, caves), zones,
 * terrain profile, entities, and optional rich point context.
 *
 * @param array<string, mixed> $options
 * @return array<string, mixed>
 */
function ai_map_analyze_full(
    string $bytes,
    ?mysqli $db = null,
    ?int $worldId = null,
    string $role = EDITOR_ROLE_ADMIN,
    ?array $guestPages = null,
    array $options = []
): array {
    $maxBytes = defined('AI_MAP_MAX_BYTES') ? AI_MAP_MAX_BYTES : (16 * 1024 * 1024);
    $maxUncompressed = defined('AI_MAP_MAX_UNCOMPRESSED') ? AI_MAP_MAX_UNCOMPRESSED : (64 * 1024 * 1024);
    $useCache = empty($options['no_cache']);

    $static = ai_map_static_analysis_get($bytes, $maxBytes, $maxUncompressed, $useCache);
    $parsed = $static['parsed'];
    $vis = $static['vis'];
    $geom = $static['geom'];
    $stats = $static['stats'];

    $w = (int)$parsed['game']['width'];
    $h = (int)$parsed['game']['height'];
    $n = $w * $h;
    $gameTiles = $parsed['game_tiles'];
    $frontTiles = $parsed['front_tiles'];
    $visMask = $vis['vis_mask'];
    $distRoof = $geom['dist_roof'];
    $distFloor = $geom['dist_floor'];

    $nonEmptyGame = $stats['non_empty_game'];
    $solidCount = $stats['solid_count'];
    $deathCount = $stats['death_count'];
    $nohookCount = $stats['nohook_count'];
    $entityCounts = $stats['entity_counts'];
    $entitiesList = $stats['entities_list'];
    $spawnPoints = $stats['spawn_points'];
    $specialCounts = $stats['special_counts'];
    $switchCounts = $stats['switch_counts'];
    $switchNonEmpty = $stats['switch_non_empty'];
    $teleCounts = $stats['tele_counts'];
    $telePairs = $stats['tele_pairs'];

    // 4. Load correlated DB world objects (always fresh & ACL-checked for the current actor).
    $worldObjects = ai_map_load_world_objects($db, $worldId, $role, $guestPages);

    // 5. Build spatial zones & merge semantic structures with live DB records.
    $zones = [];
    $actionZones = $static['action_zones'];
    $textSigns = $static['text_signs'];
    $structures = [];
    $claimedMask = str_repeat("\x00", $n);

    $markClaimed = static function (int $tx0, int $ty0, int $tx1, int $ty1) use ($w, $h, &$claimedMask): void {
        $tx0 = max(0, $tx0);
        $ty0 = max(0, $ty0);
        $tx1 = min($w - 1, $tx1);
        $ty1 = min($h - 1, $ty1);
        for ($ty = $ty0; $ty <= $ty1; $ty++) {
            $rowOff = $ty * $w;
            for ($tx = $tx0; $tx <= $tx1; $tx++) {
                $claimedMask[$rowOff + $tx] = "\x01";
            }
        }
    };

    $addStructure = static function (
        string $id,
        string $kind,
        string $name,
        string $source,
        int $tx0,
        int $ty0,
        int $tx1,
        int $ty1,
        array $features,
        array $extra = []
    ) use (&$structures, $markClaimed): void {
        $markClaimed($tx0, $ty0, $tx1, $ty1);
        $cxTile = intdiv($tx0 + $tx1, 2);
        $cyTile = intdiv($ty0 + $ty1, 2);
        $structures[] = array_merge([
            'id' => $id,
            'kind' => $kind,
            'name' => $name,
            'source' => $source,
            'bbox_tiles' => ['tx0' => $tx0, 'ty0' => $ty0, 'tx1' => $tx1, 'ty1' => $ty1],
            'bbox_px' => ['x0' => $tx0 * 32, 'y0' => $ty0 * 32, 'x1' => ($tx1 + 1) * 32, 'y1' => ($ty1 + 1) * 32],
            'width_tiles' => $tx1 - $tx0 + 1,
            'height_tiles' => $ty1 - $ty0 + 1,
            'center' => [
                'x' => $cxTile * 32 + 16,
                'y' => $cyTile * 32 + 16,
                'tile_x' => $cxTile,
                'tile_y' => $cyTile,
            ],
            'enclosed' => (bool)$features['is_enclosed'],
            'enclosed_ratio' => $features['enclosed_ratio'],
            'estimated_floors' => (int)$features['estimated_floors'],
            'special_tiles' => $features['special_tiles'],
        ], $extra);
    };

    // Index DB houses & guild houses by ID for matching against precomputed SW_HOUSE_ZONE components.
    $dbHousesById = [];
    foreach ($worldObjects['houses'] as $dh) {
        $dbHousesById[$dh['id']] = $dh;
    }
    $dbGuildById = [];
    foreach ($worldObjects['guild_houses'] as $dg) {
        $dbGuildById[$dg['id']] = $dg;
    }
    $matchedDbHouses = [];
    $matchedDbGuilds = [];

    // 5a. House & Guild Hall components from precomputed SW_HOUSE_ZONE (24) clusters.
    foreach ($static['house_clusters'] as $hc) {
        $num = $hc['num'];
        $ci = $hc['ci'];
        $tx0 = $hc['tx0'];
        $ty0 = $hc['ty0'];
        $tx1 = $hc['tx1'];
        $ty1 = $hc['ty1'];
        $feat = $hc['feat'];
        $cx = ($tx0 + $tx1) / 2.0;
        $cy = ($ty0 + $ty1) / 2.0;

        $hint = null;
        $dbRef = null;
        $label = 'House Zone #' . $num;
        $gObj = $dbGuildById[$num] ?? null;
        $hObj = $dbHousesById[$num] ?? null;
        $gDist = ($gObj !== null && $gObj['tile_x'] !== null) ? hypot($cx - $gObj['tile_x'], $cy - $gObj['tile_y']) : 1e9;
        $hDist = ($hObj !== null && $hObj['tile_x'] !== null) ? hypot($cx - $hObj['tile_x'], $cy - $hObj['tile_y']) : 1e9;

        if (isset($feat['special_tiles']['guild_house']) || isset($feat['special_tiles']['guild_chair']) || ($gDist < 45 && $gDist <= $hDist)) {
            $hint = 'guild_house';
            $label = 'Guild Hall #' . $num;
            if ($gObj !== null && $gDist < 60) {
                $matchedDbGuilds[$num] = true;
                $dbRef = ['table' => 'tw_guilds_houses', 'id' => $num, 'doors' => $gObj['doors'], 'farmzones' => $gObj['farmzones']];
            }
        } elseif ($hObj !== null && $hDist < 45) {
            $hint = 'house';
            $label = $hObj['class'] !== '' ? ($hObj['class'] . ' (House #' . $num . ')') : ('House #' . $num);
            $matchedDbHouses[$num] = true;
            $dbRef = ['table' => 'tw_houses', 'id' => $num, 'class' => $hObj['class'], 'doors' => $hObj['doors']];
        } else {
            $bw = $tx1 - $tx0 + 1;
            $bh = $ty1 - $ty0 + 1;
            if (($bw >= 26 && $bh >= 16) || ($bw * $bh >= 480) || ($bh >= 18 && $feat['estimated_floors'] >= 3)) {
                $hint = 'guild_house';
                $label = 'Guild Hall #' . $num;
            } else {
                $hint = 'house';
                $label = 'Player House #' . $num;
            }
        }

        $kind = ai_map_classify_structure_kind($label, $feat, $tx1 - $tx0 + 1, $ty1 - $ty0 + 1, $hint);
        $id = ($kind === 'castle_or_guild_hall' ? 'guild_house:' : 'house:') . $num . ($ci > 0 ? '_' . ($ci + 1) : '');
        $extra = ['house_zone_number' => $num, 'zone_tiles' => $hc['count']];
        if ($dbRef !== null) {
            $extra['db_record'] = $dbRef;
        }
        $addStructure($id, $kind, $label, 'switch_house_zone', $tx0, $ty0, $tx1, $ty1, $feat, $extra);
    }

    // Add any DB guild halls / houses not matched by SW_HOUSE_ZONE (e.g. radius-defined in DB).
    $hasUnmatchedDbHouse = false;
    foreach ($worldObjects['guild_houses'] as $dg) {
        if (isset($matchedDbGuilds[$dg['id']]) || $dg['tile_x'] === null || $dg['tile_y'] === null) {
            continue;
        }
        $hasUnmatchedDbHouse = true;
        $radTiles = max(8, min(40, $dg['radius_px'] ? intdiv((int)$dg['radius_px'], 32) : 14));
        $tx0 = max(0, $dg['tile_x'] - $radTiles);
        $ty0 = max(0, $dg['tile_y'] - intdiv($radTiles, 2));
        $tx1 = min($w - 1, $dg['tile_x'] + $radTiles);
        $ty1 = min($h - 1, $dg['tile_y'] + intdiv($radTiles, 2));
        $feat = ai_map_measure_bbox_features($w, $h, $tx0, $ty0, $tx1, $ty1, $gameTiles, $frontTiles, $visMask, $distRoof, $distFloor);
        $addStructure('guild_house:' . $dg['id'], 'castle_or_guild_hall', 'Guild Hall #' . $dg['id'], 'db_guilds_houses', $tx0, $ty0, $tx1, $ty1, $feat, [
            'db_record' => ['table' => 'tw_guilds_houses', 'id' => $dg['id'], 'doors' => $dg['doors'], 'farmzones' => $dg['farmzones']],
        ]);
    }
    foreach ($worldObjects['houses'] as $dh) {
        if (isset($matchedDbHouses[$dh['id']]) || $dh['tile_x'] === null || $dh['tile_y'] === null) {
            continue;
        }
        $hasUnmatchedDbHouse = true;
        $tx0 = max(0, $dh['tile_x'] - 8);
        $ty0 = max(0, $dh['tile_y'] - 6);
        $tx1 = min($w - 1, $dh['tile_x'] + 8);
        $ty1 = min($h - 1, $dh['tile_y'] + 6);
        $feat = ai_map_measure_bbox_features($w, $h, $tx0, $ty0, $tx1, $ty1, $gameTiles, $frontTiles, $visMask, $distRoof, $distFloor);
        $label = $dh['class'] !== '' ? ($dh['class'] . ' (House #' . $dh['id'] . ')') : ('House #' . $dh['id']);
        $addStructure('house:' . $dh['id'], 'house', $label, 'db_houses', $tx0, $ty0, $tx1, $ty1, $feat, [
            'db_record' => ['table' => 'tw_houses', 'id' => $dh['id'], 'class' => $dh['class'], 'doors' => $dh['doors']],
        ]);
    }

    // 5b. Named #zone components (SW_ZONE = 22).
    foreach ($static['zone_clusters'] as $zc) {
        $num = $zc['num'];
        $ci = $zc['ci'];
        $zName = $zc['name'];
        $pvp = $zc['pvp'];
        $tx0 = $zc['tx0'];
        $ty0 = $zc['ty0'];
        $tx1 = $zc['tx1'];
        $ty1 = $zc['ty1'];
        $feat = $zc['feat'];
        $cx = intdiv($tx0 + $tx1, 2);
        $cy = intdiv($ty0 + $ty1, 2);
        $zones[] = [
            'number' => $num,
            'component' => $ci + 1,
            'name' => $zName,
            'pvp' => $pvp,
            'tiles_count' => $zc['count'],
            'bbox_tiles' => ['tx0' => $tx0, 'ty0' => $ty0, 'tx1' => $tx1, 'ty1' => $ty1],
            'bbox_px' => ['x0' => $tx0 * 32, 'y0' => $ty0 * 32, 'x1' => ($tx1 + 1) * 32, 'y1' => ($ty1 + 1) * 32],
            'center' => ['x' => $cx * 32 + 16, 'y' => $cy * 32 + 16, 'tile_x' => $cx, 'tile_y' => $cy],
            'enclosed' => $feat['is_enclosed'],
            'has_architecture' => $feat['has_architecture'],
            'environment' => $feat['is_enclosed'] ? ($feat['has_architecture'] ? 'interior_building' : 'cave_or_sheltered') : 'outdoor_area',
        ];

        if ($zc['shell_bbox'] !== null) {
            $claimed = 0;
            $sample = 0;
            for ($sy = $ty0; $sy <= $ty1; $sy += 2) {
                $rowOff = $sy * $w;
                for ($sx = $tx0; $sx <= $tx1; $sx += 2) {
                    $sample++;
                    if ($claimedMask[$rowOff + $sx] !== "\x00") {
                        $claimed++;
                    }
                }
            }
            if ($sample === 0 || ($claimed / $sample) < 0.70) {
                [$etx0, $ety0, $etx1, $ety1] = $zc['shell_bbox'];
                $kind = ai_map_classify_structure_kind($zName, $feat, $etx1 - $etx0 + 1, $ety1 - $ety0 + 1);
                $sid = 'zone:' . $num . ($ci > 0 ? '_' . ($ci + 1) : '');
                $addStructure($sid, $kind, $zName, 'switch_zone', $etx0, $ety0, $etx1, $ety1, $feat, [
                    'zone_number' => $num,
                    'pvp' => $pvp,
                ]);
            }
        }
    }

    // 5d. Functional special-tile buildings not yet claimed.
    foreach ($static['special_clusters'] as $sc) {
        if ($hasUnmatchedDbHouse) {
            [$stx, $sty] = $sc['sample_cell'];
            if ($claimedMask[$sty * $w + $stx] !== "\x00") {
                continue;
            }
        }
        $addStructure(
            'special:' . $sc['spec_key'] . '_' . ($sc['ci'] + 1),
            'shop_or_service',
            $sc['default_title'] . ($sc['ci'] > 0 ? ' #' . ($sc['ci'] + 1) : ''),
            'special_tile_' . $sc['spec_key'],
            $sc['tx0'],
            $sc['ty0'],
            $sc['tx1'],
            $sc['ty1'],
            $sc['feat']
        );
    }

    // 5e. Unclaimed geometric/architectural buildings & caves from precomputed BFS.
    $geoIdx = 0;
    foreach ($static['geo_precomputed'] as $gc) {
        if ($hasUnmatchedDbHouse) {
            $cx = intdiv($gc['tx0'] + $gc['tx1'], 2);
            $cy = intdiv($gc['ty0'] + $gc['ty1'], 2);
            if ($claimedMask[$cy * $w + $cx] !== "\x00") {
                continue;
            }
        }
        $geoIdx++;
        $addStructure('struct:' . $geoIdx, $gc['kind'], $gc['title_prefix'] . ' #' . $geoIdx, 'geometry_and_visuals', $gc['tx0'], $gc['ty0'], $gc['tx1'], $gc['ty1'], $gc['feat'], [
            'interior_tiles' => $gc['interior_tiles'],
        ]);
    }

    // 5f. Attach nearby DB objects (warehouses, NPCs, aethers, quest boards, dungeons, world swaps) to structures.
    $allPointObjects = [];
    foreach ($worldObjects['warehouses'] as $o) {
        $allPointObjects[] = ['type' => 'warehouse', 'id' => $o['id'], 'name' => $o['name'], 'x' => $o['x'], 'y' => $o['y'], 'tile_x' => $o['tile_x'], 'tile_y' => $o['tile_y']];
    }
    foreach ($worldObjects['aethers'] as $o) {
        $allPointObjects[] = ['type' => 'aether', 'id' => $o['id'], 'name' => $o['name'], 'x' => $o['x'], 'y' => $o['y'], 'tile_x' => $o['tile_x'], 'tile_y' => $o['tile_y']];
    }
    foreach ($worldObjects['quest_boards'] as $o) {
        $allPointObjects[] = ['type' => 'quest_board', 'id' => $o['id'], 'name' => $o['name'], 'x' => $o['x'], 'y' => $o['y'], 'tile_x' => $o['tile_x'], 'tile_y' => $o['tile_y']];
    }
    foreach ($worldObjects['dungeons'] as $o) {
        $allPointObjects[] = ['type' => 'dungeon_door', 'id' => $o['id'], 'name' => 'Dungeon #' . $o['id'] . ' (Lv.' . $o['level'] . ')', 'x' => $o['x'], 'y' => $o['y'], 'tile_x' => $o['tile_x'], 'tile_y' => $o['tile_y']];
    }
    foreach ($worldObjects['world_swaps'] as $o) {
        $allPointObjects[] = ['type' => 'world_swap', 'id' => $o['id'], 'name' => 'Portal -> World #' . ($o['target_world_id'] ?? '?'), 'x' => $o['x'], 'y' => $o['y'], 'tile_x' => $o['tile_x'], 'tile_y' => $o['tile_y']];
    }
    foreach ($worldObjects['npcs'] as $o) {
        $allPointObjects[] = ['type' => 'npc', 'id' => $o['id'], 'name' => $o['name'], 'x' => $o['x'], 'y' => $o['y'], 'tile_x' => $o['tile_x'], 'tile_y' => $o['tile_y']];
    }

    foreach ($structures as &$st) {
        $b = $st['bbox_tiles'];
        $linked = [];
        foreach ($allPointObjects as $obj) {
            if ($obj['tile_x'] >= $b['tx0'] - 3 && $obj['tile_x'] <= $b['tx1'] + 3 && $obj['tile_y'] >= $b['ty0'] - 3 && $obj['tile_y'] <= $b['ty1'] + 3) {
                $linked[] = ['type' => $obj['type'], 'id' => $obj['id'], 'name' => $obj['name'], 'x' => $obj['x'], 'y' => $obj['y']];
                if (count($linked) >= 12) {
                    break;
                }
            }
        }
        if ($linked !== []) {
            $st['linked_objects'] = $linked;
        }
    }
    unset($st);

    // Count structures by kind.
    $structuresByKind = [];
    foreach ($structures as $st) {
        $k = $st['kind'];
        $structuresByKind[$k] = ($structuresByKind[$k] ?? 0) + 1;
    }

    // 6. Optional rich point check (pixel x,y or tile tx,ty).
    $probeX = isset($options['x']) && $options['x'] !== null ? (int)$options['x'] : null;
    $probeY = isset($options['y']) && $options['y'] !== null ? (int)$options['y'] : null;
    $pointCheck = null;
    if ($probeX !== null && $probeY !== null) {
        $pointCheck = ai_map_inspect_point(
            $bytes,
            $parsed,
            $static,
            $structures,
            $zones,
            $actionZones,
            $textSigns,
            $allPointObjects,
            $probeX,
            $probeY,
            $maxUncompressed,
            [
                'kind' => (string)($options['kind'] ?? 'npc'),
                'footprint' => is_array($options['footprint'] ?? null) ? $options['footprint'] : null,
                'candidate_radius' => isset($options['candidate_radius']) ? (int)$options['candidate_radius'] : 8,
                'candidate_limit' => isset($options['candidate_limit']) ? (int)$options['candidate_limit'] : 5,
                'object_distance' => isset($options['object_distance']) ? (int)$options['object_distance'] : 2,
                'self' => is_array($options['self'] ?? null) ? $options['self'] : null,
            ]
        );
    }

    // 7. Optional region analysis + semantic ASCII minimap.
    $fullBboxFeatures = $static['full_bbox_features'] ?? null;
    $regionResult = null;
    if (!empty($options['region']) && is_array($options['region'])) {
        $regionResult = ai_map_analyze_region_box(
            $parsed,
            $visMask,
            $distRoof,
            $distFloor,
            $structures,
            $zones,
            $entitiesList,
            $allPointObjects,
            $options['region'],
            $fullBboxFeatures
        );
    } elseif (!empty($options['viewport_params']) && is_array($options['viewport_params'])) {
        $stubForResolve = [
            'width_tiles' => $w,
            'height_tiles' => $h,
            'game_layer' => ['spawn_points' => $spawnPoints],
            'structures' => ['items' => $structures],
            'zones' => ['named_zones' => $zones],
            'world_objects' => $worldObjects,
        ];
        $pad = isset($options['pad_tiles']) ? max(0, min(40, (int)$options['pad_tiles'])) : 4;
        $vp = ai_map_resolve_viewport($stubForResolve, $options['viewport_params'], $pad);
        $regionResult = ai_map_analyze_region_box(
            $parsed,
            $visMask,
            $distRoof,
            $distFloor,
            $structures,
            $zones,
            $entitiesList,
            $allPointObjects,
            $vp,
            $fullBboxFeatures
        );
        $regionResult['label'] = $vp['label'];
        $regionResult['target_resolved'] = $vp['target_resolved'];
    } elseif (!empty($options['include_minimap'])) {
        $regionResult = ai_map_analyze_region_box(
            $parsed,
            $visMask,
            $distRoof,
            $distFloor,
            $structures,
            $zones,
            $entitiesList,
            $allPointObjects,
            ['tx0' => 0, 'ty0' => 0, 'tx1' => $w - 1, 'ty1' => $h - 1],
            $fullBboxFeatures
        );
    }

    // Clean summary of images & groups without internal file paths.
    $imagesSummary = array_map(static fn(array $img): array => [
        'index' => $img['index'],
        'name' => $img['name'],
        'width' => $img['width'],
        'height' => $img['height'],
        'external' => $img['external'],
    ], $parsed['images']);

    $groupsSummary = array_map(static fn(array $g): array => [
        'index' => $g['index'],
        'name' => $g['name'],
        'parallax' => [$g['parallax_x'], $g['parallax_y']],
        'offset' => [$g['offset_x'], $g['offset_y']],
        'num_layers' => $g['num_layers'],
    ], $parsed['groups']);

    // Build concise human-readable narrative overview for AI.
    $overviewParts = [
        sprintf('Карта %dx%d тайлов (%dx%d px)', $w, $h, $w * 32, $h * 32),
        sprintf('слоёв: %d (визуальных тайловых: %d, quad: %d)', $parsed['layers_count'], count($vis['visual_layers']), count($vis['quad_layers'])),
    ];
    if ($structures !== []) {
        $kindLabels = [];
        foreach ($structuresByKind as $k => $cnt) {
            $kindLabels[] = "{$k}: {$cnt}";
        }
        $overviewParts[] = 'распознано построек/структур: ' . count($structures) . ' (' . implode(', ', $kindLabels) . ')';
    } else {
        $overviewParts[] = 'крытых построек не обнаружено (преимущественно открытый ландшафт)';
    }
    if ($zones !== []) {
        $zUnique = array_values(array_unique(array_map(static fn(array $z): string => $z['name'], $zones)));
        $overviewParts[] = 'именованные зоны: ' . implode(', ', array_slice($zUnique, 0, 12));
    }

    $includeEntities = !empty($options['include_entities']);
    $maxEntities = max(1, min(2000, (int)($options['max_entities'] ?? 500)));

    $summary = [
        // Backwards-compatible fields matching ai_map_parse_datafile()
        'format' => 'DDNet v4',
        'bytes' => $parsed['bytes'],
        'sha256' => $parsed['sha256'],
        'width_tiles' => $w,
        'height_tiles' => $h,
        'width_px' => $w * 32,
        'height_px' => $h * 32,
        'tile_size_px' => 32,
        'layers_count' => $parsed['layers_count'],
        'game_layer' => [
            'non_empty_tiles' => $nonEmptyGame,
            'solid_tiles' => $solidCount,
            'death_tiles' => $deathCount,
            'nohook_tiles' => $nohookCount,
            'special_tile_counts' => $specialCounts,
            'entity_counts' => $entityCounts,
            'entities_total' => array_sum($entityCounts),
            'spawn_points' => array_slice($spawnPoints, 0, 20),
        ],
        'front_layer' => [
            'present' => $parsed['front'] !== null,
        ],
        'switch_layer' => [
            'present' => $parsed['switch'] !== null,
            'non_empty_tiles' => $switchNonEmpty,
            'type_counts' => $switchCounts,
        ],
        'tele_layer' => [
            'present' => $parsed['tele'] !== null,
            'type_counts' => $teleCounts,
            'teleporters' => array_values(array_slice($telePairs, 0, 60)),
        ],
        'speedup_layer' => [
            'present' => $parsed['speedup'] !== null,
        ],
        // Rich semantic & visual map data
        'overview_text' => implode('; ', $overviewParts) . '.',
        'map_info' => [
            'author' => $parsed['info']['author'],
            'map_version' => $parsed['info']['map_version'],
            'credits' => $parsed['info']['credits'],
            'license' => $parsed['info']['license'],
            'settings_count' => count($parsed['info']['settings_lines'] ?? []),
        ],
        'groups' => $groupsSummary,
        'images' => $imagesSummary,
        'visual_layers' => [
            'tile_layers_count' => count($vis['visual_layers']),
            'quad_layers_count' => count($vis['quad_layers']),
            'category_counts' => $vis['category_counts'],
            'tile_layers' => $vis['visual_layers'],
            'quad_layers' => $vis['quad_layers'],
        ],
        'terrain' => [
            'composition' => $geom['composition'],
            'elevation_profile' => $geom['terrain_profile'],
        ],
        // Which cells are visually covered by layers drawn over characters (placement model).
        'placement_layer' => [
            'front_layer_rendered' => ai_map_front_layer_rendered($static['parsed']),
            'front_tile_cells' => (int)($static['decor']['front_tile_cells'] ?? 0),
            'foreground_visual_cells' => (int)($static['decor']['foreground_tile_cells'] ?? 0),
            'background_visual_cells' => (int)($static['decor']['background_tile_cells'] ?? 0),
            'sparse_doodad_cells' => (int)($static['decor']['sparse_tile_cells'] ?? 0),
            'note' => 'FRONT-слой и foreground-визуальные слои рисуются поверх персонажей: такие клетки не подходят для NPC/квест-ботов/мобов, даже если коллизия свободна.',
        ],
        'structures' => [
            'total' => count($structures),
            'by_kind' => $structuresByKind,
            'items' => $structures,
        ],
        'zones' => [
            'named_zones' => $zones,
            'action_zones' => $actionZones,
            'text_signs' => array_slice($textSigns, 0, 60),
        ],
        'world_objects' => $worldObjects,
    ];

    if ($includeEntities) {
        $summary['game_layer']['entities'] = array_slice($entitiesList, 0, $maxEntities);
        $summary['game_layer']['entities_truncated'] = count($entitiesList) > $maxEntities;
    }
    if ($pointCheck !== null) {
        $summary['point_check'] = $pointCheck;
    }
    if ($regionResult !== null) {
        $summary['region_analysis'] = $regionResult;
    }

    return $summary;
}

/**
 * Inspect a single pixel coordinate (x, y) on the map and return full collision,
 * roof/floor enclosure, environment classification, overlapping visual layers,
 * active zones, enclosing structure, nearby structures/objects, the visual-aware
 * placement verdict (front layer / foreground decor coverage, crowding, clearance)
 * and ranked clean candidate spots.
 *
 * Options: `kind` (npc|quest_bot|mob|warehouse|quest_board|point, default npc),
 * `footprint` (['width'=>1,'height'=>2]), `candidate_radius` (tiles, default 8),
 * `object_distance` (tiles, default 2), `self` (['type','id'] of the record being
 * placed, ignored in crowding checks).
 *
 * @param array<string, mixed> $static Output of ai_map_static_analysis_get()
 * @param array<string, mixed> $options
 * @return array<string, mixed>
 */
function ai_map_inspect_point(
    string $bytes,
    array $parsed,
    array $static,
    array $structures,
    array $zones,
    array $actionZones,
    array $textSigns,
    array $allPointObjects,
    int $probeX,
    int $probeY,
    int $maxUncompressed,
    array $options = []
): array {
    $visMask = (string)($static['vis']['vis_mask'] ?? '');
    $distRoof = (string)($static['geom']['dist_roof'] ?? '');
    $distFloor = (string)($static['geom']['dist_floor'] ?? '');
    $world = ai_map_placement_world($parsed, $static);

    $w = (int)$parsed['game']['width'];
    $h = (int)$parsed['game']['height'];
    $tx = intdiv($probeX, 32);
    $ty = intdiv($probeY, 32);
    $inBounds = $tx >= 0 && $ty >= 0 && $tx < $w && $ty < $h;

    if (!$inBounds) {
        return [
            'x' => $probeX,
            'y' => $probeY,
            'tile_x' => $tx,
            'tile_y' => $ty,
            'in_bounds' => false,
            'safe_for_placement' => false,
            'terrain_context' => ['environment' => 'out_of_bounds', 'standable' => false],
        ];
    }

    $defs = ai_schema_map_definitions();
    $entityNames = $defs['game_entity_tiles'];
    $switchNames = $defs['switch_tiles'];
    $teleCatalog = ai_map_tele_tile_catalog();
    $settings = $parsed['info']['settings'] ?? ['zones' => [], 'texts' => [], 'action_zones' => []];

    $cell = $ty * $w + $tx;
    $g = ord($parsed['game_tiles'][$cell]);
    $hasFront = ($parsed['front_tiles'] !== null && strlen($parsed['front_tiles']) >= $w * $h);
    $f = $hasFront ? ord($parsed['front_tiles'][$cell]) : 0;
    $solid = ($g === 1 || $g === 3 || $f === 1 || $f === 3);
    $death = ($g === 2 || $f === 2);
    $nohook = ($g === 3 || $f === 3);

    $swInfo = null;
    if ($parsed['switch_tiles'] !== null && $parsed['switch'] !== null) {
        $swW = (int)$parsed['switch']['width'];
        $swH = (int)$parsed['switch']['height'];
        if ($tx < $swW && $ty < $swH) {
            $si = ($ty * $swW + $tx) * 4;
            $st = ord($parsed['switch_tiles'][$si + 1]);
            if ($st !== 0) {
                $sNum = ord($parsed['switch_tiles'][$si]);
                $swInfo = [
                    'type' => $st,
                    'name' => $switchNames[$st] ?? ('switch_' . $st),
                    'number' => $sNum,
                    'delay' => ord($parsed['switch_tiles'][$si + 3]),
                ];
                if ($st === 22 && isset($settings['zones'][$sNum])) {
                    $swInfo['zone_name'] = $settings['zones'][$sNum]['name'];
                    $swInfo['pvp'] = $settings['zones'][$sNum]['pvp'];
                } elseif ($st === 25 && isset($settings['action_zones'][$sNum])) {
                    $swInfo['action_zone_name'] = $settings['action_zones'][$sNum]['name'];
                } elseif ($st === 23 && isset($settings['texts'][$sNum])) {
                    $swInfo['text'] = $settings['texts'][$sNum]['text'];
                }
            }
        }
    }

    $teleInfo = null;
    if ($parsed['tele_tiles'] !== null && $parsed['tele'] !== null) {
        $tW = (int)$parsed['tele']['width'];
        $tH = (int)$parsed['tele']['height'];
        if ($tx < $tW && $ty < $tH) {
            $ti = ($ty * $tW + $tx) * 2;
            $tt = ord($parsed['tele_tiles'][$ti + 1]);
            if ($tt !== 0) {
                $teleInfo = [
                    'number' => ord($parsed['tele_tiles'][$ti]),
                    'type' => $tt,
                    'name' => $teleCatalog[$tt] ?? ('tele_' . $tt),
                ];
            }
        }
    }

    // Visual layers actually painted at (tx, ty).
    $visualAtPoint = [];
    $gameLayerIdx = (int)($parsed['game']['layer_index'] ?? 0);
    $tables = $parsed['tables'];
    foreach ($parsed['layers'] as $layer) {
        if (($layer['role'] ?? '') !== 'visual_tiles') {
            continue;
        }
        $cls = ai_map_classify_visual_layer($layer);
        if (!$cls['world_aligned']) {
            continue;
        }
        $lw = (int)$layer['width'];
        $lh = (int)$layer['height'];
        $ltx = $tx - (int)round(((int)$layer['offset_x']) / 32.0);
        $lty = $ty - (int)round(((int)$layer['offset_y']) / 32.0);
        if ($ltx < 0 || $lty < 0 || $ltx >= $lw || $lty >= $lh) {
            continue;
        }
        $plain = ddnet_read_data_block($bytes, $tables, (int)$layer['data_index'], $maxUncompressed);
        if (!is_string($plain) || $plain === '') {
            continue;
        }
        $hitTile = 0;
        ddnet_iter_tile_layer_nonzero($plain, $lw, $lh, (int)$layer['tile_version'], static function (int $x, int $y, int $idx) use (&$hitTile): void {
            $hitTile = $idx;
        }, $ltx, $lty, $ltx, $lty);
        if ($hitTile !== 0) {
            $visualAtPoint[] = [
                'layer' => (string)$layer['name'],
                'group' => (string)$layer['group_name'],
                'image' => $layer['image_name'],
                'category' => $cls['category'],
                'depth' => ((int)$layer['index'] < $gameLayerIdx) ? 'background' : 'foreground',
                'tile_id' => $hitTile,
            ];
            if (count($visualAtPoint) >= 16) {
                break;
            }
        }
    }

    // Enclosing & nearby structures.
    $insideStructure = null;
    $nearbyStructures = [];
    foreach ($structures as $st) {
        $b = $st['bbox_tiles'];
        $dx = max(0, $b['tx0'] - $tx, $tx - $b['tx1']);
        $dy = max(0, $b['ty0'] - $ty, $ty - $b['ty1']);
        $dist = round(hypot($dx, $dy), 1);
        if ($dx === 0 && $dy === 0 && $insideStructure === null) {
            $insideStructure = [
                'id' => $st['id'],
                'kind' => $st['kind'],
                'name' => $st['name'],
                'source' => $st['source'],
                'bbox_tiles' => $b,
                'estimated_floors' => $st['estimated_floors'],
            ];
        } else {
            $nearbyStructures[] = [
                'id' => $st['id'],
                'kind' => $st['kind'],
                'name' => $st['name'],
                'distance_tiles' => $dist,
                'direction' => ai_map_cardinal_direction($tx, $ty, $st['center']['tile_x'], $st['center']['tile_y']),
                'center' => $st['center'],
            ];
        }
    }
    usort($nearbyStructures, static fn(array $a, array $b): int => $a['distance_tiles'] <=> $b['distance_tiles']);
    $nearbyStructures = array_slice($nearbyStructures, 0, 5);

    // Nearby DB world objects.
    $nearbyObjects = [];
    foreach ($allPointObjects as $obj) {
        $d = round(hypot($obj['tile_x'] - $tx, $obj['tile_y'] - $ty), 1);
        if ($d <= 48.0) {
            $nearbyObjects[] = [
                'type' => $obj['type'],
                'id' => $obj['id'],
                'name' => $obj['name'],
                'x' => $obj['x'],
                'y' => $obj['y'],
                'distance_tiles' => $d,
                'direction' => ai_map_cardinal_direction($tx, $ty, $obj['tile_x'], $obj['tile_y']),
            ];
        }
    }
    usort($nearbyObjects, static fn(array $a, array $b): int => $a['distance_tiles'] <=> $b['distance_tiles']);
    $nearbyObjects = array_slice($nearbyObjects, 0, 8);

    // Environment classification.
    $vm = ord($visMask[$cell]);
    $dr = ord($distRoof[$cell]);
    $df = ord($distFloor[$cell]);
    $hasRoof = !$solid && $dr < 36;
    $hasFloor = !$solid && $df < 255;

    if ($death) {
        $env = 'hazard';
    } elseif ($solid) {
        $inBuiltStructure = $insideStructure !== null && ($insideStructure['kind'] ?? '') !== 'cave_or_underground';
        $env = ($inBuiltStructure || (($vm & (AI_VIS_ARCHITECTURE | AI_VIS_INTERIOR)) !== 0 && ($vm & AI_VIS_TERRAIN) === 0))
            ? 'solid_building_wall'
            : 'solid_terrain';
    } elseif ($g === 6 || $f === 6 || (($vm & AI_VIS_WATER) !== 0 && ($vm & (AI_VIS_ARCHITECTURE | AI_VIS_INTERIOR)) === 0)) {
        $env = 'water';
    } elseif ($hasRoof && $df < 36) {
        $isArch = $insideStructure !== null
            || ($vm & (AI_VIS_ARCHITECTURE | AI_VIS_INTERIOR | AI_VIS_BG_VISUAL)) !== 0;
        $onlyTerrain = ($vm & AI_VIS_TERRAIN) !== 0 && ($vm & (AI_VIS_ARCHITECTURE | AI_VIS_INTERIOR)) === 0 && $insideStructure === null;
        if ($onlyTerrain) {
            $env = 'underground_cave';
        } elseif ($isArch) {
            $env = 'interior_building';
        } else {
            $env = 'sheltered_overhang';
        }
    } elseif (!$hasFloor) {
        $env = 'void';
    } elseif ($df <= 2) {
        $env = 'outdoor_ground_surface';
    } else {
        $env = 'outdoor_air';
    }

    $standable = !$solid && !$death && $g !== 6 && $df >= 1 && $df <= 2;

    // Visual-aware placement model: collision flags + front layer / foreground decor,
    // lateral clearance, crowding and the requested structure box.
    $kind = (string)($options['kind'] ?? 'npc');
    $footprint = is_array($options['footprint'] ?? null) ? $options['footprint'] : ai_map_placement_footprint_for_kind($kind);
    $objectsForPlacement = [];
    foreach ($allPointObjects as $obj) {
        if (!isset($obj['tile_x'], $obj['tile_y'])) {
            continue;
        }
        // An object standing exactly on the probed tile is the record being checked,
        // not a neighbour: excluding it keeps crowding honest when moving an existing row.
        if ((int)$obj['tile_x'] === $tx && (int)$obj['tile_y'] === $ty) {
            continue;
        }
        $objectsForPlacement[] = [
            'type' => (string)($obj['type'] ?? 'object'),
            'id' => $obj['id'] ?? null,
            'name' => (string)($obj['name'] ?? ''),
            'tile_x' => (int)$obj['tile_x'],
            'tile_y' => (int)$obj['tile_y'],
        ];
        if (count($objectsForPlacement) >= 200) {
            break;
        }
    }
    $placementOptions = [
        'width' => max(1, min(8, (int)($footprint['width'] ?? 1))),
        'height' => max(1, min(8, (int)($footprint['height'] ?? 2))),
        'structure' => $insideStructure['bbox_tiles'] ?? null,
        'objects' => $objectsForPlacement,
        'object_distance' => max(1, min(16, (int)($options['object_distance'] ?? 2))),
        'self' => is_array($options['self'] ?? null) ? $options['self'] : null,
    ];
    $placement = ai_map_placement_evaluate($world, $tx, $ty, $placementOptions);
    $candidateRadius = max(0, min(48, (int)($options['candidate_radius'] ?? 8)));
    $candidateSearchOptions = $placementOptions + [
        'tile_x' => $tx,
        'tile_y' => $ty,
        'radius' => $candidateRadius,
        'limit' => max(1, min(10, (int)($options['candidate_limit'] ?? 5))),
        'exclude_tile' => [$tx, $ty],
        'max_scan' => 4000,
    ];
    // Inside a building the question is "where in *this* building": search the structure box
    // first, then fall back to the plain radius so a tiny niche still gets an answer.
    $candidateSearch = null;
    $searchScope = 'radius';
    $structureBox = $insideStructure['bbox_tiles'] ?? null;
    if (is_array($structureBox)) {
        $boxW = (int)$structureBox['tx1'] - (int)$structureBox['tx0'] + 1;
        $boxH = (int)$structureBox['ty1'] - (int)$structureBox['ty0'] + 1;
        if ($boxW > 0 && $boxH > 0 && $boxW * $boxH <= 20000) {
            $inStructure = ai_map_placement_search($world, $candidateSearchOptions + [
                'bbox' => [
                    'tx0' => max(0, (int)$structureBox['tx0'] - 1),
                    'ty0' => max(0, (int)$structureBox['ty0'] - 1),
                    'tx1' => (int)$structureBox['tx1'] + 1,
                    'ty1' => (int)$structureBox['ty1'] + 1,
                ],
                // The whole box stays reachable: the circle filter must not cut its far side.
                'radius' => max($candidateRadius, (int)ceil(sqrt($boxW * $boxW + $boxH * $boxH))),
                'max_scan' => 8000,
            ]);
            if (($inStructure['candidates'] ?? []) !== []) {
                $candidateSearch = $inStructure;
                $searchScope = 'structure';
            }
        }
    }
    if ($candidateSearch === null) {
        $candidateSearch = ai_map_placement_search($world, $candidateSearchOptions);
    }
    $candidateSearch['search']['scope'] = $searchScope;

    $placementSelfAcceptable = in_array($placement['verdict'], ['ideal', 'good', 'risky'], true);
    $bestCandidate = $candidateSearch['best'] ?? null;
    if ($placementSelfAcceptable) {
        $nearestStandable = [
            'x' => $tx * 32 + 16,
            'y' => $ty * 32 + 16,
            'tile_x' => $tx,
            'tile_y' => $ty,
            'distance_tiles' => 0.0,
            'score' => $placement['score'],
            'verdict' => $placement['verdict'],
            'visual_clear' => $placement['coverage']['clear'],
        ];
    } elseif ($bestCandidate !== null) {
        $nearestStandable = [
            'x' => $bestCandidate['x'],
            'y' => $bestCandidate['y'],
            'tile_x' => $bestCandidate['tile_x'],
            'tile_y' => $bestCandidate['tile_y'],
            'distance_tiles' => $bestCandidate['distance_tiles'],
            'score' => $bestCandidate['score'],
            'verdict' => $bestCandidate['verdict'],
            'visual_clear' => $bestCandidate['coverage']['clear'],
        ];
    } else {
        // No clean cell in range: fall back to the collision-only search and say so.
        $nearestStandable = ai_map_find_nearest_standable($w, $h, $tx, $ty, $parsed['game_tiles'], $parsed['front_tiles'], $distFloor, 24);
        if (is_array($nearestStandable)) {
            $nearestStandable['visual_clear'] = false;
            $nearestStandable['note'] = 'Только коллизия: чистых от front-слоя клеток в радиусе поиска нет.';
        }
    }

    // `hidden` = the body is covered; a decor tile on the feet cell only is `feet_decor`.
    // An unusable cell (wall/death/no floor) is `blocked`: its decor says nothing useful.
    $visualVisibility = 'clear';
    if ($placement['verdict'] === 'invalid') {
        $visualVisibility = 'blocked';
    } elseif ($placement['coverage']['front_layer_body_cells'] > 0) {
        $visualVisibility = 'behind_front_layer';
    } elseif ($placement['verdict'] === 'hidden' || $placement['coverage']['foreground_body_cells'] > 0) {
        $visualVisibility = 'under_foreground_decor';
    } elseif ($placement['coverage']['front_layer_cells'] > 0
        || $placement['coverage']['foreground_decor_cells'] > 0) {
        $visualVisibility = 'feet_decor';
    }
    $collisionSafe = !$solid && !$death && $g !== 6;
    $safeForPlacement = $collisionSafe
        && $placement['verdict'] !== 'invalid'
        && $placement['verdict'] !== 'hidden';

    // Active zones covering this point.
    $zonesAtPoint = [];
    foreach ($zones as $z) {
        $b = $z['bbox_tiles'];
        if ($tx >= $b['tx0'] && $tx <= $b['tx1'] && $ty >= $b['ty0'] && $ty <= $b['ty1']) {
            $zonesAtPoint[] = ['type' => 'zone', 'number' => $z['number'], 'name' => $z['name'], 'pvp' => $z['pvp']];
        }
    }
    foreach ($actionZones as $az) {
        $b = $az['bbox_tiles'];
        if ($tx >= $b['tx0'] && $tx <= $b['tx1'] && $ty >= $b['ty0'] && $ty <= $b['ty1']) {
            $zonesAtPoint[] = ['type' => 'action_zone', 'number' => $az['number'], 'name' => $az['name']];
        }
    }

    return [
        // Backwards-compatible keys
        'x' => $probeX,
        'y' => $probeY,
        'tile_x' => $tx,
        'tile_y' => $ty,
        'in_bounds' => true,
        'game_tile' => $g,
        'game_tile_name' => ai_map_tile_name($g),
        'solid' => $solid,
        'death' => $death,
        'nohook' => $nohook,
        'entity_at_point' => $g >= 191 ? ($entityNames[$g] ?? ('entity_' . $g)) : null,
        'switch_at_point' => $swInfo,
        // Collision-only verdict (physics engine view).
        'collision_safe' => $collisionSafe,
        // Verdict for authoring: collision + visual coverage by the front layer.
        'safe_for_placement' => $safeForPlacement,
        // New rich semantic context
        'front_tile' => $f,
        'front_tile_name' => $f !== 0 ? ai_map_tile_name($f) : null,
        'tele_at_point' => $teleInfo,
        'visual_visibility' => $visualVisibility,
        'placement' => [
            'verdict' => $placement['verdict'],
            'score' => $placement['score'],
            'main_code' => $placement['main_code'],
            'footprint' => $placement['footprint'],
            'coverage' => $placement['coverage'],
            'clearance' => $placement['clearance'],
            'issues' => $placement['issues'],
            'candidates' => $candidateSearch['candidates'],
            'search' => $candidateSearch['search'],
            'rejected' => $candidateSearch['rejected'],
            'scanned' => $candidateSearch['scanned'],
            'search_complete' => $candidateSearch['complete'],
            'how_to_use' => 'Берите coordinates из placement.candidates[0] (или nearest_standable_point), а не свободный по коллизии тайл: front-слой рисуется поверх персонажей.',
        ],
        'terrain_context' => [
            'environment' => $env,
            'has_roof_above' => $hasRoof,
            'tiles_to_roof' => (!$solid && $dr < 255) ? $dr : null,
            'has_floor_below' => $hasFloor,
            'tiles_to_floor' => (!$solid && $df < 255) ? $df : null,
            'standable' => $standable,
            'standable_clear' => $standable && $placement['coverage']['clear'] && $placement['verdict'] !== 'invalid',
            'nearest_standable_point' => $nearestStandable,
        ],
        'visual_layers_at_point' => $visualAtPoint,
        'zones_at_point' => $zonesAtPoint,
        'inside_structure' => $insideStructure,
        'nearby_structures' => $nearbyStructures,
        'nearby_objects' => $nearbyObjects,
    ];
}

/**
 * Resolve a high-level target specifier (overview, spawn, structure:<id>, house:<id>,
 * guild_house:<id>, zone:<num>, warehouse:<id>, x/y/radius, x0..y1, tx0..ty1) to a clamped
 * tile bounding box [tx0, ty0, tx1, ty1].
 *
 * @param array<string, mixed> $analysis Full analysis result from ai_map_analyze_full()
 * @param array<string, mixed> $params   Request parameters
 * @return array{tx0:int,ty0:int,tx1:int,ty1:int,label:string,target_resolved:string}
 */
function ai_map_resolve_viewport(array $analysis, array $params, int $padTiles = 6): array
{
    $w = max(1, (int)$analysis['width_tiles']);
    $h = max(1, (int)$analysis['height_tiles']);
    $clamp = static function (int $tx0, int $ty0, int $tx1, int $ty1, string $label, string $resolved) use ($w, $h): array {
        $tx0 = max(0, min($w - 1, $tx0));
        $ty0 = max(0, min($h - 1, $ty0));
        $tx1 = max($tx0, min($w - 1, $tx1));
        $ty1 = max($ty0, min($h - 1, $ty1));
        return [
            'tx0' => $tx0,
            'ty0' => $ty0,
            'tx1' => $tx1,
            'ty1' => $ty1,
            'label' => $label,
            'target_resolved' => $resolved,
        ];
    };

    // 1. Explicit tile bounds tx0..ty1.
    if (isset($params['tx0'], $params['ty0'], $params['tx1'], $params['ty1'])) {
        return $clamp((int)$params['tx0'], (int)$params['ty0'], (int)$params['tx1'], (int)$params['ty1'], 'Custom tile region', 'tiles_bbox');
    }

    // 2. Explicit pixel bounds x0..y1.
    if (isset($params['x0'], $params['y0'], $params['x1'], $params['y1'])) {
        return $clamp(
            intdiv((int)$params['x0'], 32),
            intdiv((int)$params['y0'], 32),
            intdiv((int)$params['x1'], 32),
            intdiv((int)$params['y1'], 32),
            'Custom pixel region',
            'px_bbox'
        );
    }

    // 3. Center point (x, y) + radius (tiles or pixels).
    if (isset($params['x'], $params['y']) && $params['x'] !== null && $params['y'] !== null) {
        $cx = intdiv((int)$params['x'], 32);
        $cy = intdiv((int)$params['y'], 32);
        $radTiles = isset($params['radius_tiles'])
            ? max(4, min(200, (int)$params['radius_tiles']))
            : (isset($params['radius']) ? max(4, min(200, intdiv((int)$params['radius'], 32))) : 28);
        return $clamp($cx - $radTiles, $cy - $radTiles, $cx + $radTiles, $cy + $radTiles, "Area around ({$params['x']}, {$params['y']})", 'point_radius');
    }

    // 4. Semantic target string.
    $target = trim((string)($params['target'] ?? 'overview'));
    $low = strtolower($target);

    if ($low === '' || $low === 'overview' || $low === 'full') {
        return $clamp(0, 0, $w - 1, $h - 1, 'Full map overview', 'overview');
    }

    if ($low === 'spawn') {
        $spawns = $analysis['game_layer']['spawn_points'] ?? [];
        if ($spawns !== []) {
            $cx = (int)$spawns[0]['tile_x'];
            $cy = (int)$spawns[0]['tile_y'];
            return $clamp($cx - 32, $cy - 20, $cx + 32, $cy + 20, 'Spawn area', 'spawn');
        }
        return $clamp(0, 0, $w - 1, $h - 1, 'Full map overview (no spawn tile)', 'overview');
    }

    // Match structure ID directly (e.g. "house:1", "guild_house:1", "zone:3", "struct:1", "structure:house:1").
    $normTarget = str_starts_with($low, 'structure:') ? substr($low, 10) : $low;
    foreach ($analysis['structures']['items'] ?? [] as $st) {
        if (strtolower((string)$st['id']) === $normTarget || strtolower((string)$st['name']) === $normTarget) {
            $b = $st['bbox_tiles'];
            return $clamp($b['tx0'] - $padTiles, $b['ty0'] - $padTiles, $b['tx1'] + $padTiles, $b['ty1'] + $padTiles, (string)$st['name'], 'structure:' . $st['id']);
        }
    }

    // Match zone:<num> or zone:<name>
    if (str_starts_with($low, 'zone:')) {
        $zKey = trim(substr($target, 5));
        foreach ($analysis['zones']['named_zones'] ?? [] as $z) {
            if ((string)$z['number'] === $zKey || strcasecmp((string)$z['name'], $zKey) === 0) {
                $b = $z['bbox_tiles'];
                return $clamp($b['tx0'] - $padTiles, $b['ty0'] - $padTiles, $b['tx1'] + $padTiles, $b['ty1'] + $padTiles, 'Zone: ' . $z['name'], 'zone:' . $z['number']);
            }
        }
    }

    // Match warehouse:<id> or aether:<id>
    if (str_starts_with($low, 'warehouse:')) {
        $wid = (int)substr($target, 10);
        foreach ($analysis['world_objects']['warehouses'] ?? [] as $wh) {
            if ((int)$wh['id'] === $wid) {
                return $clamp($wh['tile_x'] - 24, $wh['tile_y'] - 16, $wh['tile_x'] + 24, $wh['tile_y'] + 16, 'Warehouse: ' . $wh['name'], 'warehouse:' . $wid);
            }
        }
    }
    if (str_starts_with($low, 'aether:')) {
        $aid = (int)substr($target, 7);
        foreach ($analysis['world_objects']['aethers'] ?? [] as $ae) {
            if ((int)$ae['id'] === $aid) {
                return $clamp($ae['tile_x'] - 24, $ae['tile_y'] - 16, $ae['tile_x'] + 24, $ae['tile_y'] + 16, 'Aether: ' . $ae['name'], 'aether:' . $aid);
            }
        }
    }

    // Partial name match across structures and zones.
    foreach ($analysis['structures']['items'] ?? [] as $st) {
        if (str_contains(strtolower((string)$st['name']), $normTarget)) {
            $b = $st['bbox_tiles'];
            return $clamp($b['tx0'] - $padTiles, $b['ty0'] - $padTiles, $b['tx1'] + $padTiles, $b['ty1'] + $padTiles, (string)$st['name'], 'structure:' . $st['id']);
        }
    }
    foreach ($analysis['zones']['named_zones'] ?? [] as $z) {
        if (str_contains(strtolower((string)$z['name']), $normTarget)) {
            $b = $z['bbox_tiles'];
            return $clamp($b['tx0'] - $padTiles, $b['ty0'] - $padTiles, $b['tx1'] + $padTiles, $b['ty1'] + $padTiles, 'Zone: ' . $z['name'], 'zone:' . $z['number']);
        }
    }

    return $clamp(0, 0, $w - 1, $h - 1, 'Full map overview (target not found: ' . $target . ')', 'overview');
}

/**
 * Produce semantic region breakdown + compact ASCII minimap (max 64x30 chars)
 * for any tile bounding box.
 *
 * @return array<string, mixed>
 */
function ai_map_analyze_region_box(
    array $parsed,
    string $visMask,
    string $distRoof,
    string $distFloor,
    array $structures,
    array $zones,
    array $entitiesList,
    array $allPointObjects,
    array $box,
    ?array $fullMapFeatures = null
): array {
    $w = (int)$parsed['game']['width'];
    $h = (int)$parsed['game']['height'];
    $tx0 = max(0, min($w - 1, (int)($box['tx0'] ?? 0)));
    $ty0 = max(0, min($h - 1, (int)($box['ty0'] ?? 0)));
    $tx1 = max($tx0, min($w - 1, (int)($box['tx1'] ?? ($w - 1))));
    $ty1 = max($ty0, min($h - 1, (int)($box['ty1'] ?? ($h - 1))));
    $bw = $tx1 - $tx0 + 1;
    $bh = $ty1 - $ty0 + 1;

    if ($fullMapFeatures !== null && $tx0 === 0 && $ty0 === 0 && $tx1 === $w - 1 && $ty1 === $h - 1) {
        $feat = $fullMapFeatures;
    } else {
        $feat = ai_map_measure_bbox_features($w, $h, $tx0, $ty0, $tx1, $ty1, $parsed['game_tiles'], $parsed['front_tiles'], $visMask, $distRoof, $distFloor);
    }

    // Filter overlapping structures, zones, entities, DB objects.
    $inStructures = [];
    foreach ($structures as $st) {
        $b = $st['bbox_tiles'];
        if ($b['tx1'] >= $tx0 && $b['tx0'] <= $tx1 && $b['ty1'] >= $ty0 && $b['ty0'] <= $ty1) {
            $inStructures[] = [
                'id' => $st['id'],
                'kind' => $st['kind'],
                'name' => $st['name'],
                'bbox_tiles' => $b,
                'center' => $st['center'],
            ];
        }
    }
    $inZones = [];
    foreach ($zones as $z) {
        $b = $z['bbox_tiles'];
        if ($b['tx1'] >= $tx0 && $b['tx0'] <= $tx1 && $b['ty1'] >= $ty0 && $b['ty0'] <= $ty1) {
            $inZones[] = ['number' => $z['number'], 'name' => $z['name'], 'pvp' => $z['pvp'], 'environment' => $z['environment']];
        }
    }
    $inObjects = [];
    foreach ($allPointObjects as $obj) {
        if ($obj['tile_x'] >= $tx0 && $obj['tile_x'] <= $tx1 && $obj['tile_y'] >= $ty0 && $obj['tile_y'] <= $ty1) {
            $inObjects[] = $obj;
            if (count($inObjects) >= 30) {
                break;
            }
        }
    }

    // Build semantic ASCII minimap (max 64 cols x 28 rows).
    $cols = min(64, max(8, $bw));
    $rows = min(28, max(6, (int)round($cols * ($bh / max(1, $bw)) * 0.6)));
    $rows = min($rows, $bh);
    $hasFront = ($parsed['front_tiles'] !== null && strlen($parsed['front_tiles']) >= $w * $h);

    // Pre-index spawns and DB objects onto minimap grid cells for crisp markers.
    $overlayChar = [];
    foreach ($entitiesList as $ent) {
        if ($ent['tile'] === 208 && $ent['tile_x'] >= $tx0 && $ent['tile_x'] <= $tx1 && $ent['tile_y'] >= $ty0 && $ent['tile_y'] <= $ty1) {
            $mc = min($cols - 1, (int)floor((($ent['tile_x'] - $tx0) / max(1, $bw)) * $cols));
            $mr = min($rows - 1, (int)floor((($ent['tile_y'] - $ty0) / max(1, $bh)) * $rows));
            $overlayChar[$mr . ':' . $mc] = 'S';
        }
    }
    foreach ($inObjects as $obj) {
        $mc = min($cols - 1, (int)floor((($obj['tile_x'] - $tx0) / max(1, $bw)) * $cols));
        $mr = min($rows - 1, (int)floor((($obj['tile_y'] - $ty0) / max(1, $bh)) * $rows));
        $ch = match ($obj['type']) {
            'warehouse' => '$',
            'aether', 'world_swap' => 'T',
            'dungeon_door' => 'D',
            default => 'N',
        };
        $overlayChar[$mr . ':' . $mc] ??= $ch;
    }

    $lines = [];
    $gameTilesStr = $parsed['game_tiles'];
    $frontTilesStr = $hasFront ? $parsed['front_tiles'] : '';
    $serviceSet = [17 => true, 21 => true, 29 => true, 30 => true, 38 => true];
    for ($r = 0; $r < $rows; $r++) {
        $ry0 = $ty0 + (int)floor(($r * $bh) / $rows);
        $ry1 = max($ry0, $ty0 + (int)floor((($r + 1) * $bh) / $rows) - 1);
        $line = '';
        for ($c = 0; $c < $cols; $c++) {
            $okey = $r . ':' . $c;
            if (isset($overlayChar[$okey])) {
                $line .= $overlayChar[$okey];
                continue;
            }
            $cx0 = $tx0 + (int)floor(($c * $bw) / $cols);
            $cx1 = max($cx0, $tx0 + (int)floor((($c + 1) * $bw) / $cols) - 1);

            $cSolidGround = 0;
            $cSolidArch = 0;
            $cInterior = 0;
            $cCave = 0;
            $cWater = 0;
            $cHazard = 0;
            $cHouse = 0;
            $cService = 0;
            $cTotal = 0;

            $stepX = max(1, intdiv($cx1 - $cx0 + 1, 4));
            $stepY = max(1, intdiv($ry1 - $ry0 + 1, 4));
            for ($sy = $ry0; $sy <= $ry1; $sy += $stepY) {
                $rowOff = $sy * $w;
                for ($sx = $cx0; $sx <= $cx1; $sx += $stepX) {
                    $cell = $rowOff + $sx;
                    $cTotal++;
                    $gb = $gameTilesStr[$cell];
                    $fb = $hasFront ? $frontTilesStr[$cell] : "\x00";
                    $vmb = $visMask[$cell];
                    if ($gb === "\x00" && $fb === "\x00" && $vmb === "\x00") {
                        if ($distRoof[$cell] !== "\xff" && ord($distRoof[$cell]) < 34 && ord($distFloor[$cell]) < 34) {
                            $cCave++;
                        }
                        continue;
                    }
                    $g = ord($gb);
                    $f = $hasFront ? ord($fb) : 0;
                    $vm = ord($vmb);
                    if ($g === 2 || $f === 2) {
                        $cHazard++;
                    } elseif ($g === 16 || $g === 8 || $f === 16 || $f === 8) {
                        $cHouse++;
                    } elseif (isset($serviceSet[$g]) || isset($serviceSet[$f])) {
                        $cService++;
                    } elseif ($g === 1 || $g === 3 || $f === 1 || $f === 3) {
                        if (($vm & (AI_VIS_ARCHITECTURE | AI_VIS_INTERIOR)) !== 0 && ($vm & AI_VIS_TERRAIN) === 0) {
                            $cSolidArch++;
                        } else {
                            $cSolidGround++;
                        }
                    } elseif ($g === 6 || $f === 6 || (($vm & AI_VIS_WATER) !== 0 && ($vm & (AI_VIS_ARCHITECTURE | AI_VIS_INTERIOR)) === 0)) {
                        $cWater++;
                    } elseif (ord($distRoof[$cell]) < 34 && ord($distFloor[$cell]) < 34) {
                        if (($vm & (AI_VIS_ARCHITECTURE | AI_VIS_INTERIOR | AI_VIS_BG_VISUAL)) !== 0) {
                            $cInterior++;
                        } else {
                            $cCave++;
                        }
                    }
                }
            }

            if ($cHouse > 0) {
                $line .= 'H';
            } elseif ($cService > 0) {
                $line .= '$';
            } elseif ($cHazard > max(0, intdiv($cTotal, 4))) {
                $line .= '!';
            } elseif ($cSolidArch > 0 && $cSolidArch >= $cSolidGround && ($cSolidArch + $cSolidGround) * 3 >= $cTotal) {
                $line .= '=';
            } elseif (($cSolidGround + $cSolidArch) * 3 >= $cTotal) {
                $line .= '#';
            } elseif ($cWater * 3 >= $cTotal) {
                $line .= '~';
            } elseif ($cInterior > 0 && $cInterior * 4 >= $cTotal) {
                $line .= '.';
            } elseif ($cCave > 0 && $cCave * 4 >= $cTotal) {
                $line .= ':';
            } else {
                $line .= ' ';
            }
        }
        $lines[] = $line;
    }

    return [
        'bbox_tiles' => ['tx0' => $tx0, 'ty0' => $ty0, 'tx1' => $tx1, 'ty1' => $ty1],
        'bbox_px' => ['x0' => $tx0 * 32, 'y0' => $ty0 * 32, 'x1' => ($tx1 + 1) * 32, 'y1' => ($ty1 + 1) * 32],
        'features' => $feat,
        'structures_in_region' => $inStructures,
        'zones_in_region' => $inZones,
        'objects_in_region' => $inObjects,
        'semantic_minimap' => [
            'cols' => $cols,
            'rows' => $rows,
            'legend' => [
                '#' => 'solid terrain/ground',
                '=' => 'building wall/roof/floor',
                '.' => 'enclosed building interior',
                ':' => 'underground cave',
                '~' => 'water',
                '!' => 'death/hazard',
                'H' => 'house/guild hall tile',
                '$' => 'shop/craft/bank/warehouse',
                'S' => 'spawn point',
                'T' => 'teleport/aether/world swap',
                'D' => 'dungeon door',
                'N' => 'NPC/object',
                ' ' => 'open outdoor air',
            ],
            'grid' => $lines,
        ],
    ];
}
