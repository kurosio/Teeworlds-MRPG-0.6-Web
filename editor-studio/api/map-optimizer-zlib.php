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
        $strategies = [ZLIB_FILTERED, ZLIB_RLE];
        if (strlen($plain) <= 16777216) {
            if (defined('ZLIB_FIXED')) $strategies[] = ZLIB_FIXED;
            if (defined('ZLIB_HUFFMAN_ONLY') && strlen($plain) <= 4194304) $strategies[] = ZLIB_HUFFMAN_ONLY;
        }
        foreach ($strategies as $strategy) {
            $context = @deflate_init(ZLIB_ENCODING_DEFLATE, ['level' => 9, 'strategy' => $strategy]);
            if ($context === false) continue;
            $candidate = @deflate_add($context, $plain, ZLIB_FINISH);
            if (is_string($candidate) && strlen($candidate) < strlen($best)) $best = $candidate;
        }
        // Small images benefit from alternate hash memory; keep the default when tied.
        if (strlen($plain) <= 1048576) {
            foreach ([8, 7, 9, 6] as $memory) {
                $context = @deflate_init(ZLIB_ENCODING_DEFLATE, ['level' => 9, 'memory' => $memory]);
                if ($context === false) continue;
                $candidate = @deflate_add($context, $plain, ZLIB_FINISH);
                if (is_string($candidate) && strlen($candidate) < strlen($best)) $best = $candidate;
            }
        }
    }
    return $best;
}
