<?php
declare(strict_types=1);

/**
 * Visual-aware placement analysis for DDNet/MRPG maps.
 *
 * Collision alone is not enough to decide where an NPC, quest bot, mob, warehouse
 * or quest board belongs: a spot can be perfectly free for the physics engine and
 * still be useless, because
 *   - the FRONT tile layer is drawn *after* characters, so a crate, counter, bush
 *     or wall top on that layer hides the entity standing in the cell
 *     (`painter` order: bg detail -> game -> entities -> front tiles/quads),
 *   - world-aligned *foreground* visual tile layers are drawn over characters too,
 *   - a "standable" cell inside a 1-tile niche, in a corner or on a decorated floor
 *     looks broken even when the server accepts the coordinates.
 *
 * This module turns those signals into one deterministic model shared by
 * `analyze_map` (point context / candidate spots) and `placement_check`
 * (validation + suggested clear spot), so both answers describe the same reality:
 *
 *   ai_map_build_decor_map()      per-cell decor bits (front tiles / foreground /
 *                                 background visual tile layers)
 *   ai_map_placement_world()      immutable view of the map for placement queries
 *   ai_map_placement_evaluate()   blockers, penalties, bonuses, score and verdict
 *                                 for one footprint (default 1x2 character body)
 *   ai_map_placement_search()     ranked candidate search around a point / box
 *
 * Everything is read-only, bounded and independent of the database.
 */

require_once __DIR__ . '/map-datafile.php';

/** Decor bit: a rendered front tile layer paints this cell (drawn over entities). */
const AI_DECOR_FRONT_TILE = 0x01;
/** Decor bit: a world-aligned foreground visual tile layer of solid art paints this cell. */
const AI_DECOR_FG_TILES = 0x02;
/** Decor bit: a world-aligned background visual tile layer paints this cell. */
const AI_DECOR_BG_TILES = 0x04;
/**
 * Decor bit: sparse foreground doodads (grass tufts, leaves, plants) paint this cell.
 * Small transparent sprites at the feet — decoration, never body cover.
 */
const AI_DECOR_SPARSE_TILES = 0x08;
/** Bits that actually hide the entity body (front layer + solid foreground art). */
const AI_DECOR_BODY_COVER_MASK = AI_DECOR_FRONT_TILE | AI_DECOR_FG_TILES;

/** Collision flag bits (src/game/mapitems.h TILEFLAG_*). */
const AI_PLACEMENT_FLAG_SOLID = 1;
const AI_PLACEMENT_FLAG_DEATH = 2;
const AI_PLACEMENT_FLAG_NOHOOK = 4;
const AI_PLACEMENT_FLAG_SAFE = 8;
const AI_PLACEMENT_FLAG_DISALLOW_MOVE = 16;
const AI_PLACEMENT_FLAG_WATER = 32;
/** SOLID|DEATH|NOHOOK: the mask the server refuses to spawn a character in. */
const AI_PLACEMENT_BLOCK_MASK = 7;

/**
 * Canonical tile -> collision flags table.
 *
 * Uses the synced game rules JSON when the engine is loaded (same source as
 * placement_check) and falls back to the shipped defaults for pure syntax runs.
 *
 * @return array<int, int>
 */
function ai_map_placement_collision_table(): array
{
    static $table = null;
    if ($table !== null) {
        return $table;
    }
    $defaults = [
        1 => 1, 2 => 2, 3 => 5, 6 => 32, 8 => 8, 11 => 16,
        14 => 8, 16 => 8, 17 => 8, 21 => 8, 28 => 8, 29 => 8, 30 => 8, 32 => 8,
    ];
    $table = $defaults;
    if (function_exists('ai_game_rules_engine')) {
        try {
            $engine = ai_game_rules_engine();
            $raw = $engine['tile_collision'] ?? null;
            if (is_array($raw) && $raw !== []) {
                $parsed = [];
                foreach ($raw as $tile => $flags) {
                    $parsed[(int)$tile] = (int)$flags;
                }
                if ($parsed !== []) {
                    $table = $parsed;
                }
            }
        } catch (Throwable) {
            // Keep the shipped defaults; placement analysis must never fail on config.
        }
    }
    return $table;
}

/** @return array<string, mixed> One placement finding (blocker / penalty / bonus / info). */
function ai_map_placement_issue(string $code, string $severity, string $message, string $messageEn, array $extra = []): array
{
    return array_merge([
        'code' => $code,
        'severity' => $severity,
        'message' => $message,
        'message_en' => $messageEn,
    ], $extra);
}

/**
 * Build the per-cell decor map: 1 byte per game tile cell with the AI_DECOR_* bits.
 *
 * `$frontTiles` must be null when the front layer has no tileset: the game does not
 * render such a layer, so its tiles cannot cover anything (true for every shipped
 * MRPG map, where the front layer is a collision-only copy of the game layer).
 *
 * @param string|null $frontTiles  Rendered front layer (1 byte/cell) or null.
 * @param string      $fgMask      Solid foreground art mask (ai_map_scan_visual_layers()['fg_mask']).
 * @param string      $bgMask      Background visual mask.
 * @param string      $sparseMask  Foreground doodad mask (`sparse_mask`).
 * @return array{mask:string,front_tile_cells:int,foreground_tile_cells:int,background_tile_cells:int,sparse_tile_cells:int}
 */
function ai_map_build_decor_map(?string $frontTiles, string $fgMask, string $bgMask, int $w, int $h, string $sparseMask = ''): array
{
    $n = max(0, $w * $h);
    if ($n === 0) {
        return [
            'mask' => '', 'front_tile_cells' => 0, 'foreground_tile_cells' => 0,
            'background_tile_cells' => 0, 'sparse_tile_cells' => 0,
        ];
    }

    $pad = static function (string $value) use ($n): string {
        return strlen($value) >= $n ? substr($value, 0, $n) : str_pad($value, $n, "\x00");
    };
    $fg = $pad($fgMask);
    $bg = $pad($bgMask);
    $sparse = $pad($sparseMask);
    // strtr maps the 0/1 coverage byte onto the decor bit, then one string OR merges all.
    $mask = strtr($fg, "\x00\x01", "\x00" . chr(AI_DECOR_FG_TILES))
        | strtr($bg, "\x00\x01", "\x00" . chr(AI_DECOR_BG_TILES))
        | strtr($sparse, "\x00\x01", "\x00" . chr(AI_DECOR_SPARSE_TILES));

    $frontCells = 0;
    if ($frontTiles !== null && strlen($frontTiles) >= $n) {
        $cell = 0;
        while ($cell < $n) {
            if ($frontTiles[$cell] === "\x00") {
                $cell += strspn($frontTiles, "\x00", $cell, $n - $cell);
                continue;
            }
            $mask[$cell] = chr(ord($mask[$cell]) | AI_DECOR_FRONT_TILE);
            $frontCells++;
            $cell++;
        }
    }

    return [
        'mask' => $mask,
        'front_tile_cells' => $frontCells,
        'foreground_tile_cells' => substr_count($fg, "\x01"),
        'background_tile_cells' => substr_count($bg, "\x01"),
        'sparse_tile_cells' => substr_count($sparse, "\x01"),
    ];
}

/**
 * Immutable view of a parsed map for placement queries.
 *
 * @param array<string, mixed> $parsed Output of ddnet_parse_full_map()
 * @param array<string, mixed> $static Output of ai_map_static_analysis_get()
 * @return array<string, mixed>
 */
function ai_map_placement_world(array $parsed, array $static): array
{
    $w = max(1, (int)$parsed['game']['width']);
    $h = max(1, (int)$parsed['game']['height']);
    $n = $w * $h;
    $pad = static function (string $value, string $filler) use ($n): string {
        if (strlen($value) >= $n) {
            return substr($value, 0, $n);
        }
        return str_pad($value, $n, $filler);
    };

    return [
        'w' => $w,
        'h' => $h,
        'n' => $n,
        'game' => $pad((string)($parsed['game_tiles'] ?? ''), "\x00"),
        'front' => $pad(is_string($parsed['front_tiles'] ?? null) ? (string)$parsed['front_tiles'] : '', "\x00"),
        'vis' => $pad((string)($static['vis']['vis_mask'] ?? ''), "\x00"),
        'decor' => $pad((string)($static['decor']['mask'] ?? ''), "\x00"),
        'dist_floor' => $pad((string)($static['geom']['dist_floor'] ?? ''), "\xff"),
        'dist_roof' => $pad((string)($static['geom']['dist_roof'] ?? ''), "\xff"),
        'collision' => ai_map_placement_collision_table(),
    ];
}

/** Human readable tile name when the analysis helpers are loaded. */
function ai_map_placement_tile_label(int $tile): string
{
    if ($tile === 0) {
        return 'empty';
    }
    if (function_exists('ai_map_tile_name')) {
        return ai_map_tile_name($tile);
    }
    return 'tile_' . $tile;
}

/**
 * Evaluate one anchor tile for a rectangular footprint.
 *
 * The anchor is the FEET cell (the same convention as `PosX`/`PosY` of characters
 * and the tile the AI passes to `analyze_map&x&y`); the body grows upward, so a
 * character uses height=2 and covers (tx, ty) and (tx, ty-1).
 *
 * Options: width, height, require_floor (default true), clearance (default 2),
 * structure ['tx0','ty0','tx1','ty1'] (optional target box), objects (list of
 * ['tile_x','tile_y','type','name','id']), object_distance (default 2),
 * self (['type','id'] of the record being placed, skipped in object proximity).
 *
 * @param array<string, mixed> $world Output of ai_map_placement_world()
 * @param array<string, mixed> $options
 * @return array<string, mixed>
 */
function ai_map_placement_evaluate(array $world, int $tx, int $ty, array $options = []): array
{
    $w = (int)$world['w'];
    $h = (int)$world['h'];
    $game = (string)$world['game'];
    $front = (string)$world['front'];
    $decor = (string)$world['decor'];
    $distFloor = (string)$world['dist_floor'];
    $distRoof = (string)$world['dist_roof'];
    $collision = is_array($world['collision'] ?? null) ? $world['collision'] : [];

    $fw = max(1, min(8, (int)($options['width'] ?? 1)));
    $fh = max(1, min(8, (int)($options['height'] ?? 2)));
    $requireFloor = array_key_exists('require_floor', $options) ? (bool)$options['require_floor'] : true;
    $clearance = max(0, min(6, (int)($options['clearance'] ?? 2)));
    $structure = is_array($options['structure'] ?? null) ? $options['structure'] : null;
    $objects = is_array($options['objects'] ?? null) ? $options['objects'] : [];
    $objectDistance = max(1, min(16, (int)($options['object_distance'] ?? 2)));
    $self = is_array($options['self'] ?? null) ? $options['self'] : null;

    $issues = [];
    $score = 100;
    $blockers = 0;
    $cells = 0;
    $frontCovered = 0;
    $frontCoveredFeet = false;
    $frontCoveredBody = 0;
    $fgCovered = 0;
    $fgCoveredBody = 0;
    $bgCells = 0;
    $sparseCovered = 0;
    $sparseAtFeet = false;
    $outOfBounds = false;
    $blockedCodes = [];
    $entityTiles = [];

    for ($dy = 0; $dy < $fh; $dy++) {
        $cy = $ty - $dy;
        for ($dx = 0; $dx < $fw; $dx++) {
            $cx = $tx + $dx;
            if ($cx < 0 || $cy < 0 || $cx >= $w || $cy >= $h) {
                $outOfBounds = true;
                continue;
            }
            $cells++;
            $cell = $cy * $w + $cx;
            $g = ord($game[$cell]);
            $f = ord($front[$cell]);
            // Front-layer cover comes from the decor mask, not the raw tiles: a front layer
            // without a tileset is never drawn (see ai_map_front_layer_rendered()).
            $d = ord($decor[$cell]);
            $flags = ($collision[$g] ?? 0) | ($collision[$f] ?? 0);

            if (($flags & AI_PLACEMENT_FLAG_SOLID) !== 0) {
                $blockedCodes['solid_tile'] = 'solid_tile';
            }
            if (($flags & AI_PLACEMENT_FLAG_DEATH) !== 0) {
                $blockedCodes['death_tile'] = 'death_tile';
            }
            if (($flags & AI_PLACEMENT_FLAG_NOHOOK) !== 0) {
                $blockedCodes['nohook_tile'] = 'nohook_tile';
            }
            if (($flags & AI_PLACEMENT_FLAG_WATER) !== 0 || $g === 6 || $f === 6) {
                $blockedCodes['water_tile'] = 'water_tile';
            }
            if ($g >= 191) {
                $entityTiles[$g] = true;
            }
            if (($d & AI_DECOR_FRONT_TILE) !== 0) {
                $frontCovered++;
                if ($dy === 0 && $fh > 1) {
                    $frontCoveredFeet = true;
                } else {
                    // Taller footprints hide the body above the feet; a 1-tile record has no
                    // "above", so covering its only cell is full cover.
                    $frontCoveredBody++;
                }
            }
            if (($d & AI_DECOR_FG_TILES) !== 0) {
                $fgCovered++;
                if ($dy > 0) {
                    $fgCoveredBody++;
                }
            }
            if (($d & AI_DECOR_BG_TILES) !== 0) {
                $bgCells++;
            }
            if (($d & AI_DECOR_SPARSE_TILES) !== 0) {
                $sparseCovered++;
                if ($dy === 0) {
                    $sparseAtFeet = true;
                }
            }
        }
    }

    if ($outOfBounds) {
        $issues[] = ai_map_placement_issue(
            'placement_out_of_bounds',
            'blocker',
            'Точка опоры (feet) с телом объекта выходит за границы карты.',
            'The feet anchor plus the entity body leaves the map bounds.'
        );
        $blockers++;
    }

    foreach ($blockedCodes as $code) {
        $blockers++;
        $issues[] = match ($code) {
            'solid_tile' => ai_map_placement_issue('placement_blocked', 'blocker', 'Клетка занята SOLID-тайлом (стена, пол, мебель со столкновением).', 'The cell is occupied by a SOLID tile (wall, floor or colliding furniture).'),
            'death_tile' => ai_map_placement_issue('placement_death_tile', 'blocker', 'Клетка занята смертельным тайлом (death).', 'The cell is a death tile.'),
            'nohook_tile' => ai_map_placement_issue('placement_nohook_tile', 'blocker', 'Клетка занята nohook-тайлом (блокирует крюк и спавн).', 'The cell is a nohook tile (blocks hook and spawn).'),
            default => ai_map_placement_issue('placement_water_tile', 'blocker', 'Клетка находится в воде; персонаж не может там стоять.', 'The cell is water; a character cannot stand there.'),
        };
    }

    // Feet floor: dist_floor === 1 means "solid tile directly below".
    $feetInBounds = $tx >= 0 && $ty >= 0 && $tx < $w && $ty < $h;
    $floorDistance = null;
    if ($feetInBounds) {
        $floorRaw = ord($distFloor[$ty * $w + $tx]);
        $floorDistance = $floorRaw === 255 ? null : $floorRaw;
        if ($requireFloor && $floorDistance !== 1) {
            $blockers++;
            $issues[] = ai_map_placement_issue(
                'placement_no_floor',
                'blocker',
                $floorDistance === null
                    ? 'Под точкой нет пола (пустота) — объект будет висеть в воздухе.'
                    : 'Ближайший пол в ' . $floorDistance . ' тайл(ах) — точка не стоит на поверхности.',
                $floorDistance === null
                    ? 'There is no floor below the point (void); the entity would float.'
                    : 'The nearest floor is ' . $floorDistance . ' tile(s) away; the point does not stand on a surface.',
                ['floor_distance_tiles' => $floorDistance]
            );
        } elseif (!$requireFloor && $floorDistance !== null && $floorDistance > 2) {
            $score -= 15;
            $issues[] = ai_map_placement_issue(
                'placement_floating_above_floor',
                'penalty',
                'До пола ' . $floorDistance . ' тайл(ов): объект будет висеть высоко над поверхностью.',
                'The floor is ' . $floorDistance . ' tile(s) below; the entity would float high above it.',
                ['floor_distance_tiles' => $floorDistance]
            );
        }
    }

    // Front layer cover: the visual bug this model exists for.
    // Coverage of the body (cells above the feet) hides the entity; a decoration on the
    // feet tile alone (grass blade, small stone) is common and only costs score.
    if ($frontCoveredBody > 0) {
        $fully = $cells > 0 && $frontCovered >= $cells;
        $score -= $fully ? 55 : 35;
        $issues[] = ai_map_placement_issue(
            'placement_covered_by_front_layer',
            'blocker',
            $fully
                ? 'Вся фигура объекта попадает под front-слой: мебель/ящики/кусты будут нарисованы поверх него.'
                : 'Тело объекта попадает под front-слой карты; объект будет перекрыт мебелью или декором.',
            $fully
                ? 'The whole entity body is covered by the FRONT tile layer: furniture/crates/bushes are drawn on top of it.'
                : 'The entity body is covered by the FRONT tile layer; furniture or decor will overlap it.',
            [
                'front_layer_cells' => $frontCovered,
                'front_layer_cells_total' => $cells,
                'front_layer_at_feet' => $frontCoveredFeet,
                'hint' => 'Сдвиньте точку на свободный тайл пола без front-тайла (см. placement.candidates).',
            ]
        );
    } elseif ($frontCoveredFeet) {
        $score -= 12;
        $issues[] = ai_map_placement_issue(
            'placement_front_decor_at_feet',
            'penalty',
            'Под ногами front-тайл (трава, мелкий декор): тело видно, но ступни объекта будут перекрыты.',
            'A decor tile of the FRONT layer sits on the feet cell (grass, small props): the body stays visible, the feet are covered.',
            ['front_layer_at_feet' => true]
        );
    }

    if ($fgCovered > 0) {
        $fully = $cells > 0 && $fgCovered >= $cells;
        $bodyCovered = $fgCoveredBody > 0;
        $score -= $fully ? 25 : ($bodyCovered ? 12 : 5);
        $issues[] = ai_map_placement_issue(
            'placement_foreground_decor_cover',
            ($fully || $bodyCovered) ? 'penalty' : 'info',
            $fully
                ? 'Фигура объекта целиком под foreground-слоем визуальных тайлов (декор рисуется поверх персонажей).'
                : ($bodyCovered
                    ? 'Тело объекта под foreground-слоем визуальных тайлов; декор будет поверх него.'
                    : 'Под ногами foreground-декор: возможен небольшой визуальный нахлёст.'),
            $fully
                ? 'The whole entity body sits under a foreground visual tile layer (decor draws over characters).'
                : ($bodyCovered
                    ? 'The entity body sits under a foreground visual tile layer; decor draws over it.'
                    : 'Foreground decor is under the feet; a small visual overlap is possible.'),
            ['foreground_layer_cells' => $fgCovered, 'foreground_layer_cells_total' => $cells]
        );
    }

    // Sparse doodads (grass, leaves, plants) never hide the body: mention them, cost little.
    if ($sparseCovered > 0) {
        $score -= $sparseAtFeet ? 4 : 6;
        $issues[] = ai_map_placement_issue(
            'placement_sparse_decor',
            'info',
            'В клетке трава/листва/мелкий декор foreground-слоя: силуэт объекта остаётся видимым.',
            'Grass, leaves or a small foreground doodad is painted on the cell; the entity silhouette stays visible.',
            ['sparse_decor_cells' => $sparseCovered, 'sparse_decor_at_feet' => $sparseAtFeet]
        );
    }

    // Lateral clearance: a spot squeezed between two walls looks broken even when it is legal.
    $freeLeft = 0;
    $freeRight = 0;
    if ($feetInBounds && $clearance > 0) {
        for ($step = 1; $step <= $clearance; $step++) {
            $ok = true;
            for ($dy = 0; $dy < $fh && $ok; $dy++) {
                $cx = $tx - $step;
                $cy = $ty - $dy;
                if ($cx < 0 || $cy < 0 || $cy >= $h) {
                    $ok = false;
                    break;
                }
                $cell = $cy * $w + $cx;
                $flags = ($collision[ord($game[$cell])] ?? 0) | ($collision[ord($front[$cell])] ?? 0);
                if (($flags & AI_PLACEMENT_BLOCK_MASK) !== 0) {
                    $ok = false;
                }
            }
            if ($ok) {
                $freeLeft++;
            } else {
                break;
            }
        }
        for ($step = 1; $step <= $clearance; $step++) {
            $ok = true;
            for ($dy = 0; $dy < $fh && $ok; $dy++) {
                $cx = $tx + $fw - 1 + $step;
                $cy = $ty - $dy;
                if ($cx >= $w || $cy < 0 || $cy >= $h) {
                    $ok = false;
                    break;
                }
                $cell = $cy * $w + $cx;
                $flags = ($collision[ord($game[$cell])] ?? 0) | ($collision[ord($front[$cell])] ?? 0);
                if (($flags & AI_PLACEMENT_BLOCK_MASK) !== 0) {
                    $ok = false;
                }
            }
            if ($ok) {
                $freeRight++;
            } else {
                break;
            }
        }
    }
    if ($freeLeft === 0 && $freeRight === 0) {
        $score -= 15;
        $issues[] = ai_map_placement_issue(
            'placement_narrow_niche',
            'penalty',
            'Объект зажат между стенами: слева и справа нет свободного тайла.',
            'The spot is squeezed between walls: no free tile on either side.',
            ['free_tiles_left' => $freeLeft, 'free_tiles_right' => $freeRight]
        );
    } elseif (min($freeLeft, $freeRight) >= 1) {
        $score += 5;
        $issues[] = ai_map_placement_issue(
            'placement_open_sides',
            'bonus',
            'С обеих сторон от объекта есть свободное место.',
            'There is free space on both sides of the entity.'
        );
    }
    if ($freeLeft === 0 || $freeRight === 0) {
        $score -= 5;
        $issues[] = ai_map_placement_issue(
            'placement_wall_on_one_side',
            'penalty',
            'С одной стороны вплотную стена; объект будет прижат к ней.',
            'A wall is directly on one side of the entity.'
        );
    }

    // Structure target box (shop/house/zone): inside is better, outside is a mismatch.
    if ($structure !== null) {
        $inside = $tx >= (int)($structure['tx0'] ?? 0)
            && $ty >= (int)($structure['ty0'] ?? 0)
            && $tx <= (int)($structure['tx1'] ?? -1)
            && $ty <= (int)($structure['ty1'] ?? -1);
        if ($inside) {
            $score += 5;
            $issues[] = ai_map_placement_issue(
                'placement_inside_target_structure',
                'bonus',
                'Точка находится внутри выбранной постройки/зоны.',
                'The point is inside the requested structure/zone.'
            );
        } else {
            $score -= 20;
            $issues[] = ai_map_placement_issue(
                'placement_outside_target_structure',
                'penalty',
                'Точка вне выбранной постройки/зоны.',
                'The point is outside the requested structure/zone.'
            );
        }
    }

    // Occupied by gameplay entity tiles (spawn, nodrag, casino, ...).
    if ($entityTiles !== []) {
        $names = [];
        foreach (array_keys($entityTiles) as $tile) {
            $names[] = ai_map_placement_tile_label((int)$tile);
            if (count($names) >= 3) {
                break;
            }
        }
        $score -= 10;
        $issues[] = ai_map_placement_issue(
            'placement_on_entity_tile',
            'penalty',
            'В клетке служебный entity-тайл карты (' . implode(', ', $names) . '); точка спорит с его назначением.',
            'The cell holds a map entity tile (' . implode(', ', $names) . '); the spot conflicts with it.',
            ['entity_tiles' => array_keys($entityTiles)]
        );
    }

    // Other world objects of the same world standing on the same spot.
    if ($objects !== []) {
        $nearby = [];
        foreach ($objects as $object) {
            if (!is_array($object)) {
                continue;
            }
            $ox = $object['tile_x'] ?? null;
            $oy = $object['tile_y'] ?? null;
            if (!is_int($ox) && !is_float($ox)) {
                continue;
            }
            if (!is_int($oy) && !is_float($oy)) {
                continue;
            }
            if ($self !== null
                && (string)($self['type'] ?? '') === (string)($object['type'] ?? '')
                && (string)($self['id'] ?? '') === (string)($object['id'] ?? '')
                && (string)($self['id'] ?? '') !== '') {
                continue;
            }
            $distance = hypot($ox - $tx, $oy - $ty);
            if ($distance <= $objectDistance) {
                $nearby[] = [
                    'type' => (string)($object['type'] ?? 'object'),
                    'id' => $object['id'] ?? null,
                    'name' => (string)($object['name'] ?? ''),
                    'distance_tiles' => round($distance, 2),
                ];
            }
        }
        if ($nearby !== []) {
            usort($nearby, static fn(array $a, array $b): int => $a['distance_tiles'] <=> $b['distance_tiles']);
            $nearby = array_slice($nearby, 0, 3);
            $score -= min(18, 6 * count($nearby));
            $issues[] = ai_map_placement_issue(
                'placement_object_crowding',
                'penalty',
                'Вплотную стоят другие объекты мира: ' . implode(', ', array_map(static fn(array $n): string => ($n['type'] . ($n['name'] !== '' ? ' "' . $n['name'] . '"' : '') . ' #' . (string)$n['id']), $nearby)) . '.',
                'Other world objects stand right next to the spot: ' . implode(', ', array_map(static fn(array $n): string => ($n['type'] . ($n['name'] !== '' ? ' "' . $n['name'] . '"' : '') . ' #' . (string)$n['id']), $nearby)) . '.',
                ['nearby_objects' => $nearby]
            );
        }
    }

    if ($bgCells > 0) {
        $issues[] = ai_map_placement_issue(
            'placement_decorated_floor',
            'info',
            'Под точкой нарисован фон/пол визуального слоя — место оформлено, а не пустует.',
            'A background visual layer paints the floor under the point — the place is decorated.'
        );
    }

    $score = max(0, min(100, $score));
    $verdict = 'good';
    if ($blockers > 0) {
        $verdict = 'invalid';
        $score = min($score, 20);
    } elseif ($frontCoveredBody > 0 || ($cells > 0 && $fgCovered >= $cells)) {
        $verdict = 'hidden';
    } elseif ($score >= 90) {
        $verdict = 'ideal';
    } elseif ($score >= 75) {
        $verdict = 'good';
    } elseif ($score >= 60) {
        $verdict = 'risky';
    } else {
        $verdict = 'poor';
    }

    $mainCode = null;
    foreach (['blocker', 'penalty'] as $severity) {
        foreach ($issues as $issue) {
            if (($issue['severity'] ?? '') === $severity) {
                $mainCode = (string)$issue['code'];
                break 2;
            }
        }
    }

    return [
        'tile_x' => $tx,
        'tile_y' => $ty,
        'x' => $tx * 32 + 16,
        'y' => $ty * 32 + 16,
        'footprint' => ['width' => $fw, 'height' => $fh, 'cells' => $cells, 'anchor' => 'feet'],
        'verdict' => $verdict,
        'score' => $score,
        'main_code' => $mainCode,
        'coverage' => [
            'front_layer_cells' => $frontCovered,
            'front_layer_body_cells' => $frontCoveredBody,
            'foreground_decor_cells' => $fgCovered,
            'foreground_body_cells' => $fgCoveredBody,
            'background_decor_cells' => $bgCells,
            'sparse_decor_cells' => $sparseCovered,
            'front_layer_at_feet' => $frontCoveredFeet,
            'clear' => $frontCovered === 0 && $fgCovered === 0,
        ],
        'clearance' => ['free_tiles_left' => $freeLeft, 'free_tiles_right' => $freeRight],
        'floor_distance_tiles' => $floorDistance,
        'issues' => $issues,
    ];
}

/**
 * Rank candidate spots for a footprint.
 *
 * Bounds come from `bbox` ([tx0,ty0,tx1,ty1] or assoc) or from `tile_x`/`tile_y`
 * plus `radius` (tiles, default 8). The search is deterministic: score desc,
 * distance asc, then y/x. Every rejected class is counted so a caller can explain
 * why the requested box has no clean spot.
 *
 * @param array<string, mixed> $world Output of ai_map_placement_world()
 * @param array<string, mixed> $options
 * @return array<string, mixed>
 */
function ai_map_placement_search(array $world, array $options = []): array
{
    $w = (int)$world['w'];
    $h = (int)$world['h'];
    $limit = max(1, min(50, (int)($options['limit'] ?? 8)));
    $maxScan = max(100, min(80000, (int)($options['max_scan'] ?? 20000)));
    $minScore = max(0, min(100, (int)($options['min_score'] ?? 1)));
    $centerX = isset($options['tile_x']) && $options['tile_x'] !== null ? (int)$options['tile_x'] : null;
    $centerY = isset($options['tile_y']) && $options['tile_y'] !== null ? (int)$options['tile_y'] : null;
    $radius = isset($options['radius']) && $options['radius'] !== null ? max(0, min(96, (int)$options['radius'])) : 8;
    $exclude = is_array($options['exclude_tile'] ?? null) ? $options['exclude_tile'] : null;

    $bbox = is_array($options['bbox'] ?? null) ? $options['bbox'] : null;
    if ($bbox !== null) {
        $bx0 = (int)($bbox['tx0'] ?? $bbox[0] ?? 0);
        $by0 = (int)($bbox['ty0'] ?? $bbox[1] ?? 0);
        $bx1 = (int)($bbox['tx1'] ?? $bbox[2] ?? ($w - 1));
        $by1 = (int)($bbox['ty1'] ?? $bbox[3] ?? ($h - 1));
    } elseif ($centerX !== null && $centerY !== null) {
        $bx0 = $centerX - $radius;
        $by0 = $centerY - $radius;
        $bx1 = $centerX + $radius;
        $by1 = $centerY + $radius;
    } else {
        $bx0 = 0;
        $by0 = 0;
        $bx1 = $w - 1;
        $by1 = $h - 1;
    }
    $bx0 = max(0, min($w - 1, $bx0));
    $bx1 = max(0, min($w - 1, $bx1));
    $by0 = max(0, min($h - 1, $by0));
    $by1 = max(0, min($h - 1, $by1));
    if ($bx0 > $bx1 || $by0 > $by1) {
        return [
            'candidates' => [],
            'best' => null,
            'scanned' => 0,
            'complete' => true,
            'rejected' => [],
            'search' => ['bbox' => null, 'radius_tiles' => $radius, 'limit' => $limit],
        ];
    }

    $evalOptions = $options;
    unset($evalOptions['bbox'], $evalOptions['radius'], $evalOptions['limit'], $evalOptions['max_scan'], $evalOptions['tile_x'], $evalOptions['tile_y'], $evalOptions['exclude_tile'], $evalOptions['min_score']);

    $candidates = [];
    $rejected = [];
    $scanned = 0;
    $complete = true;
    $game = (string)$world['game'];
    $front = (string)$world['front'];
    $decor = (string)$world['decor'];
    $distFloor = (string)$world['dist_floor'];
    $collision = is_array($world['collision'] ?? null) ? $world['collision'] : [];
    $feetHeight = max(1, min(8, (int)($options['height'] ?? 2)));

    for ($y = $by0; $y <= $by1; $y++) {
        for ($x = $bx0; $x <= $bx1; $x++) {
            if ($centerX !== null && $centerY !== null) {
                $dx = $x - $centerX;
                $dy = $y - $centerY;
                if (($dx * $dx + $dy * $dy) > $radius * $radius) {
                    continue;
                }
            }
            if ($scanned >= $maxScan) {
                $complete = false;
                break 2;
            }
            $scanned++;
            if ($exclude !== null && (int)($exclude[0] ?? PHP_INT_MIN) === $x && (int)($exclude[1] ?? PHP_INT_MIN) === $y) {
                $rejected['excluded_original_point'] = ($rejected['excluded_original_point'] ?? 0) + 1;
                continue;
            }
            // Fast pre-check before the full footprint evaluation.
            $cell = $y * $w + $x;
            if ((ord($distFloor[$cell]) !== 1)) {
                $rejected['no_floor'] = ($rejected['no_floor'] ?? 0) + 1;
                continue;
            }
            $blocked = false;
            for ($dy = 0; $dy < $feetHeight; $dy++) {
                $cy = $y - $dy;
                if ($cy < 0 || $cy >= $h) {
                    $blocked = true;
                    break;
                }
                $c = $cy * $w + $x;
                $flags = ($collision[ord($game[$c])] ?? 0) | ($collision[ord($front[$c])] ?? 0);
                if (($flags & (AI_PLACEMENT_BLOCK_MASK | AI_PLACEMENT_FLAG_WATER)) !== 0) {
                    $blocked = true;
                    break;
                }
                // A candidate is a promise: no front-layer / foreground art anywhere in the
                // footprint, not even on the feet (that is still a `feet_decor` diagnostic for
                // the queried point, but never an offered spot).
                if ((ord($decor[$c]) & AI_DECOR_BODY_COVER_MASK) !== 0) {
                    $blocked = true;
                    break;
                }
            }
            if ($blocked) {
                $rejected['collision_or_decor'] = ($rejected['collision_or_decor'] ?? 0) + 1;
                continue;
            }
            $evaluation = ai_map_placement_evaluate($world, $x, $y, $evalOptions);
            if ($evaluation['verdict'] === 'invalid' || $evaluation['verdict'] === 'hidden' || $evaluation['score'] < $minScore) {
                $code = (string)($evaluation['main_code'] ?? $evaluation['verdict']);
                $rejected[$code] = ($rejected[$code] ?? 0) + 1;
                continue;
            }
            $distance = ($centerX !== null && $centerY !== null) ? round(hypot($x - $centerX, $y - $centerY), 2) : null;
            $candidates[] = $evaluation + ['distance_tiles' => $distance];
        }
    }

    usort($candidates, static function (array $a, array $b): int {
        return ($b['score'] <=> $a['score'])
            ?: ((float)($a['distance_tiles'] ?? 0.0) <=> (float)($b['distance_tiles'] ?? 0.0))
            ?: ($a['tile_y'] <=> $b['tile_y'])
            ?: ($a['tile_x'] <=> $b['tile_x']);
    });
    $best = $candidates[0] ?? null;
    $candidates = array_slice($candidates, 0, $limit);

    return [
        'candidates' => $candidates,
        'best' => $best,
        'scanned' => $scanned,
        'complete' => $complete,
        'rejected' => $rejected,
        'search' => [
            'bbox' => ['tx0' => $bx0, 'ty0' => $by0, 'tx1' => $bx1, 'ty1' => $by1],
            'radius_tiles' => $centerX !== null ? $radius : null,
            'limit' => $limit,
            'min_score' => $minScore,
            'order' => 'score desc, distance asc, y asc, x asc',
        ],
    ];
}

/**
 * Footprint (in tiles) of an entity kind, anchored at its feet.
 *
 * MRPG characters are 28x56 px (≈1x2 tiles). Point-like records (warehouse,
 * quest board, aether, dungeon door) occupy a single tile.
 *
 * @return array{width:int,height:int}
 */
function ai_map_placement_footprint_for_kind(string $kind): array
{
    $kind = strtolower(trim($kind));
    return match ($kind) {
        'warehouse', 'quest_board', 'point', 'aether', 'dungeon', 'door', 'sign' => ['width' => 1, 'height' => 1],
        default => ['width' => 1, 'height' => 2],
    };
}
