<?php
/** DDNet v4 map inspection and surgical image-only rewriting for Map optimizer. */
declare(strict_types=1);

require_once __DIR__ . '/map-datafile.php';
require_once __DIR__ . '/map-optimizer-zlib.php';

const MAP_OPTIMIZER_MAX_BYTES = 50331648; // 48 MiB, shared with map-edit and map-theme
const MAP_OPTIMIZER_MAX_UNCOMPRESSED = 536870912; // 512 MiB
const MAP_OPTIMIZER_MAX_IMAGES = 512;

class MapOptimizerException extends RuntimeException
{
    public string $codeName;
    public int $httpStatus;

    public function __construct(string $code, string $message, int $status = 400)
    {
        parent::__construct($message);
        $this->codeName = $code;
        $this->httpStatus = $status;
    }
}

function map_optimizer_fail(string $code, string $message, int $status = 400): never
{
    throw new MapOptimizerException($code, $message, $status);
}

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

/** Validate all blocks without keeping a large non-image block in memory. */
function map_optimizer_validate_raw(string $bytes, array $header, array $raw): void
{
    foreach ($raw as $index => $entry) {
        $compressed = map_optimizer_raw_compressed($bytes, $header, $raw, $index);
        $expected = $entry['size'];
        if ($compressed === '' && $expected === 0) continue;
        if ($compressed === '') map_optimizer_fail('map_invalid', 'A compressed map data block is empty.');
        if ($expected <= 16777216 || !function_exists('inflate_init')) {
            $plain = @gzuncompress($compressed, $expected + 1);
            if (!is_string($plain) || strlen($plain) !== $expected) map_optimizer_fail('map_invalid', 'A compressed map data block is corrupt.');
            unset($plain);
            continue;
        }
        $context = @inflate_init(ZLIB_ENCODING_DEFLATE);
        if ($context === false) map_optimizer_fail('map_invalid', 'Could not validate compressed map data.');
        $written = 0;
        $length = strlen($compressed);
        for ($offset = 0; $offset < $length; $offset += 65536) {
            $chunk = @inflate_add($context, substr($compressed, $offset, 65536), $offset + 65536 >= $length ? ZLIB_FINISH : ZLIB_NO_FLUSH);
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
function map_optimizer_plan(array $inspection): array
{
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
            $steps[] = ['kind' => 'embedded', 'name' => $image['name'], 'data_index' => $index, 'ordinals' => [], 'variants' => [], 'compressed_bytes' => $image['compressed_bytes'], 'compressed_before' => $image['compressed_bytes'], 'raw_bytes' => $image['raw_bytes'], 'data_start' => $inspection['header']['data_start'], 'raw_offset' => $raw['offset']];
        }
        $steps[$internal[$index]]['ordinals'][] = $image['ordinal'];
        $steps[$internal[$index]]['variants'][] = ['width' => $image['width'], 'height' => $image['height'], 'format' => $image['format']];
    }
    return $steps;
}

function map_optimizer_embedded_validate(string $compressed, int $rawSize, array $step): string
{
    foreach ($step['variants'] as $variant) {
        $w = $variant['width']; $h = $variant['height']; $format = $variant['format'];
        if ($w < 1 || $h < 1 || $w > MAP_OPTIMIZER_IMAGE_MAX_SIDE || $h > MAP_OPTIMIZER_IMAGE_MAX_SIDE || $w * $h > MAP_OPTIMIZER_IMAGE_MAX_PIXELS) {
            map_optimizer_fail('image_dimensions', 'An embedded image has invalid or unsupported dimensions.');
        }
        $expected = $w * $h * ($format === 0 ? 3 : 4);
        if ($format !== 0 && $format !== 1) map_optimizer_fail('image_format', 'An embedded image uses an unsupported DDNet pixel format.');
        if ($rawSize !== $expected && !($format === 1 && $rawSize === $w * $h * 3)) {
            map_optimizer_fail('image_data', 'An embedded image data block does not match its dimensions.');
        }
    }
    $plain = @gzuncompress($compressed, $rawSize + 1);
    if (!is_string($plain) || strlen($plain) !== $rawSize) map_optimizer_fail('image_data', 'An embedded image data block is corrupt.');
    if (function_exists('inflate_init') && function_exists('inflate_get_read_len')) {
        $context = @inflate_init(ZLIB_ENCODING_DEFLATE);
        if ($context === false) map_optimizer_fail('image_data', 'An embedded image data block is corrupt.');
        $length = strlen($compressed);
        for ($offset = 0; $offset < $length; $offset += 65536) {
            $chunk = @inflate_add($context, substr($compressed, $offset, 65536), $offset + 65536 >= $length ? ZLIB_FINISH : ZLIB_NO_FLUSH);
            if (!is_string($chunk)) map_optimizer_fail('image_data', 'An embedded image data block is corrupt.');
            unset($chunk);
        }
        if (inflate_get_read_len($context) !== $length || (function_exists('inflate_get_status') && inflate_get_status($context) !== ZLIB_STREAM_END)) map_optimizer_fail('image_data', 'An embedded image data block is corrupt.');
    }
    return $plain;
}

/** @return array{compressed:string,raw_size:int,raw_sha256:string,before:int,after:int,changed:bool} */
function map_optimizer_embedded_compress(string $compressed, int $rawSize, array $step): array
{
    $plain = map_optimizer_embedded_validate($compressed, $rawSize, $step);
    try { $best = map_optimizer_zlib_best($plain, $compressed); } catch (RuntimeException $e) { map_optimizer_fail('image_data', $e->getMessage()); }
    return ['compressed' => $best, 'raw_size' => strlen($plain), 'raw_sha256' => hash('sha256', $plain), 'before' => strlen($compressed), 'after' => strlen($best), 'changed' => strlen($best) < strlen($compressed)];
}

function map_optimizer_embedded_step(string $bytes, array $inspection, array $step): array
{
    $index = $step['data_index'];
    if (!isset($inspection['raw'][$index])) map_optimizer_fail('image_data', 'An embedded image has no valid data block.');
    $compressed = map_optimizer_raw_compressed($bytes, $inspection['header'], $inspection['raw'], $index);
    return map_optimizer_embedded_compress($compressed, $inspection['raw'][$index]['size'], $step);
}

/** Validate all embedded pixels and plan only blocks that strictly shrink. Never access external assets. */
function map_optimizer_preflight(string $bytes, array $inspection): array
{
    map_optimizer_validate_raw($bytes, $inspection['header'], $inspection['raw']);
    $steps = [];
    foreach (map_optimizer_plan($inspection) as $step) {
        $compressed = map_optimizer_raw_compressed($bytes, $inspection['header'], $inspection['raw'], $step['data_index']);
        $stage = map_optimizer_embedded_compress($compressed, $inspection['raw'][$step['data_index']]['size'], $step);
        if (!$stage['changed']) continue;
        $step['preflight_raw_sha256'] = $stage['raw_sha256'];
        $step['raw_size'] = $stage['raw_size'];
        $step['width'] = $step['variants'][0]['width'];
        $step['height'] = $step['variants'][0]['height'];
        $steps[] = $step;
    }
    if (!$steps) map_optimizer_fail('nothing_to_optimize', 'No images can be optimized safely. The map was not changed.');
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
function map_optimizer_assert_candidate(string $bytes, array $inspection, string $out, array $steps): void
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
    foreach ($inspection['raw'] as $index => $entry) {
        $new = $after['raw'][$index];
        $original = map_optimizer_raw_compressed($bytes, $header, $inspection['raw'], $index);
        $compressed = map_optimizer_raw_compressed($out, $next, $after['raw'], $index);
        if ($entry['size'] !== $new['size']) map_optimizer_fail('map_invalid', 'An untouched map data block changed size.');
        if (!isset($allowed[$index])) {
            if ($original !== $compressed) map_optimizer_fail('map_invalid', 'An untouched map data block changed during optimization.');
            continue;
        }
        if ($original === $compressed) continue;
        if (strlen($compressed) >= strlen($original)) map_optimizer_fail('image_data', 'An embedded image did not become smaller.');
        $step = $allowed[$index];
        $plain = map_optimizer_embedded_validate($compressed, $new['size'], $step);
        $originalPlain = map_optimizer_embedded_validate($original, $entry['size'], $step);
        $expected = $step['preflight_raw_sha256'] ?? $step['raw_sha256'] ?? hash('sha256', $originalPlain);
        if (!hash_equals(hash('sha256', $originalPlain), hash('sha256', $plain)) || !hash_equals($expected, hash('sha256', $plain))) map_optimizer_fail('image_data', 'An optimized embedded image changed its pixels.');
        unset($originalPlain);
        unset($plain);
    }
    map_optimizer_validate_raw($out, $next, $after['raw']);
}

/** Surgical rewrite: only compress embedded pixel blocks; never change any map item or append data. */
function map_optimizer_patch(string $bytes, array $inspection, array $steps, array $stages): string
{
    $header = $inspection['header'];
    $raw = $inspection['raw'];
    map_optimizer_validate_raw($bytes, $header, $raw);
    $embedded = [];
    foreach ($steps as $index => $step) {
        $stage = $stages[$index] ?? null;
        if (!is_array($stage) || empty($stage['done'])) map_optimizer_fail('job_incomplete', 'Not all images have been processed yet.', 409);
        if (($step['kind'] ?? '') !== 'embedded') map_optimizer_fail('image_data', 'Only embedded images can be optimized.');
        $dataIndex = $step['data_index'] ?? -1;
        if (!is_int($dataIndex) || !isset($raw[$dataIndex]) || isset($embedded[$dataIndex]) || isset($inspection['protected'][$dataIndex])) map_optimizer_fail('image_data', 'An embedded image data block is shared or invalid.');
        if (empty($stage['changed'])) continue;
        $length = map_optimizer_stage_size($stage);
        if ($length >= $raw[$dataIndex]['compressed_size']) map_optimizer_fail('image_data', 'An embedded image did not become smaller.');
        $blob = map_optimizer_stage_blob($stage);
        $plain = map_optimizer_embedded_validate($blob, $raw[$dataIndex]['size'], $step);
        $expected = $stage['raw_sha256'] ?? $step['preflight_raw_sha256'] ?? null;
        if (!is_string($expected) || !hash_equals($expected, hash('sha256', $plain))) map_optimizer_fail('image_data', 'An optimized embedded image changed its pixels.');
        if (isset($step['preflight_raw_sha256']) && !hash_equals($step['preflight_raw_sha256'], hash('sha256', $plain))) map_optimizer_fail('image_data', 'An image changed after preflight. Restart the optimization.');
        $embedded[$dataIndex] = $blob;
        unset($plain);
    }
    if (!$embedded) return $bytes;
    $prefix = substr($bytes, 0, $header['item_offsets_end']);
    $offsets = ''; $data = ''; $dataOffset = 0;
    foreach ($raw as $index => $entry) {
        $offsets .= pack('V', $dataOffset);
        $blob = $embedded[$index] ?? map_optimizer_raw_compressed($bytes, $header, $raw, $index);
        $data .= $blob; $dataOffset += strlen($blob); unset($blob);
    }
    $suffix = substr($bytes, $header['data_offsets_end'], $header['item_size'] + $header['num_data'] * 4);
    $out = $prefix . $offsets . $suffix . $data;
    map_optimizer_put_u32($out, 8, strlen($out) - 16);
    map_optimizer_put_u32($out, 32, $dataOffset);
    if (strlen($out) >= strlen($bytes)) map_optimizer_fail('nothing_to_optimize', 'No images can be optimized safely. The map was not changed.');
    map_optimizer_assert_candidate($bytes, $inspection, $out, $steps);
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
