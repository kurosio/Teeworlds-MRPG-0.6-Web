<?php
/** Shared lossless zlib primitives; no PNG files or external map assets are accessed. */
declare(strict_types=1);

const MAP_OPTIMIZER_IMAGE_MAX_SIDE = 4096;
const MAP_OPTIMIZER_IMAGE_MAX_PIXELS = 16777216; // 4096 x 4096; RGBA is at most 64 MiB

/** Keep the original if it is already smaller; optional strategies are bounded for large data. */
function map_optimizer_zlib_best(string $plain, ?string $original = null): string
{
    $best = $original ?? '';
    $compressed = @gzcompress($plain, 9);
    if (!is_string($compressed)) throw new RuntimeException('Could not compress the image data.');
    if ($best === '' || strlen($compressed) < strlen($best)) $best = $compressed;
    if (strlen($plain) <= 16777216 && function_exists('deflate_init')) {
        foreach ([ZLIB_FILTERED, ZLIB_RLE] as $strategy) {
            $context = @deflate_init(ZLIB_ENCODING_DEFLATE, ['level' => 9, 'strategy' => $strategy]);
            if ($context === false) continue;
            $candidate = @deflate_add($context, $plain, ZLIB_FINISH);
            if (is_string($candidate) && strlen($candidate) < strlen($best)) $best = $candidate;
        }
    }
    return $best;
}
