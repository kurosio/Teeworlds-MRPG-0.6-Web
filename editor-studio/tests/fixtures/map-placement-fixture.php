<?php
declare(strict_types=1);

/**
 * Fixture: synthetic maps for the visual-aware placement model.
 *
 * The shapes mirror the real bug report: a shop interior where a spot is free for
 * the physics engine but the FRONT tile layer (crates/decor) is drawn over the
 * character, so an NPC put there is half hidden. The fixture returns a list of
 * `label => result` pairs; every check is a plain array so the caller (JS or PHP)
 * can assert on it without a database or a real .map file.
 *
 * @return array<string, mixed>
 */
function ai_map_placement_fixture_run(): array
{
    require_once __DIR__ . '/../../api/ai-schema.php';
    require_once __DIR__ . '/../../api/game-rules.php';
    require_once __DIR__ . '/../../api/map-analysis.php';

    $w = 24;
    $h = 14;

    // 1. Interior: solid border, solid floor row 12, free interior 1..11.
    $game = str_repeat("\x00", $w * $h);
    for ($x = 0; $x < $w; $x++) {
        for ($y = 0; $y < $h; $y++) {
            $isBorder = $x === 0 || $y === 0 || $x === $w - 1 || $y === $h - 1 || $y === 12;
            if ($isBorder) {
                $game[$y * $w + $x] = "\x01";
            }
        }
    }
    // 2. Front layer: a 2x2 crate stack standing on the floor at columns 4..5.
    $front = str_repeat("\x00", $w * $h);
    foreach ([[4, 11], [5, 11], [4, 10], [5, 10]] as [$cx, $cy]) {
        $front[$cy * $w + $cx] = "\x0e"; // decor tile id 14 (non-colliding furniture)
    }
    // 2b. A single front tile on the feet row only (grass/moss at the boots):
    //     visible blocker for the body? no - a low-penalty case, not `hidden`.
    $front[11 * $w + 20] = "\x0e";

    // 3. A foreground visual tile layer paints columns 10..11 (canvas wall art).
    $fgMask = str_repeat("\x00", $w * $h);
    foreach ([10, 11] as $cx) {
        $fgMask[11 * $w + $cx] = "\x01";
        $fgMask[10 * $w + $cx] = "\x01";
    }
    $bgMask = str_repeat("\x00", $w * $h);
    for ($x = 1; $x < $w - 1; $x++) {
        $bgMask[11 * $w + $x] = "\x01"; // painted floor
    }

    // 4. A foreground DOODAD layer (grass/leaves) paints the body of column 17: small
    //    transparent sprites - decoration at the feet, never a reason to call a spot hidden.
    $sparseMask = str_repeat("\x00", $w * $h);
    foreach ([10, 11] as $cy) {
        $sparseMask[$cy * $w + 17] = "\x01";
    }

    $visMask = str_repeat("\x00", $w * $h);
    $geometry = ai_map_scan_geometry($w, $h, $game, $front, $visMask);
    $decor = ai_map_build_decor_map($front, $fgMask, $bgMask, $w, $h, $sparseMask);

    $parsed = [
        'game' => ['width' => $w, 'height' => $h, 'layer_index' => 1],
        'game_tiles' => $game,
        'front_tiles' => $front,
        'switch_tiles' => null,
        'switch' => null,
        'tele_tiles' => null,
        'tele' => null,
        'speedup_tiles' => null,
        'layers' => [],
        'tables' => [],
        'info' => ['settings' => ['zones' => [], 'texts' => [], 'action_zones' => []]],
        'images' => [],
        'sha256' => 'fixture',
    ];
    $static = [
        'parsed' => $parsed,
        'vis' => ['vis_mask' => $visMask, 'fg_mask' => $fgMask, 'sparse_mask' => $sparseMask, 'bg_mask' => $bgMask],
        'geom' => $geometry,
        'decor' => $decor,
    ];
    $world = ai_map_placement_world($parsed, $static);

    $inspect = static function (int $tx, int $ty) use ($parsed, $static): array {
        return ai_map_inspect_point(
            '',
            $parsed,
            $static,
            [],
            [],
            [],
            [],
            [],
            $tx * 32 + 16,
            $ty * 32 + 16,
            1 << 20,
            ['kind' => 'npc']
        );
    };

    $behindCrates = $inspect(5, 11);
    $underForeground = $inspect(10, 11);
    $cleanFloor = $inspect(15, 11);
    $midAir = $inspect(15, 6);
    $inWall = $inspect(0, 6);
    $feetDecor = $inspect(20, 11);
    $sparseBody = $inspect(17, 11);

    $codes = static function (array $point): array {
        $out = [];
        foreach (($point['placement']['issues'] ?? []) as $issue) {
            $out[] = (string)($issue['code'] ?? '');
        }
        return array_values(array_unique($out));
    };

    $searchBox = ai_map_placement_search($world, [
        'bbox' => ['tx0' => 2, 'ty0' => 9, 'tx1' => 20, 'ty1' => 11],
        'width' => 1,
        'height' => 2,
        'limit' => 5,
        'clearance' => 2,
    ]);

    // The same model through placement_check (server collision + decor visibility).
    require_once __DIR__ . '/../../api/placement.php';
    $ctx = [
        'width' => $w,
        'height' => $h,
        'parsed' => $parsed,
        'decor' => $decor['mask'],
        'placement_world' => $world,
        'world_objects' => [],
        'warehouses' => [],
        'sha256' => 'fixture',
    ];
    $checkBehindCrates = ai_placement_exact_point($ctx, ai_placement_normalize_coordinate(['tile' => [5, 11]]), 'npc');
    $checkClean = ai_placement_exact_point($ctx, ai_placement_normalize_coordinate(['tile' => [15, 11]]), 'npc');
    $checkFeetDecor = ai_placement_exact_point($ctx, ai_placement_normalize_coordinate(['tile' => [20, 11]]), 'npc');

    return [
        'decor' => [
            'sparse_tile_cells' => $decor['sparse_tile_cells'],
            'sparse_bit' => ord($decor['mask'][10 * $w + 17]) & AI_DECOR_SPARSE_TILES,
            'front_tile_cells' => $decor['front_tile_cells'],
            'foreground_tile_cells' => $decor['foreground_tile_cells'],
            'background_tile_cells' => $decor['background_tile_cells'],
            'crate_bit' => ord($decor['mask'][11 * $w + 4]) & AI_DECOR_FRONT_TILE,
            'fg_bit' => ord($decor['mask'][11 * $w + 10]) & AI_DECOR_FG_TILES,
            'bg_bit' => ord($decor['mask'][11 * $w + 2]) & AI_DECOR_BG_TILES,
        ],
        'behind_crates' => [
            'front_tile' => $behindCrates['front_tile'],
            'collision_safe' => $behindCrates['collision_safe'],
            'safe_for_placement' => $behindCrates['safe_for_placement'],
            'visual_visibility' => $behindCrates['visual_visibility'],
            'verdict' => $behindCrates['placement']['verdict'],
            'score' => $behindCrates['placement']['score'],
            'codes' => $codes($behindCrates),
            'front_cells' => $behindCrates['placement']['coverage']['front_layer_cells'],
            'nearest' => $behindCrates['terrain_context']['nearest_standable_point'],
            'candidates' => $behindCrates['placement']['candidates'],
        ],
        'under_foreground' => [
            'safe_for_placement' => $underForeground['safe_for_placement'],
            'verdict' => $underForeground['placement']['verdict'],
            'visual_visibility' => $underForeground['visual_visibility'],
            'codes' => $codes($underForeground),
            'best_candidate' => $underForeground['placement']['candidates'][0] ?? null,
        ],
        'clean_floor' => [
            'safe_for_placement' => $cleanFloor['safe_for_placement'],
            'verdict' => $cleanFloor['placement']['verdict'],
            'score' => $cleanFloor['placement']['score'],
            'visual_visibility' => $cleanFloor['visual_visibility'],
            'standable_clear' => $cleanFloor['terrain_context']['standable_clear'],
            'codes' => $codes($cleanFloor),
        ],
        'feet_decor' => [
            'front_tile' => $feetDecor['front_tile'],
            'safe_for_placement' => $feetDecor['safe_for_placement'],
            'verdict' => $feetDecor['placement']['verdict'],
            'score' => $feetDecor['placement']['score'],
            'visual_visibility' => $feetDecor['visual_visibility'],
            'codes' => $codes($feetDecor),
            'body_cells' => $feetDecor['placement']['coverage']['front_layer_body_cells'],
            'clear' => $feetDecor['placement']['coverage']['clear'],
        ],
        'sparse_body' => [
            'safe_for_placement' => $sparseBody['safe_for_placement'],
            'verdict' => $sparseBody['placement']['verdict'],
            'score' => $sparseBody['placement']['score'],
            'visual_visibility' => $sparseBody['visual_visibility'],
            'codes' => $codes($sparseBody),
            'clear' => $sparseBody['placement']['coverage']['clear'],
            'sparse_cells' => $sparseBody['placement']['coverage']['sparse_decor_cells'],
        ],
        'front_layer_rule' => [
            'rendered_when_has_image' => ai_map_front_layer_rendered([
                'front' => ['layer_index' => 5],
                'layers' => [['index' => 5, 'image_index' => 3]],
            ]),
            'not_rendered_without_image' => ai_map_front_layer_rendered([
                'front' => ['layer_index' => 5],
                'layers' => [['index' => 5, 'image_index' => -1]],
            ]),
            'no_front_layer' => ai_map_front_layer_rendered(['front' => null, 'layers' => []]),
        ],
        'mid_air' => [
            'safe_for_placement' => $midAir['safe_for_placement'],
            'verdict' => $midAir['placement']['verdict'],
            'codes' => $codes($midAir),
        ],
        'in_wall' => [
            'safe_for_placement' => $inWall['safe_for_placement'],
            'verdict' => $inWall['placement']['verdict'],
            'codes' => $codes($inWall),
        ],
        'placement_check' => [
            'covered' => [
                'verdict' => $checkBehindCrates['verdict'],
                'visibility' => $checkBehindCrates['visibility'],
                'codes' => array_values(array_unique(array_map(
                    static fn(array $issue): string => (string)($issue['code'] ?? ''),
                    $checkBehindCrates['issues']
                ))),
                'nearest' => $checkBehindCrates['nearest_standable'],
                'alternatives' => array_map(
                    static fn(array $c): array => [$c['tile_x'], $c['tile_y'], $c['verdict'], $c['coverage']['clear']],
                    $checkBehindCrates['alternatives']
                ),
            ],
            'feet_decor' => [
                'verdict' => $checkFeetDecor['verdict'],
                'visibility' => $checkFeetDecor['visibility'],
                'codes' => array_values(array_unique(array_map(
                    static fn(array $issue): string => (string)($issue['code'] ?? ''),
                    $checkFeetDecor['issues']
                ))),
            ],
            'clean' => [
                'verdict' => $checkClean['verdict'],
                'visibility' => $checkClean['visibility'],
                'codes' => array_values(array_unique(array_map(
                    static fn(array $issue): string => (string)($issue['code'] ?? ''),
                    $checkClean['issues']
                ))),
            ],
        ],
        'search' => [
            'scanned' => $searchBox['scanned'],
            'complete' => $searchBox['complete'],
            'rejected' => $searchBox['rejected'],
            'count' => count($searchBox['candidates']),
            'first' => $searchBox['candidates'][0] ?? null,
            'all_clear' => array_reduce(
                $searchBox['candidates'],
                static fn(bool $ok, array $c): bool => $ok && $c['coverage']['clear'] && $c['verdict'] !== 'invalid',
                true
            ),
            'tiles' => array_map(static fn(array $c): array => [$c['tile_x'], $c['tile_y']], $searchBox['candidates']),
        ],
    ];
}
