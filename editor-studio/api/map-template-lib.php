<?php
// Map templates: server-stored snapshots of a world's map for insertion into
// another world's map.
//
// A template is a small folder `data/map-templates/<id>/` containing:
//   manifest.json — { id, name, description, image, sourceWorldId, sourceMap,
//                     sourceSha256, sourceStats, version, createdAt, updatedAt }
//   source.map    — the source .map file copied verbatim at creation time
//   thumb.png     — optional thumbnail copied at creation time
//
// Applying a template merges the TEMPLATE's visual content into the target:
//   • every non-external IMAGE item is appended to the target's IMAGE type;
//   • envelopes, envelope points and the DDNet bezier extended item are
//     appended verbatim (target has no animations — see below);
//   • every visual LAYER (tiles/quads) is inserted at the requested global
//     position of the target's layer stack;
//   • every template GROUP whose members are all imported is appended with
//     its startLayer shifted to the new position;
//   • target groups with startLayer >= the insertion point shift by the number
//     of inserted layers.
//
// Deliberately never imported:
//   • gameplay/front/switch/tele/speedup/tune layers (target's world engine
//     uses its own gameplay layer — importing copies would break the world);
//   • SOUND items (world behavior, not appearance);
//   • external (mapres-referenced) images — they carry no embedded payload and
//     cannot be copied without the source mapres.
//
// The merged file is re-validated with ddnet_parse_datafile() in verify mode.
declare(strict_types=1);

require_once __DIR__ . '/map-datafile.php';
require_once __DIR__ . '/map-theme-lib.php';

const MAP_TEMPLATE_MAX_BYTES = 50331648;        // 48 MiB, same limit as themes
const MAP_TEMPLATE_MAX_UPLOAD_BYTES = 4194304;  // 4 MiB thumbnail PNG
const MAP_TEMPLATE_MAX_NAME = 80;
const MAP_TEMPLATE_MAX_DESCRIPTION = 500;
const MAP_TEMPLATE_VERSION = 1;

// Flags (0x3f) that describe a tiles layer as gameplay — never importable.
const MAP_TEMPLATE_GAMEPLAY_TILE_FLAGS = 0x3f;

function map_template_fail(string $message): never
{
    throw new EditorUserError($message);
}

function map_template_valid_id(string $id): bool
{
    return preg_match('/^[a-z0-9][a-z0-9_-]{0,40}$/', $id) === 1;
}

function map_template_valid_name(string $name): bool
{
    $name = trim($name);
    return $name !== '' && mb_strlen($name, 'UTF-8') <= MAP_TEMPLATE_MAX_NAME;
}

function map_template_valid_description(string $description): bool
{
    return mb_strlen(trim($description), 'UTF-8') <= MAP_TEMPLATE_MAX_DESCRIPTION;
}

function map_template_thumbnail_valid_png(string $bytes): bool
{
    return map_template_png_info($bytes) !== null;
}

function map_template_png_info(string $png): ?array
{
    if (strlen($png) < 24 || substr($png, 0, 8) !== "\x89PNG\r\n\x1a\n") {
        return null;
    }
    $len = unpack('N', substr($png, 8, 4))[1] ?? null;
    $chunk = substr($png, 12, 4);
    if ($chunk !== 'IHDR' || !is_int($len) || $len < 13 || $len > 0x1000) {
        return null;
    }
    $width = unpack('N', substr($png, 16, 4))[1] ?? null;
    $height = unpack('N', substr($png, 20, 4))[1] ?? null;
    if (!is_int($width) || !is_int($height) || $width < 1 || $height < 1 || $width > 8192 || $height > 8192) {
        return null;
    }
    return ['width' => $width, 'height' => $height];
}

function map_template_decode_thumb(string $data): ?string
{
    $data = trim($data);
    if ($data === '') {
        return null;
    }
    if (preg_match('/^data:image\/png;base64,/', $data, $m) === 1) {
        $data = substr($data, strlen($m[0]));
    }
    $raw = base64_decode($data, true);
    if (!is_string($raw) || $raw === '' || strlen($raw) > MAP_TEMPLATE_MAX_UPLOAD_BYTES) {
        return null;
    }
    if (!map_template_thumbnail_valid_png($raw)) {
        return null;
    }
    return $raw;
}

// ── Storage ────────────────────────────────────────────────────────────────────

function map_template_safe_dir(string $dataDir, string $id): string
{
    if (!map_template_valid_id($id)) {
        map_template_fail('Некорректный идентификатор шаблона.');
    }
    $dir = rtrim($dataDir, '/') . '/' . $id;
    $realBase = realpath(rtrim($dataDir, '/'));
    if ($realBase !== false && !str_starts_with($dir, $realBase)) {
        map_template_fail('Некорректный идентификатор шаблона.');
    }
    return $dir;
}

function map_template_data_dir(string $dataDir): void
{
    if (!is_dir($dataDir) && !@mkdir($dataDir, 0700, true) && !is_dir($dataDir)) {
        map_template_fail('Не удалось создать каталог шаблонов.');
    }
    if (!is_file($dataDir . '/.htaccess')) {
        @file_put_contents($dataDir . '/.htaccess', "Require all denied\n");
    }
}

function map_template_manifest_path(string $dir): string
{
    return rtrim($dir, '/') . '/manifest.json';
}

function map_template_source_path(string $dir): string
{
    return rtrim($dir, '/') . '/source.map';
}

function map_template_thumb_path(string $dir): string
{
    return rtrim($dir, '/') . '/thumb.png';
}

function map_template_load_manifest(string $dir): ?array
{
    $path = map_template_manifest_path($dir);
    if (!is_file($path)) {
        return null;
    }
    $raw = @file_get_contents($path);
    if (!is_string($raw) || $raw === '') {
        return null;
    }
    $manifest = json_decode($raw, true);
    if (!is_array($manifest)) {
        return null;
    }
    $id = (string)($manifest['id'] ?? '');
    if (!map_template_valid_id($id)) {
        return null;
    }
    if (!map_template_valid_name((string)($manifest['name'] ?? ''))) {
        return null;
    }
    return $manifest;
}

function map_template_read_source(string $dir): ?string
{
    $path = map_template_source_path($dir);
    if (!is_file($path) || !is_readable($path)) {
        return null;
    }
    $bytes = @file_get_contents($path);
    if (!is_string($bytes) || $bytes === '' || strlen($bytes) > MAP_TEMPLATE_MAX_BYTES) {
        return null;
    }
    return $bytes;
}

function map_template_stats(string $bytes): array
{
    $model = map_theme_model_read($bytes, MAP_TEMPLATE_MAX_BYTES, MAP_THEME_MAX_UNCOMPRESSED);
    $desc = map_theme_describe_map($model);
    $images = $desc['images'];
    $visualImages = 0;
    foreach ($images as $image) {
        if (!$image['external']) {
            $visualImages++;
        }
    }
    $visualLayers = 0;
    $nonVisualLayers = 0;
    $gameplayLayers = 0;
    foreach ($desc['layers'] as $layer) {
        if ($layer['isVisual']) {
            $visualLayers++;
        } elseif ((int)($layer['layerType'] ?? 0) === 2) {
            $gameplayLayers++;
        } else {
            $nonVisualLayers++;
        }
    }
    $sounds = 0;
    foreach ($model['types'] as $t) {
        if ((int)$t['type'] === 7) {
            $sounds += count($t['items']);
        }
    }
    $enveloped = 0;
    $envpoints = 0;
    $points = 0;
    $extended = 0;
    foreach ($model['types'] as $t) {
        $type = (int)$t['type'];
        if ($type === 3) {
            $enveloped += count($t['items']);
            foreach ($t['items'] as $item) {
                $points += strlen($item['payload']) >= 16 ? ddnet_i32($item['payload'], 12) : 0;
            }
        } elseif ($type === 6) {
            $envpoints += count($t['items']);
        } elseif ($type >= 0xff00) {
            $extended += count($t['items']);
        }
    }
    return [
        'images' => count($images),
        'embeddedImages' => $visualImages,
        'layers' => count($desc['layers']),
        'visualLayers' => $visualLayers,
        'gameplayLayers' => $gameplayLayers,
        'otherLayers' => $nonVisualLayers,
        'groups' => count($desc['groups']),
        'envelopes' => $enveloped,
        'envpointsItems' => $envpoints,
        'points' => $points,
        'sounds' => $sounds,
        'extendedItems' => $extended,
        'rawBlocks' => count($model['raw']),
    ];
}

function map_template_load(string $dataDir, string $id): ?array
{
    if (!map_template_valid_id($id)) {
        return null;
    }
    $dir = map_template_safe_dir($dataDir, $id);
    $manifest = map_template_load_manifest($dir);
    if ($manifest === null) {
        return null;
    }
    $bytes = map_template_read_source($dir);
    if ($bytes === null) {
        return null;
    }
    try {
        map_theme_model_read($bytes, MAP_TEMPLATE_MAX_BYTES, MAP_THEME_MAX_UNCOMPRESSED);
        ddnet_parse_datafile($bytes, MAP_TEMPLATE_MAX_BYTES, MAP_THEME_MAX_UNCOMPRESSED, true);
    } catch (Throwable $e) {
        return null;
    }
    $stats = map_template_stats($bytes);
    return [
        'manifest' => $manifest,
        'sourceBytes' => $bytes,
        'sourcePath' => map_template_source_path($dir),
        'stats' => $stats,
        'thumbnailPath' => is_file(map_template_thumb_path($dir)) ? map_template_thumb_path($dir) : null,
    ];
}

function map_template_list(string $dataDir): array
{
    if (!is_dir($dataDir)) {
        return [];
    }
    $items = [];
    foreach (glob(rtrim($dataDir, '/') . '/*', GLOB_ONLYDIR) ?: [] as $entry) {
        $id = basename($entry);
        $loaded = map_template_load($dataDir, $id);
        if ($loaded === null) {
            continue;
        }
        $manifest = $loaded['manifest'];
        $items[] = [
            'id' => (string)$manifest['id'],
            'name' => (string)$manifest['name'],
            'description' => (string)($manifest['description'] ?? ''),
            'image' => (string)($manifest['image'] ?? ''),
            'sourceWorldId' => isset($manifest['sourceWorldId']) ? (int)$manifest['sourceWorldId'] : null,
            'sourceMap' => (string)($manifest['sourceMap'] ?? ''),
            'createdAt' => (string)($manifest['createdAt'] ?? ''),
            'updatedAt' => (string)($manifest['updatedAt'] ?? ''),
            'stats' => $loaded['stats'],
            'thumbnail' => $loaded['thumbnailPath'] !== null ? true : false,
        ];
    }
    usort($items, static fn($a, $b) => strcasecmp($a['name'], $b['name']));
    return $items;
}

function map_template_slug(string $name): string
{
    $slug = strtolower(trim($name));
    $slug = preg_replace('/[^a-z0-9_-]+/', '_', $slug) ?? '';
    $slug = preg_replace('/[-_]+/', '_', $slug) ?? '';
    $slug = trim($slug, '-_');
    if ($slug === '') {
        $slug = 'template';
    }
    if (!preg_match('/^[a-z0-9]/', $slug)) {
        $slug = 't_' . $slug;
    }
    return substr($slug, 0, 41);
}

function map_template_unique_id(string $dataDir, string $id): string
{
    $candidate = $id;
    $n = 2;
    while (is_dir(rtrim($dataDir, '/') . '/' . $candidate) && $n < 100) {
        $candidate = substr($id, 0, 37) . '_' . $n;
        $n++;
    }
    return $candidate;
}

function map_template_create(string $dataDir, int $worldId, string $sourceMap, string $sourceBytes, array $input): array
{
    map_template_data_dir($dataDir);

    $candidateId = map_template_valid_id((string)($input['id'] ?? '')) ? (string)$input['id'] : null;
    $name = trim((string)($input['name'] ?? ''));
    if (!map_template_valid_name($name)) {
        map_template_fail('Шаблон: нужны имя и идентификатор.');
    }
    $description = trim((string)($input['description'] ?? ''));
    if (!map_template_valid_description($description)) {
        map_template_fail('Шаблон: описание слишком длинно.');
    }
    $thumb = map_template_decode_thumb((string)($input['thumbData'] ?? ''));
    if (trim((string)($input['thumbData'] ?? '')) !== '' && $thumb === null) {
        map_template_fail('Снимок шаблона должен быть валидным PNG.');
    }

    // The source map must be a valid DDNet v4 datafile and a real map.
    ddnet_parse_header($sourceBytes, MAP_TEMPLATE_MAX_BYTES);
    map_theme_model_read($sourceBytes, MAP_TEMPLATE_MAX_BYTES, MAP_THEME_MAX_UNCOMPRESSED);

    $id = $candidateId ?? map_template_slug($name);
    $id = map_template_unique_id($dataDir, $id);
    $target = map_template_safe_dir($dataDir, $id);
    if (!@mkdir($target, 0700) && !is_dir($target)) {
        map_template_fail('Не удалось создать каталог шаблона.');
    }
    if ($thumb !== null && !@file_put_contents($target . '/thumb.png', $thumb)) {
        map_template_fail('Не удалось сохранить снимок шаблона.');
    }
    if (!@file_put_contents($target . '/source.map', $sourceBytes)) {
        map_template_fail('Не удалось сохранить карту шаблона.');
    }
    $now = gmdate('c');
    $manifest = [
        'id' => $id,
        'name' => $name,
        'description' => $description,
        'image' => $thumb !== null ? 'thumb.png' : '',
        'sourceWorldId' => (int)$worldId,
        'sourceMap' => $sourceMap,
        'sourceSha256' => hash('sha256', $sourceBytes),
        'sourceStats' => map_template_stats($sourceBytes),
        'version' => MAP_TEMPLATE_VERSION,
        'createdAt' => $now,
        'updatedAt' => $now,
    ];
    $raw = json_encode($manifest, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    if (!is_string($raw) || !@file_put_contents($target . '/manifest.json', $raw . "\n")) {
        map_template_fail('Не удалось сохранить манифест шаблона.');
    }
    return ['manifest' => $manifest];
}

function map_template_update(string $dataDir, string $id, array $input): array
{
    $dir = map_template_safe_dir($dataDir, $id);
    $manifest = map_template_load_manifest($dir);
    if ($manifest === null) {
        map_template_fail('Шаблон не найден.');
    }
    $updated = false;
    if (array_key_exists('name', $input)) {
        $name = trim((string)$input['name']);
        if (!map_template_valid_name($name)) {
            map_template_fail('Шаблон: некорректное имя.');
        }
        $manifest['name'] = $name;
        $updated = true;
    }
    if (array_key_exists('description', $input)) {
        $description = trim((string)$input['description']);
        if (!map_template_valid_description($description)) {
            map_template_fail('Шаблон: описание слишком длинно.');
        }
        $manifest['description'] = $description;
        $updated = true;
    }
    if (array_key_exists('image', $input)) {
        $provided = trim((string)$input['image']);
        if ($provided === '') {
            // Explicit reset: the thumbnail is cleared.
            @unlink(map_template_thumb_path($dir));
            $manifest['image'] = '';
            $updated = true;
        } else {
            $thumb = map_template_decode_thumb($provided);
            if ($thumb === null) {
                map_template_fail('Снимок шаблона должен быть валидным PNG.');
            }
            if (!@file_put_contents(map_template_thumb_path($dir), $thumb)) {
                map_template_fail('Не удалось сохранить снимок шаблона.');
            }
            $manifest['image'] = 'thumb.png';
            $updated = true;
        }
    }
    if ($updated) {
        $manifest['updatedAt'] = gmdate('c');
        $raw = json_encode($manifest, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        if (!is_string($raw) || !@file_put_contents(map_template_manifest_path($dir), $raw . "\n")) {
            map_template_fail('Не удалось сохранить манифест шаблона.');
        }
    }
    return ['manifest' => $manifest];
}

function map_template_delete(string $dataDir, string $id): bool
{
    if (!map_template_valid_id($id)) {
        return false;
    }
    $dir = map_template_safe_dir($dataDir, $id);
    if (!is_dir($dir)) {
        return false;
    }
    $removed = true;
    foreach (@glob($dir . '/*') ?: [] as $entry) {
        if (is_dir($entry)) {
            $removed = map_template_delete($entry, basename($entry)) && $removed;
            @rmdir($entry);
            continue;
        }
        if (!@unlink($entry)) {
            $removed = false;
        }
    }
    @rmdir($dir);
    return $removed;
}

// ── Visual layer import ────────────────────────────────────────────────────────

/** Whether a template layer is copyable (image not skipped, raw data present). */
function map_template_layer_solvable(array $layer, array $imagesByOrdinal): bool
{
    if (!$layer['isVisual']) {
        return false;
    }
    if ($layer['image'] !== -1) {
        $image = $imagesByOrdinal[$layer['image']] ?? null;
        if ($image === null || $image['external']) {
            return false;
        }
    }
    return true;
}

/** A template group can be imported when every member layer is imported. */
function map_template_group_importable(array $group, array $importOrdinalByTemplateOrdinal, array $layers): bool
{
    $start = (int)($group['startLayer'] ?? -1);
    $num = (int)($group['numLayers'] ?? 0);
    if ($start < 0 || $num < 1) {
        return false;
    }
    for ($i = 0; $i < $num; $i++) {
        $ordinal = $start + $i;
        if (!isset($importOrdinalByTemplateOrdinal[$ordinal]) || !isset($layers[$ordinal])) {
            return false;
        }
    }
    return true;
}

/**
 * Merge the template's visual content into the target map in place.
 *
 * All template layers are inserted at the global $insertAt position. The
 * target's own layers at or after $insertAt shift up by $k. The template's
 * visual groups are appended with their startLayer shifted.
 *
 * This function is stateless (operates on the models, not files).
 *
 * @return array{model:array, info:array}
 */
function map_template_merge(array $targetModel, array $targetDesc, array $templateModel, array $templateDesc, int $insertAt): array
{
    // ── Pre-checks ── (refuse to mix two envelope systems) ─────────────────
    $targetEnvelopeCount = 0;
    foreach ($targetModel['types'] as $entry) {
        if ((int)$entry['type'] === 3) {
            $targetEnvelopeCount += count($entry['items']);
        }
    }
    if ($targetEnvelopeCount > 0) {
        map_template_fail('Карта уже содержит анимации (envelopes). Чтобы добавить шаблон с анимациями, выберите карту без собственных конвертов или удалите анимации.');
    }
    $targetExtendedCount = 0;
    foreach ($targetModel['types'] as $entry) {
        if ((int)$entry['type'] >= 0xff00) {
            $targetExtendedCount += count($entry['items']);
        }
    }
    if ($targetExtendedCount > 0) {
        map_template_fail('Карта содержит расширенные элементы (extended items). Шаблоны с анимациями пока не могут вставляться в такие карты.');
    }

    // ── Projected insert point ───────────────────────────────────────────────
    $targetLayersTypeIndex = map_theme_type_index($targetModel, 5);
    if ($targetLayersTypeIndex === null) {
        map_template_fail('Карта не содержит слоёв.');
    }
    $targetLayerItems = $targetModel['types'][$targetLayersTypeIndex]['items'];
    $targetLayerCount = count($targetLayerItems);
    $insertAt = max(0, min($insertAt, $targetLayerCount));

    // ── Map import ordinals ─────────────────────────────────────────────────
    $imagesByOrdinal = [];
    foreach ($templateDesc['images'] as $image) {
        $imagesByOrdinal[$image['ordinal']] = $image;
    }
    $layers = $templateDesc['layers'];
    $importByTemplateOrdinal = []; // template layer ordinal => import ordinal
    $skippedLayers = 0;
    for ($i = 0; $i < count($layers); $i++) {
        $layer = $layers[$i];
        if (!map_template_layer_solvable($layer, $imagesByOrdinal)) {
            $skippedLayers++;
            continue;
        }
        $importByTemplateOrdinal[$i] = count($importByTemplateOrdinal);
    }
    if (!$importByTemplateOrdinal) {
        map_template_fail('Шаблон не содержит импортируемых визуальных слоёв (tiles/quads).');
    }
    // All template images are imported (per spec), except external ones.
    $skippedExternalImages = 0;
    $skippedMissingImages = 0;
    $imageOrdinalMap = [];       // template image ordinal => new image ordinal (target)
    $appendImageCount = 0;
    $targetImageCount = 0;
    foreach ($targetModel['types'] as $entry) {
        if ((int)$entry['type'] === 2) {
            $targetImageCount = count($entry['items']);
            break;
        }
    }
    foreach ($templateDesc['images'] as $image) {
        $ordinal = (int)$image['ordinal'];
        if ($image['external']) {
            $skippedExternalImages++;
            continue;
        }
        $imageOrdinalMap[$ordinal] = $targetImageCount + $appendImageCount;
        $appendImageCount++;
    }

    // ── New raw blocks (copied verbatim from the template) ──────────────────
    $templateRaw = $templateModel['raw'];
    $newRaw = [];          // ['c' => compressed bytes, 'usize' => int]
    $newRawIndexByTemplateIndex = []; // template raw index => new raw index
    $copyRaw = function (int $index) use (&$newRaw, &$newRawIndexByTemplateIndex, $templateRaw, $targetModel): int {
        if (isset($newRawIndexByTemplateIndex[$index])) {
            return $newRawIndexByTemplateIndex[$index];
        }
        $entry = $templateRaw[$index] ?? null;
        if ($entry === null) {
            return -1;
        }
        $newIndex = count($targetModel['raw']) + count($newRaw);
        $newRawIndexByTemplateIndex[$index] = $newIndex;
        $newRaw[] = ['c' => (string)$entry['c'], 'usize' => (int)$entry['usize'], 'p' => null, 'dirty' => false];
        return $newIndex;
    };

    // ── Images ────────────────────────────────────────────────────────────────
    $templateImageTypeIdx = null;
    foreach ($templateModel['types'] as $ti => $entry) {
        if ((int)$entry['type'] === 2) {
            $templateImageTypeIdx = $ti;
            break;
        }
    }
    $newImageItems = [];
    if ($templateImageTypeIdx !== null) {
        $type = $templateModel['types'][$templateImageTypeIdx];
        foreach ($type['items'] as $itemIndex => $item) {
            if (!isset($imageOrdinalMap[$itemIndex])) {
                continue;
            }
            $payload = (string)$item['payload'];
            if (strlen($payload) < 24) {
                continue;
            }
            $nameIdx = ddnet_i32($payload, 16);
            $dataIdx = ddnet_i32($payload, 20);
            $nameNew = $nameIdx >= 0 ? $copyRaw($nameIdx) : -1;
            $dataNew = $dataIdx >= 0 ? $copyRaw($dataIdx) : -1;
            if ($nameNew < 0 || $dataNew < 0) {
                // The image's name or data block is missing — skip it entirely.
                unset($imageOrdinalMap[$itemIndex]);
                $skippedMissingImages++;
                continue;
            }
            $newPayload = map_theme_payload_put_u32($payload, 16, $nameNew);
            $newPayload = map_theme_payload_put_u32($newPayload, 20, $dataNew);
            $newImageItems[] = [
                'id' => $imageOrdinalMap[$itemIndex],
                'payload' => $newPayload,
            ];
        }
    }
    // Layers that referenced a now-skipped image must be skipped too.
    foreach ($layers as $i => $layer) {
        $imgOrdinal = (int)($layer['image'] ?? -1);
        if ($imgOrdinal >= 0 && !isset($imageOrdinalMap[$imgOrdinal])) {
            unset($importByTemplateOrdinal[$i]);
            $skippedLayers++;
        }
    }

    // Spec: all non-external template images go into the target, not only
    // the ones referenced by surviving layers. Keep them.
    $images = $newImageItems; // $newImageItems already holds the copied items

    // ── Layers ───────────────────────────────────────────────────────────────
    $targetLayerItems = $targetModel['types'][$targetLayersTypeIndex]['items'];
    $targetLayerCount = count($targetLayerItems);

    $newLayerItems = [];
    foreach (array_keys($importByTemplateOrdinal) as $templateOrdinal) {
        $layerDesc = $layers[$templateOrdinal];
        $templateItem = null;
        foreach ($templateModel['types'] as $entry) {
            if ((int)$entry['type'] === 5) {
                $templateItem = $entry['items'][$templateOrdinal] ?? null;
                break;
            }
        }
        if ($templateItem === null) {
            $skippedLayers++;
            continue;
        }
        $payload = (string)$templateItem['payload'];
        $imageOrdinal = (int)($layerDesc['image'] ?? -1);
        $newImageOrdinal = $imageOrdinal >= 0 ? ($imageOrdinalMap[$imageOrdinal] ?? -1) : -1;
        if ($imageOrdinal >= 0 && $newImageOrdinal < 0) {
            $skippedLayers++;
            continue;
        }
        $dataIndex = (int)($layerDesc['dataIndex'] ?? -1);
        $newDataIndex = $dataIndex >= 0 ? $copyRaw($dataIndex) : -1;
        if ($dataIndex >= 0 && $newDataIndex < 0) {
            $skippedLayers++;
            continue;
        }
        $kind = $layerDesc['kind'];
        if ($kind === 'tiles') {
            $payload = map_theme_payload_put_u32($payload, 52, $newImageOrdinal);
            $payload = map_theme_payload_put_u32($payload, 56, $newDataIndex);
        } elseif ($kind === 'quads') {
            $payload = map_theme_payload_put_u32($payload, 20, $newDataIndex);
            $payload = map_theme_payload_put_u32($payload, 24, $newImageOrdinal);
        } else {
            $skippedLayers++;
            continue;
        }
        $globalIndex = $insertAt + count($newLayerItems);
        $newLayerItems[] = [
            'id' => $globalIndex,
            'payload' => $payload,
            'templateOrdinal' => $templateOrdinal,
        ];
    }

    // Rebuild the final import map from the layers that actually survived
    // layer creation; group membership is checked against this map.
    $finalImportByTemplateOrdinal = [];
    foreach ($newLayerItems as $item) {
        $finalImportByTemplateOrdinal[$item['templateOrdinal']] = count($finalImportByTemplateOrdinal);
    }
    $importByTemplateOrdinal = $finalImportByTemplateOrdinal;
    $k = count($newLayerItems);

    // ── Insert into target ───────────────────────────────────────────────────
    $newLayerPayloads = [];
    foreach ($newLayerItems as $item) {
        $newLayerPayloads[] = ['id' => $item['id'], 'payload' => $item['payload']];
    }
    $mergedItems = array_merge(
        array_slice($targetLayerItems, 0, $insertAt),
        $newLayerPayloads,
        array_slice($targetLayerItems, $insertAt)
    );
    // Re-number ids to global ordinals (DDNet convention).
    foreach ($mergedItems as $i => &$item) {
        $item['id'] = $i;
    }
    unset($item);
    $targetModel['types'][$targetLayersTypeIndex]['items'] = $mergedItems;

    // ── Shift/split target groups ───────────────────────────────────────────
    $groupTypeIdx = map_theme_type_index($targetModel, 4);
    if ($groupTypeIdx !== null) {
        $newGroupItems = [];
        foreach ($targetModel['types'][$groupTypeIdx]['items'] as $item) {
            $payload = (string)$item['payload'];
            $start = ddnet_i32($payload, 20);
            $num = strlen($payload) >= 28 ? ddnet_i32($payload, 24) : 0;
            if ($num <= 0) {
                // Empty group: keep it untouched.
                $newGroupItems[] = ['id' => $item['id'], 'payload' => $payload];
                continue;
            }
            if ($start >= $insertAt) {
                // Entirely below the insertion: shift by k.
                $payload = map_theme_payload_put_u32($payload, 20, $start + $k);
                $newGroupItems[] = ['id' => $item['id'], 'payload' => $payload];
                continue;
            }
            if ($start + $num <= $insertAt) {
                // Entirely above the insertion point: unchanged.
                $newGroupItems[] = ['id' => $item['id'], 'payload' => $payload];
                continue;
            }
            // Straddle: split into LEFT (above) + RIGHT (below). Ids are not
            // assigned here — the renumbering pass below gives every group a
            // unique ordinal, regardless of how many pieces the split created.
            $leftNum = $insertAt - $start;
            $rightNum = $num - $leftNum;
            if ($leftNum > 0) {
                $leftPayload = map_theme_payload_put_u32($payload, 24, $leftNum);
                $newGroupItems[] = ['id' => -1, 'payload' => $leftPayload];
            }
            $rightPayload = map_theme_payload_put_u32($payload, 20, $insertAt + $k);
            $rightPayload = map_theme_payload_put_u32($rightPayload, 24, $rightNum);
            $newGroupItems[] = ['id' => -1, 'payload' => $rightPayload];
        }
        // Renumber every group to a dense unique ordinal — the straddle split
        // may have created more pieces than there were original groups.
        foreach ($newGroupItems as $i => &$item) {
            $item['id'] = $i;
        }
        unset($item);
        $targetModel['types'][$groupTypeIdx]['items'] = $newGroupItems;
    }

    // ── Append template groups (all members imported) ───────────────────────
    $templateGroupTypeIdx = map_theme_type_index($templateModel, 4);
    $newGroupItems = [];
    $skippedGroups = 0;
    if ($templateGroupTypeIdx !== null) {
        $templateGroups = $templateDesc['groups'];
        foreach ($templateModel['types'][$templateGroupTypeIdx]['items'] as $gi => $item) {
            $group = $templateGroups[$gi] ?? null;
            if ($group === null) {
                $skippedGroups++;
                continue;
            }
            if (!map_template_group_importable($group, $importByTemplateOrdinal, $layers)) {
                $skippedGroups++;
                continue;
            }
            $start = (int)($group['startLayer'] ?? -1);
            $num = (int)($group['numLayers'] ?? 0);
            $members = [];
            for ($i = 0; $i < $num; $i++) {
                $members[] = $importByTemplateOrdinal[$start + $i];
            }
            $newStart = $insertAt + $members[0];
            $payload = (string)$item['payload'];
            $payload = map_theme_payload_put_u32($payload, 20, $newStart);
            $payload = map_theme_payload_put_u32($payload, 24, $num);
            $newGroupItems[] = ['id' => (int)$item['id'], 'payload' => $payload];
        }
    }
    if ($newGroupItems) {
        $existingGroups = $groupTypeIdx !== null ? $targetModel['types'][$groupTypeIdx]['items'] : [];
        $existingCount = count($existingGroups);
        foreach ($newGroupItems as $idx => &$item) {
            $item['id'] = $existingCount + $idx;
        }
        unset($item);
        if ($groupTypeIdx === null) {
            $targetModel['types'][] = ['type' => 4, 'items' => $newGroupItems];
        } else {
            $targetModel['types'][$groupTypeIdx]['items'] = array_merge($existingGroups, $newGroupItems);
        }
    }

    // ── Append template images (all non-external) ──────────────────────────
    if ($images) {
        $imageTypeIdx = map_theme_type_index($targetModel, 2);
        if ($imageTypeIdx === null) {
            $targetModel['types'][] = ['type' => 2, 'items' => $images];
        } else {
            $targetModel['types'][$imageTypeIdx]['items'] = array_merge(
                $targetModel['types'][$imageTypeIdx]['items'],
                $images
            );
        }
    }

    // ── Envelopes (verbatim) ──────────────────────────────────────────────────
    $templateEnvelopeTypeIdx = null;
    foreach ($templateModel['types'] as $ti => $entry) {
        if ((int)$entry['type'] === 3) {
            $templateEnvelopeTypeIdx = $ti;
            break;
        }
    }
    $newEnvelopeItems = [];
    if ($templateEnvelopeTypeIdx !== null) {
        foreach ($templateModel['types'][$templateEnvelopeTypeIdx]['items'] as $item) {
            $newEnvelopeItems[] = ['id' => $item['id'], 'payload' => (string)$item['payload']];
        }
    }
    if ($newEnvelopeItems) {
        $targetModel['types'][] = ['type' => 3, 'items' => $newEnvelopeItems];
    }

    // ── Envelope points + bezier extended items ──────────────────────────────
    $templateEnvTypeIdx = null;
    foreach ($templateModel['types'] as $ti => $entry) {
        if ((int)$entry['type'] === 6) {
            $templateEnvTypeIdx = $ti;
            break;
        }
    }
    $copiedPoints = 0;
    $copiedEnvelopes = 0;
    if ($templateEnvTypeIdx !== null) {
        $envItems = [];
        foreach ($templateModel['types'][$templateEnvTypeIdx]['items'] as $item) {
            $envItems[] = ['id' => $item['id'], 'payload' => (string)$item['payload']];
        }
        $targetModel['types'][] = ['type' => 6, 'items' => $envItems];
    }
    foreach ($newEnvelopeItems as $envItem) {
        $payload = (string)$envItem['payload'];
        if (strlen($payload) >= 16) {
            $copiedPoints += ddnet_i32($payload, 12); // numPoints
        }
        $copiedEnvelopes++;
    }

    $extendedTypes = [];
    foreach ($templateModel['types'] as $ti => $entry) {
        $type = (int)$entry['type'];
        if ($type >= 0xff00) {
            $extendedTypes[] = $ti;
        }
    }
    $copiedExtended = 0;
    if ($extendedTypes) {
        // The target carries no extended items (it has no animations) — append.
        foreach ($extendedTypes as $ti) {
            $type = $templateModel['types'][$ti];
            $extItems = [];
            foreach ($type['items'] as $item) {
                $extItems[] = ['id' => $item['id'], 'payload' => (string)$item['payload']];
            }
            $copiedExtended += count($extItems);
            $targetModel['types'][] = ['type' => (int)$type['type'], 'items' => $extItems];
        }
    }

    // ── Sounds (reported, never copied) ──────────────────────────────────────
    $templateSounds = 0;
    foreach ($templateModel['types'] as $entry) {
        if ((int)$entry['type'] === 7) {
            $templateSounds += count($entry['items']);
        }
    }

    // ── Apply raw block copies ────────────────────────────────────────────────
    $targetModel['raw'] = array_merge($targetModel['raw'], $newRaw);

    return [
        'model' => $targetModel,
        'info' => [
            'layers_inserted' => $k,
            'groups_inserted' => count($newGroupItems),
            'images_inserted' => count($images),
            'envelopes_inserted' => count($newEnvelopeItems),
            'points_copied' => $copiedPoints,
            'extended_items_copied' => $copiedExtended,
            'layers_skipped' => $skippedLayers,
            'images_skipped' => $skippedExternalImages,
            'images_skipped_missing' => $skippedMissingImages,
            'groups_skipped' => $skippedGroups,
            'sounds_skipped' => $templateSounds,
            'insert_at' => $insertAt,
        ],
    ];
}

/**
 * Read the source map of the template and merge it into the target map.
 *
 * @param array{position:string, layerOrdinal:int|null} $positionInfo
 * @return array{bytes:string, info:array}
 */
function map_template_apply_bytes(string $targetBytes, string $templateBytes, string $position, ?int $layerOrdinal): array
{
    if (strlen($targetBytes) > MAP_TEMPLATE_MAX_BYTES || strlen($templateBytes) > MAP_TEMPLATE_MAX_BYTES) {
        map_template_fail('Файл карты превышает лимит.');
    }
    if (!in_array($position, ['top', 'bottom', 'above', 'below'], true)) {
        map_template_fail('Некорректная позиция слоёв.');
    }
    $targetModel = map_theme_model_read($targetBytes, MAP_TEMPLATE_MAX_BYTES, MAP_THEME_MAX_UNCOMPRESSED);
    $targetDesc = map_theme_describe_map($targetModel);
    $targetLayerCount = count($targetDesc['layers']);

    if ($position === 'top') {
        $insertAt = $targetLayerCount;
    } elseif ($position === 'bottom') {
        $insertAt = 0;
    } else {
        if ($layerOrdinal === null) {
            map_template_fail('Не выбран слой для позиционирования.');
        }
        if ($layerOrdinal < 0 || $layerOrdinal >= $targetLayerCount) {
            map_template_fail('Слой для позиционирования не найден.');
        }
        $insertAt = $position === 'above' ? $layerOrdinal + 1 : $layerOrdinal;
    }

    $templateModel = map_theme_model_read($templateBytes, MAP_TEMPLATE_MAX_BYTES, MAP_THEME_MAX_UNCOMPRESSED);
    $templateDesc = map_theme_describe_map($templateModel);

    $merged = map_template_merge($targetModel, $targetDesc, $templateModel, $templateDesc, $insertAt);
    $bytes = map_theme_model_write($merged['model']);
    ddnet_parse_datafile($bytes, MAP_TEMPLATE_MAX_BYTES, MAP_THEME_MAX_UNCOMPRESSED, true);

    $info = $merged['info'];
    $info['bytes'] = strlen($bytes);
    $info['position'] = $position;
    $info['layerOrdinal'] = $layerOrdinal;
    return [
        'bytes' => $bytes,
        'info' => $info,
    ];
}
