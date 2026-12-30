<?php
declare(strict_types=1);

/**
 * Tile & tileset semantics for map analysis (pure data + name classification).
 *
 * This module owns *what a tile means*: the special/teleport tile catalogues, the
 * structure kind vocabulary, human readable tile names, and the classifier that maps a
 * visual layer's tileset/group/name to a semantic category and a visual bit.
 *
 * Boundaries:
 *   - it never reads .map bytes (see map-datafile.php / map-visual.php);
 *   - it never measures a map (see map-geometry.php);
 *   - it holds no state and has no side effects, so it is safe to load anywhere.
 *
 * The only dependency is `ai-schema.php` / `game-rules.php` (static data tables) for
 * `ai_map_tile_name()`; no DB connection is ever opened here.
 */

require_once __DIR__ . '/ai-schema.php';

/** Visual bitmask flags (1 byte per map tile cell). */
const AI_VIS_ARCHITECTURE = 0x01;
const AI_VIS_INTERIOR     = 0x02;
const AI_VIS_TERRAIN      = 0x04;
const AI_VIS_NATURE       = 0x08;
const AI_VIS_WATER        = 0x10;
const AI_VIS_PROPS        = 0x20;
const AI_VIS_BG_VISUAL    = 0x40;
const AI_VIS_FG_VISUAL    = 0x80;

/** Canonical MRPG special gameplay tiles (game & front layers, src/game/mapitems.h). */
function ai_map_special_tile_catalog(): array
{
    return [
        4 => 'fixed_camera',
        5 => 'fixed_camera_smooth',
        6 => 'water',
        8 => 'player_house',
        11 => 'destroyer_projectile',
        14 => 'world_swapper',
        15 => 'jail_zone',
        16 => 'guild_house',
        17 => 'auction',
        21 => 'quest_board',
        28 => 'aether_teleport',
        29 => 'shop_zone',
        30 => 'craft_zone',
        32 => 'guild_chair',
        33 => 'chair_lv1',
        34 => 'chair_lv2',
        35 => 'chair_lv3',
        38 => 'bank_manager',
        39 => 'fishing_mode',
        40 => 'casino_action',
        60 => 'stop_all',
        61 => 'stop_single',
        62 => 'stop_both',
    ];
}

/** Canonical tele layer tile types (src/game/mapitems.h). */
function ai_map_tele_tile_catalog(): array
{
    return [
        10 => 'tele_from_confirm',
        26 => 'tele_from',
        27 => 'tele_out',
    ];
}

/**
 * Classify a visual tile/quad layer by its group name, layer name, tileset/image name,
 * and parallax settings. Returns category string + visual bitmask contribution.
 *
 * @param array<string, mixed> $layer
 * @return array{category:string,mask:int,world_aligned:bool,is_lighting:bool}
 */
function ai_map_classify_visual_layer(array $layer): array
{
    $paraX = (int)($layer['parallax_x'] ?? 100);
    $paraY = (int)($layer['parallax_y'] ?? 100);
    $worldAligned = ($paraX === 100 && $paraY === 100);

    $haystack = strtolower(trim(
        (string)($layer['group_name'] ?? '') . ' '
        . (string)($layer['name'] ?? '') . ' '
        . (string)($layer['image_name'] ?? '')
    ));

    if (!$worldAligned) {
        $isLight = (bool)preg_match('/light|sun|glow|ray|beam|shadow|fog|mist|fx|shine|aura/', $haystack);
        return [
            'category' => $isLight ? 'lighting_fx' : 'sky_bg',
            'mask' => 0,
            'world_aligned' => false,
            'is_lighting' => $isLight,
        ];
    }

    if (preg_match('/sun[-_ ]?light|light|glow|shadow|fog|mist|ray|beam|shine|sparkle|aura|vignette|grad/', $haystack)) {
        return [
            'category' => 'lighting_fx',
            'mask' => 0,
            'world_aligned' => true,
            'is_lighting' => true,
        ];
    }

    if (preg_match('/sky|cloud|moon|star|horizon|backdrop/', $haystack)) {
        return [
            'category' => 'sky_bg',
            'mask' => 0,
            'world_aligned' => true,
            'is_lighting' => false,
        ];
    }

    $mask = 0;
    $category = 'other';

    $isWater = (bool)preg_match('/water|sea|ocean|river|lake|pond|pool|wave|waterfall|lava|swamp/', $haystack);
    $isInterior = (bool)preg_match('/interior|indoor|room|bg[_ -]?col|backwall|wall[_ -]?bg|furniture|carpet|bookshelf|window|tavern|bed|lamp|curtain|wallpaper|shelf|inn|indoor/', $haystack);
    $isArch = (bool)preg_match('/house|home|castle|guild|fort|tower|city|town|village|nari|roof|wall|brick|masonry|wood|plank|bridge|fence|door|gate|pillar|column|stair|floor|shop|bank|market|ruin|temple|dungeon|medieval|arch|build|struct|apt|cabin|hut|citadel|palace|stone[_ -]?wall|tileset[_ -]?city|city_m/', $haystack);
    $isProps = (bool)preg_match('/prop|decor|sign|crate|barrel|chest|torch|lantern|banner|flag|statue|fountain|well|anvil|forge|stall|market|chair|table|box|object/', $haystack);
    $isNature = (bool)preg_match('/tree|bush|flower|plant|leaf|leaves|vine|foliage|forest|palm|mushroom|fern|branch|trunk|doodad/', $haystack);
    $isTerrain = (bool)preg_match('/grass|jungle|desert|winter|snow|ice|rock|mountain|dirt|earth|soil|ground|sand|hill|cliff|cave|stone|generic_unhookable|ddmax|freeze|terrain|land|main/', $haystack);

    if ($isInterior) {
        $mask |= AI_VIS_INTERIOR | AI_VIS_ARCHITECTURE;
        $category = 'interior';
    }
    if ($isArch) {
        $mask |= AI_VIS_ARCHITECTURE;
        if ($category === 'other') {
            $category = 'architecture';
        }
    }
    if ($isWater) {
        $mask |= AI_VIS_WATER;
        if ($category === 'other') {
            $category = 'water';
        }
    }
    if ($isProps) {
        $mask |= AI_VIS_PROPS;
        if ($category === 'other') {
            $category = 'props';
        }
    }
    if ($isNature) {
        $mask |= AI_VIS_NATURE;
        if ($category === 'other') {
            $category = 'nature';
        }
    }
    if ($isTerrain) {
        $mask |= AI_VIS_TERRAIN;
        if ($category === 'other') {
            $category = 'terrain';
        }
    }

    return [
        'category' => $category,
        'mask' => $mask,
        'world_aligned' => true,
        'is_lighting' => false,
    ];
}

/**
 * Resolve game/front tile ID to a canonical human-readable name.
 */
function ai_map_tile_name(int $tileId): string
{
    static $collision = [0 => 'air', 1 => 'solid', 2 => 'death', 3 => 'nohook'];
    if (isset($collision[$tileId])) {
        return $collision[$tileId];
    }
    $special = ai_map_special_tile_catalog();
    if (isset($special[$tileId])) {
        return $special[$tileId];
    }
    if ($tileId >= 191) {
        $entities = ai_schema_map_definitions()['game_entity_tiles'] ?? [];
        if (isset($entities[$tileId])) {
            return (string)$entities[$tileId];
        }
        return 'entity_' . $tileId;
    }
    return 'tile_' . $tileId;
}
