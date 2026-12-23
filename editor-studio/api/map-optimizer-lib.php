<?php
/** DDNet v4 map inspection and surgical image-only rewriting for Map optimizer. */
declare(strict_types=1);

require_once __DIR__ . '/map-datafile.php';
require_once __DIR__ . '/map-optimizer-core.php';
require_once __DIR__ . '/map-optimizer-zlib.php';
require_once __DIR__ . '/map-optimizer-colors.php';

function map_optimizer_header(string $bytes): array
{
    try {
        return ddnet_parse_header($bytes, MAP_OPTIMIZER_MAX_BYTES);
    } catch (Throwable $e) {
        if (strlen($bytes) > MAP_OPTIMIZER_MAX_BYTES) map_optimizer_fail('map_too_large', 'The map exceeds the 48 MiB limit.', 413);
        map_optimizer_fail('map_invalid', 'The file is not a supported DDNet v4 map or its header is corrupt.');
    }
}

/** Raw offsets are kept separate from bytes so inspection does not copy the whole data section. */
function map_optimizer_raw_table(string $bytes, array $header): array
{
    $raw = [];
    $total = 0;
    $last = -1;
    for ($i = 0; $i < $header['num_data']; $i++) {
        $offset = ddnet_u32($bytes, $header['item_offsets_end'] + $i * 4);
        $size = ddnet_u32($bytes, $header['data_offsets_end'] + $i * 4);
        $next = $i + 1 < $header['num_data'] ? ddnet_u32($bytes, $header['item_offsets_end'] + ($i + 1) * 4) : $header['data_size'];
        if (($i === 0 && $offset !== 0) || $offset < 0 || $offset < $last || $next < $offset || $next > $header['data_size'] || ($next === $offset && $size > 0) || $size > MAP_OPTIMIZER_MAX_UNCOMPRESSED) {
            map_optimizer_fail('map_invalid', 'The map data table is corrupt.');
        }
        $total += $size;
        if ($total > MAP_OPTIMIZER_MAX_UNCOMPRESSED) map_optimizer_fail('map_too_large', 'The decompressed map data exceeds 512 MiB.', 413);
        $raw[] = ['offset' => $offset, 'size' => $size, 'compressed_size' => $next - $offset];
        $last = $offset;
    }
    return $raw;
}

function map_optimizer_raw_compressed(string $bytes, array $header, array $raw, int $index): string
{
    if (!isset($raw[$index])) map_optimizer_fail('map_invalid', 'An image references a missing map data block.');
    return substr($bytes, $header['data_start'] + $raw[$index]['offset'], $raw[$index]['compressed_size']);
}

/** Compare potentially large untouched blocks without copying both complete strings. */
function map_optimizer_raw_equal(string $bytes, array $header, array $entry, string $out, array $next, array $new): bool
{
    if ($entry['compressed_size'] !== $new['compressed_size']) return false;
    $length = $entry['compressed_size']; $a = $header['data_start'] + $entry['offset']; $b = $next['data_start'] + $new['offset'];
    for ($offset = 0; $offset < $length; $offset += 65536) {
        $size = min(65536, $length - $offset);
        if (substr_compare($out, substr($bytes, $a + $offset, $size), $b + $offset, $size) !== 0) return false;
    }
    return true;
}

/** Validate all blocks; callers may skip indices they independently decode and validate. */
function map_optimizer_validate_raw(string $bytes, array $header, array $raw, array $skip = []): void
{
    foreach ($raw as $index => $entry) {
        if (isset($skip[$index])) continue;
        $expected = $entry['size']; $length = $entry['compressed_size'];
        if ($length === 0 && $expected === 0) continue;
        if ($length === 0) map_optimizer_fail('map_invalid', 'A compressed map data block is empty.');
        if ($expected <= 16777216 || !function_exists('inflate_init')) {
            $compressed = map_optimizer_raw_compressed($bytes, $header, $raw, $index);
            $plain = @gzuncompress($compressed, $expected + 1);
            if (!is_string($plain) || strlen($plain) !== $expected) map_optimizer_fail('map_invalid', 'A compressed map data block is corrupt.');
            unset($plain, $compressed);
            continue;
        }
        $context = @inflate_init(ZLIB_ENCODING_DEFLATE);
        if ($context === false) map_optimizer_fail('map_invalid', 'Could not validate compressed map data.');
        $written = 0; $start = $header['data_start'] + $entry['offset'];
        for ($offset = 0; $offset < $length; $offset += 65536) {
            $chunk = @inflate_add($context, substr($bytes, $start + $offset, min(65536, $length - $offset)), $offset + 65536 >= $length ? ZLIB_FINISH : ZLIB_NO_FLUSH);
            if (!is_string($chunk)) map_optimizer_fail('map_invalid', 'A compressed map data block is corrupt.');
            $written += strlen($chunk);
            if ($written > $expected) map_optimizer_fail('map_invalid', 'A map data block exceeds its declared size.');
            unset($chunk);
        }
        if ($written !== $expected || (function_exists('inflate_get_status') && inflate_get_status($context) !== ZLIB_STREAM_END)) {
            map_optimizer_fail('map_invalid', 'A compressed map data block is corrupt.');
        }
    }
}

/** @return array{header:array,raw:list<array>,images:list<array>} */
function map_optimizer_inspect(string $bytes): array
{
    $header = map_optimizer_header($bytes);
    $raw = map_optimizer_raw_table($bytes, $header);
    $images = [];
    $sawImageType = false;
    for ($typeIndex = 0; $typeIndex < $header['num_types']; $typeIndex++) {
        $type = ddnet_u32($bytes, $header['types_start'] + $typeIndex * 12);
        if ($type !== 2) continue;
        if ($sawImageType) map_optimizer_fail('map_invalid', 'The map contains duplicate image type tables.');
        $sawImageType = true;
        $first = ddnet_u32($bytes, $header['types_start'] + $typeIndex * 12 + 4);
        $count = ddnet_u32($bytes, $header['types_start'] + $typeIndex * 12 + 8);
        if ($first > $header['num_items'] || $count > $header['num_items'] - $first) map_optimizer_fail('map_invalid', 'The map image table is corrupt.');
        if ($count > MAP_OPTIMIZER_MAX_IMAGES) map_optimizer_fail('too_many_images', 'A map can contain at most 512 images for optimization.', 413);
        for ($i = 0; $i < $count; $i++) {
            $itemOffset = ddnet_u32($bytes, $header['types_end'] + ($first + $i) * 4);
            if ($itemOffset + 8 > $header['item_size']) map_optimizer_fail('map_invalid', 'An image item lies outside the map.');
            $itemStart = $header['item_start'] + $itemOffset;
            $typeAndId = ddnet_u32($bytes, $itemStart);
            $size = ddnet_u32($bytes, $itemStart + 4);
            if ((($typeAndId >> 16) & 0xffff) !== 2 || $size < 24 || $size % 4 !== 0 || $itemOffset + 8 + $size > $header['item_size']) {
                map_optimizer_fail('map_invalid', 'An image item has an invalid format.');
            }
            $payload = $itemStart + 8;
            $version = ddnet_i32($bytes, $payload);
            $width = ddnet_i32($bytes, $payload + 4);
            $height = ddnet_i32($bytes, $payload + 8);
            $external = ddnet_i32($bytes, $payload + 12) !== 0;
            $nameIndex = ddnet_i32($bytes, $payload + 16);
            $dataIndex = ddnet_i32($bytes, $payload + 20);
            $format = $version >= 2 && $size >= 28 ? ddnet_i32($bytes, $payload + 24) : 1;
            $name = '';
            if ($nameIndex >= 0 && isset($raw[$nameIndex]) && $raw[$nameIndex]['size'] <= 65536) {
                $plain = ddnet_read_data_block($bytes, $header['tables'], $nameIndex, 65536);
                if (!is_string($plain)) map_optimizer_fail('map_invalid', 'An image name data block is corrupt.');
                $name = rtrim($plain, "\0");
                if (str_contains($name, "\0") || preg_match('/[\x00-\x1F\x7F]/', $name) === 1 || preg_match('//u', $name) !== 1) {
                    if (!$external) map_optimizer_fail('map_invalid', 'An image name contains invalid characters.');
                    $name = ''; // External names are displayed only; never resolved or optimized.
                }
            } elseif ($nameIndex >= 0 && !$external) {
                map_optimizer_fail('map_invalid', 'An image references a missing name data block.');
            }
            $images[] = [
                'ordinal' => count($images), 'id' => $typeAndId & 0xffff, 'type_index' => $typeIndex, 'item_index' => $i,
                'payload_offset' => $payload, 'payload_size' => $size, 'version' => $version,
                'name' => $name, 'width' => $width, 'height' => $height, 'external' => $external,
                'name_index' => $nameIndex, 'data_index' => $dataIndex, 'format' => $format,
                'compressed_bytes' => !$external && isset($raw[$dataIndex]) ? $raw[$dataIndex]['compressed_size'] : null,
                'raw_bytes' => !$external && isset($raw[$dataIndex]) ? $raw[$dataIndex]['size'] : null,
            ];
        }
    }
    if (count($images) > MAP_OPTIMIZER_MAX_IMAGES) map_optimizer_fail('too_many_images', 'A map can contain at most 512 images for optimization.', 413);
    return ['header' => $header, 'raw' => $raw, 'images' => $images, 'protected' => map_optimizer_protected_raw($bytes, $header, $images)];
}

/** A raw block shared with a non-image reference must remain byte-identical. */
function map_optimizer_protected_raw(string $bytes, array $header, array $images): array
{
    $protected = [];
    $mark = static function (int $index) use (&$protected): void { if ($index >= 0) $protected[$index] = true; };
    foreach ($images as $image) {
        $mark($image['name_index']);
        if ($image['external']) $mark($image['data_index']);
    }
    for ($t = 0; $t < $header['num_types']; $t++) {
        $type = ddnet_u32($bytes, $header['types_start'] + $t * 12);
        $first = ddnet_u32($bytes, $header['types_start'] + $t * 12 + 4);
        $count = ddnet_u32($bytes, $header['types_start'] + $t * 12 + 8);
        if ($first > $header['num_items'] || $count > $header['num_items'] - $first) map_optimizer_fail('map_invalid', 'A map item table is corrupt.');
        if ($type === 2) continue;
        for ($i = 0; $i < $count; $i++) {
            $offset = ddnet_u32($bytes, $header['types_end'] + ($first + $i) * 4);
            if ($offset + 8 > $header['item_size']) map_optimizer_fail('map_invalid', 'A map item lies outside the map.');
            $item = $header['item_start'] + $offset;
            $size = ddnet_u32($bytes, $item + 4);
            if ((ddnet_u32($bytes, $item) >> 16) !== $type || $size % 4 !== 0 || $offset + 8 + $size > $header['item_size']) map_optimizer_fail('map_invalid', 'A map item has an invalid format.');
            $payload = $item + 8;
            $fields = [];
            if ($type === 1) $fields = [4, 8, 12, 16, 20]; // info/settings strings
            elseif ($type === 7) $fields = [8, 12]; // sound name/data
            elseif ($type === 5 && $size >= 8) {
                $layer = ddnet_i32($bytes, $payload + 4);
                if ($layer === 2 && $size >= 60) {
                    $fields = [56]; // tile data
                    $version = ddnet_i32($bytes, $payload + 12);
                    $fields = array_merge($fields, $version <= 2 ? [60, 64, 68, 72, 76] : [72, 76, 80, 84, 88]);
                } elseif ($layer === 3) $fields = [20]; // quads
                elseif ($layer === 4) $fields = [20]; // sound layer data, if present
            }
            if ($type === 7 || $type === 1 || $type === 5) {
                foreach ($fields as $field) if ($field + 4 <= $size) $mark(ddnet_i32($bytes, $payload + $field));
            } elseif (!in_array($type, [0, 3, 4, 6, 0xffff], true)) {
                // Unknown extensions may refer to raw data; preserve a matching index conservatively.
                for ($field = 0; $field + 4 <= $size; $field += 4) $mark(ddnet_i32($bytes, $payload + $field));
            }
        }
    }
    return $protected;
}

/** Group only embedded blocks; shared embedded references are processed once. */
function map_optimizer_plan(array $inspection, string $mode = 'lossless', ?int $strength = null): array
{
    $mode = map_optimizer_mode($mode);
    if ($mode === 'custom') $strength = map_optimizer_color_strength($strength);
    else $strength = null;
    $steps = [];
    $internal = [];
    foreach ($inspection['images'] as $image) {
        if ($image['external']) continue;
        if ($image['data_index'] < 0 || !isset($inspection['raw'][$image['data_index']])) {
            map_optimizer_fail('image_data', 'An embedded image has no valid data block.');
        }
        $index = $image['data_index'];
        if (isset($inspection['protected'][$index])) continue;
        if (!isset($internal[$index])) {
            $internal[$index] = count($steps);
            $raw = $inspection['raw'][$index];
            $steps[] = ['kind' => 'embedded', 'mode' => $mode, 'strength' => $strength, 'name' => $image['name'], 'data_index' => $index, 'ordinals' => [], 'variants' => [], 'compressed_bytes' => $image['compressed_bytes'], 'compressed_before' => $image['compressed_bytes'], 'raw_bytes' => $image['raw_bytes'], 'data_start' => $inspection['header']['data_start'], 'raw_offset' => $raw['offset']];
        }
        $steps[$internal[$index]]['ordinals'][] = $image['ordinal'];
        $steps[$internal[$index]]['variants'][] = ['width' => $image['width'], 'height' => $image['height'], 'format' => $image['format']];
    }
    return array_values(array_filter($steps, static fn(array $step): bool => map_optimizer_embedded_channels($step['raw_bytes'], $step['variants']) !== 0));
}

/** One interpretation rule for both tolerant planning and strict image validation. */
function map_optimizer_embedded_variant(int $rawSize, mixed $variant): array
{
    if (!is_array($variant)) return ['channels' => null, 'code' => 'image_data', 'message' => 'An embedded image has no valid dimensions.'];
    $w = $variant['width'] ?? 0; $h = $variant['height'] ?? 0; $format = $variant['format'] ?? -1;
    if (!is_int($w) || !is_int($h) || $w < 1 || $h < 1 || $w > MAP_OPTIMIZER_IMAGE_MAX_SIDE || $h > MAP_OPTIMIZER_IMAGE_MAX_SIDE || $w * $h > MAP_OPTIMIZER_IMAGE_MAX_PIXELS) {
        return ['channels' => null, 'code' => 'image_dimensions', 'message' => 'An embedded image has invalid or unsupported dimensions.'];
    }
    if ($format !== 0 && $format !== 1) return ['channels' => null, 'code' => 'image_format', 'message' => 'An embedded image uses an unsupported DDNet pixel format.'];
    $channels = $rawSize === $w * $h * 3 ? 3 : ($rawSize === $w * $h * 4 && $format === 1 ? 4 : null);
    return $channels === null ? ['channels' => null, 'code' => 'image_data', 'message' => 'An embedded image data block does not match its dimensions.'] : ['channels' => $channels];
}

/** 0 means valid shared variants disagree about RGB/RGBA; null means an invalid variant (validated separately). */
function map_optimizer_embedded_channels(int $rawSize, array $variants): ?int
{
    $channels = null; $invalid = false; $conflict = false;
    foreach ($variants as $variant) {
        $current = map_optimizer_embedded_variant($rawSize, $variant)['channels'];
        if ($current === null) { $invalid = true; continue; }
        if ($channels !== null && $channels !== $current) $conflict = true;
        $channels = $current;
    }
    return $conflict ? 0 : ($invalid ? null : $channels);
}

/** Resolve a single RGB/RGBA interpretation for every reference, with actionable validation errors. */
function map_optimizer_embedded_require_channels(int $rawSize, array $variants): int
{
    if (!$variants) map_optimizer_fail('image_data', 'An embedded image has no valid dimensions.');
    $channels = null;
    foreach ($variants as $variant) {
        $result = map_optimizer_embedded_variant($rawSize, $variant);
        if ($result['channels'] === null) map_optimizer_fail($result['code'], $result['message']);
        if ($channels !== null && $channels !== $result['channels']) map_optimizer_fail('image_data', 'Shared embedded images disagree about RGB and transparency.');
        $channels = $result['channels'];
    }
    return $channels;
}

/** Strict single-pass inflate: exact size, end of stream and no trailing bytes; bounded input chunks. */
function map_optimizer_embedded_inflate_source(string $source, int $start, int $length, int $expected): string
{
    if ($start < 0 || $length < 0 || $start + $length > strlen($source)) map_optimizer_fail('image_data', 'An embedded image data block is corrupt.');
    if (!function_exists('inflate_init') || !function_exists('inflate_get_read_len')) {
        $plain = @gzuncompress(substr($source, $start, $length), $expected + 1);
        if (!is_string($plain) || strlen($plain) !== $expected) map_optimizer_fail('image_data', 'An embedded image data block is corrupt.');
        return $plain;
    }
    $context = @inflate_init(ZLIB_ENCODING_DEFLATE);
    if ($context === false) map_optimizer_fail('image_data', 'An embedded image data block is corrupt.');
    $plain = '';
    for ($offset = 0; $offset < $length; $offset += 8192) {
        $chunk = @inflate_add($context, substr($source, $start + $offset, min(8192, $length - $offset)), $offset + 8192 >= $length ? ZLIB_FINISH : ZLIB_NO_FLUSH);
        if (!is_string($chunk) || strlen($plain) + strlen($chunk) > $expected) map_optimizer_fail('image_data', 'An embedded image data block is corrupt.');
        $plain .= $chunk;
        unset($chunk);
        if (function_exists('inflate_get_status') && inflate_get_status($context) === ZLIB_STREAM_END && $offset + 8192 < $length) map_optimizer_fail('image_data', 'An embedded image data block is corrupt.');
    }
    if (strlen($plain) !== $expected || inflate_get_read_len($context) !== $length || (function_exists('inflate_get_status') && inflate_get_status($context) !== ZLIB_STREAM_END)) map_optimizer_fail('image_data', 'An embedded image data block is corrupt.');
    return $plain;
}

function map_optimizer_embedded_inflate(string $compressed, int $expected): string
{
    return map_optimizer_embedded_inflate_source($compressed, 0, strlen($compressed), $expected);
}

/** @return array{plain:string,channels:int} */
function map_optimizer_embedded_decode(string $compressed, int $rawSize, array $step): array
{
    $channels = map_optimizer_embedded_require_channels($rawSize, $step['variants'] ?? []);
    return ['plain' => map_optimizer_embedded_inflate($compressed, $rawSize), 'channels' => $channels];
}

function map_optimizer_embedded_validate(string $compressed, int $rawSize, array $step): string
{
    return map_optimizer_embedded_decode($compressed, $rawSize, $step)['plain'];
}

/** Decode a map block in place without copying its compressed bytes. */
function map_optimizer_embedded_validate_raw(string $bytes, array $header, array $raw, int $index, array $step): string
{
    if (!isset($raw[$index])) map_optimizer_fail('image_data', 'An embedded image has no valid data block.');
    $entry = $raw[$index];
    map_optimizer_embedded_require_channels($entry['size'], $step['variants'] ?? []);
    return map_optimizer_embedded_inflate_source($bytes, $header['data_start'] + $entry['offset'], $entry['compressed_size'], $entry['size']);
}

/** @return array{compressed:string,raw_size:int,raw_sha256:string,original_raw_sha256:string,before:int,after:int,changed:bool} */
function map_optimizer_embedded_compress(string $compressed, int $rawSize, array $step, ?string $mode = null): array
{
    $mode = map_optimizer_step_mode($step, $mode);
    $strength = $mode === 'custom' ? map_optimizer_color_strength($step['strength'] ?? null) : null;
    $decoded = map_optimizer_embedded_decode($compressed, $rawSize, $step);
    try {
        $variant = is_array($step['variants'][0] ?? null) ? $step['variants'][0] : [];
        $stage = map_optimizer_color_compress($decoded['plain'], $decoded['channels'], $compressed, $mode, $strength, (int)($variant['width'] ?? 0), (int)($variant['height'] ?? 0));
        $stage['original_compressed_sha256'] = hash('sha256', $compressed);
        $stage['output_compressed_sha256'] = $stage['changed'] ? hash('sha256', $stage['compressed']) : $stage['original_compressed_sha256'];
        return $stage;
    } catch (RuntimeException $e) { if ($e instanceof MapOptimizerException) throw $e; map_optimizer_fail('image_data', $e->getMessage()); }
}

function map_optimizer_embedded_step(string $bytes, array $inspection, array $step, ?string $mode = null): array
{
    $index = $step['data_index'] ?? -1;
    if (!isset($inspection['raw'][$index])) map_optimizer_fail('image_data', 'An embedded image has no valid data block.');
    $compressed = map_optimizer_raw_compressed($bytes, $inspection['header'], $inspection['raw'], $index);
    return map_optimizer_embedded_compress($compressed, $inspection['raw'][$index]['size'], $step, $mode);
}

/** Verify an on-disk preflight result without repeating compression; final map validation still decodes it. */
function map_optimizer_embedded_cached(array $step, string $original, string $candidate): array
{
    if (!isset($step['raw_size'], $step['preflight_compressed_sha256'], $step['preflight_output_compressed_sha256'], $step['preflight_raw_sha256'], $step['preflight_output_sha256']) || !is_int($step['raw_size']) || $step['raw_size'] < 1 || !is_array($step['preflight_metrics'] ?? null)) map_optimizer_fail('job_stage', 'A staged image is invalid. Restart the optimization.', 409);
    if (array_diff(MAP_OPTIMIZER_STAGE_METRICS, array_keys($step['preflight_metrics'])) || (isset($step['raw_bytes']) && $step['raw_bytes'] !== $step['raw_size'])) map_optimizer_fail('job_stage', 'A staged image is invalid. Restart the optimization.', 409);
    $metrics = $step['preflight_metrics'];
    if (!is_string($metrics['method']) || !in_array($metrics['method'], ['zlib', 'transparent', 'palette', 'quantized', 'pixelated'], true) || !is_bool($metrics['visualChanged']) || !is_bool($metrics['alphaPreserved']) || (!is_int($metrics['rmse']) && !is_float($metrics['rmse']))) map_optimizer_fail('job_stage', 'A staged image is invalid. Restart the optimization.', 409);
    foreach (['changedPixels', 'hiddenPixelsChanged', 'maxError', 'visiblePixels'] as $key) if (!is_int($metrics[$key]) || $metrics[$key] < 0) map_optimizer_fail('job_stage', 'A staged image is invalid. Restart the optimization.', 409);
    if ((!is_int($metrics['errorSquares']) && !is_float($metrics['errorSquares'])) || $metrics['errorSquares'] < 0) map_optimizer_fail('job_stage', 'A staged image is invalid. Restart the optimization.', 409);
    foreach (['bits', 'colorsBefore', 'colorsAfter', 'paletteTarget'] as $key) if ($metrics[$key] !== null && !is_int($metrics[$key])) map_optimizer_fail('job_stage', 'A staged image is invalid. Restart the optimization.', 409);
    foreach (['preflight_compressed_sha256', 'preflight_output_compressed_sha256', 'preflight_raw_sha256', 'preflight_output_sha256'] as $key) if (!is_string($step[$key]) || preg_match('/^[a-f0-9]{64}$/D', $step[$key]) !== 1) map_optimizer_fail('job_stage', 'A staged image is invalid. Restart the optimization.', 409);
    if (!hash_equals($step['preflight_compressed_sha256'], hash('sha256', $original))) map_optimizer_fail('image_data', 'An image changed after preflight. Restart the optimization.');
    if ($candidate === '' || strlen($candidate) >= strlen($original) || !hash_equals($step['preflight_output_compressed_sha256'], hash('sha256', $candidate))) map_optimizer_fail('job_stage', 'A staged image is invalid. Restart the optimization.', 409);
    return ['compressed' => $candidate, 'raw_size' => $step['raw_size'], 'raw_sha256' => $step['preflight_output_sha256'], 'original_raw_sha256' => $step['preflight_raw_sha256'], 'before' => strlen($original), 'after' => strlen($candidate), 'changed' => true, 'mode' => map_optimizer_step_mode($step)] + $step['preflight_metrics'];
}

/** Keep private metrics separate so pending steps cannot expose candidate details in the public API. */
function map_optimizer_embedded_preflight(array $step, array $stage): array
{
    $step['preflight_raw_sha256'] = $stage['original_raw_sha256'];
    $step['preflight_output_sha256'] = $stage['raw_sha256'];
    $step['preflight_compressed_sha256'] = $stage['original_compressed_sha256'];
    $step['preflight_output_compressed_sha256'] = $stage['output_compressed_sha256'];
    $step['preflight_metrics'] = array_intersect_key($stage, array_flip(MAP_OPTIMIZER_STAGE_METRICS));
    $step['raw_size'] = $stage['raw_size'];
    $step['width'] = $step['variants'][0]['width'];
    $step['height'] = $step['variants'][0]['height'];
    return $step;
}

/** Validate all embedded pixels and plan only blocks that strictly shrink. An optional disk spool avoids recompression. */
function map_optimizer_preflight(string $bytes, array $inspection, string $mode = 'lossless', ?callable $store = null, bool $allowEmptySteps = false, ?int $strength = null): array
{
    $mode = map_optimizer_mode($mode);
    $plan = map_optimizer_plan($inspection, $mode, $strength);
    $embedded = [];
    foreach ($plan as $step) $embedded[$step['data_index']] = true;
    // Planned images are decoded by embedded_compress below; avoid decompressing them twice.
    map_optimizer_validate_raw($bytes, $inspection['header'], $inspection['raw'], $embedded);
    $steps = [];
    foreach ($plan as $step) {
        $stage = map_optimizer_embedded_step($bytes, $inspection, $step, $mode);
        if (!$stage['changed']) continue;
        $step = map_optimizer_embedded_preflight($step, $stage);
        if ($store !== null) $store(count($steps), $stage['compressed']);
        $steps[] = $step;
        unset($stage);
    }
    // A structural cleanup job may legitimately have no image work: the
    // finish stage will still change the map by culling invisible quads.
    if (!$steps && !$allowEmptySteps) map_optimizer_fail('nothing_to_optimize', 'No images can be optimized safely. The map was not changed.');
    return $steps;
}

function map_optimizer_put_u32(string &$bytes, int $offset, int $value): void
{
    $packed = pack('V', $value & 0xffffffff);
    for ($i = 0; $i < 4; $i++) $bytes[$offset + $i] = $packed[$i];
}

/** Stages can carry bytes directly (tests/CLI) or a lazy loader (web jobs). */
function map_optimizer_stage_size(array $stage): int
{
    if (isset($stage['compressed']) && is_string($stage['compressed'])) return strlen($stage['compressed']);
    if (isset($stage['compressed_size']) && is_int($stage['compressed_size']) && $stage['compressed_size'] > 0) return $stage['compressed_size'];
    map_optimizer_fail('job_stage', 'A staged image is missing. Restart the optimization.', 409);
}

function map_optimizer_stage_blob(array $stage): string
{
    if (isset($stage['compressed']) && is_string($stage['compressed'])) $blob = $stage['compressed'];
    elseif (isset($stage['loader']) && is_callable($stage['loader'])) $blob = $stage['loader']();
    else map_optimizer_fail('job_stage', 'A staged image is missing. Restart the optimization.', 409);
    if (!is_string($blob) || $blob === '' || strlen($blob) !== map_optimizer_stage_size($stage)) map_optimizer_fail('job_stage', 'A staged image is invalid. Restart the optimization.', 409);
    return $blob;
}

/** Verify that a candidate differs only in the compression of explicitly allowed embedded blocks. */
function map_optimizer_assert_candidate(string $bytes, array $inspection, string $out, array $steps, array $stageHashes = []): void
{
    $header = $inspection['header'];
    $after = map_optimizer_inspect($out);
    $next = $after['header'];
    if (strlen($out) > strlen($bytes) || $header['num_data'] !== $next['num_data'] || $header['num_items'] !== $next['num_items'] || $header['num_types'] !== $next['num_types'] || $header['item_size'] !== $next['item_size'] || $header['item_start'] !== $next['item_start']
        || substr($bytes, 0, 8) !== substr($out, 0, 8) || substr($bytes, 12, 20) !== substr($out, 12, 20)
        || substr($bytes, 36, $header['item_offsets_end'] - 36) !== substr($out, 36, $header['item_offsets_end'] - 36)
        || substr($bytes, $header['data_offsets_end'], $header['num_data'] * 4) !== substr($out, $header['data_offsets_end'], $header['num_data'] * 4)
        || substr($bytes, $header['item_start'], $header['item_size']) !== substr($out, $header['item_start'], $header['item_size'])) {
        map_optimizer_fail('map_invalid', 'The optimized map changed an unrelated item or its structure.');
    }
    $allowed = [];
    foreach ($steps as $step) {
        if (($step['kind'] ?? '') !== 'embedded') map_optimizer_fail('image_data', 'Only embedded images can be optimized.');
        $index = $step['data_index'] ?? -1;
        if (!is_int($index) || !isset($inspection['raw'][$index]) || isset($allowed[$index]) || isset($inspection['protected'][$index])) map_optimizer_fail('image_data', 'An embedded image data block is shared or invalid.');
        $allowed[$index] = $step;
    }
    if (count($after['images']) !== count($inspection['images'])) map_optimizer_fail('map_invalid', 'The optimized map changed an image item.');
    $changed = [];
    foreach ($inspection['raw'] as $index => $entry) {
        $new = $after['raw'][$index];
        if ($entry['size'] !== $new['size']) map_optimizer_fail('map_invalid', 'An untouched map data block changed size.');
        $same = map_optimizer_raw_equal($bytes, $header, $entry, $out, $next, $new);
        if (!isset($allowed[$index])) {
            if (!$same) map_optimizer_fail('map_invalid', 'An untouched map data block changed during optimization.');
            continue;
        }
        if ($same) continue;
        if ($new['compressed_size'] >= $entry['compressed_size']) map_optimizer_fail('image_data', 'An embedded image did not become smaller.');
        $changed[$index] = true;
        $step = $allowed[$index];
        $plain = map_optimizer_embedded_validate_raw($out, $next, $after['raw'], $index, $step);
        $originalPlain = map_optimizer_embedded_validate_raw($bytes, $header, $inspection['raw'], $index, $step);
        $mode = map_optimizer_step_mode($step);
        $originalHash = hash('sha256', $originalPlain); $outputHash = hash('sha256', $plain);
        if (isset($step['preflight_raw_sha256']) && !hash_equals($step['preflight_raw_sha256'], $originalHash)) map_optimizer_fail('image_data', 'An image changed after preflight. Restart the optimization.');
        if (isset($step['preflight_output_sha256']) && !hash_equals($step['preflight_output_sha256'], $outputHash)) map_optimizer_fail('image_data', 'An optimized embedded image changed its pixels.');
        if (isset($stageHashes[$index]) && !hash_equals($stageHashes[$index], $outputHash)) map_optimizer_fail('image_data', 'An optimized embedded image changed its pixels.');
        if (!isset($step['preflight_output_sha256']) && isset($step['raw_sha256']) && !hash_equals($step['raw_sha256'], $outputHash)) map_optimizer_fail('image_data', 'An optimized embedded image changed its pixels.');
        $channels = map_optimizer_embedded_require_channels($entry['size'], $step['variants']);
        map_optimizer_color_validate($originalPlain, $plain, $channels, $mode, $step['strength'] ?? null);
        unset($originalPlain, $plain);
    }
    // Changed images were already independently decoded above; unchanged blocks are verified by bytes and this pass.
    map_optimizer_validate_raw($out, $next, $after['raw'], $changed);
}

/** Surgical rewrite: only compress embedded pixel blocks; never change any map item or append data. */
function map_optimizer_patch(string $bytes, array $inspection, array $steps, array $stages): string
{
    $header = $inspection['header'];
    $raw = $inspection['raw'];
    $embedded = []; $seen = []; $stageHashes = [];
    foreach ($steps as $index => $step) {
        $stage = $stages[$index] ?? null;
        if (!is_array($stage) || empty($stage['done'])) map_optimizer_fail('job_incomplete', 'Not all images have been processed yet.', 409);
        if (($step['kind'] ?? '') !== 'embedded') map_optimizer_fail('image_data', 'Only embedded images can be optimized.');
        $dataIndex = $step['data_index'] ?? -1;
        if (!is_int($dataIndex) || !isset($raw[$dataIndex]) || isset($seen[$dataIndex]) || isset($inspection['protected'][$dataIndex])) map_optimizer_fail('image_data', 'An embedded image data block is shared or invalid.');
        $seen[$dataIndex] = true;
        if (empty($stage['changed'])) continue;
        if (map_optimizer_stage_size($stage) >= $raw[$dataIndex]['compressed_size']) map_optimizer_fail('image_data', 'An embedded image did not become smaller.');
        $expected = $stage['raw_sha256'] ?? $step['preflight_output_sha256'] ?? $step['preflight_raw_sha256'] ?? null;
        if (!is_string($expected)) map_optimizer_fail('image_data', 'An optimized embedded image changed its pixels.');
        if (isset($stage['raw_sha256'])) $stageHashes[$dataIndex] = $stage['raw_sha256'];
        $embedded[$dataIndex] = $stage; // Keep loaders lazy: large jobs must not retain every candidate in RAM.
    }
    map_optimizer_validate_raw($bytes, $header, $raw, $embedded);
    if (!$embedded) return $bytes;
    $out = substr($bytes, 0, $header['item_offsets_end']) . str_repeat("\0", $header['num_data'] * 4) . substr($bytes, $header['data_offsets_end'], $header['item_size'] + $header['num_data'] * 4);
    $dataOffset = 0;
    foreach ($raw as $index => $entry) {
        map_optimizer_put_u32($out, $header['item_offsets_end'] + $index * 4, $dataOffset);
        $blob = isset($embedded[$index]) ? map_optimizer_stage_blob($embedded[$index]) : map_optimizer_raw_compressed($bytes, $header, $raw, $index);
        $out .= $blob; $dataOffset += strlen($blob); unset($blob);
    }
    map_optimizer_put_u32($out, 8, strlen($out) - 16);
    map_optimizer_put_u32($out, 32, $dataOffset);
    if (strlen($out) >= strlen($bytes)) map_optimizer_fail('nothing_to_optimize', 'No images can be optimized safely. The map was not changed.');
    map_optimizer_assert_candidate($bytes, $inspection, $out, $steps, $stageHashes);
    return $out;
}

/** Public, safe image metadata (no absolute paths or internal byte offsets). */
function map_optimizer_public_images(array $inspection): array
{
    $out = [];
    foreach ($inspection['images'] as $image) {
        $out[] = [
            'ordinal' => $image['ordinal'], 'name' => $image['name'], 'width' => $image['width'], 'height' => $image['height'],
            'external' => $image['external'], 'format' => $image['format'], 'compressedBytes' => $image['compressed_bytes'], 'rawBytes' => $image['raw_bytes'],
        ];
    }
    return $out;
}
