<?php
// Map templates: server-stored snapshots of a world's map for insertion into
// another world's map.
//
// A template is provisioned outside the editor as `data/templates/<id>/`:
//   manifest.json — { id, name, description, sourceSha256? }
//   source.map    — validated DDNet .map file
//   thumb.png     — optional preview image
//
// Applying a template merges the TEMPLATE's visual content into the target:
//   • non-external images, sounds and named envelopes are merged by asset name;
//   • identical named animation curves are shared; conflicting curves are
//     appended separately so target quads keep their original animation;
//   • every visual LAYER (tiles/quads) is inserted at the requested global
//     position of the target's layer stack;
//   • every template GROUP whose members are all imported is inserted into
//     the group table at the matching layer-stack position;
//   • target groups with startLayer >= the insertion point shift by the number
//     of inserted layers.
//
// Deliberately never imported:
//   • gameplay/front/switch/tele/speedup/tune layers (target's world engine
//     uses its own gameplay layer — importing copies would break the world);
//   • external (mapres-referenced) images — they carry no embedded payload and
//     cannot be copied without the source mapres.
//
// The merged file is re-validated with ddnet_parse_datafile() in verify mode.
declare(strict_types=1);

require_once __DIR__ . '/map-datafile.php';
require_once __DIR__ . '/map-theme-lib.php';

const MAP_TEMPLATE_MAX_BYTES = 50331648;        // 48 MiB, same limit as themes
const MAP_TEMPLATE_MAX_NAME = 80;
const MAP_TEMPLATE_MAX_DESCRIPTION = 500;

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

function map_template_safe_dir(string $dataDir, string $id): string
{
    if (!map_template_valid_id($id)) map_template_fail('Некорректный идентификатор шаблона.');
    $base = realpath($dataDir);
    if ($base === false) map_template_fail('Каталог шаблонов не найден.');
    $candidate = $base . DIRECTORY_SEPARATOR . $id;
    if (is_link($candidate)) map_template_fail('Каталог шаблона не может быть символической ссылкой.');
    $real = realpath($candidate);
    if ($real !== false && dirname($real) !== $base) map_template_fail('Каталог шаблона выходит за пределы хранилища.');
    return $candidate;
}

function map_template_safe_file(string $dir, string $name): ?string
{
    if (!in_array($name, ['manifest.json', 'source.map', 'thumb.png'], true)) return null;
    $base = realpath($dir);
    $path = realpath(rtrim($dir, '/') . '/' . $name);
    if ($base === false || $path === false || !is_file($path) || !is_readable($path)) return null;
    return str_starts_with($path, rtrim($base, DIRECTORY_SEPARATOR) . DIRECTORY_SEPARATOR) ? $path : null;
}

function map_template_load_manifest(string $dir): ?array
{
    $path = map_template_safe_file($dir, 'manifest.json');
    if ($path === null) {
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
    $path = map_template_safe_file($dir, 'source.map');
    if ($path === null) {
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
    if ($manifest === null || (string)$manifest['id'] !== $id) {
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
    $checksum = strtolower(trim((string)($manifest['sourceSha256'] ?? '')));
    if ($checksum !== '' && (preg_match('/^[a-f0-9]{64}$/', $checksum) !== 1 || !hash_equals($checksum, hash('sha256', $bytes)))) {
        return null;
    }
    $stats = map_template_stats($bytes);
    return [
        'manifest' => $manifest,
        'sourceBytes' => $bytes,
        'stats' => $stats,
        'thumbnailPath' => map_template_safe_file($dir, 'thumb.png'),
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
            'image' => $loaded['thumbnailPath'] !== null ? 'thumb.png' : '',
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
function map_template_merge(array $targetModel, array $targetDesc, array $templateModel, array $templateDesc, int $insertAt, bool $replaceNamedAssets = true, ?int $protectedImageCount = null, ?int $protectedEnvelopeCount = null): array
{
    // Existing envelope animations are merged by their names below.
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
    // Import template textures without mutating the target map's image items.
    // Same-name but different pixels must get their own ordinal: replacing a
    // target image changes every existing layer that refers to that image.
    $skippedExternalImages = 0;
    $skippedMissingImages = 0;
    $imageOrdinalMap = [];       // template image ordinal => target image ordinal
    $appendImageCount = 0;
    $targetImageCount = 0;
    $targetImageByName = [];
    foreach ($targetModel['types'] as $entry) {
        if ((int)$entry['type'] !== 2) continue;
        $targetImageCount = count($entry['items']);
        foreach ($targetDesc['images'] ?? [] as $existingImage) {
            $name = mb_strtolower(trim((string)($existingImage['name'] ?? '')), 'UTF-8');
            if ($name !== '') $targetImageByName[$name][] = ['ordinal' => (int)$existingImage['ordinal'], 'image' => $existingImage];
        }
        break;
    }
    $protectedImageCount = $protectedImageCount === null
        ? $targetImageCount
        : max(0, min($targetImageCount, $protectedImageCount));
    $imageSignature = static function (array &$model, array $image): ?string {
        if (!empty($image['external'])) return null;
        $dataIndex = (int)($image['imageDataIndex'] ?? -1);
        if ($dataIndex < 0) return null;
        try {
            $rgba = map_theme_raw_plain($model, $dataIndex);
            return hash('sha256', pack('V2', (int)($image['width'] ?? 0), (int)($image['height'] ?? 0)) . $rgba);
        } catch (Throwable) {
            return null;
        }
    };
    foreach ($templateDesc['images'] as $image) {
        $ordinal = (int)$image['ordinal'];
        if ($image['external']) {
            $skippedExternalImages++;
            continue;
        }
        $name = mb_strtolower(trim((string)($image['name'] ?? '')), 'UTF-8');
        $matches = $name !== '' ? ($targetImageByName[$name] ?? []) : [];
        $importedMatch = null;
        foreach (array_reverse($matches) as $candidate) {
            if ((int)$candidate['ordinal'] >= $protectedImageCount) {
                $importedMatch = $candidate;
                break;
            }
        }
        if ($importedMatch !== null) {
            // Conflicts between template plugins retain their established
            // priority behavior, but only imported assets can be replaced.
            $imageOrdinalMap[$ordinal] = (int)$importedMatch['ordinal'];
            continue;
        }
        $baseMatch = null;
        foreach ($matches as $candidate) {
            if ((int)$candidate['ordinal'] < $protectedImageCount) { $baseMatch = $candidate; break; }
        }
        if ($baseMatch !== null) {
            $targetSignature = $imageSignature($targetModel, $baseMatch['image']);
            $templateSignature = $imageSignature($templateModel, $image);
            if ($targetSignature !== null && $templateSignature !== null && hash_equals($targetSignature, $templateSignature)) {
                $imageOrdinalMap[$ordinal] = (int)$baseMatch['ordinal'];
                continue;
            }
        }
        // Do not add this merge's pending image to the name lookup. A single
        // template may itself contain duplicate names with different pixels;
        // those must stay separate rather than silently collapsing onto the
        // last image item. A later plugin merge can resolve the imported name
        // against the now-committed target and apply normal priority rules.
        $newOrdinal = $targetImageCount + $appendImageCount++;
        $imageOrdinalMap[$ordinal] = $newOrdinal;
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
    $replacementImageItems = [];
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
            $mappedOrdinal = $imageOrdinalMap[$itemIndex];
            if ($mappedOrdinal < $targetImageCount && ($mappedOrdinal < $protectedImageCount || !$replaceNamedAssets)) continue;
            if ($mappedOrdinal >= $targetImageCount && isset($newImageItems[$mappedOrdinal])) continue;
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
            $mappedItem = ['id' => $mappedOrdinal, 'payload' => $newPayload];
            if ($mappedOrdinal < $targetImageCount) {
                if ($replaceNamedAssets) $replacementImageItems[$mappedOrdinal] = $mappedItem;
            } else {
                $newImageItems[$mappedOrdinal] = $mappedItem;
            }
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
    $images = array_values($newImageItems);
    if ($replacementImageItems) {
        $targetImageTypeIdx = map_theme_type_index($targetModel, 2);
        if ($targetImageTypeIdx !== null) {
            foreach ($replacementImageItems as $ordinal => $item) {
                if (isset($targetModel['types'][$targetImageTypeIdx]['items'][$ordinal])) {
                    $targetModel['types'][$targetImageTypeIdx]['items'][$ordinal]['payload'] = $item['payload'];
                }
            }
        }
    }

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
        // DDNet renders groups in group-table order, not by sorting their
        // startLayer values at draw time. Appending every template group here
        // made a template requested at the beginning render on top of the map.
        // Reorder the table by the groups' final layer-stack start, preserving
        // original order for ties (notably empty groups).
        $ordered = [];
        foreach (array_merge($existingGroups, $newGroupItems) as $order => $item) {
            $payload = (string)$item['payload'];
            $start = strlen($payload) >= 24 ? ddnet_i32($payload, 20) : 0;
            $ordered[] = ['start' => $start, 'order' => $order, 'item' => $item];
        }
        usort($ordered, static fn(array $a, array $b): int => ($a['start'] <=> $b['start']) ?: ($a['order'] <=> $b['order']));
        $mergedGroups = [];
        foreach ($ordered as $ordinal => $entry) {
            $item = $entry['item'];
            $item['id'] = $ordinal;
            $mergedGroups[] = $item;
        }
        if ($groupTypeIdx === null) {
            $targetModel['types'][] = ['type' => 4, 'items' => $mergedGroups];
        } else {
            $targetModel['types'][$groupTypeIdx]['items'] = $mergedGroups;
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

    // ── Envelopes and points: preserve baseline, apply plugin priority ──────
    $templateEnvelopeTypeIdx = map_theme_type_index($templateModel, 3);
    $targetEnvelopeTypeIdx = map_theme_type_index($targetModel, 3);
    $templateEnvTypeIdx = map_theme_type_index($templateModel, 6);
    $targetEnvTypeIdx = map_theme_type_index($targetModel, 6);
    $targetEnvelopes = $targetEnvelopeTypeIdx !== null ? $targetModel['types'][$targetEnvelopeTypeIdx]['items'] : [];
    $targetPoints = $targetEnvTypeIdx !== null ? $targetModel['types'][$targetEnvTypeIdx]['items'] : [];
    $targetEnvelopeCount = count($targetEnvelopes);
    $protectedEnvelopeCount = $protectedEnvelopeCount === null
        ? $targetEnvelopeCount
        : max(0, min($targetEnvelopeCount, $protectedEnvelopeCount));
    $envelopeName = static function (array &$model, array $item): string {
        $payload = (string)($item['payload'] ?? '');
        if (strlen($payload) < 48) return '';
        $name = ddnet_ints_to_str($payload, 16, 8);
        return $name !== '' ? mb_strtolower($name, 'UTF-8') : '';
    };
    // Keep all duplicates so a plugin can intentionally replace the imported
    // asset, while the pristine baseline ordinal remains protected.
    $targetEnvelopeByName = [];
    foreach ($targetEnvelopes as $ordinal => $item) {
        $name = $envelopeName($targetModel, $item);
        if ($name !== '') $targetEnvelopeByName[$name][] = $ordinal;
    }
    $templateEnvelopeMap = [];
    $templateEnvelopeIdMap = [];
    $nextTargetEnvelopeId = 0;
    foreach ($targetEnvelopes as $existingEnvelope) $nextTargetEnvelopeId = max($nextTargetEnvelopeId, (int)($existingEnvelope['id'] ?? -1) + 1);
    $copiedPoints = 0;
    $insertedEnvelopeCount = 0;
    if ($templateEnvelopeTypeIdx !== null) {
        $templatePoints = $templateEnvTypeIdx !== null ? $templateModel['types'][$templateEnvTypeIdx]['items'] : [];
        $envelopeCurveHash = static function (array $item, array $points): ?string {
            $payload = (string)($item['payload'] ?? '');
            if (strlen($payload) < 16) return null;
            $start = ddnet_i32($payload, 8);
            $num = ddnet_i32($payload, 12);
            if ($start < 0 || $num < 0 || $start + $num > count($points)) return null;
            $version = ddnet_i32($payload, 0);
            if ($version >= 3) return null; // Do not share Bezier curves without hashing extension data too.
            $synchronized = strlen($payload) >= 52 ? ddnet_i32($payload, 48) : 0;
            $curve = pack('V3', $version, ddnet_i32($payload, 4), $synchronized);
            for ($i = $start; $i < $start + $num; $i++) $curve .= (string)($points[$i]['payload'] ?? '');
            return hash('sha256', $curve);
        };
        // Build a stable source-ordinal plan before appending anything. DDNet
        // references envelopes by their ordinal in type 3, while each envelope
        // points into type 6; keeping those two index spaces separate avoids
        // deriving quad links from the target's growing item count.
        $templateEnvelopePlan = [];
        foreach ($templateModel['types'][$templateEnvelopeTypeIdx]['items'] as $ordinal => $item) {
            $payload = (string)$item['payload'];
            $valid = strlen($payload) >= 16;
            $start = $valid ? ddnet_i32($payload, 8) : -1;
            $num = $valid ? ddnet_i32($payload, 12) : -1;
            $valid = $valid && $start >= 0 && $num >= 0 && $start + $num <= count($templatePoints);
            $templateEnvelopePlan[] = ['ordinal' => $ordinal, 'item' => $item, 'payload' => $payload, 'start' => $start, 'num' => $num, 'valid' => $valid];
        }
        // Match DDNet's append semantics: preserve the entire source point
        // array as one contiguous block. Envelope point ranges remain intact;
        // only their start is shifted by the target's original point count.
        $nextTargetPointId = 0;
        foreach ($targetPoints as $point) $nextTargetPointId = max($nextTargetPointId, (int)($point['id'] ?? -1) + 1);
        $templatePointIdMap = [];
        $templatePointOrdinalMap = [];
        foreach ($templatePoints as $pointOrdinal => $point) {
            $sourcePointId = (int)($point['id'] ?? $pointOrdinal);
            $targetPointId = $nextTargetPointId++;
            $templatePointIdMap[$sourcePointId] = $targetPointId;
            $templatePointOrdinalMap[$pointOrdinal] = $targetPointId;
            $targetPoints[] = ['id' => $targetPointId, 'payload' => (string)$point['payload']];
        }
        $copiedPoints += count($templatePoints);

        foreach ($templateEnvelopePlan as $plannedEnvelope) {
            $ordinal = $plannedEnvelope['ordinal'];
            $item = $plannedEnvelope['item'];
            $payload = $plannedEnvelope['payload'];
            $start = $plannedEnvelope['start'];
            $num = $plannedEnvelope['num'];
            $sourceEnvelopeId = (int)($item['id'] ?? $ordinal);
            // Keep every source envelope ordinal mappable, even when its
            // point range is unusual. DDNet's append keeps source items and
            // their references intact; rejecting one here leaves otherwise
            // valid quads pointing at an unmapped ordinal.
            $name = $envelopeName($templateModel, $item);
            $matches = $name !== '' ? ($targetEnvelopeByName[$name] ?? []) : [];
            $importedMatch = null;
            foreach (array_reverse($matches) as $candidateOrdinal) {
                if ($candidateOrdinal >= $protectedEnvelopeCount) {
                    $importedMatch = $candidateOrdinal;
                    break;
                }
            }
            if ($importedMatch !== null) {
                // Later/higher-priority plugins replace an earlier imported
                // envelope at the same ordinal. Its already-imported quads
                // follow the replacement; baseline references never do.
                $existingHash = $envelopeCurveHash($targetEnvelopes[$importedMatch], $targetPoints);
                $incomingHash = $envelopeCurveHash($item, $templatePoints);
                $existingTargetId = (int)($targetEnvelopes[$importedMatch]['id'] ?? $importedMatch);
                $templateEnvelopeMap[$ordinal] = $existingTargetId;
                $templateEnvelopeIdMap[$sourceEnvelopeId] = $existingTargetId;
                if (($existingHash !== null && $incomingHash !== null && hash_equals($existingHash, $incomingHash)) || !$replaceNamedAssets) continue;
                $existingOrdinal = $importedMatch;
                $existingTargetId = (int)($targetEnvelopes[$importedMatch]['id'] ?? $importedMatch);
            } else {
                $baseMatch = null;
                foreach ($matches as $candidateOrdinal) {
                    if ($candidateOrdinal < $protectedEnvelopeCount) {
                        $baseMatch = $candidateOrdinal;
                        break;
                    }
                }
                if ($baseMatch !== null) {
                    $baseHash = $envelopeCurveHash($targetEnvelopes[$baseMatch], $targetPoints);
                    $templateHash = $envelopeCurveHash($item, $templatePoints);
                    if ($baseHash !== null && $templateHash !== null && hash_equals($baseHash, $templateHash)) {
                        $baseTargetId = (int)($targetEnvelopes[$baseMatch]['id'] ?? $baseMatch);
                        $templateEnvelopeMap[$ordinal] = $baseTargetId;
                        $templateEnvelopeIdMap[$sourceEnvelopeId] = $baseTargetId;
                        continue;
                    }
                }
                $existingOrdinal = count($targetEnvelopes);
                $existingTargetId = $nextTargetEnvelopeId++;
                // Pending items from this same template are deliberately not
                // entered in the name lookup: duplicate source names must not
                // alias each other within one merge operation.
                $targetEnvelopes[] = null;
                $insertedEnvelopeCount++;
            }
            if (strlen($payload) >= 16 && $start >= 0) {
                $newStart = $templatePointIdMap[$start] ?? $templatePointOrdinalMap[$start] ?? null;
                if ($newStart !== null) $payload = map_theme_payload_put_u32($payload, 8, $newStart);
            }
            $targetEnvelopes[$existingOrdinal] = ['id' => $existingTargetId, 'payload' => $payload];
            $templateEnvelopeMap[$ordinal] = $existingTargetId;
            $templateEnvelopeIdMap[$sourceEnvelopeId] = $existingTargetId;
        }
    }
    // References are item IDs in the datafile, not PHP array offsets. Keep
    // ordinal aliases for old/canonical files and prefer exact source item IDs.
    if ($targetEnvelopes) {
        if ($targetEnvelopeTypeIdx === null) $targetModel['types'][] = ['type' => 3, 'items' => $targetEnvelopes];
        else $targetModel['types'][$targetEnvelopeTypeIdx]['items'] = $targetEnvelopes;
    }
    if ($targetPoints) {
        if ($targetEnvTypeIdx === null) $targetModel['types'][] = ['type' => 6, 'items' => $targetPoints];
        else $targetModel['types'][$targetEnvTypeIdx]['items'] = $targetPoints;
    }
    // Remap animation references embedded in imported quad records. DDNet's
    // CQuad is 152 bytes: 5 points (40), 4 colors (64), 4 texcoords (32), then
    // m_PosEnv at 136 and m_ColorEnv at 144. Do not touch texcoords here.
    foreach ($newLayerItems as &$newLayer) {
        $layerDesc = $layers[$newLayer['templateOrdinal']] ?? null;
        if (!is_array($layerDesc)) continue;
        if (($layerDesc['kind'] ?? '') === 'tiles') {
            // Tilemap color envelopes live in the layer item itself (offsets
            // 44/48), unlike quad envelopes embedded in CQuad records. Leaving
            // this source ordinal unchanged can bind an imported tile layer to
            // an unrelated baseline animation at the same index.
            $payload = (string)$newLayer['payload'];
            if (strlen($payload) >= 52) {
                $sourceEnvelope = ddnet_i32($payload, 44);
                if ($sourceEnvelope >= 0) {
                    $targetEnvelope = $templateEnvelopeIdMap[$sourceEnvelope]
                        ?? $templateEnvelopeMap[$sourceEnvelope]
                        ?? null;
                    if ($targetEnvelope === null) {
                        map_template_fail('Тайловый слой шаблона ссылается на анимацию, которую не удалось перенести.');
                    }
                    $payload = map_theme_payload_put_u32($payload, 44, $targetEnvelope);
                    $newLayer['payload'] = $payload;
                    $layerOrdinal = (int)($newLayer['id'] ?? -1);
                    if ($layerOrdinal >= 0 && isset($targetModel['types'][$targetLayersTypeIndex]['items'][$layerOrdinal])) {
                        $targetModel['types'][$targetLayersTypeIndex]['items'][$layerOrdinal]['payload'] = $payload;
                    }
                }
            }
            continue;
        }
        if (($layerDesc['kind'] ?? '') !== 'quads') continue;
        $sourceRaw = (int)($layerDesc['dataIndex'] ?? -1);
        if ($sourceRaw < 0 || !isset($newRawIndexByTemplateIndex[$sourceRaw])) continue;
        $newRawIndex = $newRawIndexByTemplateIndex[$sourceRaw] - count($targetModel['raw']);
        if (!isset($newRaw[$newRawIndex])) continue;
        try {
            $plain = map_theme_raw_plain($templateModel, $sourceRaw);
        } catch (Throwable) {
            continue;
        }
        $quadCount = max(0, (int)($layerDesc['numQuads'] ?? 0));
        if ($quadCount === 0 || strlen($plain) < $quadCount * 152) continue;
        for ($q = 0; $q < $quadCount; $q++) {
            $base = $q * 152;
            foreach ([136, 144] as $offset) {
                $sourceEnvelope = ddnet_i32($plain, $base + $offset);
                if ($sourceEnvelope >= 0) {
                    // Prefer the exact source datafile item ID, then retain
                    // ordinal lookup for maps with canonical sequential IDs.
                    $targetEnvelope = $templateEnvelopeIdMap[$sourceEnvelope]
                        ?? $templateEnvelopeMap[$sourceEnvelope]
                        ?? null;
                    if ($targetEnvelope === null) {
                        map_template_fail('Quad шаблона ссылается на анимацию, которую не удалось перенести.');
                    }
                    $plain = map_theme_payload_put_u32($plain, $base + $offset, $targetEnvelope);
                }
            }
        }
        $newRaw[$newRawIndex] = ['c' => '', 'usize' => strlen($plain), 'p' => $plain, 'dirty' => true];
    }
    unset($newLayer);

    $extendedTypes = [];
    foreach ($templateModel['types'] as $ti => $entry) {
        $type = (int)$entry['type'];
        if ($type >= 0xff00) {
            $extendedTypes[] = $ti;
        }
    }
    $copiedExtended = 0;
    if ($extendedTypes) {
        // Append extension blocks only when the target has no block of that type.
        foreach ($extendedTypes as $ti) {
            $type = $templateModel['types'][$ti];
            if (map_theme_type_index($targetModel, (int)$type['type']) !== null) {
                map_template_fail('Карта и шаблон содержат совпадающие расширенные элементы анимации; объединение этого типа пока не поддерживается.');
            }
            $extItems = [];
            foreach ($type['items'] as $item) {
                $extItems[] = ['id' => $item['id'], 'payload' => (string)$item['payload']];
            }
            $copiedExtended += count($extItems);
            $targetModel['types'][] = ['type' => (int)$type['type'], 'items' => $extItems];
        }
    }

    // ── Sounds: update matching names, append only new assets ────────────────
    $targetSoundTypeIdx = map_theme_type_index($targetModel, 7);
    $templateSoundTypeIdx = map_theme_type_index($templateModel, 7);
    $soundItems = $targetSoundTypeIdx !== null ? $targetModel['types'][$targetSoundTypeIdx]['items'] : [];
    $soundNameToOrdinal = [];
    $soundName = static function (array &$model, array $item): string {
        $payload = (string)($item['payload'] ?? '');
        if (strlen($payload) < 16) return '';
        $nameIndex = ddnet_i32($payload, 12);
        if ($nameIndex < 0 || !isset($model['raw'][$nameIndex])) return '';
        try {
            return mb_strtolower(trim(rtrim(map_theme_raw_plain($model, $nameIndex), "\0")), 'UTF-8');
        } catch (Throwable) {
            return '';
        }
    };
    foreach ($soundItems as $ordinal => $item) {
        $name = $soundName($targetModel, $item);
        if ($name !== '') $soundNameToOrdinal[$name] ??= $ordinal;
    }
    if ($templateSoundTypeIdx !== null) {
        foreach ($templateModel['types'][$templateSoundTypeIdx]['items'] as $ordinal => $item) {
            $payload = (string)$item['payload'];
            if (strlen($payload) < 16) continue;
            $name = $soundName($templateModel, $item);
            $existingOrdinal = $name !== '' ? ($soundNameToOrdinal[$name] ?? null) : null;
            if ($existingOrdinal !== null && !$replaceNamedAssets) continue;
            $dataIndex = ddnet_i32($payload, 8);
            $nameIndex = ddnet_i32($payload, 12);
            $newData = $dataIndex >= 0 ? $copyRaw($dataIndex) : -1;
            $newName = $nameIndex >= 0 ? $copyRaw($nameIndex) : -1;
            if (($dataIndex >= 0 && $newData < 0) || ($nameIndex >= 0 && $newName < 0)) continue;
            $payload = map_theme_payload_put_u32($payload, 8, $newData);
            $payload = map_theme_payload_put_u32($payload, 12, $newName);
            if ($existingOrdinal === null) {
                $existingOrdinal = count($soundItems);
                if ($name !== '') $soundNameToOrdinal[$name] = $existingOrdinal;
                $soundItems[] = ['id' => $existingOrdinal, 'payload' => $payload];
            } elseif ($replaceNamedAssets) {
                $soundItems[$existingOrdinal] = ['id' => $existingOrdinal, 'payload' => $payload];
            }
        }
        if ($targetSoundTypeIdx === null && $soundItems) {
            $targetModel['types'][] = ['type' => 7, 'items' => $soundItems];
        } elseif ($targetSoundTypeIdx !== null) {
            $targetModel['types'][$targetSoundTypeIdx]['items'] = $soundItems;
        }
    }
    $templateSounds = $templateSoundTypeIdx !== null ? count($templateModel['types'][$templateSoundTypeIdx]['items']) : 0;

    // ── Apply raw block copies ────────────────────────────────────────────────
    $targetModel['raw'] = array_merge($targetModel['raw'], $newRaw);

    return [
        'model' => $targetModel,
        'info' => [
            'layers_inserted' => $k,
            'groups_inserted' => count($newGroupItems),
            'images_inserted' => count($images),
            'envelopes_inserted' => $insertedEnvelopeCount,
            'points_copied' => $copiedPoints,
            'extended_items_copied' => $copiedExtended,
            'layers_skipped' => $skippedLayers,
            'images_skipped' => $skippedExternalImages,
            'images_skipped_missing' => $skippedMissingImages,
            'groups_skipped' => $skippedGroups,
            'sounds_skipped' => 0,
            'sounds_merged' => $templateSounds,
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
function map_template_apply_bytes(string $targetBytes, string $templateBytes, string $position, ?int $layerOrdinal, bool $replaceNamedAssets = true, ?int $protectedImageCount = null, ?int $protectedEnvelopeCount = null): array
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

    $merged = map_template_merge($targetModel, $targetDesc, $templateModel, $templateDesc, $insertAt, $replaceNamedAssets, $protectedImageCount, $protectedEnvelopeCount);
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
