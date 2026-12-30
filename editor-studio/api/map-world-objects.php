<?php
declare(strict_types=1);

/**
 * World DB objects for map analysis (NPCs, mobs, houses, warehouses, ...).
 *
 * The only part of the map analysis that talks to the database: it loads the rows of
 * every world-bound entity and flattens them into the `tile_x`/`tile_y` list the
 * analysis and the placement model correlate with the map.
 *
 * Boundaries:
 *   - never parses map bytes and never computes map geometry;
 *   - respects the DB availability/ACL helpers; with no DB it returns an empty set.
 */

/**
 * Safely parse a JSON column containing coordinates like {"x":123,"y":456}.
 *
 * @return array<string, mixed>|array<int, mixed>|null
 */
function ai_map_decode_json_field(?string $raw): ?array
{
    if ($raw === null || trim($raw) === '') {
        return null;
    }
    $decoded = json_decode($raw, true);
    return is_array($decoded) ? $decoded : null;
}

/**
 * Load correlated DB world objects (houses, guild houses, warehouses, aethers,
 * quest boards, dungeons, world swaps, NPCs, mobs, quest bots, collecting nodes)
 * for a given WorldID, strictly honoring guest/admin ACL and missing-table safety.
 *
 * @return array<string, mixed>
 */
function ai_map_load_world_objects(?mysqli $db, ?int $worldId, string $role = EDITOR_ROLE_ADMIN, ?array $guestPages = null): array
{
    $empty = [
        'houses' => [],
        'guild_houses' => [],
        'warehouses' => [],
        'aethers' => [],
        'quest_boards' => [],
        'dungeons' => [],
        'world_swaps' => [],
        'npcs' => [],
        'mobs' => [],
        'quest_bots' => [],
        'collecting_nodes' => [],
        'counts' => [],
    ];
    if ($db === null || $worldId === null || $worldId < 0) {
        return $empty;
    }

    $runQuery = static function (string $sql, int $wid) use ($db): array {
        try {
            $stmt = $db->prepare($sql);
            if (!$stmt) {
                return [];
            }
            $stmt->bind_param('i', $wid);
            $stmt->execute();
            $res = $stmt->get_result();
            $rows = [];
            while ($res && ($row = $res->fetch_assoc())) {
                $rows[] = $row;
            }
            $stmt->close();
            return $rows;
        } catch (Throwable) {
            return [];
        }
    };

    $can = static function (string $resource) use ($role, $guestPages): bool {
        if (!function_exists('ai_can_read_resource')) {
            return $role === EDITOR_ROLE_ADMIN;
        }
        return ai_can_read_resource($resource, $role, $guestPages);
    };

    $hasTable = static function (string $table) use ($db): bool {
        if (function_exists('ai_table_exists')) {
            return ai_table_exists($db, $table);
        }
        return false;
    };

    // Public world geometry tables (always accessible when maps are readable).
    if ($hasTable('tw_houses')) {
        foreach ($runQuery('SELECT ID, Class, InitialFee, RentDays, Doors, Farmzones, Properties FROM tw_houses WHERE WorldID = ? ORDER BY ID ASC LIMIT 200', $worldId) as $r) {
            $props = ai_map_decode_json_field(isset($r['Properties']) ? (string)$r['Properties'] : null) ?? [];
            $pos = is_array($props['position'] ?? null) ? $props['position'] : null;
            $doorsRaw = ai_map_decode_json_field(isset($r['Doors']) ? (string)$r['Doors'] : null) ?? [];
            $doors = [];
            foreach ($doorsRaw as $d) {
                if (is_array($d) && is_array($d['position'] ?? null)) {
                    $dx = (int)round((float)($d['position']['x'] ?? 0));
                    $dy = (int)round((float)($d['position']['y'] ?? 0));
                    $doors[] = [
                        'name' => (string)($d['name'] ?? 'Door'),
                        'x' => $dx,
                        'y' => $dy,
                        'tile_x' => intdiv($dx, 32),
                        'tile_y' => intdiv($dy, 32),
                    ];
                }
            }
            $px = $pos !== null ? (int)round((float)($pos['x'] ?? 0)) : ($doors[0]['x'] ?? null);
            $py = $pos !== null ? (int)round((float)($pos['y'] ?? 0)) : ($doors[0]['y'] ?? null);
            $empty['houses'][] = [
                'id' => (int)$r['ID'],
                'class' => (string)($r['Class'] ?? ''),
                'initial_fee' => (int)($r['InitialFee'] ?? 0),
                'rent_days' => (int)($r['RentDays'] ?? 0),
                'x' => $px,
                'y' => $py,
                'tile_x' => $px !== null ? intdiv($px, 32) : null,
                'tile_y' => $py !== null ? intdiv($py, 32) : null,
                'doors' => $doors,
            ];
        }
    }

    if ($hasTable('tw_guilds_houses')) {
        foreach ($runQuery('SELECT ID, InitialFee, RentDays, Doors, Farmzones, Properties, KickPos FROM tw_guilds_houses WHERE WorldID = ? ORDER BY ID ASC LIMIT 100', $worldId) as $r) {
            $props = ai_map_decode_json_field(isset($r['Properties']) ? (string)$r['Properties'] : null) ?? [];
            $pos = is_array($props['position'] ?? null) ? $props['position'] : null;
            $radius = isset($props['radius']) ? (int)round((float)$props['radius']) : null;
            $doorsRaw = ai_map_decode_json_field(isset($r['Doors']) ? (string)$r['Doors'] : null) ?? [];
            $doors = [];
            foreach ($doorsRaw as $d) {
                if (is_array($d) && is_array($d['position'] ?? null)) {
                    $dx = (int)round((float)($d['position']['x'] ?? 0));
                    $dy = (int)round((float)($d['position']['y'] ?? 0));
                    $doors[] = [
                        'name' => (string)($d['name'] ?? 'Door'),
                        'x' => $dx,
                        'y' => $dy,
                        'tile_x' => intdiv($dx, 32),
                        'tile_y' => intdiv($dy, 32),
                    ];
                }
            }
            $farmsRaw = ai_map_decode_json_field(isset($r['Farmzones']) ? (string)$r['Farmzones'] : null) ?? [];
            $farms = [];
            foreach ($farmsRaw as $fz) {
                if (is_array($fz) && is_array($fz['position'] ?? null)) {
                    $fx = (int)round((float)($fz['position']['x'] ?? 0));
                    $fy = (int)round((float)($fz['position']['y'] ?? 0));
                    $farms[] = [
                        'name' => (string)($fz['name'] ?? 'FarmZone'),
                        'x' => $fx,
                        'y' => $fy,
                        'radius' => isset($fz['radius']) ? (int)round((float)$fz['radius']) : null,
                    ];
                }
            }
            $px = $pos !== null ? (int)round((float)($pos['x'] ?? 0)) : ($doors[0]['x'] ?? null);
            $py = $pos !== null ? (int)round((float)($pos['y'] ?? 0)) : ($doors[0]['y'] ?? null);
            $empty['guild_houses'][] = [
                'id' => (int)$r['ID'],
                'initial_fee' => (int)($r['InitialFee'] ?? 0),
                'rent_days' => (int)($r['RentDays'] ?? 0),
                'x' => $px,
                'y' => $py,
                'tile_x' => $px !== null ? intdiv($px, 32) : null,
                'tile_y' => $py !== null ? intdiv($py, 32) : null,
                'radius_px' => $radius,
                'doors' => $doors,
                'farmzones' => $farms,
            ];
        }
    }

    if ($hasTable('tw_world_swap')) {
        foreach ($runQuery('SELECT ID, PositionX, PositionY, TwoWorldID, TwoPositionX, TwoPositionY FROM tw_world_swap WHERE WorldID = ? ORDER BY ID ASC LIMIT 100', $worldId) as $r) {
            $x = (int)($r['PositionX'] ?? 0);
            $y = (int)($r['PositionY'] ?? 0);
            $empty['world_swaps'][] = [
                'id' => (int)$r['ID'],
                'x' => $x,
                'y' => $y,
                'tile_x' => intdiv($x, 32),
                'tile_y' => intdiv($y, 32),
                'target_world_id' => isset($r['TwoWorldID']) ? (int)$r['TwoWorldID'] : null,
            ];
        }
    }

    // Resource-scoped tables: only query if session ACL permits reading the resource.
    if ($can('warehouses') && $hasTable('tw_warehouses')) {
        foreach ($runQuery('SELECT ID, Name, Type, PosX, PosY FROM tw_warehouses WHERE WorldID = ? ORDER BY ID ASC LIMIT 100', $worldId) as $r) {
            $x = (int)($r['PosX'] ?? 0);
            $y = (int)($r['PosY'] ?? 0);
            $empty['warehouses'][] = [
                'id' => (int)$r['ID'],
                'name' => (string)($r['Name'] ?? ''),
                'type' => (string)($r['Type'] ?? ''),
                'x' => $x,
                'y' => $y,
                'tile_x' => intdiv($x, 32),
                'tile_y' => intdiv($y, 32),
            ];
        }
    }

    if ($can('aethers') && $hasTable('tw_aethers')) {
        foreach ($runQuery('SELECT ID, Name, TeleX, TeleY FROM tw_aethers WHERE WorldID = ? ORDER BY ID ASC LIMIT 100', $worldId) as $r) {
            $x = (int)($r['TeleX'] ?? 0);
            $y = (int)($r['TeleY'] ?? 0);
            $empty['aethers'][] = [
                'id' => (int)$r['ID'],
                'name' => (string)($r['Name'] ?? ''),
                'x' => $x,
                'y' => $y,
                'tile_x' => intdiv($x, 32),
                'tile_y' => intdiv($y, 32),
            ];
        }
    }

    if ($can('quest_boards') && $hasTable('tw_quest_boards')) {
        foreach ($runQuery('SELECT ID, Name, PosX, PosY FROM tw_quest_boards WHERE WorldID = ? ORDER BY ID ASC LIMIT 100', $worldId) as $r) {
            $x = (int)($r['PosX'] ?? 0);
            $y = (int)($r['PosY'] ?? 0);
            $empty['quest_boards'][] = [
                'id' => (int)$r['ID'],
                'name' => (string)($r['Name'] ?? ''),
                'x' => $x,
                'y' => $y,
                'tile_x' => intdiv($x, 32),
                'tile_y' => intdiv($y, 32),
            ];
        }
    }

    if ($can('dungeons') && $hasTable('tw_dungeons')) {
        foreach ($runQuery('SELECT ID, Level, DoorX, DoorY, TimeLimit FROM tw_dungeons WHERE WorldID = ? ORDER BY ID ASC LIMIT 50', $worldId) as $r) {
            $x = (int)($r['DoorX'] ?? 0);
            $y = (int)($r['DoorY'] ?? 0);
            $empty['dungeons'][] = [
                'id' => (int)$r['ID'],
                'level' => (int)($r['Level'] ?? 0),
                'x' => $x,
                'y' => $y,
                'tile_x' => intdiv($x, 32),
                'tile_y' => intdiv($y, 32),
                'time_limit' => (int)($r['TimeLimit'] ?? 0),
            ];
        }
    }

    $botNames = [];
    if ($can('bots_info') && $hasTable('tw_bots_info')) {
        try {
            $res = $db->query('SELECT ID, Name FROM tw_bots_info LIMIT 2000');
            while ($res && ($row = $res->fetch_assoc())) {
                $botNames[(int)$row['ID']] = (string)$row['Name'];
            }
        } catch (Throwable) {
        }
    }

    if ($can('bots_npc') && $hasTable('tw_bots_npc')) {
        foreach ($runQuery('SELECT ID, BotID, PosX, PosY, Function, GiveQuestID FROM tw_bots_npc WHERE WorldID = ? ORDER BY ID ASC LIMIT 250', $worldId) as $r) {
            $x = (int)($r['PosX'] ?? 0);
            $y = (int)($r['PosY'] ?? 0);
            $bid = (int)($r['BotID'] ?? 0);
            $empty['npcs'][] = [
                'id' => (int)$r['ID'],
                'bot_id' => $bid,
                'name' => $botNames[$bid] ?? ('NPC #' . $r['ID']),
                'function' => (int)($r['Function'] ?? 0),
                'give_quest_id' => (int)($r['GiveQuestID'] ?? 0),
                'x' => $x,
                'y' => $y,
                'tile_x' => intdiv($x, 32),
                'tile_y' => intdiv($y, 32),
            ];
        }
    }

    if ($can('bots_mobs') && $hasTable('tw_bots_mobs')) {
        foreach ($runQuery('SELECT ID, BotID, PositionX, PositionY, Level, Radius, Boss FROM tw_bots_mobs WHERE WorldID = ? ORDER BY ID ASC LIMIT 250', $worldId) as $r) {
            $x = (int)($r['PositionX'] ?? 0);
            $y = (int)($r['PositionY'] ?? 0);
            $bid = (int)($r['BotID'] ?? 0);
            $empty['mobs'][] = [
                'id' => (int)$r['ID'],
                'bot_id' => $bid,
                'name' => $botNames[$bid] ?? ('Mob #' . $r['ID']),
                'level' => (int)($r['Level'] ?? 1),
                'radius' => (int)($r['Radius'] ?? 0),
                'boss' => !empty($r['Boss']),
                'x' => $x,
                'y' => $y,
                'tile_x' => intdiv($x, 32),
                'tile_y' => intdiv($y, 32),
            ];
        }
    }

    if ($can('quest_bots') && $hasTable('tw_bots_quest')) {
        foreach ($runQuery('SELECT ID, BotID, QuestID, Step, PosX, PosY FROM tw_bots_quest WHERE WorldID = ? ORDER BY ID ASC LIMIT 250', $worldId) as $r) {
            $x = (int)($r['PosX'] ?? 0);
            $y = (int)($r['PosY'] ?? 0);
            $bid = (int)($r['BotID'] ?? 0);
            $empty['quest_bots'][] = [
                'id' => (int)$r['ID'],
                'bot_id' => $bid,
                'name' => $botNames[$bid] ?? ('QuestBot #' . $r['ID']),
                'quest_id' => (int)($r['QuestID'] ?? 0),
                'step' => (int)($r['Step'] ?? 0),
                'x' => $x,
                'y' => $y,
                'tile_x' => intdiv($x, 32),
                'tile_y' => intdiv($y, 32),
            ];
        }
    }

    if ($can('nodes_collecting') && $hasTable('tw_nodes_collecting')) {
        foreach ($runQuery('SELECT ID, SwitchID, Type, Name, Level, Health FROM tw_nodes_collecting WHERE WorldID = ? ORDER BY ID ASC LIMIT 200', $worldId) as $r) {
            $empty['collecting_nodes'][] = [
                'id' => (int)$r['ID'],
                'switch_id' => (int)($r['SwitchID'] ?? 0),
                'type' => (string)($r['Type'] ?? ''),
                'name' => (string)($r['Name'] ?? ''),
                'level' => (int)($r['Level'] ?? 1),
                'health' => (int)($r['Health'] ?? 1),
            ];
        }
    }

    foreach (['houses', 'guild_houses', 'warehouses', 'aethers', 'quest_boards', 'dungeons', 'world_swaps', 'npcs', 'mobs', 'quest_bots', 'collecting_nodes'] as $k) {
        $empty['counts'][$k] = count($empty[$k]);
    }

    return $empty;
}
