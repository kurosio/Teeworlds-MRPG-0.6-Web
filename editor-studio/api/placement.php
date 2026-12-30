<?php
// Server-aware placement checks for MRPG maps.
// Pure geometry functions are kept separate from REST/MCP handlers so they can
// be regression-tested without a database or a running game server.

declare(strict_types=1);

require_once __DIR__ . '/ai-schema.php';
require_once __DIR__ . '/map-analysis.php';

const AI_PLACEMENT_TILE_PX = 32;
const AI_PLACEMENT_MAX_BATCH = 200;

/** @return array<string, mixed> */
function ai_placement_issue(string $code, string $message, string $severity = 'error', ?string $field = null, array $extra = []): array
{
    return array_merge([
        'code' => $code,
        'severity' => $severity,
        'message' => $message,
        'message_ru' => $message,
        'hint' => $extra['hint'] ?? 'Проверьте координаты и повторите проверку; значение не изменено автоматически.',
    ], $extra, $field !== null ? ['field' => $field, 'path' => $field] : []);
}

function ai_placement_severity(array $issues): string
{
    $rank = ['ok' => 0, 'info' => 1, 'warn' => 2, 'error' => 3];
    $verdict = 'ok';
    foreach ($issues as $issue) {
        $level = (string)($issue['severity'] ?? 'error');
        if (($rank[$level] ?? 3) > ($rank[$verdict] ?? 0)) {
            $verdict = $level;
        }
    }
    return $verdict;
}

function ai_placement_numeric_int(mixed $value): ?int
{
    if (is_bool($value) || $value === null || is_array($value) || is_object($value)) {
        return null;
    }
    if (is_int($value)) {
        return $value;
    }
    if (is_float($value)) {
        return is_finite($value) && floor($value) === $value ? (int)$value : null;
    }
    if (is_string($value) && preg_match('/^-?\d+$/', trim($value)) === 1) {
        return (int)trim($value);
    }
    return null;
}

/**
 * Normalize the two public coordinate forms. Legacy x/y means pixels; tile
 * always means a tile index, never a pixel coordinate.
 *
 * @return array{ok:bool,px?:array{0:int,1:int},tile?:array{0:int,1:int},x?:int,y?:int,tile_x?:int,tile_y?:int,input_unit?:string,code?:string,message?:string,hint?:string}
 */
function ai_placement_normalize_coordinate(mixed $input, ?string $unit = null): array
{
    if (!is_array($input)) {
        return ['ok' => false, 'code' => 'invalid_coordinate', 'message' => 'Координата должна быть объектом {px:[x,y]} или {tile:[x,y]}.', 'hint' => 'Используйте px для пикселей или tile для индексов тайлов; не смешивайте единицы.'];
    }
    if (isset($input['position']) && is_array($input['position']) && !isset($input['px'], $input['tile'], $input['x'], $input['tile_x'])) {
        return ai_placement_normalize_coordinate($input['position'], $unit);
    }

    $hasPx = array_key_exists('px', $input);
    $hasTile = array_key_exists('tile', $input);
    $hasXY = array_key_exists('x', $input) || array_key_exists('y', $input);
    $hasTileXY = array_key_exists('tile_x', $input) || array_key_exists('tile_y', $input);
    if ((int)$hasPx + (int)$hasTile + (int)$hasXY + (int)$hasTileXY !== 1) {
        return ['ok' => false, 'code' => 'conflicting_coordinate_units', 'message' => 'Укажите ровно один формат координат: px, tile, x/y (px) или tile_x/tile_y.', 'hint' => 'Не смешивайте пиксели и тайлы в одной точке.'];
    }

    $pair = null;
    $inputUnit = $unit;
    if ($hasPx || $hasTile) {
        $key = $hasPx ? 'px' : 'tile';
        $pair = $input[$key];
        $inputUnit = $hasPx ? 'px' : 'tile';
        if (is_array($pair) && !array_is_list($pair)) {
            $pair = [$pair['x'] ?? null, $pair['y'] ?? null];
        }
    } elseif ($hasTileXY) {
        $pair = [$input['tile_x'] ?? null, $input['tile_y'] ?? null];
        $inputUnit = 'tile';
    } else {
        $pair = [$input['x'] ?? null, $input['y'] ?? null];
        $inputUnit = $inputUnit ?? 'px';
    }
    if (!is_array($pair) || count($pair) < 2) {
        return ['ok' => false, 'code' => 'invalid_coordinate', 'message' => 'Координата должна содержать два числа.', 'hint' => 'Ожидается [x,y] для px или [tile_x,tile_y] для tile.'];
    }
    $a = ai_placement_numeric_int($pair[0]);
    $b = ai_placement_numeric_int($pair[1]);
    if ($a === null || $b === null) {
        return ['ok' => false, 'code' => 'invalid_coordinate', 'message' => 'Координаты должны быть целыми числами без неявного округления.', 'hint' => 'Для px укажите пиксели; для tile — индексы тайлов.'];
    }
    if ($inputUnit !== 'px' && $inputUnit !== 'tile') {
        return ['ok' => false, 'code' => 'invalid_coordinate_unit', 'message' => 'Единица координаты должна быть px или tile.', 'hint' => 'Используйте unit=px или unit=tile.'];
    }

    if ($inputUnit === 'tile') {
        $tx = $a;
        $ty = $b;
        $x = $tx * AI_PLACEMENT_TILE_PX + 16;
        $y = $ty * AI_PLACEMENT_TILE_PX + 16;
    } else {
        $x = $a;
        $y = $b;
        // Public tile coordinates describe the containing tile (floor), while
        // collision sampling below separately reproduces C++ round/intdiv.
        $tx = (int)floor($x / AI_PLACEMENT_TILE_PX);
        $ty = (int)floor($y / AI_PLACEMENT_TILE_PX);
    }
    return [
        'ok' => true,
        'px' => [$x, $y],
        'tile' => [$tx, $ty],
        'x' => $x,
        'y' => $y,
        'tile_x' => $tx,
        'tile_y' => $ty,
        'input_unit' => $inputUnit,
        'tile_center_px' => [$tx * AI_PLACEMENT_TILE_PX + 16, $ty * AI_PLACEMENT_TILE_PX + 16],
    ];
}

/** @return array<string, mixed> */
function ai_placement_coordinate_view(int $x, int $y): array
{
    $tx = (int)floor($x / AI_PLACEMENT_TILE_PX);
    $ty = (int)floor($y / AI_PLACEMENT_TILE_PX);
    return [
        'px' => [$x, $y], 'tile' => [$tx, $ty],
        'x' => $x, 'y' => $y, 'tile_x' => $tx, 'tile_y' => $ty,
        'tile_center_px' => [$tx * AI_PLACEMENT_TILE_PX + 16, $ty * AI_PLACEMENT_TILE_PX + 16],
    ];
}

/** C++ round_to_int from base/math.h (not PHP round's half-away behavior). */
function ai_placement_server_round(float $value): int
{
    return $value > 0 ? (int)($value + 0.5) : (int)($value - 0.5);
}

/** @return array<string, int> */
function ai_placement_tile_flags(int $tile): array
{
    static $collisionMap = null;
    if ($collisionMap === null) {
        $engine = ai_game_rules_engine();
        // The fallback keeps pure syntax/helper harnesses usable when the JSON
        // data file is not mounted; normal API requests use the synced map.
        $collisionMap = $engine['tile_collision'] ?? [
            1 => 1, 2 => 2, 3 => 5, 6 => 32, 8 => 8, 11 => 16,
            14 => 8, 16 => 8, 17 => 8, 21 => 8, 28 => 8, 29 => 8, 30 => 8, 32 => 8,
        ];
    }
    if ($tile > 128) {
        return ['value' => 0, 'solid' => 0, 'death' => 0, 'nohook' => 0, 'safe' => 0, 'disallow_move' => 0, 'water' => 0];
    }
    $flags = (int)($collisionMap[(string)$tile] ?? ($collisionMap[$tile] ?? 0));
    return [
        'value' => $flags,
        'solid' => ($flags & 1) !== 0 ? 1 : 0,
        'death' => ($flags & 2) !== 0 ? 1 : 0,
        'nohook' => ($flags & 4) !== 0 ? 1 : 0,
        'safe' => ($flags & 8) !== 0 ? 1 : 0,
        'disallow_move' => ($flags & 16) !== 0 ? 1 : 0,
        'water' => ($flags & 32) !== 0 ? 1 : 0,
    ];
}

/** @return array<string, mixed> */
function ai_placement_context_from_bytes(string $bytes, array $worldObjects = [], array $warehouses = []): array
{
    $maxBytes = defined('AI_MAP_MAX_BYTES') ? AI_MAP_MAX_BYTES : 50331648;
    $maxUncompressed = defined('AI_MAP_MAX_UNCOMPRESSED') ? AI_MAP_MAX_UNCOMPRESSED : 536870912;
    $static = ai_map_static_analysis_get($bytes, $maxBytes, $maxUncompressed, true);
    $parsed = $static['parsed'];
    $w = (int)$parsed['game']['width'];
    $h = (int)$parsed['game']['height'];
    return [
        'bytes' => $bytes,
        'parsed' => $parsed,
        'static' => $static,
        // Decor (front tile layer / foreground visual tiles) is drawn over characters,
        // so it decides visibility of a placed record exactly like collision decides validity.
        'decor' => (string)($static['decor']['mask'] ?? str_repeat("\x00", $w * $h)),
        // A front layer without a tileset is never drawn (collision-only copy of the game layer).
        'front_rendered' => ai_map_front_layer_rendered($parsed),
        'placement_world' => ai_map_placement_world($parsed, $static),
        'world_objects' => $worldObjects,
        'warehouses' => $warehouses,
        'width' => $w,
        'height' => $h,
        'sha256' => $parsed['sha256'],
        'special_cache' => [],
    ];
}

/** @return array<string, mixed> */
function ai_placement_flags_at(array $ctx, float $x, float $y): array
{
    $w = (int)$ctx['width'];
    $h = (int)$ctx['height'];
    $parsed = $ctx['parsed'];
    $rx = ai_placement_server_round($x);
    $ry = ai_placement_server_round($y);
    // C++ integer division truncates toward zero; clamp is what
    // GetMain/GetFrontTileCollisionFlags does for out-of-map samples.
    $tx = intdiv($rx, AI_PLACEMENT_TILE_PX);
    $ty = intdiv($ry, AI_PLACEMENT_TILE_PX);
    $clampedX = max(0, min($w - 1, $tx));
    $clampedY = max(0, min($h - 1, $ty));
    $n = $w * $h;
    $cell = $clampedY * $w + $clampedX;
    $game = $parsed['game_tiles'];
    $front = $parsed['front_tiles'];
    $g = strlen($game) > $cell ? ord($game[$cell]) : 0;
    $f = is_string($front) && strlen($front) >= $n && strlen($front) > $cell ? ord($front[$cell]) : 0;
    $gf = ai_placement_tile_flags($g);
    $ff = ai_placement_tile_flags($f);
    $value = $gf['value'] | $ff['value'];
    $decor = isset($ctx['decor']) && is_string($ctx['decor']) && strlen($ctx['decor']) > $cell ? ord($ctx['decor'][$cell]) : 0;
    // Front tiles only count as visual cover when the layer is actually rendered.
    $frontRendered = array_key_exists('front_rendered', $ctx) ? (bool)$ctx['front_rendered'] : true;
    $frontVisible = $frontRendered && $f !== 0;
    return [
        'flags' => $value,
        'solid' => ($value & 1) !== 0,
        'death' => ($value & 2) !== 0,
        'nohook' => ($value & 4) !== 0,
        'safe' => ($value & 8) !== 0,
        'disallow_move' => ($value & 16) !== 0,
        'water' => ($value & 32) !== 0,
        // Visual coverage: painted over the character by the map itself.
        'front_decor' => $frontVisible,
        'foreground_decor' => ($decor & 0x02) !== 0,
        'background_decor' => ($decor & 0x04) !== 0,
        'sparse_decor' => ($decor & 0x08) !== 0,
        'visual_clear' => !$frontVisible && ($decor & 0x02) === 0,
        'main_tile' => $g,
        'front_tile' => $f,
        'main_flags' => $gf['value'],
        'front_flags' => $ff['value'],
        'tile_x' => $clampedX,
        'tile_y' => $clampedY,
        'unclamped_tile_x' => $tx,
        'unclamped_tile_y' => $ty,
        'clamped' => $tx !== $clampedX || $ty !== $clampedY,
    ];
}

/** @return array<string, mixed> */
function ai_placement_vertical_distance(array $ctx, int $tx, int $ty, int $direction, int $limit = 36): ?int
{
    $w = (int)$ctx['width'];
    $h = (int)$ctx['height'];
    for ($distance = 1; $distance <= $limit; $distance++) {
        $y = $ty + $direction * $distance;
        if ($y < 0 || $y >= $h || $tx < 0 || $tx >= $w) {
            break;
        }
        $flags = ai_placement_flags_at($ctx, $tx * 32 + 16, $y * 32 + 16);
        if (($flags['flags'] & 1) !== 0) {
            return $distance;
        }
        // Death/nohook/water between the point and floor is not a safe floor.
        if (($flags['flags'] & (2 | 4 | 32)) !== 0) {
            return null;
        }
    }
    return null;
}

/** @return array<string, mixed> */
function ai_placement_geometry(array $ctx, int $x, int $y): array
{
    $w = (int)$ctx['width'];
    $h = (int)$ctx['height'];
    $inBounds = $x >= 0 && $y >= 0 && $x < $w * 32 && $y < $h * 32;
    $center = ai_placement_flags_at($ctx, $x, $y);
    $tx = $center['unclamped_tile_x'];
    $ty = $center['unclamped_tile_y'];
    $result = [
        'in_bounds' => $inBounds,
        'center' => $center,
        'blocked' => !$inBounds || (($center['flags'] & 7) !== 0),
        'blocked_flags' => $center['flags'] & 7,
        'neighbors' => [],
        'floor_distance_tiles' => null,
        'roof_distance_tiles' => null,
        'has_floor_within_2' => false,
        'standable' => false,
    ];
    if (!$inBounds) {
        return $result;
    }
    foreach ([[0, 0], [-32, 0], [0, -32], [32, 0], [0, 32]] as $offset) {
        $flags = $offset === [0, 0] ? $center : ai_placement_flags_at($ctx, $x + $offset[0], $y + $offset[1]);
        $result['neighbors'][] = [
            'offset_px' => $offset,
            'flags' => $flags['flags'],
            'blocked' => ($flags['flags'] & 7) !== 0,
            'clamped' => $flags['clamped'],
        ];
    }
    $result['floor_distance_tiles'] = ai_placement_vertical_distance($ctx, $tx, $ty, 1);
    $result['roof_distance_tiles'] = ai_placement_vertical_distance($ctx, $tx, $ty, -1);
    $result['has_floor_within_2'] = $result['floor_distance_tiles'] !== null && $result['floor_distance_tiles'] <= 2;
    $result['standable'] = !$result['blocked'] && !$center['water'] && $result['has_floor_within_2'];
    // The character body occupies the point cell and the cell above it; the map's own
    // front layer / foreground visual layers are drawn over both.
    $body = ai_placement_flags_at($ctx, $x, $y - 32);
    // `hidden` = the body cell is covered; decor on the feet cell alone only hides the feet.
    $bodyFront = (int)$body['front_decor'];
    $bodyFg = (int)$body['foreground_decor'];
    $centerFront = (int)$center['front_decor'];
    $centerFg = (int)$center['foreground_decor'];
    $visibility = 'clear';
    if ($bodyFront > 0) {
        $visibility = 'behind_front_layer';
    } elseif ($bodyFg > 0) {
        $visibility = 'under_foreground_decor';
    } elseif ($centerFront + $centerFg > 0) {
        $visibility = 'feet_decor';
    }
    $result['visual'] = [
        'center_clear' => $center['visual_clear'],
        'body_clear' => $body['visual_clear'],
        'clear' => $center['visual_clear'] && $body['visual_clear'],
        'front_decor_cells' => $centerFront + $bodyFront,
        'foreground_decor_cells' => $centerFg + $bodyFg,
        // Split so a caller can tell body cover (hides the entity) from feet-only decor.
        'center_front_decor' => $centerFront,
        'center_foreground_decor' => $centerFg,
        'body_front_decor' => $bodyFront,
        'body_foreground_decor' => $bodyFg,
        'body_covered' => ($bodyFront + $bodyFg) > 0,
        'visibility' => $visibility,
    ];
    return $result;
}

/**
 * Nearest spot that is standable *and* visually clear (no front layer / foreground
 * decor over the body). Falls back to the collision-only scan when the decor world
 * is unavailable or nothing clean exists in range.
 *
 * @return array<string, mixed>|null
 */
function ai_placement_nearest_standable(array $ctx, int $x, int $y, int $maxRadius = 12, ?string $kind = null): ?array
{
    $center = ai_placement_flags_at($ctx, $x, $y);
    $tx = $center['unclamped_tile_x'];
    $ty = $center['unclamped_tile_y'];

    if (isset($ctx['placement_world']) && is_array($ctx['placement_world'])) {
        $footprint = ai_map_placement_footprint_for_kind((string)($kind ?? 'npc'));
        $search = ai_map_placement_search($ctx['placement_world'], [
            'tile_x' => $tx,
            'tile_y' => $ty,
            'radius' => max(0, min(48, $maxRadius)),
            'limit' => 1,
            'width' => (int)$footprint['width'],
            'height' => (int)$footprint['height'],
            'clearance' => 1,
            'max_scan' => 4000,
        ]);
        $best = $search['best'];
        if (is_array($best)) {
            return ai_placement_coordinate_view((int)$best['x'], (int)$best['y']) + [
                'distance_tiles' => $best['distance_tiles'],
                'score' => $best['score'],
                'verdict' => $best['verdict'],
                'visual_clear' => $best['coverage']['clear'],
            ];
        }
        return null;
    }

    $best = null;
    $bestD2 = PHP_INT_MAX;
    for ($dy = -$maxRadius; $dy <= $maxRadius; $dy++) {
        for ($dx = -$maxRadius; $dx <= $maxRadius; $dx++) {
            $d2 = $dx * $dx + $dy * $dy;
            if ($d2 >= $bestD2) {
                continue;
            }
            $nx = $tx + $dx;
            $ny = $ty + $dy;
            if ($nx < 0 || $ny < 0 || $nx >= $ctx['width'] || $ny >= $ctx['height']) {
                continue;
            }
            $px = $nx * 32 + 16;
            $py = $ny * 32 + 16;
            $flags = ai_placement_flags_at($ctx, $px, $py);
            if (($flags['flags'] & (1 | 2 | 4 | 32)) !== 0) {
                continue;
            }
            $floor = ai_placement_vertical_distance($ctx, $nx, $ny, 1, 2);
            if ($floor !== 1) {
                continue;
            }
            $bestD2 = $d2;
            $best = ai_placement_coordinate_view($px, $py) + ['distance_tiles' => round(sqrt($d2), 2)];
        }
    }
    return $best;
}

/** @return array<int,array{0:int,1:int}> */
function ai_placement_special_tiles(array $ctx, int $wanted, bool $includeFront = true, bool $includeSwitch = false): array
{
    static $cache = [];
    $cacheKey = $ctx['sha256'] . ':' . $wanted . ':' . (int)$includeFront . ':' . (int)$includeSwitch;
    if (isset($cache[$cacheKey])) {
        return $cache[$cacheKey];
    }
    $w = (int)$ctx['width'];
    $h = (int)$ctx['height'];
    $n = $w * $h;
    $parsed = $ctx['parsed'];
    $found = [];
    $layers = [['game_tiles', 1]];
    if ($includeFront) {
        $layers[] = ['front_tiles', 1];
    }
    foreach ($layers as [$key]) {
        $tiles = $parsed[$key] ?? null;
        if (!is_string($tiles)) {
            continue;
        }
        $length = min($n, strlen($tiles));
        for ($i = 0; $i < $length; $i++) {
            if (ord($tiles[$i]) === $wanted) {
                $found[$i] = [$i % $w, intdiv($i, $w)];
            }
        }
    }
    // CTileHandler also observes the switch layer's type byte. Mob spawn
    // entities are different: CCollision::InitEntities reads only the game
    // layer, so callers for spawn tiles disable both additional layers.
    if ($includeSwitch) {
        $switch = $parsed['switch_tiles'] ?? null;
        if (is_string($switch) && strlen($switch) >= $n * 4) {
            for ($i = 0; $i < $n; $i++) {
                if (ord($switch[$i * 4 + 1]) === $wanted) {
                    $found[$i] = [$i % $w, intdiv($i, $w)];
                }
            }
        }
    }
    $result = array_values($found);
    $cache[$cacheKey] = $result;
    return $result;
}

/** @return array<int,array<int,array{0:int,1:int}>> */
function ai_placement_components(array $points): array
{
    $remaining = [];
    foreach ($points as $point) {
        $remaining[$point[0] . ',' . $point[1]] = $point;
    }
    $components = [];
    while ($remaining !== []) {
        $firstKey = array_key_first($remaining);
        $first = $remaining[$firstKey];
        unset($remaining[$firstKey]);
        $queue = [$first];
        $component = [];
        while ($queue !== []) {
            [$x, $y] = array_pop($queue);
            $component[] = [$x, $y];
            for ($dy = -1; $dy <= 1; $dy++) {
                for ($dx = -1; $dx <= 1; $dx++) {
                    if ($dx === 0 && $dy === 0) {
                        continue;
                    }
                    $key = ($x + $dx) . ',' . ($y + $dy);
                    if (isset($remaining[$key])) {
                        $next = $remaining[$key];
                        unset($remaining[$key]);
                        $queue[] = $next;
                    }
                }
            }
        }
        $components[] = $component;
    }
    usort($components, static fn(array $a, array $b): int => count($b) <=> count($a));
    return $components;
}

/** @return array<int,array<string,mixed>> */
function ai_placement_spawn_tiles(array $ctx): array
{
    $engine = ai_game_rules_engine();
    $wanted = (int)($engine['entity_tiles']['spawnMobs'] ?? 209);
    $points = ai_placement_special_tiles($ctx, $wanted, false, false);
    $out = [];
    foreach ($points as [$tx, $ty]) {
        $out[] = ai_placement_coordinate_view($tx * 32 + 16, $ty * 32 + 16) + ['tile_index' => 209];
    }
    return $out;
}

/** Reproduce CCollision::IntersectLine's tile traversal for the spawn mask. */
function ai_placement_line_clear(array $ctx, int $x0, int $y0, int $x1, int $y1): bool
{
    $tile0X = intdiv(ai_placement_server_round($x0), 32);
    $tile0Y = intdiv(ai_placement_server_round($y0), 32);
    $tile1X = intdiv(ai_placement_server_round($x1), 32);
    $tile1Y = intdiv(ai_placement_server_round($y1), 32);
    if ($tile0X === $tile1X && $tile0Y === $tile1Y) {
        return (ai_placement_flags_at($ctx, $x1, $y1)['flags'] & 7) === 0;
    }
    if ($x1 == $x0) {
        // This is only reachable for unusual negative-coordinate rounding;
        // fail closed rather than dividing by zero.
        return false;
    }
    $ratio = $tile0X === $tile1X ? 1.0 : ($y1 - $y0) / ($x1 - $x0);
    $detPos = $x0 * $y1 - $y0 * $x1;
    $deltaTileX = $tile0X <= $tile1X ? 1 : -1;
    $deltaTileY = $tile0Y <= $tile1Y ? 1 : -1;
    $deltaError = $deltaTileY * $deltaTileX * $ratio;
    $curX = $tile0X;
    $curY = $tile0Y;
    $error = 0.0;
    if ($tile0Y !== $tile1Y && $tile0X !== $tile1X) {
        $error = ($curX * $ratio - $curY - $detPos / (32 * ($x1 - $x0))) * $deltaTileY;
        if ($tile0X < $tile1X) {
            $error += $ratio * $deltaTileY;
        }
        if ($tile0Y < $tile1Y) {
            $error -= $deltaTileY;
        }
    }
    $guard = abs($tile1X - $tile0X) + abs($tile1Y - $tile0Y) + 4;
    while (($curX !== $tile1X || $curY !== $tile1Y) && $guard-- > 0) {
        if ((ai_placement_flags_at($ctx, $curX * 32, $curY * 32)['flags'] & 7) !== 0) {
            return false;
        }
        if ($curY !== $tile1Y && ($curX === $tile1X || $error > 0)) {
            $curY += $deltaTileY;
            $error -= 1;
        } else {
            $curX += $deltaTileX;
            $error += $deltaError;
        }
    }
    if ($curX !== $tile1X || $curY !== $tile1Y) {
        return false;
    }
    return (ai_placement_flags_at($ctx, $curX * 32, $curY * 32)['flags'] & 7) === 0;
}

/** @return array<string, mixed> */
function ai_placement_random_estimate(array $ctx, int $x, int $y, int $radius): array
{
    $samples = 32;
    $free = 0;
    $points = [];
    for ($i = 0; $i < $samples; $i++) {
        $angle = $i * 2.399963229728653;
        $r = $radius * sqrt(($i + 0.5) / $samples);
        $px = (int)($x + cos($angle) * $r);
        $py = (int)($y + sin($angle) * $r);
        $flags = ai_placement_flags_at($ctx, $px, $py);
        $isFree = ($flags['flags'] & 7) === 0 && ai_placement_line_clear($ctx, $x, $y, $px, $py);
        if ($isFree) {
            $free++;
            if (count($points) < 32) {
                $points[] = ai_placement_coordinate_view($px, $py) + ['estimated' => true];
            }
        }
    }
    $centerFlags = ai_placement_flags_at($ctx, $x, $y);
    return [
        'method' => 'deterministic_static_estimate_not_server_rng',
        'sample_count' => $samples,
        'free_samples' => $free,
        'estimated_free_ratio' => round($free / $samples, 4),
        'server_attempts' => (int)(ai_game_rules_engine()['mob_random_attempts'] ?? 16),
        'fallback_center_free' => ($centerFlags['flags'] & 7) === 0,
        'fallback_center_entity_check' => 'live characters are not simulated; fallback is only collision-free statically',
        'candidate_points' => $points,
        'note' => 'Это статическая оценка геометрии, не предсказание random_range_pos и не гарантированное число спавнов.',
    ];
}

/** @return array<string, mixed> */
function ai_placement_mob(array $ctx, array $coord, ?int $radius): array
{
    $x = $coord['x'];
    $y = $coord['y'];
    $radius = $radius ?? 0;
    $issues = [];
    $geometry = ai_placement_geometry($ctx, $x, $y);
    if (!$geometry['in_bounds']) {
        $issues[] = ai_placement_issue('placement_out_of_bounds', 'Центр моба находится вне карты.', 'error', 'PositionX', ['suggested_fix' => 'Выберите координату внутри границ карты.']);
    }
    if ($radius < 0) {
        $issues[] = ai_placement_issue('placement_invalid_radius', 'Radius моба не может быть отрицательным.', 'error', 'Radius');
    }
    $spawnTiles = ai_placement_spawn_tiles($ctx);
    $inRange = [];
    if ($radius >= 1) {
        foreach ($spawnTiles as $point) {
            // EvaluateSpawnType uses <= for the limiter range.
            if (hypot($point['x'] - $x, $point['y'] - $y) <= $radius) {
                $inRange[] = $point;
            }
        }
    }
    $mode = $radius < 1 ? 'c' : ($inRange !== [] ? 'a' : 'b');
    $modeName = ['a' => 'spawn_tiles_in_radius', 'b' => 'random_attempts', 'c' => 'all_world_spawn_tiles'][$mode];
    $effective = $mode === 'a' ? $inRange : ($mode === 'c' ? $spawnTiles : []);
    $random = null;
    $fallbackCenter = null;
    if ($mode === 'b') {
        $random = ai_placement_random_estimate($ctx, $x, $y, $radius);
        // Random samples are geometry probes, not effective spawn points. The
        // server uses RNG and live characters, so no deterministic list can be
        // returned for this mode. Keep the fallback center as a separate hint.
        if ((ai_placement_flags_at($ctx, $x, $y)['flags'] & 7) === 0) {
            $fallbackCenter = ai_placement_coordinate_view($x, $y) + [
                'fallback' => true,
                'collision' => ['flags' => ai_placement_flags_at($ctx, $x, $y)['flags'], 'blocked' => false],
                'entity_check_required' => true,
            ];
        }
        if (!$random['fallback_center_free'] && $random['free_samples'] === 0) {
            $issues[] = ai_placement_issue('mob_spawn_unavailable', 'Случайный режим не имеет статически свободной точки и свободного центра fallback.', 'error', 'Radius');
        } elseif ($random['free_samples'] === 0) {
            $issues[] = ai_placement_issue('mob_random_center_fallback', 'Случайные кандидаты blocked; сервер может использовать свободный центр fallback.', 'warn', 'PositionX');
        } else {
            $issues[] = ai_placement_issue('mob_random_spawn_uncertain', 'Случайный режим зависит от RNG и живых персонажей; результат не детерминирован.', 'info', 'Radius', ['random_estimate' => $random]);
        }
    } elseif ($effective === []) {
        $issues[] = ai_placement_issue('mob_no_spawn_points', 'В карте нет тайлов спавна мобов (209), которые сервер может использовать.', 'error', 'Radius');
    }
    if ($geometry['blocked'] && $mode === 'a') {
        $issues[] = ai_placement_issue('mob_center_blocked_spawn_tiles', 'Центр моба blocked, но в радиусе есть тайлы спавна; это info, а не автоматическая ошибка центра.', 'info', 'PositionX');
    } elseif ($geometry['blocked'] && $mode === 'c') {
        $issues[] = ai_placement_issue('mob_center_ignored_all_world_spawn_tiles', 'Центр не используется в режиме Radius < 1; сервер перебирает тайлы спавна всего мира.', 'info', 'PositionX');
    } elseif ($geometry['blocked'] && $mode === 'b') {
        $issues[] = ai_placement_issue('mob_center_blocked_random_mode', 'Центр blocked, но случайные попытки и fallback еще могут дать спавн; проверьте geometry.', 'info', 'PositionX');
    }
    $blockedCandidates = 0;
    $safeCandidates = 0;
    foreach ($effective as &$point) {
        $flags = ai_placement_flags_at($ctx, $point['x'], $point['y']);
        $point['collision'] = ['flags' => $flags['flags'], 'blocked' => ($flags['flags'] & 7) !== 0, 'safe' => $flags['safe']];
        if (($flags['flags'] & 7) !== 0) {
            $blockedCandidates++;
        }
        if ($flags['safe']) {
            $safeCandidates++;
        }
    }
    unset($point);
    if ($blockedCandidates > 0 && $mode !== 'b') {
        $issues[] = ai_placement_issue('mob_spawn_tile_collision', "Среди кандидатов {$blockedCandidates} точек с collision flags; сервер также проверяет живых персонажей.", 'warn', 'Radius');
    }
    if ($safeCandidates > 0) {
        $issues[] = ai_placement_issue('mob_spawn_safe_zone', "Среди кандидатов {$safeCandidates} точек в safe-зоне; проверьте намерение размещения.", 'warn', 'Radius');
    }
    $issues[] = ai_placement_issue('mob_dynamic_spawn_context', 'Итоговый спавн также зависит от живых персонажей и EvaluateSpawnPos; список candidates не является гарантированным итогом.', 'info', null, ['spawn_mode' => $modeName]);

    return [
        'kind' => 'mob',
        'coordinates' => $coord,
        'radius_px' => $radius,
        'radius_tiles' => round($radius / 32, 3),
        'spawn_mode' => $mode,
        'spawn_mode_name' => $modeName,
        'effective_point_count' => count($effective),
        'effective_points' => array_slice($effective, 0, 200),
        'effective_points_truncated' => count($effective) > 200,
        'effective_points_note' => $mode === 'b' ? 'Random candidates are not effective points; RNG and live characters determine the result.' : 'Static server spawn-tile candidates; live entity validity and scoring are not simulated.',
        'fallback_center' => $fallbackCenter,
        'in_range_spawn_tile_count' => count($inRange),
        'world_spawn_tile_count' => count($spawnTiles),
        'random_estimate' => $random,
        'geometry' => $geometry,
        'issues' => $issues,
        'verdict' => ai_placement_severity($issues),
    ];
}

/** @return array<string, mixed> */
function ai_placement_exact_point(array $ctx, array $coord, string $kind): array
{
    $issues = [];
    $geometry = ai_placement_geometry($ctx, $coord['x'], $coord['y']);
    $isCharacter = in_array($kind, ['npc', 'quest_bot'], true);
    $xField = $isCharacter ? 'PosX' : 'PositionX';
    $visual = $geometry['visual'];
    if (!$geometry['in_bounds']) {
        $issues[] = ai_placement_issue('placement_out_of_bounds', 'Точка находится вне границ карты.', 'error', $xField);
    } else {
        if ($geometry['blocked']) {
            $issues[] = ai_placement_issue('placement_blocked', 'Точка пересекает маску SOLID|DEATH|NOHOOK.', 'error', null, ['blocked_flags' => $geometry['blocked_flags']]);
        }
        if ($isCharacter) {
            // A solid tile below the feet is the floor, not a blocked spawn.
            // The left/up/right probes are useful warnings for tight spaces;
            // the down probe is reported separately as floor geometry.
            $blockedNeighbors = array_values(array_filter($geometry['neighbors'], static fn(array $n): bool => !empty($n['blocked']) && $n['offset_px'] !== [0, 0] && $n['offset_px'] !== [0, 32]));
            if ($blockedNeighbors !== []) {
                $issues[] = ai_placement_issue('placement_neighbor_blocked', 'Одна из боковых/верхних server spawn-probe точек (±32 px) blocked; центр остаётся точной позицией NPC.', 'warn', null, ['blocked_neighbors' => $blockedNeighbors]);
            }
            if (!$geometry['has_floor_within_2']) {
                $issues[] = ai_placement_issue('placement_no_floor', 'Под точкой нет static floor в пределах двух тайлов.', 'error', null, ['floor_distance_tiles' => $geometry['floor_distance_tiles']]);
            }
        }
        if ($geometry['center']['safe']) {
            $issues[] = ai_placement_issue('placement_safe_zone', 'Точка находится в safe-зоне карты.', 'info');
        }
        // Visual coverage: a legal spot can still be drawn under the front layer decor.
        // A decor tile on the feet cell only does not hide the entity, so it is `info`;
        // anything that covers the body (character) or the marker cell (point record) is a real defect.
        $coversEntity = $isCharacter
            ? !empty($visual['body_covered'])
            : ((int)($visual['center_front_decor'] ?? 0) + (int)($visual['center_foreground_decor'] ?? 0)) > 0;
        if ($coversEntity) {
            $issues[] = ai_placement_issue(
                'placement_covered_by_front_layer',
                'Точка пересекается с декором, который игра рисует поверх персонажей (front-слой: мебель, ящики, кусты, counter).'
                . ' Персонаж будет частично скрыт — это не ошибка коллизии, но так размещать нельзя.',
                'warn',
                null,
                [
                    'visibility' => $visual['visibility'] ?? 'behind_front_layer',
                    'front_decor_cells' => $visual['front_decor_cells'] ?? null,
                    'foreground_decor_cells' => $visual['foreground_decor_cells'] ?? null,
                    'body_covered' => !empty($visual['body_covered']),
                    'suggested_fix' => 'Возьмите координаты из alternatives (или nearest_standable): чистая клетка пола без front-слоя.',
                    'hint' => 'FRONT-слой рисуется после персонажей: ящик/прилавок/куст закрывает NPC, даже если коллизия свободна.',
                ]
            );
        } elseif ($isCharacter && ($visual['visibility'] ?? 'clear') === 'feet_decor') {
            $issues[] = ai_placement_issue(
                'placement_front_decor_at_feet',
                'Под ногами декор front-слоя (трава, мелкий предмет): тело видно, лишь ступни перекрыты.',
                'info',
                null,
                ['visibility' => 'feet_decor']
            );
        }
    }
    $entityCovered = $isCharacter
        ? !empty($visual['body_covered'])
        : ((int)($visual['center_front_decor'] ?? 0) + (int)($visual['center_foreground_decor'] ?? 0)) > 0;

    $needsAlternative = $geometry['in_bounds']
        && (($isCharacter && ($geometry['blocked'] || !$geometry['has_floor_within_2']))
            || $entityCovered);
    $nearest = $needsAlternative ? ai_placement_nearest_standable($ctx, $coord['x'], $coord['y'], 12, $kind) : null;
    if ($nearest !== null) {
        foreach ($issues as &$issue) {
            if (!isset($issue['suggested_fix']) && ($geometry['blocked'] || !$geometry['has_floor_within_2'])) {
                $issue['suggested_fix'] = 'Ближайшая статически standable точка: ' . json_encode($nearest['px']) . ' px / ' . json_encode($nearest['tile']) . ' tile.';
            }
        }
        unset($issue);
    }

    // Ranked clean alternatives: the search never returns a cell covered by the
    // front layer / foreground decor, so the caller can move the record in one step.
    // Only searched when the caller actually needs a move (keeps audit_world_positions cheap).
    $alternatives = [];
    $searchInfo = null;
    if ($needsAlternative && isset($ctx['placement_world']) && is_array($ctx['placement_world'])) {
        $footprint = ai_map_placement_footprint_for_kind($kind);
        $search = ai_map_placement_search($ctx['placement_world'], [
            'tile_x' => $coord['tile_x'],
            'tile_y' => $coord['tile_y'],
            'radius' => 8,
            'limit' => 5,
            'width' => $footprint['width'],
            'height' => $footprint['height'],
            'exclude_tile' => [$coord['tile_x'], $coord['tile_y']],
            'max_scan' => 4000,
        ]);
        $alternatives = $search['candidates'];
        $searchInfo = [
            'radius_tiles' => 8,
            'scanned' => $search['scanned'],
            'complete' => $search['complete'],
            'rejected' => $search['rejected'],
            'note' => 'Кандидаты очищены от front-слоя и foreground-декора; сортировка по score, затем по дистанции.',
        ];
    }

    return [
        'kind' => $kind,
        'coordinates' => $coord,
        'spawn_mode' => $isCharacter ? 'exact' : 'point',
        'effective_point_count' => 1,
        'effective_points' => [$coord + ['exact' => true]],
        'geometry' => $geometry,
        'visibility' => $geometry['visual']['visibility'] ?? null,
        'spawn_probe' => [
            'offsets_px' => [[0, 0], [-32, 0], [0, -32], [32, 0], [0, 32]],
            'note' => 'Static geometry only. C++ IsSpawnPointValid also depends on nearby live characters.',
        ],
        'nearest_standable' => $nearest,
        'alternatives' => $alternatives,
        'alternatives_search' => $searchInfo,
        'issues' => $issues,
        'verdict' => ai_placement_severity($issues),
    ];
}

/** @return array<int,array<string,mixed>> */
function ai_placement_all_warehouses(array $ctx): array
{
    $rows = $ctx['warehouses'] ?? ($ctx['world_objects']['warehouses'] ?? []);
    $out = [];
    foreach ($rows as $index => $row) {
        $x = ai_placement_numeric_int($row['x'] ?? ($row['PosX'] ?? null));
        $y = ai_placement_numeric_int($row['y'] ?? ($row['PosY'] ?? null));
        if ($x === null || $y === null) {
            continue;
        }
        $out[] = [
            'id' => (int)($row['id'] ?? ($row['ID'] ?? $index + 1)),
            'name' => (string)($row['name'] ?? ($row['Name'] ?? '')),
            'x' => $x,
            'y' => $y,
            'world_id' => isset($row['world_id']) ? (int)$row['world_id'] : (isset($row['WorldID']) ? (int)$row['WorldID'] : null),
            'order' => $index,
        ];
    }
    usort($out, static fn(array $a, array $b): int => $a['order'] <=> $b['order']);
    return $out;
}

/** @return array{x:float,y:float,r:float}|null */
function ai_placement_circle_from_two(array $a, array $b): array
{
    $x = ($a[0] + $b[0]) / 2;
    $y = ($a[1] + $b[1]) / 2;
    return ['x' => $x, 'y' => $y, 'r' => hypot($a[0] - $b[0], $a[1] - $b[1]) / 2];
}

/** @return array{x:float,y:float,r:float}|null */
function ai_placement_circle_from_three(array $a, array $b, array $c): ?array
{
    $d = 2 * ($a[0] * ($b[1] - $c[1]) + $b[0] * ($c[1] - $a[1]) + $c[0] * ($a[1] - $b[1]));
    if (abs($d) < 0.000001) {
        return null;
    }
    $aa = $a[0] ** 2 + $a[1] ** 2;
    $bb = $b[0] ** 2 + $b[1] ** 2;
    $cc = $c[0] ** 2 + $c[1] ** 2;
    $x = ($aa * ($b[1] - $c[1]) + $bb * ($c[1] - $a[1]) + $cc * ($a[1] - $b[1])) / $d;
    $y = ($aa * ($c[0] - $b[0]) + $bb * ($a[0] - $c[0]) + $cc * ($b[0] - $a[0])) / $d;
    return ['x' => $x, 'y' => $y, 'r' => hypot($a[0] - $x, $a[1] - $y)];
}

function ai_placement_circle_contains(array $circle, array $point, float $epsilon = 0.0001): bool
{
    return hypot($point[0] - $circle['x'], $point[1] - $circle['y']) <= $circle['r'] + $epsilon;
}

/**
 * Minimum enclosing circle of tile centers. This is used only to answer whether
 * one strict-radius zone owner can cover the whole static zone; it is not a
 * suggestion to move a warehouse or edit a map.
 *
 * @return array{x:float,y:float,r:float}|null
 */
function ai_placement_minimum_enclosing_circle(array $points): ?array
{
    $unique = [];
    foreach ($points as $point) {
        if (!is_array($point) || count($point) < 2 || !is_numeric($point[0]) || !is_numeric($point[1])) {
            continue;
        }
        $key = (string)(float)$point[0] . ',' . (string)(float)$point[1];
        $unique[$key] = [(float)$point[0], (float)$point[1]];
    }
    $pts = array_values($unique);
    $count = count($pts);
    if ($count === 0) {
        return null;
    }
    if ($count === 1) {
        return ['x' => $pts[0][0], 'y' => $pts[0][1], 'r' => 0.0];
    }
    // A fixed shuffle keeps the expected linear behavior of the nested
    // smallest-enclosing-circle algorithm without changing global RNG state.
    $seed = 0x4d525047;
    for ($i = $count - 1; $i > 0; $i--) {
        $seed = ($seed * 1103515245 + 12345) & 0x7fffffff;
        $j = $seed % ($i + 1);
        [$pts[$i], $pts[$j]] = [$pts[$j], $pts[$i]];
    }
    $circle = null;
    for ($i = 0; $i < $count; $i++) {
        $p = $pts[$i];
        if ($circle !== null && ai_placement_circle_contains($circle, $p)) {
            continue;
        }
        $circle = ['x' => $p[0], 'y' => $p[1], 'r' => 0.0];
        for ($j = 0; $j < $i; $j++) {
            $q = $pts[$j];
            if (ai_placement_circle_contains($circle, $q)) {
                continue;
            }
            $circle = ai_placement_circle_from_two($p, $q);
            for ($k = 0; $k < $j; $k++) {
                $r = $pts[$k];
                if (ai_placement_circle_contains($circle, $r)) {
                    continue;
                }
                $triangle = ai_placement_circle_from_three($p, $q, $r);
                if ($triangle !== null) {
                    $circle = $triangle;
                    continue;
                }
                // Collinear triple: the farthest pair supplies the circle.
                $choices = [
                    ai_placement_circle_from_two($p, $q),
                    ai_placement_circle_from_two($p, $r),
                    ai_placement_circle_from_two($q, $r),
                ];
                $best = null;
                foreach ($choices as $choice) {
                    if (ai_placement_circle_contains($choice, $p) && ai_placement_circle_contains($choice, $q) && ai_placement_circle_contains($choice, $r)
                        && ($best === null || $choice['r'] < $best['r'])) {
                        $best = $choice;
                    }
                }
                $circle = $best ?? ai_placement_circle_from_two($p, $q);
            }
        }
    }
    if ($circle === null) {
        return null;
    }
    // Recompute from the original set to remove small nested-loop drift.
    $radius = 0.0;
    foreach ($pts as $point) {
        $radius = max($radius, hypot($point[0] - $circle['x'], $point[1] - $circle['y']));
    }
    $circle['r'] = $radius;
    return $circle;
}

/** @return array<string, mixed> */
function ai_placement_zone(array $ctx, array $coord, string $kind): array
{
    $isWarehouse = $kind === 'warehouse';
    $engine = ai_game_rules_engine();
    $wantedTile = (int)($engine['zone_tiles'][$isWarehouse ? 'shop' : 'quest_board'] ?? ($isWarehouse ? 29 : 21));
    $radius = (int)($engine[$isWarehouse ? 'warehouse_radius_px' : 'quest_board_radius_px'] ?? ($isWarehouse ? 320 : 200));
    $strictRange = (bool)($engine[$isWarehouse ? 'warehouse_range_strict' : 'quest_board_range_strict'] ?? true);
    $issues = [];
    $geometry = ai_placement_geometry($ctx, $coord['x'], $coord['y']);
    if (!$geometry['in_bounds']) {
        $issues[] = ai_placement_issue('placement_out_of_bounds', 'Центр зоны находится вне карты.', 'error');
    }
    $warehouses = ai_placement_all_warehouses($ctx);
    $boards = $ctx['quest_boards_all'] ?? ($ctx['world_objects']['quest_boards'] ?? []);
    usort($boards, static fn(array $a, array $b): int => (int)($a['id'] ?? ($a['ID'] ?? 0)) <=> (int)($b['id'] ?? ($b['ID'] ?? 0)));
    $components = ai_placement_components(ai_placement_special_tiles($ctx, $wantedTile, true, true));
    $nearest = null;
    $nearestDistance = PHP_INT_MAX;
    $containing = null;
    foreach ($components as $component) {
        $best = PHP_INT_MAX;
        foreach ($component as [$tx, $ty]) {
            $d2 = (($tx * 32 + 16) - $coord['x'])**2 + (($ty * 32 + 16) - $coord['y'])**2;
            $best = min($best, $d2);
            if (in_array([$tx, $ty], [[$coord['tile_x'], $coord['tile_y']]], true)) {
                $containing = $component;
            }
        }
        if ($best < $nearestDistance) {
            $nearestDistance = $best;
            $nearest = $component;
        }
    }
    $selected = $containing ?? $nearest;
    $selectedDistance = $containing !== null ? 0.0 : $nearestDistance;
    $contextKey = $isWarehouse ? 'warehouses_complete' : 'quest_boards_complete';
    $contextComplete = (bool)($ctx['zone_context'][$contextKey] ?? true);
    if ($selected === null) {
        $issues[] = ai_placement_issue($isWarehouse ? 'warehouse_zone_not_found' : 'quest_board_zone_not_found', 'На карте не найдены тайлы зоны для этого объекта.', 'warn');
        return [
            'kind' => $kind,
            'coordinates' => $coord,
            'zone' => ['tile_count' => 0, 'tiles' => [], 'context_complete' => $contextComplete, 'selection_distance_px' => null],
            'issues' => $issues,
            'verdict' => ai_placement_severity($issues),
        ];
    }
    if (!$contextComplete) {
        $issues[] = ai_placement_issue('zone_owner_context_incomplete', 'Контекст владельцев zones неполный из-за прав доступа или отсутствия таблицы БД; uncovered/ambiguous owner checks пропущены.', 'warn');
    }

    $uncovered = [];
    $ambiguous = [];
    $wrongOwner = [];
    $zoneTiles = [];
    foreach ($selected as [$tx, $ty]) {
        $x = $tx * 32 + 16;
        $y = $ty * 32 + 16;
        $matching = [];
        if ($isWarehouse) {
            foreach ($warehouses as $warehouse) {
                $distance = hypot($warehouse['x'] - $x, $warehouse['y'] - $y);
                // GetWarehouse uses strict < 320 and deliberately has no
                // WorldID filter in the authoritative server source.
                if ($strictRange ? $distance < $radius : $distance <= $radius) {
                    $matching[] = $warehouse;
                }
            }
        } else {
            // GetBoardByPos also iterates the global std::map, ordered by ID.
            foreach ($boards as $index => $board) {
                $bx = ai_placement_numeric_int($board['x'] ?? ($board['PosX'] ?? null));
                $by = ai_placement_numeric_int($board['y'] ?? ($board['PosY'] ?? null));
                if ($bx !== null && $by !== null && ($strictRange ? hypot($bx - $x, $by - $y) < $radius : hypot($bx - $x, $by - $y) <= $radius)) {
                    $matching[] = ['id' => (int)($board['id'] ?? ($board['ID'] ?? $index + 1)), 'x' => $bx, 'y' => $by, 'world_id' => $board['world_id'] ?? ($board['WorldID'] ?? null)];
                }
            }
        }
        $owner = $matching[0]['id'] ?? null;
        $targetId = (int)($coord['id'] ?? 0);
        $item = ai_placement_coordinate_view($x, $y) + [
            'owner_id' => $owner,
            'matching_ids' => array_map(static fn(array $w): int => (int)$w['id'], $matching),
            'distance_to_target_px' => $targetId > 0 ? round(hypot($coord['x'] - $x, $coord['y'] - $y), 3) : null,
        ];
        $zoneTiles[] = $item;
        if ($contextComplete && $matching === []) {
            $uncovered[] = $item;
        }
        if ($contextComplete && count($matching) > 1) {
            $ambiguous[] = $item;
        }
        if ($contextComplete && $targetId > 0 && $owner !== null && $owner !== $targetId) {
            $wrongOwner[] = $item;
        }
    }
    if ($uncovered !== []) {
        $issues[] = ai_placement_issue($isWarehouse ? 'warehouse_uncovered_zone_tiles' : 'quest_board_uncovered_zone_tiles', 'В зоне есть тайлы без склада/доски в радиусе: ' . count($uncovered) . '.', 'warn', null, ['tiles' => array_slice($uncovered, 0, 100)]);
    }
    if ($ambiguous !== []) {
        $issues[] = ai_placement_issue('zone_ambiguous_tiles', 'Для тайлов зоны найдено несколько объектов; сервер выберет первый.', 'warn', null, ['tiles' => array_slice($ambiguous, 0, 100)]);
    }
    if ($wrongOwner !== []) {
        $issues[] = ai_placement_issue('zone_wrong_owner_tiles', 'Часть тайлов зоны относится к другому объекту по порядку find_if.', 'warn', null, ['tiles' => array_slice($wrongOwner, 0, 100)]);
    }

    $maxPairDistance = 0.0;
    $maxPair = null;
    // Exhaustive pair scan is intentional: sampling can miss the extreme pair
    // and incorrectly approve a proposed warehouse shift.
    foreach ($zoneTiles as $a) {
        foreach ($zoneTiles as $b) {
            $d = hypot($a['x'] - $b['x'], $a['y'] - $b['y']);
            if ($d > $maxPairDistance) {
                $maxPairDistance = $d;
                $maxPair = [$a, $b];
            }
        }
    }
    $circlePoints = array_map(static fn(array $tile): array => [$tile['x'], $tile['y']], $zoneTiles);
    $circle = ai_placement_minimum_enclosing_circle($circlePoints);
    $coverRadius = $circle['r'] ?? null;
    // The server comparison is strict (<), so a minimum radius exactly equal
    // to the limit is not sufficient either.
    $singleCenterPossible = $coverRadius !== null && ($strictRange ? $coverRadius < $radius - 0.0001 : $coverRadius <= $radius + 0.0001);
    if (!$singleCenterPossible) {
        $issues[] = ai_placement_issue('zone_single_center_cannot_cover', 'Одна строго ограниченная зона радиуса не может покрыть все центры тайлов этой zones; нужен другой центр/зона или серверный пересмотр.', 'warn', null, [
            'max_pair_distance_px' => round($maxPairDistance, 3),
            'required_radius_px' => $coverRadius !== null ? round($coverRadius, 3) : null,
            'allowed_radius_px' => $radius,
            'strict_comparison' => $strictRange,
            'pair' => $maxPair,
        ]);
    }
    return [
        'kind' => $kind,
        'coordinates' => $coord,
        'radius_px' => $radius,
        'radius_tiles' => round($radius / 32, 3),
        'range_comparison' => $strictRange ? 'strict_<' : 'inclusive_<=',
        'zone' => [
            'tile_count' => count($zoneTiles),
            'selection_distance_px' => $selectedDistance !== null && $selectedDistance !== PHP_INT_MAX ? round(sqrt($selectedDistance), 3) : null,
            'selected_contains_center_tile' => $containing !== null,
            'context_complete' => $contextComplete,
            'uncovered_count' => $contextComplete ? count($uncovered) : null,
            'ambiguous_count' => $contextComplete ? count($ambiguous) : null,
            'wrong_owner_count' => $contextComplete ? count($wrongOwner) : null,
            'uncovered_tiles' => array_slice($uncovered, 0, 100),
            'uncovered_tile_coordinates' => array_map(static fn(array $tile): array => $tile['tile'], array_slice($uncovered, 0, 100)),
            'ambiguous_tiles' => array_slice($ambiguous, 0, 100),
            'ambiguous_tile_coordinates' => array_map(static fn(array $tile): array => $tile['tile'], array_slice($ambiguous, 0, 100)),
            'wrong_owner_tiles' => array_slice($wrongOwner, 0, 100),
            'wrong_owner_tile_coordinates' => array_map(static fn(array $tile): array => $tile['tile'], array_slice($wrongOwner, 0, 100)),
            'tiles' => array_slice($zoneTiles, 0, 250),
            'tiles_truncated' => count($zoneTiles) > 250,
            'single_center_possible' => $singleCenterPossible,
            'coverage_model' => 'minimum enclosing circle of tile centers; ' . ($strictRange ? 'strict < radius' : 'inclusive <= radius') . '; live player positions not simulated',
            'minimum_enclosing_circle' => $circle === null ? null : ['center_px' => [$circle['x'], $circle['y']], 'radius_px' => round($circle['r'], 3)],
            'max_pair_distance_px' => round($maxPairDistance, 3),
        ],
        'warehouses_considered' => $warehouses,
        'zone_objects_considered' => $isWarehouse ? $warehouses : $boards,
        'geometry' => $geometry,
        'issues' => $issues,
        'verdict' => ai_placement_severity($issues),
    ];
}

/** @return array<string, mixed> */
function ai_placement_check_context(array $ctx, string $kind, array $input): array
{
    $coord = ai_placement_normalize_coordinate($input);
    if (!$coord['ok']) {
        return ['ok' => false] + $coord;
    }
    $kind = match ($kind) {
        'quest', 'quest_bot', 'bots_quest' => 'quest_bot',
        'npc', 'bots_npc' => 'npc',
        'mob', 'mobs', 'bots_mobs' => 'mob',
        'shop', 'warehouse', 'warehouses' => 'warehouse',
        'quest_board', 'quest_boards' => 'quest_board',
        'point', 'aether', 'world_swap', 'dungeon' => 'point',
        default => $kind,
    };
    if (!in_array($kind, ['npc', 'quest_bot', 'mob', 'warehouse', 'quest_board', 'point'], true)) {
        return ['ok' => false, 'code' => 'unsupported_placement_kind', 'message' => 'Unsupported placement kind: ' . $kind, 'hint' => 'Используйте npc, quest_bot, mob, warehouse, quest_board или point.'];
    }
    $coord['id'] = isset($input['id']) ? (int)$input['id'] : 0;
    if ($kind === 'mob') {
        $radius = isset($input['radius']) ? ai_placement_numeric_int($input['radius']) : null;
        if (isset($input['radius']) && $radius === null) {
            return ['ok' => false, 'code' => 'invalid_radius', 'message' => 'Radius должен быть целым числом пикселей.', 'hint' => 'Например: {"radius":800}.'];
        }
        $result = ai_placement_mob($ctx, $coord, $radius);
    } elseif ($kind === 'warehouse' || $kind === 'quest_board') {
        $result = ai_placement_zone($ctx, $coord, $kind);
    } else {
        $result = ai_placement_exact_point($ctx, $coord, $kind);
    }
    $result['ok'] = true;
    $result['map'] = ['sha256' => $ctx['sha256'], 'width_tiles' => $ctx['width'], 'height_tiles' => $ctx['height'], 'width_px' => $ctx['width'] * 32, 'height_px' => $ctx['height'] * 32];
    $result['coordinate_units'] = ['px' => 'world pixels', 'tile' => 'tile indices', 'tile_center_formula' => 'tile * 32 + 16'];
    $result['server_semantics'] = [
        'source_commit' => ai_game_rules_engine()['source_commit'] ?? 'unknown',
        'spawn_block_mask' => ai_game_rules_engine()['spawn_block_mask']['value'] ?? 7,
        'static_geometry_only' => true,
        'live_characters_and_rng' => 'not simulated',
    ];
    return $result;
}

/** Load all warehouses in the DB result order used by the server deque. */
function ai_placement_load_warehouses(?mysqli $db, array $worldObjects, string $role, ?array $guestPages, ?bool &$complete = null): array
{
    $complete = true;
    $fallback = $worldObjects['warehouses'] ?? [];
    if ($db === null) {
        // A world-only fallback cannot prove global first-match ownership.
        $complete = false;
        return $fallback;
    }
    try {
        if (function_exists('ai_table_exists') && !ai_table_exists($db, 'tw_warehouses')) {
            $complete = false;
            return $fallback;
        }
        if (function_exists('ai_can_read_resource') && !ai_can_read_resource('warehouses', $role, $guestPages)) {
            $complete = false;
            return $fallback;
        }
        // The authoritative C++ query is SELECT * without ORDER BY and stores
        // rows in a deque. Do not invent an ID sort for owner selection.
        $res = $db->query('SELECT ID, Name, PosX, PosY, WorldID FROM tw_warehouses');
        $rows = [];
        while ($res && ($row = $res->fetch_assoc())) {
            $rows[] = [
                'id' => (int)$row['ID'], 'name' => (string)$row['Name'],
                'x' => (int)$row['PosX'], 'y' => (int)$row['PosY'],
                'world_id' => (int)$row['WorldID'],
            ];
        }
        return $rows;
    } catch (Throwable) {
        $complete = false;
        return $fallback;
    }
}

/** Load global quest boards; CQuestsBoard::Data() is an ID-ordered std::map. */
function ai_placement_load_quest_boards(?mysqli $db, array $worldObjects, string $role, ?array $guestPages, ?bool &$complete = null): array
{
    $complete = true;
    $fallback = $worldObjects['quest_boards'] ?? [];
    if ($db === null) {
        $complete = false;
        return $fallback;
    }
    try {
        if (function_exists('ai_table_exists') && !ai_table_exists($db, 'tw_quest_boards')) {
            $complete = false;
            return $fallback;
        }
        if (function_exists('ai_can_read_resource') && !ai_can_read_resource('quest_boards', $role, $guestPages)) {
            $complete = false;
            return $fallback;
        }
        $res = $db->query('SELECT ID, Name, PosX, PosY, WorldID FROM tw_quest_boards ORDER BY ID ASC');
        $rows = [];
        while ($res && ($row = $res->fetch_assoc())) {
            $rows[] = [
                'id' => (int)$row['ID'], 'name' => (string)$row['Name'],
                'x' => (int)$row['PosX'], 'y' => (int)$row['PosY'],
                'world_id' => (int)$row['WorldID'],
            ];
        }
        return $rows;
    } catch (Throwable) {
        $complete = false;
        return $fallback;
    }
}

/**
 * Load and cache one map context for REST/MCP and validation callers.
 * The raw bytes stay inside the context and are never returned to clients.
 */
function ai_placement_load_context(?mysqli $db, ?int $worldId, ?string $rawPath, string $role, ?array $guestPages): array
{
    if (!function_exists('ai_map_load_bytes')) {
        throw new RuntimeException('Map loader is not initialized.');
    }
    $loaded = ai_map_load_bytes($db, $worldId, $rawPath);
    if (empty($loaded['available']) || !is_string($loaded['bytes'])) {
        return [
            'available' => false,
            'reason' => $loaded['reason'] ?? 'Файл карты не найден на сервере',
            'world' => $loaded['world'] ?? null,
            'world_id' => $worldId,
            'path' => $rawPath,
        ];
    }
    $effectiveWorldId = $worldId ?? (isset($loaded['world']['ID']) ? (int)$loaded['world']['ID'] : null);
    $worldObjects = ai_map_load_world_objects($db, $effectiveWorldId, $role, $guestPages);
    $warehousesComplete = true;
    $questBoardsComplete = true;
    $warehouses = ai_placement_load_warehouses($db, $worldObjects, $role, $guestPages, $warehousesComplete);
    $questBoardsAll = ai_placement_load_quest_boards($db, $worldObjects, $role, $guestPages, $questBoardsComplete);
    $ctx = ai_placement_context_from_bytes($loaded['bytes'], $worldObjects, $warehouses);
    $ctx['quest_boards_all'] = $questBoardsAll;
    $ctx['zone_context'] = [
        'warehouses_complete' => $warehousesComplete,
        'quest_boards_complete' => $questBoardsComplete,
    ];
    $ctx['available'] = true;
    $ctx['world'] = $loaded['world'];
    $ctx['world_id'] = $effectiveWorldId;
    $ctx['path'] = $rawPath;
    $ctx['source'] = $loaded['source'] ?? null;
    return $ctx;
}

/** @return array<string, mixed> */
function ai_placement_unavailable(array $loaded): array
{
    $warning = ai_placement_issue('placement_map_unavailable', (string)($loaded['reason'] ?? 'Карта недоступна; проверка placements пропущена.'), 'warn', null, [
        'suggested_fix' => 'Настройте maps_dir/map-api или укажите доступный relative path карты.',
    ]);
    return [
        'ok' => true,
        'available' => false,
        'verdict' => 'warn',
        'world_id' => $loaded['world_id'] ?? null,
        'issues' => [$warning],
        'results' => [],
    ];
}

/** @return array<string, mixed> */
function ai_placement_request(?mysqli $db, ?int $worldId, ?string $rawPath, string $role, ?array $guestPages, array $input): array
{
    try {
        $ctx = ai_placement_load_context($db, $worldId, $rawPath, $role, $guestPages);
    } catch (Throwable $e) {
        return ['ok' => false, 'code' => 'map_parse_error', 'error' => 'Не удалось разобрать карту.', 'message_ru' => 'Не удалось разобрать карту.', 'hint' => 'Проверьте DDNet v4 map file и права чтения.'];
    }
    if (empty($ctx['available'])) {
        return ai_placement_unavailable($ctx);
    }
    $kind = (string)($input['kind'] ?? ($input['resource'] ?? 'point'));
    $result = ai_placement_check_context($ctx, $kind, $input);
    if (empty($result['ok'])) {
        return $result;
    }
    $result['available'] = true;
    $result['world_id'] = $ctx['world_id'];
    $result['world'] = $ctx['world'];
    $result['source'] = $ctx['source'];
    return $result;
}

/** Parse a world ID without rejecting the built-in world ID 0. */
function ai_placement_parse_world_id(mixed $value): ?int
{
    if (is_int($value)) {
        return $value >= 0 && $value <= 2147483647 ? $value : null;
    }
    if (!is_string($value) || preg_match('/^\d+$/D', $value) !== 1) {
        return null;
    }
    $normalized = ltrim($value, '0');
    if ($normalized === '') {
        return 0;
    }
    if (strlen($normalized) > 10) {
        return null;
    }
    $id = filter_var($normalized, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1, 'max_range' => 2147483647]]);
    return $id === false ? null : $id;
}

/** @return array<string, mixed> */
function ai_placement_target_from_input(array $input, ?int $defaultWorldId = null, ?string $defaultPath = null): array
{
    $world = $input['world_id'] ?? ($input['world'] ?? ($input['WorldID'] ?? $defaultWorldId));
    $worldId = null;
    if ($world !== null && $world !== '') {
        $worldId = ai_placement_parse_world_id($world);
        if ($worldId === null) {
            throw new CrInputError('Некорректный ID мира.', 400, ['code' => 'invalid_world_id', 'field' => 'world_id']);
        }
    }
    $path = $input['path'] ?? $defaultPath;
    $path = is_string($path) && trim($path) !== '' ? trim($path) : null;
    if ($worldId === null && $path === null) {
        throw new CrInputError('Укажите world_id или relative path карты.', 400, ['code' => 'missing_map_target', 'field' => 'world_id']);
    }
    return [$worldId, $path];
}

/**
 * Check up to 200 independent points. A bad point is represented in results;
 * it does not prevent the remaining points from being audited.
 *
 * @return array<string, mixed>
 */
function ai_placement_batch_request(?mysqli $db, string $role, ?array $guestPages, array $points, ?int $defaultWorldId = null, ?string $defaultPath = null): array
{
    if (!is_array($points) || !array_is_list($points) || $points === []) {
        throw new CrInputError('Поле points должно быть непустым массивом.', 400, ['code' => 'empty_points', 'field' => 'points']);
    }
    if (count($points) > AI_PLACEMENT_MAX_BATCH) {
        throw new CrInputError('За один вызов можно проверить не более 200 точек.', 400, ['code' => 'too_many_points', 'field' => 'points', 'max' => AI_PLACEMENT_MAX_BATCH]);
    }
    $contexts = [];
    $results = [];
    $summary = ['ok' => 0, 'info' => 0, 'warn' => 0, 'error' => 0];
    foreach ($points as $index => $point) {
        if (!is_array($point)) {
            $results[] = ['point_index' => $index, 'ok' => false, 'code' => 'invalid_point', 'message' => 'Каждая точка должна быть объектом.', 'verdict' => 'error'];
            $summary['error']++;
            continue;
        }
        try {
            [$worldId, $path] = ai_placement_target_from_input($point, $defaultWorldId, $defaultPath);
            $key = ($worldId ?? 'path') . '|' . (string)$path;
            if (!array_key_exists($key, $contexts)) {
                $contexts[$key] = ai_placement_load_context($db, $worldId, $path, $role, $guestPages);
            }
            $ctx = $contexts[$key];
            if (empty($ctx['available'])) {
                $unavailable = ai_placement_unavailable($ctx);
                $result = ['point_index' => $index, 'ok' => true, 'available' => false, 'verdict' => 'warn', 'issues' => $unavailable['issues'], 'world_id' => $worldId];
            } else {
                $kind = (string)($point['kind'] ?? ($point['resource'] ?? 'point'));
                $result = ai_placement_check_context($ctx, $kind, $point);
                $result['point_index'] = $index;
                $result['world_id'] = $ctx['world_id'];
                if (empty($result['ok'])) {
                    $result['verdict'] = 'error';
                }
            }
        } catch (Throwable $e) {
            $result = ['point_index' => $index, 'ok' => false, 'code' => 'placement_request_error', 'message' => $e->getMessage(), 'message_ru' => $e->getMessage(), 'verdict' => 'error'];
        }
        $verdict = (string)($result['verdict'] ?? 'error');
        $summary[$verdict] = ($summary[$verdict] ?? 0) + 1;
        $results[] = $result;
    }
    return ['ok' => true, 'available' => true, 'count' => count($results), 'results' => $results, 'summary' => $summary, 'max_points' => AI_PLACEMENT_MAX_BATCH];
}

/** @return array<string, mixed> */
function ai_placement_audit_request(?mysqli $db, int $worldId, string $role, ?array $guestPages): array
{
    try {
        $ctx = ai_placement_load_context($db, $worldId, null, $role, $guestPages);
    } catch (Throwable $e) {
        return ['ok' => false, 'code' => 'map_parse_error', 'error' => 'Не удалось разобрать карту мира.', 'message_ru' => 'Не удалось разобрать карту мира.'];
    }
    if (empty($ctx['available'])) {
        return ai_placement_unavailable($ctx);
    }
    $objects = $ctx['world_objects'];
    $points = [];
    $add = static function (string $kind, array $row, string $xKey, string $yKey, ?string $radiusKey = null) use (&$points): void {
        $x = ai_placement_numeric_int($row[$xKey] ?? ($row['x'] ?? null));
        $y = ai_placement_numeric_int($row[$yKey] ?? ($row['y'] ?? null));
        if ($x === null || $y === null) {
            return;
        }
        $point = ['kind' => $kind, 'id' => (int)($row['id'] ?? ($row['ID'] ?? 0)), 'px' => [$x, $y]];
        if ($radiusKey !== null && isset($row[$radiusKey])) {
            $point['radius'] = (int)$row[$radiusKey];
        }
        $points[] = $point;
    };
    foreach (($objects['npcs'] ?? []) as $row) {
        $add('npc', $row, 'x', 'y');
    }
    foreach (($objects['quest_bots'] ?? []) as $row) {
        $add('quest_bot', $row, 'x', 'y');
    }
    foreach (($objects['mobs'] ?? []) as $row) {
        $add('mob', $row, 'x', 'y', 'radius');
    }
    foreach (($objects['warehouses'] ?? []) as $row) {
        $add('warehouse', $row, 'x', 'y');
    }
    foreach (($objects['quest_boards'] ?? []) as $row) {
        $add('quest_board', $row, 'x', 'y');
    }
    foreach (($objects['aethers'] ?? []) as $row) {
        $add('point', $row, 'x', 'y');
    }
    foreach (($objects['world_swaps'] ?? []) as $row) {
        $add('point', $row, 'x', 'y');
    }
    foreach (($objects['dungeons'] ?? []) as $row) {
        $add('point', $row, 'x', 'y');
    }

    // Use one loaded context for the whole world, not one parse per record.
    $results = [];
    $issues = [];
    $summary = ['ok' => 0, 'info' => 0, 'warn' => 0, 'error' => 0];
    $byKind = [];
    foreach ($points as $index => $point) {
        $input = $point;
        $input['world_id'] = $worldId;
        $result = ai_placement_check_context($ctx, $point['kind'], $input);
        $result['object_type'] = $point['kind'];
        $result['object_id'] = $point['id'];
        $result['world_id'] = $worldId;
        $verdict = (string)($result['verdict'] ?? 'error');
        $summary[$verdict] = ($summary[$verdict] ?? 0) + 1;
        $byKind[$point['kind']] = ($byKind[$point['kind']] ?? 0) + 1;
        foreach (($result['issues'] ?? []) as $issue) {
            $issue['object_type'] = $point['kind'];
            $issue['object_id'] = $point['id'];
            $issue['world_id'] = $worldId;
            $issues[] = $issue;
        }
        $results[] = $result;
    }
    return [
        'ok' => true,
        'available' => true,
        'world_id' => $worldId,
        'world' => $ctx['world'],
        'map' => ['sha256' => $ctx['sha256'], 'width_tiles' => $ctx['width'], 'height_tiles' => $ctx['height']],
        'source_commit' => ai_game_rules_engine()['source_commit'] ?? 'unknown',
        'counts' => ['total' => count($points), 'by_kind' => $byKind, 'verdicts' => $summary],
        'summary' => $summary,
        'issues' => $issues,
        'results' => $results,
        'caveats' => [
            'reachability' => 'C3 is deferred: switch doors are treated as closed and teleports are allowed paths, but no reachability graph or path length is claimed.',
            'live_spawn' => 'NPC/mob spawn also depends on live characters and RNG.',
        ],
    ];
}
