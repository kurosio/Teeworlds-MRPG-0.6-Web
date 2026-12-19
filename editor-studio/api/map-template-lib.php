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
//   • images, sounds and named envelopes are merged by asset name;
//   • identical named animation curves (points + Bezier tangents) are
//     shared; conflicting curves are appended separately so target quads
//     keep their original animation, and broken ones are dropped (-1);
//   • every visual LAYER (tiles/quads) is inserted at the requested global
//     position of the target's layer stack;
//   • every template GROUP whose members are all imported is inserted into
//     the group table at the matching layer-stack position;
//   • target groups with startLayer >= the insertion point shift by the number
//     of inserted layers.
//
// Deliberately never imported:
//   • gameplay/front/switch/tele/speedup/tune layers (target's world engine
//     uses its own gameplay layer — importing copies would break the world).
//
// External (mapres-referenced) images ARE imported: they carry no pixels, so
// the image item is appended with External=1 and no data block and the target
// keeps resolving it via mapres/<name>.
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
        // External (mapres) images are imported as well, so a layer over one
        // is solvable whenever the template carries that image item.
        $image = $imagesByOrdinal[$layer['image']] ?? null;
        if ($image === null) {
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
function map_template_merge(array $targetModel, array $targetDesc, array $templateModel, array $templateDesc, int $insertAt, bool $replaceNamedAssets = true, ?int $protectedImageCount = null, ?int $protectedEnvelopeCount = null, ?int $protectedSoundCount = null): array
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
        // External (mapres) images merge like embedded ones: they match by
        // name and append with External=1 so mapres/<name> still resolves.
        $isExternal = !empty($image['external']);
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
            if ($isExternal && !empty($baseMatch['image']['external'])) {
                // Same mapres name on both sides resolves to the same file.
                $imageOrdinalMap[$ordinal] = (int)$baseMatch['ordinal'];
                continue;
            }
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
            if ($nameNew < 0) {
                // The image's name block is missing — skip it entirely.
                unset($imageOrdinalMap[$itemIndex]);
                $skippedMissingImages++;
                continue;
            }
            if (ddnet_i32($payload, 12) !== 0) {
                // External (mapres) images carry no pixels: keep External=1
                // and no data block so the target resolves mapres/<name>.
                $dataNew = -1;
            } else {
                $dataNew = $dataIdx >= 0 ? $copyRaw($dataIdx) : -1;
                if ($dataNew < 0) {
                    // An embedded image without its data block cannot be added.
                    unset($imageOrdinalMap[$itemIndex]);
                    $skippedMissingImages++;
                    continue;
                }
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

    // Spec: all template images go into the target, not only the ones
    // referenced by surviving layers. Keep them.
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

    // ── Append template images ─────────────────────────────────────────────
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
    // Real maps pack all envelope points into ONE type-6 item; flatten both
    // sides to one-item-per-point so point counts and start offsets are real
    // point indices (a packed blob counted as a single "point" shifted every
    // imported envelope start by 1 instead of by the point count).
    $targetPoints = map_theme_split_envpoints($targetEnvTypeIdx !== null ? $targetModel['types'][$targetEnvTypeIdx]['items'] : []);
    $templatePoints = map_theme_split_envpoints($templateEnvTypeIdx !== null ? $templateModel['types'][$templateEnvTypeIdx]['items'] : []);
    $originalTargetPointCount = count($targetPoints);
    $targetEnvelopeCount = count($targetEnvelopes);
    $protectedEnvelopeCount = $protectedEnvelopeCount === null
        ? $targetEnvelopeCount
        : max(0, min($targetEnvelopeCount, $protectedEnvelopeCount));
    $envelopeName = static function (array $item): string {
        $name = map_theme_envelope_name((string)($item['payload'] ?? ''));
        return $name !== '' ? mb_strtolower($name, 'UTF-8') : '';
    };

    // DDNet keeps Bezier tangents in a separate UUID item whose payload is
    // CEnvPointBezier[pointCount] — 64 bytes per envelope point, indexed by
    // the global point number. The block only takes effect while its size
    // matches the point count exactly; DDNet silently ignores it otherwise
    // and every Bezier point falls back to linear interpolation.
    $bezierBytesPerPoint = 64;
    $findBezierBlock = static function (array $model, array $points) use ($bezierBytesPerPoint): ?array {
        $pointCount = count($points);
        if ($pointCount <= 0) return null;
        $hasBezierCurve = false;
        foreach ($points as $point) {
            $payload = (string)($point['payload'] ?? '');
            if (strlen($payload) >= 8 && ddnet_i32($payload, 4) === 5 /* CURVETYPE_BEZIER */) {
                $hasBezierCurve = true;
                break;
            }
        }
        if (!$hasBezierCurve) return null;
        $match = null;
        foreach ($model['types'] as $typeIndex => $typeEntry) {
            $type = (int)$typeEntry['type'];
            // 0xFFFF is the datafile's UUID-record type (ITEMTYPE_EX), not data.
            if ($type >= 0xff00 && $type !== 0xffff && count($typeEntry['items']) === 1) {
                $payload = (string)$typeEntry['items'][0]['payload'];
                if (strlen($payload) === $bezierBytesPerPoint * $pointCount) {
                    if ($match !== null) return null; // ambiguous: leave untouched
                    $match = ['typeIndex' => $typeIndex, 'type' => $type, 'id' => (int)$typeEntry['items'][0]['id'], 'payload' => $payload];
                }
            }
        }
        return $match;
    };
    // Detected on the pristine point arrays, before template points are
    // appended: the baseline block still matches its own point count here.
    $targetBezier = $findBezierBlock($targetModel, $targetPoints);
    $templateBezier = $findBezierBlock($templateModel, $templatePoints);

    // Keep all duplicates so a plugin can intentionally replace the imported
    // asset, while the pristine baseline ordinal remains protected.
    $targetEnvelopeByName = [];
    foreach ($targetEnvelopes as $ordinal => $item) {
        $name = $envelopeName($item);
        if ($name !== '') $targetEnvelopeByName[$name][] = $ordinal;
    }

    // Total mapping: every template envelope ordinal resolves to the final
    // baseline envelope index — SHARED with an identical baseline animation,
    // REUSED/REPLACED on an already-imported ordinal (plugin priority), or
    // appended as a new animation. Imported quads and tile layers are
    // rewritten exclusively from this map: a template-local index must never
    // survive into the merged file, where it would name a different animation.
    $templateEnvelopeMap = [];
    $envelopesShared = 0;   // resolved onto an existing identical animation
    $copiedPoints = 0;
    // Overridden by the envelope loop when template points are appended.
    $templatePointOffset = $originalTargetPointCount;
    $envelopeCurveHash = static function (array $item, array $points, ?string $bezierBlock) use ($bezierBytesPerPoint): ?string {
        $payload = (string)($item['payload'] ?? '');
        if (strlen($payload) < 16) return null;
        $start = ddnet_i32($payload, 8);
        $num = ddnet_i32($payload, 12);
        if ($start < 0 || $num < 0 || $start + $num > count($points)) return null;
        $version = ddnet_i32($payload, 0);
        // Version 3 carries Bezier tangents inline in each point item; those
        // maps are never merged here, so never share them either.
        if ($version >= 3) return null;
        $synchronized = strlen($payload) >= 52 ? ddnet_i32($payload, 48) : 0;
        $curve = pack('V3', $version, ddnet_i32($payload, 4), $synchronized);
        for ($i = $start; $i < $start + $num; $i++) {
            $curve .= (string)($points[$i]['payload'] ?? '');
        }
        // Tangents decide the rendered curve, so hash this envelope's slice
        // too. A missing block ('N') never equals a present one ('B'): a
        // Bezier animation is only shared when both sides carry byte-identical
        // tangents, because a map without the block renders those points with
        // linear fallback — a different animation despite identical points.
        if ($bezierBlock !== null) {
            $curve .= 'B' . substr($bezierBlock, $start * $bezierBytesPerPoint, $num * $bezierBytesPerPoint);
        } else {
            $curve .= 'N';
        }
        return hash('sha256', $curve);
    };
    $insertedEnvelopeCount = 0;
    if ($templateEnvelopeTypeIdx !== null) {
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
        $templatePointOffset = count($targetPoints);
        foreach ($templatePoints as $point) {
            $targetPoints[] = ['id' => count($targetPoints), 'payload' => (string)$point['payload']];
        }
        $copiedPoints += count($templatePoints);

        foreach ($templateEnvelopePlan as $plannedEnvelope) {
            $ordinal = $plannedEnvelope['ordinal'];
            $item = $plannedEnvelope['item'];
            $payload = $plannedEnvelope['payload'];
            $start = $plannedEnvelope['start'];
            $num = $plannedEnvelope['num'];
            // Keep every source envelope ordinal mappable, even when its
            // point range is unusual. DDNet's append keeps source items and
            // their references intact; rejecting one here leaves otherwise
            // valid quads pointing at an unmapped ordinal.
            $name = $envelopeName($item);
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
                $existingHash = $envelopeCurveHash($targetEnvelopes[$importedMatch], $targetPoints, $targetBezier['payload'] ?? null);
                $incomingHash = $envelopeCurveHash($item, $templatePoints, $templateBezier['payload'] ?? null);
                $templateEnvelopeMap[$ordinal] = $importedMatch;
                if (($existingHash !== null && $incomingHash !== null && hash_equals($existingHash, $incomingHash)) || !$replaceNamedAssets) {
                    if ($existingHash !== null && $incomingHash !== null && hash_equals($existingHash, $incomingHash)) $envelopesShared++;
                    continue;
                }
                $existingOrdinal = $importedMatch;
            } else {
                $baseMatch = null;
                foreach ($matches as $candidateOrdinal) {
                    if ($candidateOrdinal < $protectedEnvelopeCount) {
                        $baseMatch = $candidateOrdinal;
                        break;
                    }
                }
                if ($baseMatch !== null) {
                    $baseHash = $envelopeCurveHash($targetEnvelopes[$baseMatch], $targetPoints, $targetBezier['payload'] ?? null);
                    $templateHash = $envelopeCurveHash($item, $templatePoints, $templateBezier['payload'] ?? null);
                    if ($baseHash !== null && $templateHash !== null && hash_equals($baseHash, $templateHash)) {
                        $templateEnvelopeMap[$ordinal] = $baseMatch;
                        $envelopesShared++;
                        continue;
                    }
                }
                $existingOrdinal = count($targetEnvelopes);
                // Pending items from this same template are deliberately not
                // entered in the name lookup: duplicate source names must not
                // alias each other within one merge operation.
                $targetEnvelopes[] = null;
                $insertedEnvelopeCount++;
            }
            if (strlen($payload) >= 16 && $start >= 0) {
                $newStart = $templatePointOffset + $start;
                $payload = map_theme_payload_put_u32($payload, 8, $newStart);
            }
            $targetEnvelopes[$existingOrdinal] = ['id' => $existingOrdinal, 'payload' => $payload];
            $templateEnvelopeMap[$ordinal] = $existingOrdinal;        }
    }
    // Some DDNet-appended datafiles preserve non-ordinal item IDs. References
    // are normally ordinals, but resolve an actual source item ID as a
    // fallback rather than treating it as an unrelated target ordinal.
    $templateEnvelopeIdMap = [];
    foreach ($templateEnvelopePlan ?? [] as $plannedEnvelope) {
        $sourceOrdinal = $plannedEnvelope['ordinal'];
        $sourceId = (int)($plannedEnvelope['item']['id'] ?? $sourceOrdinal);
        if (array_key_exists($sourceOrdinal, $templateEnvelopeMap)) {
            $templateEnvelopeIdMap[$sourceId] = $templateEnvelopeMap[$sourceOrdinal];
        }
    }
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
                $sourceEnvelope = ddnet_i32($payload, MAP_TILES_COLOR_ENV_OFFSET);
                if ($sourceEnvelope >= 0) {
                    $targetEnvelope = $templateEnvelopeMap[$sourceEnvelope]
                        ?? $templateEnvelopeIdMap[$sourceEnvelope]
                        ?? null;
                    if ($targetEnvelope === null) {
                        map_template_fail('Тайловый слой шаблона ссылается на анимацию, которую не удалось перенести.');
                    }
                    $payload = map_theme_payload_put_u32($payload, MAP_TILES_COLOR_ENV_OFFSET, $targetEnvelope);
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
        if ($quadCount === 0) continue;
        if (strlen($plain) < $quadCount * 152) {
            // Refuse to import a layer whose animation references cannot be
            // rewritten: a silent skip would leave template-local indices
            // behind, binding the quads to unrelated baseline animations.
            map_template_fail('Данные квадов шаблона повреждены: анимации не могут быть переназначены.');
        }
        [$plain] = map_theme_remap_quad_envelopes($plain, $quadCount,
            static function (int $sourceEnvelope) use ($templateEnvelopeMap, $templateEnvelopeIdMap): int {
                // Never let an unresolved template ordinal alias an unrelated
                // target envelope (often a cloud animation), and never
                // silently drop a valid template animation.
                $targetEnvelope = $templateEnvelopeMap[$sourceEnvelope]
                    ?? $templateEnvelopeIdMap[$sourceEnvelope]
                    ?? null;
                if ($targetEnvelope === null) {
                    map_template_fail('Quad шаблона ссылается на анимацию, которую не удалось перенести.');
                }
                return $targetEnvelope;
            });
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
        // The Bezier block is dropped when no template point entered the
        // merged map: every animation was shared with the baseline, so its
        // tangents have nothing to index. Its UUID record goes with it, or
        // the datafile would keep an orphaned type registration.
        $droppedBezierType = ($templateBezier !== null && $copiedPoints <= 0) ? $templateBezier['type'] : null;
        // Append extension blocks only when the target has no block of that type.
        foreach ($extendedTypes as $ti) {
            $type = $templateModel['types'][$ti];
            $typeId = (int)$type['type'];
            if (map_theme_type_index($targetModel, $typeId) !== null) {
                map_template_fail('Карта и шаблон содержат совпадающие расширенные элементы анимации; объединение этого типа пока не поддерживается.');
            }
            $extItems = [];
            if ($templateBezier !== null && $ti === $templateBezier['typeIndex']) {
                if ($droppedBezierType !== null) {
                    continue;
                }
                // Re-index the tangents: baseline points get zeroed slots and
                // every copied template point inherits its tangent at its new
                // global point index. A verbatim copy would misalign the
                // template curves — or, on a size mismatch, make DDNet drop
                // the block and flatten the animation to linear interpolation.
                // Baseline slots stay zero; every copied template point takes
                // its tangent at (original point count + its source index) —
                // DDNet indexes the block by the global point number.
                $rebuilt = str_repeat("\0", $bezierBytesPerPoint * ($originalTargetPointCount + $copiedPoints));
                if ($copiedPoints > 0) {
                    foreach ($templatePoints as $templatePoint => $_) {
                        $slice = substr($templateBezier['payload'], $templatePoint * $bezierBytesPerPoint, $bezierBytesPerPoint);
                        if ($slice !== '') {
                            $rebuilt = substr_replace($rebuilt, $slice, ($templatePointOffset + $templatePoint) * $bezierBytesPerPoint, $bezierBytesPerPoint);
                        }
                    }
                }
                $extItems[] = ['id' => $templateBezier['id'], 'payload' => $rebuilt];
            } else {
                foreach ($type['items'] as $item) {
                    $extItems[] = ['id' => $item['id'], 'payload' => (string)$item['payload']];
                }
                if ($typeId === 0xffff && $droppedBezierType !== null) {
                    $extItems = array_values(array_filter($extItems, static fn(array $record): bool => (int)$record['id'] !== $droppedBezierType));
                }
            }
            if (!$extItems) continue;
            $copiedExtended += count($extItems);
            $targetModel['types'][] = ['type' => $typeId, 'items' => $extItems];
        }
    }

    // A baseline Bezier block stays valid only while its size equals the point
    // count: appending template points without extending it would make DDNet
    // ignore the block entirely, silently flattening the baseline's own Bezier
    // animations to linear. (When the template carries a block too, both sides
    // have extended items and the loop above already refused the merge.)
    if ($targetBezier !== null && $copiedPoints > 0) {
        $extendedPayload = $targetBezier['payload'] . str_repeat("\0", $bezierBytesPerPoint * $copiedPoints);
        $targetModel['types'][(int)$targetBezier['typeIndex']]['items'][0]['payload'] = $extendedPayload;
    }

    // ── Sounds: mirror the image rules — replace imported matches by─────────
    // priority, share byte-identical base sounds, append everything new.
    $targetSoundTypeIdx = map_theme_type_index($targetModel, 7);
    $templateSoundTypeIdx = map_theme_type_index($templateModel, 7);
    $soundItems = $targetSoundTypeIdx !== null ? $targetModel['types'][$targetSoundTypeIdx]['items'] : [];
    $targetSoundCount = count($soundItems);
    // When the caller protects the baseline sounds (the build path does), an
    // imported sound may replace them only with replaceNamedAssets semantics;
    // direct merges keep the historical all-protected default.
    $protectedSoundCount = $protectedSoundCount === null
        ? $targetSoundCount
        : max(0, min($targetSoundCount, $protectedSoundCount));
    $soundNameToOrdinal = [];
    foreach ($targetDesc['sounds'] ?? [] as $existingSound) {
        $name = mb_strtolower(trim((string)($existingSound['name'] ?? '')), 'UTF-8');
        if ($name !== '') {
            $soundNameToOrdinal[$name][] = ['ordinal' => (int)$existingSound['ordinal'], 'sound' => $existingSound];
        }
    }
    $soundSignature = static function (array &$model, array $sound): ?string {
        if (!empty($sound['external'])) return null;
        $dataIndex = (int)($sound['soundDataIndex'] ?? -1);
        if ($dataIndex < 0) return null;
        try {
            return hash('sha256', map_theme_raw_plain($model, $dataIndex));
        } catch (Throwable) {
            return null;
        }
    };
    $soundOrdinalMap = [];
    $appendSoundCount = 0;
    $skippedExternalSounds = 0;
    foreach ($templateDesc['sounds'] ?? [] as $sound) {
        $ordinal = (int)$sound['ordinal'];
        if (!empty($sound['external'])) {
            $skippedExternalSounds++;
            continue;
        }
        $name = mb_strtolower(trim((string)($sound['name'] ?? '')), 'UTF-8');
        $matches = $name !== '' ? ($soundNameToOrdinal[$name] ?? []) : [];
        // The highest-priority imported sound with this name wins; only that
        // one may be replaced, and only under replaceNamedAssets.
        $importedMatch = null;
        foreach (array_reverse($matches) as $candidate) {
            if ((int)$candidate['ordinal'] >= $protectedSoundCount) {
                $importedMatch = $candidate;
                break;
            }
        }
        if ($importedMatch !== null) {
            $soundOrdinalMap[$ordinal] = (int)$importedMatch['ordinal'];
            continue;
        }
        // Same-name base sounds merge only when their audio blocks are byte
        // identical — they share the original item instead of growing the map.
        $baseMatch = null;
        foreach ($matches as $candidate) {
            if ((int)$candidate['ordinal'] < $protectedSoundCount) {
                $baseMatch = $candidate;
                break;
            }
        }
        if ($baseMatch !== null) {
            $targetSignature = $soundSignature($targetModel, $baseMatch['sound']);
            $templateSignature = $soundSignature($templateModel, $sound);
            if ($targetSignature !== null && $templateSignature !== null && hash_equals($targetSignature, $templateSignature)) {
                $soundOrdinalMap[$ordinal] = (int)$baseMatch['ordinal'];
                continue;
            }
        }
        $newOrdinal = $targetSoundCount + $appendSoundCount++;
        $soundOrdinalMap[$ordinal] = $newOrdinal;
    }

    // Stage the template sounds. Existing items are never touched here — only
    // the mapped ordinals decide what gets replaced after the copy loop.
    $newSoundItems = [];
    $replacementSoundItems = [];
    $skippedMissingSounds = 0;
    if ($templateSoundTypeIdx !== null) {
        foreach ($templateModel['types'][$templateSoundTypeIdx]['items'] as $itemIndex => $item) {
            if (!isset($soundOrdinalMap[$itemIndex])) continue;
            $payload = (string)$item['payload'];
            if (strlen($payload) < 20) continue;
            $mappedOrdinal = $soundOrdinalMap[$itemIndex];
            // Conflicts between template plugins retain their established
            // priority behavior, but only imported sounds can be replaced.
            if ($mappedOrdinal < $targetSoundCount && ($mappedOrdinal < $protectedSoundCount || !$replaceNamedAssets)) continue;
            if ($mappedOrdinal >= $targetSoundCount && isset($newSoundItems[$mappedOrdinal])) continue;
            $nameIdx = ddnet_i32($payload, 8);   // CMapItemSound::m_SoundName
            $dataIdx = ddnet_i32($payload, 12);  // CMapItemSound::m_SoundData
            $nameNew = $nameIdx >= 0 ? $copyRaw($nameIdx) : -1;
            $dataNew = $dataIdx >= 0 ? $copyRaw($dataIdx) : -1;
            if ($nameNew < 0 || $dataNew < 0) {
                // The sound's name or audio block is missing — skip it entirely.
                unset($soundOrdinalMap[$itemIndex]);
                $skippedMissingSounds++;
                continue;
            }
            $newPayload = map_theme_payload_put_u32($payload, 8, $nameNew);
            $newPayload = map_theme_payload_put_u32($newPayload, 12, $dataNew);
            $mappedItem = ['id' => $mappedOrdinal, 'payload' => $newPayload];
            if ($mappedOrdinal < $targetSoundCount) {
                if ($replaceNamedAssets) {
                    $replacementSoundItems[$mappedOrdinal] = $mappedItem;
                }
            } else {
                $newSoundItems[$mappedOrdinal] = $mappedItem;
            }
        }
    }
    // Spec: all non-embedded template sounds go into the target, not only the
    // ones referenced by surviving layers.
    $sounds = array_values($newSoundItems);
    if ($replacementSoundItems && $targetSoundTypeIdx !== null) {
        foreach ($replacementSoundItems as $ordinal => $item) {
            if (isset($targetModel['types'][$targetSoundTypeIdx]['items'][$ordinal])) {
                $targetModel['types'][$targetSoundTypeIdx]['items'][$ordinal]['payload'] = $item['payload'];
            }
        }
    }
    if ($sounds) {
        if ($targetSoundTypeIdx === null) {
            $targetModel['types'][] = ['type' => 7, 'items' => $sounds];
        } else {
            $targetModel['types'][$targetSoundTypeIdx]['items'] = array_merge(
                $targetModel['types'][$targetSoundTypeIdx]['items'],
                $sounds
            );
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
            'envelopes_shared' => $envelopesShared,
            'envelopes_inserted' => $insertedEnvelopeCount,
            'envelopes_added' => $insertedEnvelopeCount,
            'points_copied' => $copiedPoints,
            'extended_items_copied' => $copiedExtended,
            'layers_skipped' => $skippedLayers,
            'images_skipped_missing' => $skippedMissingImages,
            'groups_skipped' => $skippedGroups,
            'sounds_skipped' => $skippedExternalSounds,
            'sounds_merged' => count($sounds),
            'sounds_skipped_missing' => $skippedMissingSounds,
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
function map_template_apply_bytes(string $targetBytes, string $templateBytes, string $position, ?int $layerOrdinal, bool $replaceNamedAssets = true, ?int $protectedImageCount = null, ?int $protectedEnvelopeCount = null, ?int $protectedSoundCount = null): array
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

    $merged = map_template_merge($targetModel, $targetDesc, $templateModel, $templateDesc, $insertAt, $replaceNamedAssets, $protectedImageCount, $protectedEnvelopeCount, $protectedSoundCount);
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
