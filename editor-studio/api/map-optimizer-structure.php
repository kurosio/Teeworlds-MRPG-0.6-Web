<?php
// Structural cleanup for the map optimizer (opt-in, UI toggle).
//
// The optimizer's image steps only recompress embedded textures; this pass is
// the structural counterpart. It removes decoration quads that no player
// view can ever reach — outside the view window that a camera roams with the
// group's parallax, offset and animation travel accounted for — drops quad
// layers that end up empty behind the game layer, and then strips the
// envelopes/points those quads left unused.
//
// Safety rules (the pass must never change what a player can see):
//   • a quad is culled only when its swept bounding box (the four static
//     corners expanded by the full envelope travel, plus a full rotation
//     circle around the pivot when the envelope rotates) does not intersect
//     the layer's visibility window — the game zone widened by the camera
//     margin and the view half-extent, scaled by the group's parallax and
//     shifted by its offset (DDNet MapScreenToWorld); touching the window
//     keeps the quad;
//   • quads with an unreadable, broken, or bezier position animation are
//     kept — bezier control points can overshoot, so their travel is not
//     provably bounded;
//   • layers with parallax outside [0,100], shared or corrupt data, or an
//     unknown group are never rewritten; empty quad layers are removed only
//     behind the game layer (front layers just get their quad count zeroed);
//   • envelope/point cleanup runs only after quads or layers actually
//     changed, and only when every reference can be proven: no extended
//     (bezier UUID) items, no envelope version ≥ 3 (unknown point stride),
//     no sound or unknown layers, no unparseable quad data.

declare(strict_types=1);

require_once __DIR__ . '/map-theme-lib.php';

// Visibility envelope for the culling decision. A player's screen has no
// hard size or zoom bound, so the pass covers a documented envelope instead
// of an exact one: the view half-extent is 2560 world units (80 tiles — a
// 4K window at zoom 1 plus ~1.5× zoom-out on 1080p) and the camera margin is
// 1024 units for the dynamic-camera offset that leads the tee (DDNet caps
// the server-provided offset at 350×zoom world units). Anything inside the
// envelope is kept even when the current zoomed window would not show it —
// the pass only removes what no realistic view can reach.
const MAP_OPTIMIZER_VIEW_HALF_EXTENT = 2560.0;
const MAP_OPTIMIZER_CAMERA_MARGIN = 1024.0;

/**
 * Run the structural pass on a datafile.
 *
 * @return array{changed: bool, bytes: string, stats: array{quads: int, layers: int, envelopes: int, points: int, reason: string}}
 */
function map_optimizer_structural_cleanup(string $bytes): array
{
    $stats = ['quads' => 0, 'layers' => 0, 'envelopes' => 0, 'points' => 0, 'reason' => ''];
    $keep = static function (string $reason) use (&$bytes, &$stats): array {
        $stats['reason'] = $reason;
        return ['changed' => false, 'bytes' => $bytes, 'stats' => $stats];
    };
    try {
        $model = map_theme_model_read($bytes);
        $desc = map_theme_describe_map($model);
    } catch (Throwable) {
        return $keep('unreadable');
    }

    // ── Game zone: the union of every game layer's tiles, in world units
    //    (1 tile = 32). The first game layer marks the behind/front border.
    //    The zone also bounds the camera: players roam it plus the dynamic
    //    camera margin, and every view around that range is visible. ──
    $zone = null;
    $gameIndex = null;
    foreach ($desc['layers'] as $ordinal => $layer) {
        if (($layer['kind'] ?? '') !== 'tiles' || ($layer['role'] ?? '') !== 'game') continue;
        $width = (int)($layer['width'] ?? 0);
        $height = (int)($layer['height'] ?? 0);
        if ($width <= 0 || $height <= 0) continue;
        $group = map_optimizer_structural_group($model, $layer['groupOrdinal'] ?? null);
        if ($group === null) return $keep('game_group_unreadable');
        $x0 = $group['x'];
        $y0 = $group['y'];
        $x1 = $x0 + $width * 32;
        $y1 = $y0 + $height * 32;
        $zone = $zone === null
            ? [$x0, $y0, $x1, $y1]
            : [min($zone[0], $x0), min($zone[1], $y0), max($zone[2], $x1), max($zone[3], $y1)];
        if ($gameIndex === null) $gameIndex = (int)$ordinal;
    }
    if ($zone === null || $gameIndex === null) return $keep('no_game_layer');

    // ── Position-animation travel table; null means the point data cannot be
    //    trusted, and every quad with an animation is then kept. ──
    $envelopes = map_optimizer_structural_envelopes($model);

    $layerTypeIdx = map_theme_type_index($model, 5);
    if ($layerTypeIdx === null) return $keep('no_layers');

    // A data block shared by several layers cannot be rewritten for one of
    // them without changing the other; count every consumer first.
    $rawRefs = [];
    foreach ($desc['layers'] as $layer) {
        $indices = [(int)($layer['dataIndex'] ?? -1)];
        foreach (($layer['gameplayRaw'] ?? []) as $rawIndex) $indices[] = (int)$rawIndex;
        foreach ($indices as $rawIndex) {
            if ($rawIndex >= 0) $rawRefs[$rawIndex] = ($rawRefs[$rawIndex] ?? 0) + 1;
        }
    }

    $removals = [];
    $refQuads = [];
    $refTiles = [];
    $refsKnown = true;

    foreach ($desc['layers'] as $ordinal => $layer) {
        $ordinal = (int)$ordinal;
        $kind = (string)($layer['kind'] ?? '');
        if ($kind === 'tiles') {
            $item = $model['types'][$layerTypeIdx]['items'][$ordinal] ?? null;
            $payload = $item === null ? '' : (string)$item['payload'];
            if (strlen($payload) < MAP_TILES_COLOR_ENV_OFFSET + 4) {
                $refsKnown = false;
                continue;
            }
            $colorEnv = ddnet_i32($payload, MAP_TILES_COLOR_ENV_OFFSET);
            if ($colorEnv >= 0) $refTiles[$colorEnv] = true;
            continue;
        }
        if ($kind !== 'quads') {
            // Sound sources and unknown layer types can reference envelopes
            // through paths this pass does not model — never strip any.
            $refsKnown = false;
            continue;
        }

            $numQuads = max(0, (int)($layer['numQuads'] ?? 0));
        $dataIndex = (int)($layer['dataIndex'] ?? -1);
        if ($numQuads === 0) {
            // An empty quad layer behind the game layer is pure junk.
            if ($ordinal < $gameIndex) $removals[$ordinal] = true;
            continue;
        }
        $item = $model['types'][$layerTypeIdx]['items'][$ordinal] ?? null;
        $layerPayload = $item === null ? '' : (string)$item['payload'];
        if ($item === null || strlen($layerPayload) < 20 || $dataIndex < 0) {
            $refsKnown = false;
            continue;
        }
        try {
            $plain = map_theme_raw_plain($model, $dataIndex);
        } catch (Throwable) {
            $refsKnown = false;
            continue;
        }
        if (strlen($plain) < $numQuads * 152) {
            $refsKnown = false;
            continue;
        }

        $group = map_optimizer_structural_group($model, $layer['groupOrdinal'] ?? null);
        // The layer's visibility window in raw quad coordinates — exactly the
        // rect DDNet's MapScreenToWorld returns: the camera centre scaled by
        // the group's parallax, the group offset added, plus the view
        // half-extent on every side. The camera centre itself roams the game
        // zone plus the dynamic-camera margin, so the window spans the whole
        // range of what any player can see from that layer's group. Parallax
        // outside [0,100] is not modelled faithfully (raw coordinates would
        // mirror); such layers — like unreadable groups and shared data
        // blocks — are kept whole.
        $visible = null;
        if ($group !== null
            && $group['parallaxX'] >= 0 && $group['parallaxX'] <= 100
            && $group['parallaxY'] >= 0 && $group['parallaxY'] <= 100) {
            $parallaxX = $group['parallaxX'] / 100.0;
            $parallaxY = $group['parallaxY'] / 100.0;
            $visible = [
                $group['x'] + ($zone[0] - MAP_OPTIMIZER_CAMERA_MARGIN) * $parallaxX - MAP_OPTIMIZER_VIEW_HALF_EXTENT,
                $group['y'] + ($zone[1] - MAP_OPTIMIZER_CAMERA_MARGIN) * $parallaxY - MAP_OPTIMIZER_VIEW_HALF_EXTENT,
                $group['x'] + ($zone[2] + MAP_OPTIMIZER_CAMERA_MARGIN) * $parallaxX + MAP_OPTIMIZER_VIEW_HALF_EXTENT,
                $group['y'] + ($zone[3] + MAP_OPTIMIZER_CAMERA_MARGIN) * $parallaxY + MAP_OPTIMIZER_VIEW_HALF_EXTENT,
            ];
        }
        $canCull = $visible !== null && ($rawRefs[$dataIndex] ?? 0) === 1;
        // An unreadable group only blocks rewriting (canCull stays false);
        // the window below is then never used for a drop decision.
        $offsetX = $group['x'] ?? 0.0;
        $offsetY = $group['y'] ?? 0.0;

        $kept = [];
        $dropped = 0;
        for ($quad = 0; $quad < $numQuads; $quad++) {
            $base = $quad * 152;
            $posEnv = ddnet_i32($plain, $base + MAP_QUAD_POS_ENV_OFFSET);
            $colorEnv = ddnet_i32($plain, $base + MAP_QUAD_COLOR_ENV_OFFSET);
            $minX = $maxX = 0.0;
            $minY = $maxY = 0.0;
            for ($corner = 0; $corner < 4; $corner++) {
                $x = ddnet_i32($plain, $base + $corner * 8) / 1024.0 + $offsetX;
                $y = ddnet_i32($plain, $base + $corner * 8 + 4) / 1024.0 + $offsetY;
                if ($corner === 0) {
                    $minX = $maxX = $x;
                    $minY = $maxY = $y;
                } else {
                    $minX = min($minX, $x);
                    $maxX = max($maxX, $x);
                    $minY = min($minY, $y);
                    $maxY = max($maxY, $y);
                }
            }

            $drop = false;
            if ($canCull) {
                $evaluable = true;
                $travel = null;
                if ($posEnv >= 0) {
                    if (!is_array($envelopes)) {
                        $evaluable = false;
                    } else {
                        $entry = $envelopes[$posEnv] ?? null; // broken ref renders statically
                        if ($entry !== null && $entry['bezier']) $evaluable = false;
                        elseif ($entry !== null) $travel = $entry;
                    }
                }
                if ($evaluable) {
                    if ($travel !== null) {
                        $minX += $travel['minX'];
                        $maxX += $travel['maxX'];
                        $minY += $travel['minY'];
                        $maxY += $travel['maxY'];
                        if ($travel['rot']) {
                            // Rotation swings every corner around the pivot on
                            // a full circle; bound it regardless of the angle.
                            $pivotX = ddnet_i32($plain, $base + 32) / 1024.0 + $offsetX;
                            $pivotY = ddnet_i32($plain, $base + 36) / 1024.0 + $offsetY;
                            $radius = 0.0;
                            for ($corner = 0; $corner < 4; $corner++) {
                                $x = ddnet_i32($plain, $base + $corner * 8) / 1024.0 + $offsetX;
                                $y = ddnet_i32($plain, $base + $corner * 8 + 4) / 1024.0 + $offsetY;
                                $radius = max($radius, hypot($x - $pivotX, $y - $pivotY));
                            }
                            $minX = min($minX, $pivotX + $travel['minX'] - $radius);
                            $maxX = max($maxX, $pivotX + $travel['maxX'] + $radius);
                            $minY = min($minY, $pivotY + $travel['minY'] - $radius);
                            $maxY = max($maxY, $pivotY + $travel['maxY'] + $radius);
                        }
                    }
                    $drop = $maxX < $visible[0] || $minX > $visible[2] || $maxY < $visible[1] || $minY > $visible[3];
                }
            }

            if ($drop) {
                $dropped++;
                continue;
            }
            // Only surviving quads keep their envelope references alive.
            if ($posEnv >= 0) $refQuads[$posEnv] = true;
            if ($colorEnv >= 0) $refQuads[$colorEnv] = true;
            $kept[] = substr($plain, $base, 152);
        }

        if ($dropped === 0) continue;
        $stats['quads'] += $dropped;
        if ($ordinal < $gameIndex && !$kept) {
            $removals[$ordinal] = true;
            continue;
        }
        // The count at offset 16 is what every reader trusts; a front layer
        // that lost everything keeps its stale data block (an empty plain
        // cannot be gzipped), while a layer with survivors gets a compact one.
        if (count($kept) > 0) map_theme_raw_set($model, $dataIndex, implode('', $kept));
        $model['types'][$layerTypeIdx]['items'][$ordinal]['payload'] = map_theme_payload_put_u32($layerPayload, 16, count($kept));
    }

    if ($removals) {
        try {
            $stats['layers'] = map_theme_remove_visual_exclusions($model, [], array_keys($removals));
        } catch (Throwable) {
            return $keep('layer_removal_failed');
        }
    }

    // ── Cascade: quads or layers actually changed, so the envelopes only
    //    they used (plus any pre-existing orphans) are now provably dead. ──
    if ($stats['quads'] > 0 || $stats['layers'] > 0) {
        if (!$refsKnown) {
            $stats['reason'] = 'refs_unreadable';
        } elseif (!is_array($envelopes)) {
            $stats['reason'] = 'envelopes_unreadable';
        } elseif (!empty($desc['has_extended_items'])) {
            $stats['reason'] = 'extended_items';
        } else {
            $envelopeTypeIdx = map_theme_type_index($model, 3);
            if ($envelopeTypeIdx !== null) {
                $orphans = [];
                foreach ($model['types'][$envelopeTypeIdx]['items'] as $ordinal => $_) {
                    if (!isset($refQuads[$ordinal]) && !isset($refTiles[$ordinal])) $orphans[] = (int)$ordinal;
                }
                if ($orphans) {
                    try {
                        $pointsBefore = count(map_theme_split_envpoints(
                            map_theme_type_index($model, 6) !== null ? $model['types'][map_theme_type_index($model, 6)]['items'] : []
                        ));
                        map_theme_remove_resource_exclusions($model, [], [], $orphans);
                        $pointsAfter = count(map_theme_split_envpoints(
                            map_theme_type_index($model, 6) !== null ? $model['types'][map_theme_type_index($model, 6)]['items'] : []
                        ));
                        $stats['envelopes'] = count($orphans);
                        $stats['points'] = max(0, $pointsBefore - $pointsAfter);
                    } catch (Throwable) {
                        return $keep('envelope_removal_failed');
                    }
                }
            }
        }
    }

    if ($stats['quads'] === 0 && $stats['layers'] === 0 && $stats['envelopes'] === 0 && $stats['points'] === 0) {
        return $keep($stats['reason'] !== '' ? $stats['reason'] : 'nothing_to_clean');
    }
    try {
        $out = map_theme_model_write($model);
    } catch (Throwable) {
        return $keep('write_failed');
    }
    if (!is_string($out) || $out === '') return $keep('write_failed');
    return ['changed' => true, 'bytes' => $out, 'stats' => $stats];
}

/**
 * Group offset (world units) and parallax for a layer's group.
 * Returns null when a real group exists but cannot be read — the caller must
 * then refuse to rewrite the layer. Layers without a group are world-aligned.
 *
 * @return array{x: float, y: float, parallaxX: int, parallaxY: int}|null
 */
function map_optimizer_structural_group(array $model, mixed $ordinal): ?array
{
    if ($ordinal === null) return ['x' => 0.0, 'y' => 0.0, 'parallaxX' => 100, 'parallaxY' => 100];
    $groupTypeIdx = map_theme_type_index($model, 4);
    $item = $groupTypeIdx !== null ? ($model['types'][$groupTypeIdx]['items'][(int)$ordinal] ?? null) : null;
    if ($item === null) return null;
    $payload = (string)$item['payload'];
    if (strlen($payload) < 28) return null;
    return [
        'x' => (float)ddnet_i32($payload, 4),
        'y' => (float)ddnet_i32($payload, 8),
        'parallaxX' => ddnet_i32($payload, 12),
        'parallaxY' => ddnet_i32($payload, 16),
    ];
}

/**
 * Per-envelope position travel bounds (world units, 22.10 values scaled by
 * 1024) plus the bezier/rotation flags the culling test needs.
 *
 * @return array<int, array{minX: float, maxX: float, minY: float, maxY: float, bezier: bool, rot: bool}>|null
 *         null when any envelope point stride is untrusted (upstream maps
 *         store 88-byte bezier points); an empty array means "no envelopes".
 */
function map_optimizer_structural_envelopes(array $model): ?array
{
    $envelopeTypeIdx = map_theme_type_index($model, 3);
    if ($envelopeTypeIdx === null) return [];
    $pointTypeIdx = map_theme_type_index($model, 6);
    $points = $pointTypeIdx !== null ? map_theme_split_envpoints($model['types'][$pointTypeIdx]['items']) : [];
    foreach ($points as $point) {
        if (strlen((string)$point['payload']) !== MAP_ENVPOINT_SIZE) return null;
    }
    $out = [];
    foreach ($model['types'][$envelopeTypeIdx]['items'] as $ordinal => $item) {
        $payload = (string)$item['payload'];
        if (strlen($payload) < 16) return null;
        if (ddnet_i32($payload, 0) >= 3) return null; // upstream point layout (88 bytes)
        $channels = max(0, ddnet_i32($payload, 4));
        $start = ddnet_i32($payload, 8);
        $num = ddnet_i32($payload, 12);
        $entry = ['minX' => 0.0, 'maxX' => 0.0, 'minY' => 0.0, 'maxY' => 0.0, 'bezier' => false, 'rot' => false];
        if ($start >= 0 && $num > 0 && $start + $num <= count($points)) {
            $mins = [0.0, 0.0];
            $maxs = [0.0, 0.0];
            $seen = false;
            for ($index = $start; $index < $start + $num; $index++) {
                $point = (string)$points[$index]['payload'];
                if (ddnet_i32($point, 4) === 5) $entry['bezier'] = true;
                if ($channels >= 3 && ddnet_i32($point, 16) !== 0) $entry['rot'] = true;
                $channelsHere = min(2, $channels);
                for ($channel = 0; $channel < $channelsHere; $channel++) {
                    $value = ddnet_i32($point, 8 + $channel * 4) / 1024.0;
                    if (!$seen) {
                        $mins[$channel] = $maxs[$channel] = $value;
                    } else {
                        $mins[$channel] = min($mins[$channel], $value);
                        $maxs[$channel] = max($maxs[$channel], $value);
                    }
                }
                $seen = $seen || $channelsHere > 0;
            }
            if ($channels >= 1) {
                $entry['minX'] = $mins[0];
                $entry['maxX'] = $maxs[0];
            }
            if ($channels >= 2) {
                $entry['minY'] = $mins[1];
                $entry['maxY'] = $maxs[1];
            }
        }
        $out[(int)$ordinal] = $entry;
    }
    return $out;
}
