<?php
/** Standalone lossless PNG engine. The map optimizer does not load or use this file. */
declare(strict_types=1);

require_once __DIR__ . '/map-optimizer-zlib.php';

const MAP_OPTIMIZER_PNG_MAX_BYTES = 16777216; // 16 MiB per standalone PNG
const MAP_OPTIMIZER_PNG_SIGNATURE = "\x89PNG\r\n\x1a\n";

class MapOptimizerPngException extends RuntimeException
{
}

function map_optimizer_png_fail(string $message): never
{
    throw new MapOptimizerPngException($message);
}

/** PNG chunk CRCs are checked, including ancillary chunks; corrupt files are never rewritten. */
function map_optimizer_png_chunk(string $type, string $data): string
{
    return pack('N', strlen($data)) . $type . $data . hash('crc32b', $type . $data, true);
}

/** @return array{width:int,height:int,depth:int,color:int,interlace:int,channels:int,chunks:list<array{type:string,data:string}>,idat:string,palette:string,trns:string,animated:bool} */
function map_optimizer_png_parse(string $bytes): array
{
    $length = strlen($bytes);
    if ($length < 33 || $length > MAP_OPTIMIZER_PNG_MAX_BYTES || substr($bytes, 0, 8) !== MAP_OPTIMIZER_PNG_SIGNATURE) {
        map_optimizer_png_fail('Not a PNG image, or the PNG exceeds the 16 MiB limit.');
    }
    $chunks = [];
    $idat = '';
    $palette = '';
    $trns = '';
    $header = null;
    $sawIdat = false;
    $idatEnded = false;
    $sawPalette = false;
    $sawTrns = false;
    $sawEnd = false;
    $animated = false;
    $offset = 8;
    while ($offset < $length) {
        if ($length - $offset < 12) map_optimizer_png_fail('The PNG ends inside a chunk.');
        $size = unpack('N', substr($bytes, $offset, 4))[1];
        $type = substr($bytes, $offset + 4, 4);
        if ($size > 0x7fffffff || $size > $length - $offset - 12 || preg_match('/^[A-Za-z]{4}$/D', $type) !== 1) {
            map_optimizer_png_fail('A PNG chunk has an invalid length or type.');
        }
        if ((ord($type[2]) & 32) !== 0) map_optimizer_png_fail('A PNG chunk uses a reserved type bit.');
        $data = substr($bytes, $offset + 8, $size);
        $crc = substr($bytes, $offset + 8 + $size, 4);
        if (!hash_equals(hash('crc32b', $type . $data, true), $crc)) map_optimizer_png_fail('A PNG chunk has an invalid checksum.');
        $offset += 12 + $size;
        if ($header === null && $type !== 'IHDR') map_optimizer_png_fail('The PNG must start with an IHDR chunk.');
        if ($sawIdat && $type !== 'IDAT') $idatEnded = true;
        if ($type === 'IHDR') {
            if ($header !== null || $size !== 13) map_optimizer_png_fail('The PNG header is invalid or duplicated.');
            $header = unpack('Nwidth/Nheight/Cdepth/Ccolor/Ccompression/Cfilter/Cinterlace', $data);
            $width = (int)$header['width'];
            $height = (int)$header['height'];
            $depth = (int)$header['depth'];
            $color = (int)$header['color'];
            $allowed = [0 => [1, 2, 4, 8, 16], 2 => [8, 16], 3 => [1, 2, 4, 8], 4 => [8, 16], 6 => [8, 16]];
            if ($width < 1 || $height < 1 || $width > MAP_OPTIMIZER_IMAGE_MAX_SIDE || $height > MAP_OPTIMIZER_IMAGE_MAX_SIDE
                || $width * $height > MAP_OPTIMIZER_IMAGE_MAX_PIXELS) {
                map_optimizer_png_fail('PNG dimensions exceed 4096 x 4096 or 16 million pixels.');
            }
            if (!isset($allowed[$color]) || !in_array($depth, $allowed[$color], true)
                || $header['compression'] !== 0 || $header['filter'] !== 0 || !in_array($header['interlace'], [0, 1], true)) {
                map_optimizer_png_fail('Unsupported PNG color type, bit depth, filter or interlace.');
            }
            $header['channels'] = [0 => 1, 2 => 3, 3 => 1, 4 => 2, 6 => 4][$color];
        } elseif ($type === 'PLTE') {
            if ($sawPalette || $sawIdat || $sawTrns || $header['color'] === 0 || $header['color'] === 4
                || $size < 3 || $size > 768 || $size % 3 !== 0 || ($header['color'] === 3 && $size / 3 > (1 << $header['depth']))) {
                map_optimizer_png_fail('The PNG palette is invalid.');
            }
            $sawPalette = true;
            $palette = $data;
        } elseif ($type === 'tRNS') {
            if ($sawTrns || $sawIdat || ($header['color'] === 4 || $header['color'] === 6)) map_optimizer_png_fail('The PNG transparency chunk is invalid.');
            $valid = match ($header['color']) {
                0 => $size === 2,
                2 => $size === 6,
                3 => $sawPalette && $size <= intdiv(strlen($palette), 3),
                default => false,
            };
            if (!$valid) map_optimizer_png_fail('The PNG transparency chunk is invalid.');
            $sawTrns = true;
            $trns = $data;
        } elseif ($type === 'IDAT') {
            if ($idatEnded || ($header['color'] === 3 && !$sawPalette)) map_optimizer_png_fail('The PNG image data is out of order or has no palette.');
            $sawIdat = true;
            $idat .= $data;
        } elseif ($type === 'IEND') {
            if ($size !== 0 || !$sawIdat || $offset !== $length) map_optimizer_png_fail('The PNG end chunk is invalid or followed by data.');
            $sawEnd = true;
        } elseif ($type === 'acTL') {
            if ($size !== 8 || $sawIdat || $animated || unpack('Nframes', substr($data, 0, 4))['frames'] < 1) map_optimizer_png_fail('The animated PNG control chunk is invalid.');
            $animated = true;
        } elseif (in_array($type, ['fcTL', 'fdAT'], true) && !$animated) {
            map_optimizer_png_fail('The animated PNG frame has no control chunk.');
        } elseif ((ord($type[0]) & 32) === 0) {
            map_optimizer_png_fail('The PNG contains an unsupported critical chunk.');
        }
        $chunks[] = ['type' => $type, 'data' => $type === 'IDAT' ? '' : $data];
        if ($sawEnd) break;
    }
    if ($header === null || !$sawEnd || $idat === '') map_optimizer_png_fail('The PNG is incomplete.');
    return $header + ['chunks' => $chunks, 'idat' => $idat, 'palette' => $palette, 'trns' => $trns, 'animated' => $animated];
}

/** @return list<array{0:int,1:int,2:int,3:int,4:int,5:int,6:int}> */
function map_optimizer_png_passes(array $header): array
{
    $w = $header['width'];
    $h = $header['height'];
    $patterns = $header['interlace'] === 0 ? [[0, 0, 1, 1]] : [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
    $passes = [];
    $offset = 0;
    foreach ($patterns as [$x, $y, $dx, $dy]) {
        $pw = $w > $x ? intdiv($w - $x + $dx - 1, $dx) : 0;
        $ph = $h > $y ? intdiv($h - $y + $dy - 1, $dy) : 0;
        if ($pw === 0 || $ph === 0) continue;
        $rowBytes = intdiv($pw * $header['channels'] * $header['depth'] + 7, 8);
        $passes[] = ['x' => $x, 'y' => $y, 'dx' => $dx, 'dy' => $dy, 'width' => $pw, 'height' => $ph, 'row' => $rowBytes, 'offset' => $offset];
        $offset += $ph * ($rowBytes + 1);
    }
    return $passes;
}

function map_optimizer_png_inflate(string $compressed, int $expected): string
{
    $plain = @gzuncompress($compressed, $expected + 1);
    if (!is_string($plain) || strlen($plain) !== $expected) map_optimizer_png_fail('The PNG image data is corrupt or has an invalid decompressed size.');
    if ($expected <= 4194304 && function_exists('inflate_init') && function_exists('inflate_get_read_len')) {
        // gzuncompress accepts trailing bytes; check small PNGs without doubling peak memory for large assets.
        $context = @inflate_init(ZLIB_ENCODING_DEFLATE);
        if (is_object($context) && @inflate_add($context, $compressed, ZLIB_FINISH) === $plain && inflate_get_read_len($context) !== strlen($compressed)) {
            map_optimizer_png_fail('The PNG image data contains trailing bytes.');
        }
    }
    return $plain;
}

/** Paeth predictor (PNG spec). */
function map_optimizer_png_paeth(int $a, int $b, int $c): int
{
    $p = $a + $b - $c;
    $pa = abs($p - $a);
    $pb = abs($p - $b);
    $pc = abs($p - $c);
    if ($pa <= $pb && $pa <= $pc) return $a;
    return $pb <= $pc ? $b : $c;
}

/** Undo filters in place; scanline filter bytes remain at each row's first position. */
function map_optimizer_png_unfilter(string &$raw, array $passes, int $bpp): void
{
    foreach ($passes as $pass) {
        $rowBytes = $pass['row'];
        $rowOffset = $pass['offset'];
        $prev = $rowOffset;
        for ($y = 0; $y < $pass['height']; $y++, $rowOffset += $rowBytes + 1) {
            $filter = ord($raw[$rowOffset]);
            if ($filter > 4) map_optimizer_png_fail('The PNG uses an unknown scanline filter.');
            $start = $rowOffset + 1;
            $prevStart = $y === 0 ? -1 : $prev + 1;
            if ($filter === 1) {
                for ($i = $bpp; $i < $rowBytes; $i++) $raw[$start + $i] = chr((ord($raw[$start + $i]) + ord($raw[$start + $i - $bpp])) & 255);
            } elseif ($filter === 2 && $prevStart >= 0) {
                for ($i = 0; $i < $rowBytes; $i++) $raw[$start + $i] = chr((ord($raw[$start + $i]) + ord($raw[$prevStart + $i])) & 255);
            } elseif ($filter === 3) {
                for ($i = 0; $i < $rowBytes; $i++) {
                    $left = $i >= $bpp ? ord($raw[$start + $i - $bpp]) : 0;
                    $up = $prevStart >= 0 ? ord($raw[$prevStart + $i]) : 0;
                    $raw[$start + $i] = chr((ord($raw[$start + $i]) + intdiv($left + $up, 2)) & 255);
                }
            } elseif ($filter === 4) {
                for ($i = 0; $i < $rowBytes; $i++) {
                    $left = $i >= $bpp ? ord($raw[$start + $i - $bpp]) : 0;
                    $up = $prevStart >= 0 ? ord($raw[$prevStart + $i]) : 0;
                    $corner = $i >= $bpp && $prevStart >= 0 ? ord($raw[$prevStart + $i - $bpp]) : 0;
                    $raw[$start + $i] = chr((ord($raw[$start + $i]) + map_optimizer_png_paeth($left, $up, $corner)) & 255);
                }
            }
            $prev = $rowOffset;
        }
    }
}

/** Choose a filter per row using the signed residual score (adaptive PNG filtering). */
function map_optimizer_png_adaptive(string $raw, array $pass, int $bpp): string
{
    $rowBytes = $pass['row'];
    $out = str_repeat("\0", strlen($raw));
    $prev = -1;
    for ($y = 0; $y < $pass['height']; $y++) {
        $offset = $y * ($rowBytes + 1);
        $start = $offset + 1;
        $scores = [0, 0, 0, 0, 0];
        for ($i = 0; $i < $rowBytes; $i++) {
            $v = ord($raw[$start + $i]);
            $a = $i >= $bpp ? ord($raw[$start + $i - $bpp]) : 0;
            $b = $prev >= 0 ? ord($raw[$prev + $i]) : 0;
            $c = $i >= $bpp && $prev >= 0 ? ord($raw[$prev + $i - $bpp]) : 0;
            $values = [$v, ($v - $a) & 255, ($v - $b) & 255, ($v - intdiv($a + $b, 2)) & 255, ($v - map_optimizer_png_paeth($a, $b, $c)) & 255];
            foreach ($values as $filter => $value) $scores[$filter] += ($value & 128) ? 256 - $value : $value;
        }
        $best = 0;
        for ($f = 1; $f <= 4; $f++) if ($scores[$f] < $scores[$best]) $best = $f;
        $out[$offset] = chr($best);
        for ($i = 0; $i < $rowBytes; $i++) {
            $v = ord($raw[$start + $i]);
            $a = $i >= $bpp ? ord($raw[$start + $i - $bpp]) : 0;
            $b = $prev >= 0 ? ord($raw[$prev + $i]) : 0;
            $c = $i >= $bpp && $prev >= 0 ? ord($raw[$prev + $i - $bpp]) : 0;
            $predictor = match ($best) { 1 => $a, 2 => $b, 3 => intdiv($a + $b, 2), 4 => map_optimizer_png_paeth($a, $b, $c), default => 0 };
            $out[$start + $i] = chr(($v - $predictor) & 255);
        }
        $prev = $start;
    }
    return $out;
}

function map_optimizer_png_sample(string $raw, int $row, int $x, int $channel, int $channels, int $depth): int
{
    $index = $x * $channels + $channel;
    if ($depth === 8) return ord($raw[$row + $index]);
    if ($depth === 16) return (ord($raw[$row + $index * 2]) << 8) | ord($raw[$row + $index * 2 + 1]);
    $bit = $index * $depth;
    $shift = 8 - $depth - ($bit % 8);
    return (ord($raw[$row + intdiv($bit, 8)]) >> $shift) & ((1 << $depth) - 1);
}

/** Decode to top-down 8-bit RGBA without GD (which can reduce alpha to 7 bits). */
function map_optimizer_png_rgba(string $raw, array $header, array $passes): string
{
    if ($header['depth'] === 16) map_optimizer_png_fail('16-bit PNGs cannot be converted losslessly to 8-bit RGBA; convert to 8-bit first.');
    $width = $header['width'];
    $height = $header['height'];
    $out = str_repeat("\0", $width * $height * 4);
    $color = $header['color'];
    $depth = $header['depth'];
    $channels = $header['channels'];
    $palette = $header['palette'];
    $trns = $header['trns'];
    $transparent = [];
    if ($color === 0 && $trns !== '') $transparent = [unpack('n', $trns)[1]];
    if ($color === 2 && $trns !== '') $transparent = array_values(unpack('n3', $trns));
    foreach ($passes as $pass) {
        $rowOffset = $pass['offset'];
        for ($y = 0; $y < $pass['height']; $y++, $rowOffset += $pass['row'] + 1) {
            $row = $rowOffset + 1;
            $targetY = $pass['y'] + $y * $pass['dy'];
            for ($x = 0; $x < $pass['width']; $x++) {
                $first = map_optimizer_png_sample($raw, $row, $x, 0, $channels, $depth);
                $r = $g = $b = $a = 0;
                if ($color === 0) {
                    $r = $g = $b = $depth < 8 ? (int)round($first * 255 / ((1 << $depth) - 1)) : $first;
                    $a = $transparent !== [] && $first === $transparent[0] ? 0 : 255;
                } elseif ($color === 2) {
                    $r = $first;
                    $g = map_optimizer_png_sample($raw, $row, $x, 1, $channels, $depth);
                    $b = map_optimizer_png_sample($raw, $row, $x, 2, $channels, $depth);
                    $a = $transparent !== [] && $r === $transparent[0] && $g === $transparent[1] && $b === $transparent[2] ? 0 : 255;
                } elseif ($color === 3) {
                    $p = $first * 3;
                    if ($p + 2 >= strlen($palette)) map_optimizer_png_fail('A PNG pixel references a missing palette entry.');
                    $r = ord($palette[$p]); $g = ord($palette[$p + 1]); $b = ord($palette[$p + 2]);
                    $a = isset($trns[$first]) ? ord($trns[$first]) : 255;
                } elseif ($color === 4) {
                    $r = $g = $b = $first;
                    $a = map_optimizer_png_sample($raw, $row, $x, 1, $channels, $depth);
                } else {
                    $r = $first;
                    $g = map_optimizer_png_sample($raw, $row, $x, 1, $channels, $depth);
                    $b = map_optimizer_png_sample($raw, $row, $x, 2, $channels, $depth);
                    $a = map_optimizer_png_sample($raw, $row, $x, 3, $channels, $depth);
                }
                $target = ($targetY * $width + $pass['x'] + $x * $pass['dx']) * 4;
                $out[$target] = chr($r); $out[$target + 1] = chr($g); $out[$target + 2] = chr($b); $out[$target + 3] = chr($a);
            }
        }
    }
    return $out;
}

/** Hash only pixel bytes, ignoring the freely replaceable per-row filter marker. */
function map_optimizer_png_pixels_hash(string $raw, array $passes): string
{
    $hash = hash_init('sha256');
    foreach ($passes as $pass) {
        $offset = $pass['offset'] + 1;
        for ($y = 0; $y < $pass['height']; $y++, $offset += $pass['row'] + 1) hash_update($hash, substr($raw, $offset, $pass['row']));
    }
    return hash_final($hash);
}

/** Decode a PNG to exact 8-bit RGBA without recompressing it. */
function map_optimizer_png_decode_rgba(string $bytes, ?array $header = null): string
{
    $header = $header ?? map_optimizer_png_parse($bytes);
    $passes = map_optimizer_png_passes($header);
    $expected = 0;
    foreach ($passes as $pass) $expected += $pass['height'] * ($pass['row'] + 1);
    $raw = map_optimizer_png_inflate($header['idat'], $expected);
    map_optimizer_png_unfilter($raw, $passes, max(1, intdiv($header['channels'] * $header['depth'] + 7, 8)));
    return map_optimizer_png_rgba($raw, $header, $passes);
}

/**
 * Losslessly strip only non-rendering text/time chunks and select the smallest IDAT.
 * With rgba=true, also return DDNet's top-down 8-bit RGBA (not GD's 7-bit alpha).
 * @return array{bytes:string,width:int,height:int,depth:int,color:int,animated:bool,rgba:?string,original_bytes:int,optimized_bytes:int,changed:bool,idat_changed:bool}
 */
function map_optimizer_png_optimize(string $bytes, array $options = []): array
{
    $header = map_optimizer_png_parse($bytes);
    if (!empty($options['rgba']) && $header['animated']) map_optimizer_png_fail('Animated PNGs cannot be decoded as a single static RGBA image.');
    $passes = map_optimizer_png_passes($header);
    $expected = 0;
    foreach ($passes as $pass) $expected += $pass['height'] * ($pass['row'] + 1);
    $raw = map_optimizer_png_inflate($header['idat'], $expected);
    $bpp = max(1, intdiv($header['channels'] * $header['depth'] + 7, 8));
    $bestIdat = map_optimizer_zlib_best($raw, $header['idat']);
    map_optimizer_png_unfilter($raw, $passes, $bpp);
    $rgba = !empty($options['rgba']) ? map_optimizer_png_rgba($raw, $header, $passes) : null;
    if ($header['interlace'] === 0 && $header['width'] * $header['height'] <= 4194304) {
        $adaptive = map_optimizer_png_adaptive($raw, $passes[0], $bpp);
        $bestIdat = map_optimizer_zlib_best($adaptive, $bestIdat);
    }
    if ($bestIdat !== $header['idat'] && empty($options['rgba'])) {
        $expectedHash = map_optimizer_png_pixels_hash($raw, $passes);
        $verified = map_optimizer_png_inflate($bestIdat, $expected);
        map_optimizer_png_unfilter($verified, $passes, $bpp);
        if (!hash_equals($expectedHash, map_optimizer_png_pixels_hash($verified, $passes))) map_optimizer_png_fail('The optimized PNG changed its pixels.');
        unset($verified);
    }
    unset($raw, $adaptive);
    $output = MAP_OPTIMIZER_PNG_SIGNATURE;
    $wroteIdat = false;
    foreach ($header['chunks'] as $chunk) {
        $type = $chunk['type'];
        if ($type === 'IDAT') {
            if (!$wroteIdat) $output .= map_optimizer_png_chunk('IDAT', $bestIdat);
            $wroteIdat = true;
        } elseif (empty($options['keep_metadata']) && in_array($type, ['tEXt', 'zTXt', 'iTXt', 'tIME'], true)) {
            continue;
        } else {
            $output .= map_optimizer_png_chunk($type, $chunk['data']);
        }
    }
    $changed = strlen($output) < strlen($bytes);
    if (!$changed) $output = $bytes;
    return [
        'bytes' => $output, 'width' => $header['width'], 'height' => $header['height'], 'depth' => $header['depth'],
        'color' => $header['color'], 'animated' => $header['animated'], 'rgba' => $rgba,
        'original_bytes' => strlen($bytes), 'optimized_bytes' => strlen($output), 'changed' => $changed,
        'idat_changed' => $changed && $bestIdat !== $header['idat'],
    ];
}
