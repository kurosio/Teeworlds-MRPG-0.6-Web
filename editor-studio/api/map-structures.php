<?php
declare(strict_types=1);

/**
 * Structure vocabulary and recognition from measured features.
 *
 * A structure kind (castle / guild hall, house, shop, dungeon, cave, building) is
 * decided from the numbers produced by map-geometry.php, so this module is pure
 * classification: no map bytes, no bitmaps, no database.
 */

require_once __DIR__ . '/map-geometry.php';

/** Canonical recognized structure kinds returned by semantic map analysis. */
function ai_map_structure_kinds_catalog(): array
{
    return [
        'castle_or_guild_hall' => 'Замок, гильдейский дом, крепость, башня или крупная многоэтажная цитадель',
        'house' => 'Жилой дом игрока, квартира, хижина, таверна или коттедж',
        'shop_or_service' => 'Магазин, банк, кузница/крафт, склад, аукцион, тюрьма или сервисная постройка',
        'dungeon_or_ruins' => 'Подземелье, руины, храм, склеп',
        'cave_or_underground' => 'Пещера, шахта или подземный грот без архитектуры',
        'building' => 'Прочая крытая архитектурная постройка / помещение',
    ];
}

/**
 * Infer semantic structure kind from name keywords, special tiles, geometry, and visual signals.
 *
 * @param array<string, mixed> $features
 */
function ai_map_classify_structure_kind(string $name, array $features, int $widthTiles, int $heightTiles, ?string $hint = null): string
{
    if ($hint === 'guild_house') {
        return 'castle_or_guild_hall';
    }
    if ($hint === 'house') {
        return 'house';
    }

    $low = strtolower($name);
    $spec = $features['special_tiles'] ?? [];

    if (isset($spec['guild_house']) || isset($spec['guild_chair'])) {
        return 'castle_or_guild_hall';
    }
    if (preg_match('/castle|fort|fortress|citadel|palace|keep|tower|guild|замок|крепость|башн|цитадел|гильд/u', $low)) {
        return 'castle_or_guild_hall';
    }
    if (preg_match('/dungeon|ruin|crypt|temple|shrine|tomb|подземел|руин|храм|склеп/u', $low)) {
        return 'dungeon_or_ruins';
    }
    if (preg_match('/cave|mine|tunnel|cavern|underground|пещер|шахт|грот/u', $low)) {
        return 'cave_or_underground';
    }
    if (
        isset($spec['shop_zone']) || isset($spec['craft_zone']) || isset($spec['bank_manager'])
        || isset($spec['auction']) || isset($spec['jail_zone']) || isset($spec['quest_board'])
        || preg_match('/shop|store|market|bank|craft|smith|forge|auction|warehouse|jail|prison|weapon|armor|potion|guild[_ ]?shop|магазин|банк|кузн|крафт|склад|рынок|тюрьм|оружи/u', $low)
    ) {
        return 'shop_or_service';
    }
    if (isset($spec['player_house']) || preg_match('/house|home|apt|apartment|cabin|hut|cottage|villa|tavern|inn|дом|хижин|квартир|таверн|гостиниц/u', $low)) {
        return 'house';
    }

    $floors = (int)($features['estimated_floors'] ?? 1);
    $roofed = (int)($features['roofed_air_tiles'] ?? 0);
    $archRatio = (float)($features['arch_ratio'] ?? 0.0);
    $terrainRatio = (float)($features['terrain_ratio'] ?? 0.0);

    // Without explicit architectural/interior layers, enclosed underground spaces are caves/tunnels, not castles.
    if ($archRatio < 0.10 && empty($spec)) {
        return ($terrainRatio > 0.10 || $roofed >= 20) ? 'cave_or_underground' : 'building';
    }
    if ((($widthTiles >= 28 && $heightTiles >= 16) || $floors >= 3 || $roofed >= 350) && $archRatio >= 0.15) {
        return 'castle_or_guild_hall';
    }
    if ($widthTiles >= 8 && $widthTiles <= 36 && $heightTiles >= 5 && $heightTiles <= 24 && $archRatio >= 0.12) {
        return 'house';
    }
    return 'building';
}
