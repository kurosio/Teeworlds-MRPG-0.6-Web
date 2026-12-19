<?php
// Map themes: theme storage, PNG decoding and the appearance-only datafile writer.
//
// A theme is a small folder `data/map-themes/<id>/` with `theme.json` and PNG
// files. It never touches the map landscape or gameplay layers: it only
//   • replaces texture PNGs (by image name),
//   • adds new embedded textures and lets visual layers use them,
//   • sets tile-layer colors / tints quad layers,
//   • sets group parallax and offsets.
//
// The writer rebuilds the datafile from a structured model:
//   • untouched raw data blocks keep their compressed bytes byte-for-byte;
//   • existing items keep their id, order and payload size (only whitelisted
//     appearance fields are patched);
//   • new IMAGE items are appended at the end of the IMAGE type.
//
// When a theme is applied to a map that already had a theme (or gameplay tile
// edits), the pristine baseline is themed and the gameplay raw blocks of the
// current file are transplanted on top, so themes never stack and gameplay
// edits survive both apply and rollback.
declare(strict_types=1);

require_once __DIR__ . '/map-datafile.php';

const MAP_THEME_MAX_BYTES = 50331648;               // 48 MiB map file limit
const MAP_THEME_MAX_UNCOMPRESSED = 536870912;      // 512 MiB decompressed limit
const MAP_THEME_MAX_IMAGE_BYTES = 4194304;         // 4 MiB PNG
const MAP_THEME_MAX_IMAGE_PIXELS = 4194304;        // 2048 x 2048
const MAP_THEME_MAX_IMAGE_SIDE = 4096;
const MAP_THEME_MAX_IMAGES = 32;
const MAP_THEME_MAX_RULES = 64;
const MAP_THEME_MAX_THEME_RAW_BYTES = 67108864;    // total RGBA added by one theme: 64 MiB
const MAP_THEME_THEME_VERSION = 1;

function map_theme_fail(string $message): never
{
    throw new EditorUserError($message);
}

function map_theme_lower(string $value): string
{
    return function_exists('mb_strtolower') ? mb_strtolower($value, 'UTF-8') : strtolower($value);
}

function map_theme_valid_id(string $id): bool
{
    return preg_match('/^[a-z0-9][a-z0-9_-]{0,40}$/', $id) === 1;
}

function map_theme_valid_image_name(string $name): bool
{
    return preg_match('/^[A-Za-z0-9_.-]{1,48}$/', $name) === 1;
}

function map_theme_valid_file(string $file): bool
{
    return preg_match('/^[a-z0-9][a-z0-9_.-]{0,63}\.png$/', $file) === 1;
}

function map_theme_pattern_matches(string $pattern, string $name): bool
{
    $pattern = trim($pattern);
    if ($pattern === '*') {
        return true;
    }
    $pattern = map_theme_lower($pattern);
    $name = map_theme_lower(trim($name));
    if ($pattern === '') {
        return $name === '';
    }
    return $pattern === $name;
}

// ── Theme validation ─────────────────────────────────────────────────────────

/** @return array{id:string,name:string,description:string} */
function map_theme_normalize_meta(array $input): array
{
    $id = trim((string)($input['id'] ?? ''));
    if (!map_theme_valid_id($id)) {
        map_theme_fail('Идентификатор темы: строчные латинские буквы, цифры, «_» и «-», до 41 символа.');
    }
    $name = trim((string)($input['name'] ?? ''));
    if ($name === '' || mb_strlen($name, 'UTF-8') > 80) {
        map_theme_fail('У темы должно быть название длиной до 80 символов.');
    }
    $description = trim((string)($input['description'] ?? ''));
    if (mb_strlen($description, 'UTF-8') > 500) {
        map_theme_fail('Описание темы слишком длинное (до 500 символов).');
    }
    return ['id' => $id, 'name' => $name, 'description' => $description];
}

/** @return list<array{name:string,file:string}> */
function map_theme_normalize_images(mixed $raw): array
{
    if ($raw === null) {
        return [];
    }
    if (!is_array($raw) || count($raw) > MAP_THEME_MAX_IMAGES) {
        map_theme_fail('Список изображений темы должен быть массивом до ' . MAP_THEME_MAX_IMAGES . ' записей.');
    }
    $images = [];
    $names = [];
    $files = [];
    foreach ($raw as $entry) {
        if (!is_array($entry)) {
            map_theme_fail('Запись изображения темы должна быть объектом.');
        }
        $name = trim((string)($entry['name'] ?? ''));
        $file = trim((string)($entry['file'] ?? ''));
        if (!map_theme_valid_image_name($name)) {
            map_theme_fail('Некорректное имя текстуры «' . $name . '»: латинские буквы, цифры, «_», «.» и «-», до 48 символов.');
        }
        if (!map_theme_valid_file($file)) {
            map_theme_fail('Некорректное имя PNG-файла «' . $file . '»: строчные латинские буквы, цифры, «_», «.» и «-», расширение .png.');
        }
        $nameKey = map_theme_lower($name);
        $fileKey = map_theme_lower($file);
        if (isset($names[$nameKey])) {
            map_theme_fail('Текстура «' . $name . '» указана в теме дважды.');
        }
        if (isset($files[$fileKey])) {
            map_theme_fail('Файл «' . $file . '» указан в теме дважды.');
        }
        $names[$nameKey] = true;
        $files[$fileKey] = true;
        $images[] = ['name' => $name, 'file' => $file];
    }
    return $images;
}

function map_theme_int_value(mixed $value, int $min, int $max, string $label): int
{
    if (is_string($value)) {
        $value = trim($value);
    }
    if (!is_int($value) && !(is_string($value) && preg_match('/^-?\d+$/', $value) === 1)) {
        map_theme_fail('Поле «' . $label . '» должно быть целым числом.');
    }
    $number = (int)$value;
    if ($number < $min || $number > $max) {
        map_theme_fail('Поле «' . $label . '» вне диапазона ' . $min . '…' . $max . '.');
    }
    return $number;
}

function map_theme_byte_value(mixed $value, string $label): int
{
    return map_theme_int_value($value, 0, 255, $label);
}

/** Parse "#rgb", "#rrggbb" or "#rrggbbaa" into [r,g,b,a] or null. */
function map_theme_parse_hex_color(string $text): ?array
{
    $hex = ltrim(trim($text), '#');
    if (preg_match('/^[0-9a-fA-F]{3}$/', $hex) === 1) {
        $hex = $hex[0] . $hex[0] . $hex[1] . $hex[1] . $hex[2] . $hex[2];
    }
    if (preg_match('/^[0-9a-fA-F]{6}$/', $hex) === 1) {
        $hex .= 'ff';
    }
    if (preg_match('/^[0-9a-fA-F]{8}$/', $hex) !== 1) {
        return null;
    }
    return [
        (int)hexdec(substr($hex, 0, 2)),
        (int)hexdec(substr($hex, 2, 2)),
        (int)hexdec(substr($hex, 4, 2)),
        (int)hexdec(substr($hex, 6, 2)),
    ];
}

function map_theme_pattern_value(mixed $value, string $label): string
{
    if (!is_string($value)) {
        map_theme_fail('Поле «' . $label . '» должно быть строкой.');
    }
    $value = trim($value);
    if (mb_strlen($value, 'UTF-8') > 64) {
        map_theme_fail('Поле «' . $label . '» слишком длинное (до 64 символов).');
    }
    if (preg_match('/[\x00-\x1f\x7f]/', $value) === 1) {
        map_theme_fail('Поле «' . $label . '» содержит недопустимые символы.');
    }
    return $value;
}

/** @return array<string, mixed> */
function map_theme_normalize_rule(mixed $rule): array
{
    if (!is_array($rule)) {
        map_theme_fail('Правило темы должно быть объектом.');
    }
    $allowed = ['name', 'group', 'layer', 'layerOrdinal', 'type', 'image', 'color', 'quadColors', 'quadColorsMode', 'parallaxX', 'parallaxY', 'offsetX', 'offsetY'];
    foreach (array_keys($rule) as $key) {
        if (!in_array((string)$key, $allowed, true)) {
            map_theme_fail('Неизвестное поле правила темы: «' . (string)$key . '».');
        }
    }
    $out = [];
    if (array_key_exists('name', $rule) && $rule['name'] !== null && $rule['name'] !== '') {
        if (!is_string($rule['name']) || mb_strlen(trim($rule['name']), 'UTF-8') > 80) {
            map_theme_fail('Название правила должно быть строкой до 80 символов.');
        }
        $out['name'] = trim($rule['name']);
    }
    foreach (['group' => 'группа', 'layer' => 'слой'] as $key => $label) {
        if (array_key_exists($key, $rule) && $rule[$key] !== null) {
            $out[$key] = map_theme_pattern_value($rule[$key], $label);
        }
    }
    if (array_key_exists('layerOrdinal', $rule) && $rule['layerOrdinal'] !== null && $rule['layerOrdinal'] !== '') {
        $out['layerOrdinal'] = map_theme_int_value($rule['layerOrdinal'], 0, 1000000, 'номер слоя');
    }
    if (array_key_exists('type', $rule) && $rule['type'] !== null && $rule['type'] !== '') {
        $type = map_theme_lower(trim((string)$rule['type']));
        if (!in_array($type, ['tiles', 'quads'], true)) {
            map_theme_fail('Тип слоя в правиле темы должен быть tiles или quads.');
        }
        $out['type'] = $type;
    }
    if (array_key_exists('image', $rule) && $rule['image'] !== null && $rule['image'] !== '') {
        $image = trim((string)$rule['image']);
        if (!map_theme_valid_image_name($image)) {
            map_theme_fail('Некорректное имя текстуры в правиле темы.');
        }
        $out['image'] = $image;
    }
    if (array_key_exists('color', $rule) && $rule['color'] !== null && $rule['color'] !== '') {
        $color = $rule['color'];
        if (is_string($color)) {
            $color = map_theme_parse_hex_color($color);
        }
        if (!is_array($color) || count($color) !== 4) {
            map_theme_fail('Цвет в правиле темы должен быть массивом [R, G, B, A] или строкой #rrggbb.');
        }
        $out['color'] = array_values(array_map(
            static fn($v) => map_theme_byte_value($v, 'цвет'),
            $color
        ));
    }
    if (array_key_exists('quadColors', $rule) && $rule['quadColors'] !== null && $rule['quadColors'] !== '') {
        if (!is_array($rule['quadColors']) || count($rule['quadColors']) !== 4) {
            map_theme_fail('Цвета вершин quad должны содержать ровно четыре RGBA-цвета.');
        }
        $out['quadColors'] = [];
        foreach ($rule['quadColors'] as $vertexColor) {
            if (is_string($vertexColor)) $vertexColor = map_theme_parse_hex_color($vertexColor);
            if (!is_array($vertexColor) || count($vertexColor) !== 4) {
                map_theme_fail('Каждый цвет вершины quad должен содержать RGBA-компоненты.');
            }
            $out['quadColors'][] = array_values(array_map(static fn($v) => map_theme_byte_value($v, 'цвет вершины'), $vertexColor));
        }
    }
    if (array_key_exists('quadColorsMode', $rule) && $rule['quadColorsMode'] !== null && $rule['quadColorsMode'] !== '') {
        $mode = map_theme_lower(trim((string)$rule['quadColorsMode']));
        if (!in_array($mode, ['tint', 'replace'], true)) {
            map_theme_fail('Режим цветов вершин quad должен быть tint или replace.');
        }
        $out['quadColorsMode'] = $mode;
    }
    foreach (['parallaxX', 'parallaxY'] as $key) {
        if (array_key_exists($key, $rule) && $rule[$key] !== null && $rule[$key] !== '') {
            $out[$key] = map_theme_int_value($rule[$key], -1000, 1000, 'параллакс');
        }
    }
    foreach (['offsetX', 'offsetY'] as $key) {
        if (array_key_exists($key, $rule) && $rule[$key] !== null && $rule[$key] !== '') {
            $out[$key] = map_theme_int_value($rule[$key], -100000, 100000, 'смещение');
        }
    }
    // The vertex colour mode alone carries no visual intent — a rule still
    // needs a texture, colour or parallax to count as non-empty.
    if (count(array_diff(array_keys($out), ['name', 'quadColorsMode'])) === 0) {
        map_theme_fail('Пустое правило темы: укажите хотя бы текстуру, цвет или параллакс.');
    }
    return $out;
}

/** @return list<array<string, mixed>> */
function map_theme_normalize_rules(mixed $raw): array
{
    if ($raw === null) {
        return [];
    }
    if (!is_array($raw) || count($raw) > MAP_THEME_MAX_RULES) {
        map_theme_fail('Список правил темы должен быть массивом до ' . MAP_THEME_MAX_RULES . ' записей.');
    }
    $rules = [];
    foreach ($raw as $rule) {
        $rules[] = map_theme_normalize_rule($rule);
    }
    return $rules;
}

/** @return list<array{id:string,position:string,layerOrdinal:?int}> */
function map_theme_normalize_plugins(mixed $raw): array
{
    if ($raw === null) return [];
    if (!is_array($raw) || count($raw) > 32) map_theme_fail('Список template-плагинов темы должен содержать не более 32 записей.');
    $plugins = [];
    foreach ($raw as $plugin) {
        if (!is_array($plugin)) map_theme_fail('Настройка template-плагина должна быть объектом.');
        $id = trim((string)($plugin['id'] ?? ''));
        $position = (string)($plugin['position'] ?? 'bottom');
        $layer = $plugin['layerOrdinal'] ?? null;
        if (!preg_match('/^[a-z0-9][a-z0-9_-]{0,40}$/', $id)) map_theme_fail('Некорректный идентификатор template-плагина.');
        if (!in_array($position, ['top', 'bottom', 'above', 'below'], true)) map_theme_fail('Некорректная позиция template-плагина.');
        if ($position === 'above' || $position === 'below') {
            $layer = filter_var($layer, FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
            if ($layer === false) map_theme_fail('Для template-плагина выберите слой позиционирования.');
        } else {
            $layer = null;
        }
        $plugins[] = ['id' => $id, 'position' => $position, 'layerOrdinal' => $layer];
    }
    return $plugins;
}

/** @return array{id:string,name:string,description:string,images:list<array{name:string,file:string}>,rules:list<array<string,mixed>>,plugins:list<array{id:string,position:string,layerOrdinal:?int}>} */
function map_theme_normalize_theme(array $input): array
{
    $meta = map_theme_normalize_meta($input);
    return [
        'id' => $meta['id'],
        'name' => $meta['name'],
        'description' => $meta['description'],
        'images' => map_theme_normalize_images($input['images'] ?? null),
        'rules' => map_theme_normalize_rules($input['rules'] ?? null),
        'plugins' => map_theme_normalize_plugins($input['plugins'] ?? null),
    ];
}

// ── PNG decoding ─────────────────────────────────────────────────────────────

/** @return array{width:int,height:int,bitDepth:int,colorType:int,interlace:int} */
function map_theme_png_info(string $png): array
{
    if (strlen($png) < 33 || substr($png, 0, 8) !== "\x89PNG\r\n\x1a\n") {
        map_theme_fail('Файл не является изображением PNG.');
    }
    $length = unpack('N', substr($png, 8, 4))[1] ?? 0;
    $type = substr($png, 12, 4);
    if ($length !== 13 || $type !== 'IHDR') {
        map_theme_fail('Повреждён заголовок PNG.');
    }
    $ihdr = unpack('Nwidth/Nheight/CbitDepth/CcolorType/Ccompression/Cfilter/Cinterlace', substr($png, 16, 13));
    if (!is_array($ihdr)) {
        map_theme_fail('Повреждён заголовок PNG.');
    }
    $width = (int)$ihdr['width'];
    $height = (int)$ihdr['height'];
    if ($width < 1 || $height < 1 || $width > MAP_THEME_MAX_IMAGE_SIDE || $height > MAP_THEME_MAX_IMAGE_SIDE
        || $width * $height > MAP_THEME_MAX_IMAGE_PIXELS) {
        map_theme_fail('Размер PNG вне допустимых пределов (до ' . MAP_THEME_MAX_IMAGE_SIDE . '×' . MAP_THEME_MAX_IMAGE_SIDE . ' и не более 2048×2048 пикселей).');
    }
    if ((int)$ihdr['compression'] !== 0 || (int)$ihdr['filter'] !== 0
        || !in_array((int)$ihdr['interlace'], [0, 1], true)) {
        map_theme_fail('Неподдерживаемый формат PNG.');
    }
    return [
        'width' => $width,
        'height' => $height,
        'bitDepth' => (int)$ihdr['bitDepth'],
        'colorType' => (int)$ihdr['colorType'],
        'interlace' => (int)$ihdr['interlace'],
    ];
}

/**
 * Decode PNG bytes into raw RGBA (top-down, 4 bytes per pixel).
 * Fast pure-PHP path for 8-bit non-interlaced images; GD fallback for the rest.
 *
 * @return array{width:int,height:int,rgba:string}
 */
function map_theme_png_rgba(string $png): array
{
    $info = map_theme_png_info($png);
    $width = $info['width'];
    $height = $info['height'];
    $gd = map_theme_png_decode_gd($png);
    if ($gd !== null) {
        return $gd;
    }
    $fast = $info['bitDepth'] === 8 && $info['interlace'] === 0
        && in_array($info['colorType'], [0, 2, 3, 4, 6], true);
    if ($fast) {
        $result = map_theme_png_decode_plain($png, $info);
        if ($result !== null) {
            return $result;
        }
    }
    map_theme_fail('Не удалось декодировать PNG: поддерживаются 8-битные PNG (RGB/RGBA/палитра) без чересстрочности, либо нужно расширение GD.');
}

/** @param array{width:int,height:int,bitDepth:int,colorType:int,interlace:int} $info */
function map_theme_png_decode_plain(string $png, array $info): ?array
{
    $length = strlen($png);
    $offset = 8;
    $palette = '';
    $trns = '';
    $idat = '';
    $sawIhdr = false;
    while ($offset + 12 <= $length) {
        $chunkLen = unpack('N', substr($png, $offset, 4))[1];
        $chunkType = substr($png, $offset + 4, 4);
        if ($chunkLen < 0 || $offset + 12 + $chunkLen > $length) {
            return null;
        }
        $chunkData = substr($png, $offset + 8, $chunkLen);
        $offset += 12 + $chunkLen;
        if ($chunkType === 'IHDR') {
            $sawIhdr = true;
        } elseif ($chunkType === 'PLTE') {
            $palette = $chunkData;
        } elseif ($chunkType === 'tRNS') {
            $trns = $chunkData;
        } elseif ($chunkType === 'IDAT') {
            $idat .= $chunkData;
        } elseif ($chunkType === 'IEND') {
            break;
        }
    }
    if (!$sawIhdr || $idat === '') {
        return null;
    }
    $width = $info['width'];
    $height = $info['height'];
    $colorType = $info['colorType'];
    $channels = match ($colorType) {
        0 => 1,
        2 => 3,
        3 => 1,
        4 => 2,
        6 => 4,
        default => 0,
    };
    if ($channels === 0) {
        return null;
    }
    $rowBytes = $width * $channels;
    $expected = $height * ($rowBytes + 1);
    $raw = @gzuncompress($idat, $expected + 1);
    if (!is_string($raw) || strlen($raw) !== $expected) {
        return null;
    }
    $rows = map_theme_png_unfilter($raw, $height, $rowBytes, $channels);
    if ($rows === null) {
        return null;
    }
    if ($colorType === 6) {
        return ['width' => $width, 'height' => $height, 'rgba' => $rows];
    }
    if ($colorType === 2) {
        $rgba = '';
        for ($y = 0; $y < $height; $y++) {
            $start = $y * $rowBytes;
            $row = substr($rows, $start, $rowBytes);
            $line = '';
            for ($x = 0, $i = 0; $x < $width; $x++, $i += 3) {
                $line .= $row[$i] . $row[$i + 1] . $row[$i + 2] . "\xff";
            }
            $rgba .= $line;
        }
        return ['width' => $width, 'height' => $height, 'rgba' => $rgba];
    }
    if ($colorType === 3) {
        if ($palette === '' || strlen($palette) % 3 !== 0) {
            return null;
        }
        $count = intdiv(strlen($palette), 3);
        $table = [];
        for ($p = 0; $p < $count; $p++) {
            $table[$p] = $palette[$p * 3] . $palette[$p * 3 + 1] . $palette[$p * 3 + 2] . ($trns[$p] ?? "\xff");
        }
        $rgba = '';
        for ($y = 0; $y < $height; $y++) {
            $row = substr($rows, $y * $rowBytes, $rowBytes);
            for ($x = 0; $x < $width; $x++) {
                $index = ord($row[$x]);
                if (!isset($table[$index])) {
                    return null;
                }
                $rgba .= $table[$index];
            }
        }
        return ['width' => $width, 'height' => $height, 'rgba' => $rgba];
    }
    if ($colorType === 0) {
        $alpha = $trns !== '' && strlen($trns) === 2 ? unpack('n', $trns)[1] : -1;
        $rgba = '';
        for ($y = 0; $y < $height; $y++) {
            $row = substr($rows, $y * $rowBytes, $rowBytes);
            for ($x = 0; $x < $width; $x++) {
                $g = $row[$x];
                $rgba .= $g . $g . $g . (ord($g) === $alpha ? "\x00" : "\xff");
            }
        }
        return ['width' => $width, 'height' => $height, 'rgba' => $rgba];
    }
    // colorType 4: gray + alpha
    $rgba = '';
    for ($y = 0; $y < $height; $y++) {
        $row = substr($rows, $y * $rowBytes, $rowBytes);
        for ($x = 0, $i = 0; $x < $width; $x++, $i += 2) {
            $g = $row[$i];
            $rgba .= $g . $g . $g . $row[$i + 1];
        }
    }
    return ['width' => $width, 'height' => $height, 'rgba' => $rgba];
}

/** Undo PNG scanline filters; returns the concatenated unfiltered rows or null. */
function map_theme_png_unfilter(string $raw, int $height, int $rowBytes, int $bpp): ?string
{
    $out = '';
    $prev = str_repeat("\x00", $rowBytes);
    $pos = 0;
    for ($y = 0; $y < $height; $y++) {
        $filter = ord($raw[$pos]);
        $pos++;
        $row = substr($raw, $pos, $rowBytes);
        $pos += $rowBytes;
        switch ($filter) {
            case 0:
                break;
            case 1:
                for ($i = $bpp; $i < $rowBytes; $i++) {
                    $row[$i] = chr((ord($row[$i]) + ord($row[$i - $bpp])) & 0xff);
                }
                break;
            case 2:
                for ($i = 0; $i < $rowBytes; $i++) {
                    $row[$i] = chr((ord($row[$i]) + ord($prev[$i])) & 0xff);
                }
                break;
            case 3:
                for ($i = 0; $i < $rowBytes; $i++) {
                    $left = $i >= $bpp ? ord($row[$i - $bpp]) : 0;
                    $up = ord($prev[$i]);
                    $row[$i] = chr((ord($row[$i]) + (($left + $up) >> 1)) & 0xff);
                }
                break;
            case 4:
                for ($i = 0; $i < $rowBytes; $i++) {
                    $a = $i >= $bpp ? ord($row[$i - $bpp]) : 0;
                    $b = ord($prev[$i]);
                    $c = $i >= $bpp ? ord($prev[$i - $bpp]) : 0;
                    $p = $a + $b - $c;
                    $pa = abs($p - $a);
                    $pb = abs($p - $b);
                    $pc = abs($p - $c);
                    if ($pa <= $pb && $pa <= $pc) {
                        $pr = $a;
                    } elseif ($pb <= $pc) {
                        $pr = $b;
                    } else {
                        $pr = $c;
                    }
                    $row[$i] = chr((ord($row[$i]) + $pr) & 0xff);
                }
                break;
            default:
                return null;
        }
        $out .= $row;
        $prev = $row;
    }
    return $out;
}

/** GD fallback for PNG files the pure-PHP decoder does not support. */
function map_theme_png_decode_gd(string $png): ?array
{
    if (!extension_loaded('gd') || !function_exists('imagecreatefromstring')) {
        return null;
    }
    $im = @imagecreatefromstring($png);
    if (!$im) {
        return null;
    }
    $width = imagesx($im);
    $height = imagesy($im);
    if ($width < 1 || $height < 1 || $width * $height > MAP_THEME_MAX_IMAGE_PIXELS) {
        return null;
    }
    if (!imageistruecolor($im)) {
        if (!function_exists('imagepalettetotruecolor') || !@imagepalettetotruecolor($im)) {
            return null;
        }
    }
    $rgba = '';
    for ($y = 0; $y < $height; $y++) {
        $line = '';
        for ($x = 0; $x < $width; $x++) {
            $color = imagecolorat($im, $x, $y);
            $alpha = ($color >> 24) & 0x7f;
            $line .= chr(($color >> 16) & 0xff) . chr(($color >> 8) & 0xff) . chr($color & 0xff)
                . chr((int)round((127 - $alpha) * 255 / 127));
        }
        $rgba .= $line;
    }
    return ['width' => $width, 'height' => $height, 'rgba' => $rgba];
}

// ── Theme storage (data/map-themes) ──────────────────────────────────────────

function map_theme_dir(string $dataDir, string $id): string
{
    if (!map_theme_valid_id($id)) {
        map_theme_fail('Некорректный идентификатор темы.');
    }
    return rtrim($dataDir, '/\\') . '/' . $id;
}

/** @return array<string, mixed>|null */
function map_theme_load(string $dataDir, string $id): ?array
{
    if (!map_theme_valid_id($id)) {
        return null;
    }
    $file = map_theme_dir($dataDir, $id) . '/theme.json';
    if (!is_file($file)) {
        return null;
    }
    $raw = @file_get_contents($file);
    if (!is_string($raw)) {
        return null;
    }
    $data = json_decode($raw, true);
    if (!is_array($data)) {
        return null;
    }
    try {
        $theme = map_theme_normalize_theme(array_merge($data, ['id' => $id]));
    } catch (Throwable) {
        return null;
    }
    return $theme;
}

/** @return list<array<string, mixed>> */
function map_theme_list(string $dataDir): array
{
    if (!is_dir($dataDir)) {
        return [];
    }
    $themes = [];
    foreach (scandir($dataDir) ?: [] as $name) {
        if ($name === '.' || $name === '..' || !map_theme_valid_id($name) || !is_dir($dataDir . '/' . $name)) {
            continue;
        }
        $theme = map_theme_load($dataDir, $name);
        if ($theme === null) {
            continue;
        }
        $theme['files'] = map_theme_file_listings($dataDir, $name);
        $theme['updatedAt'] = @filemtime($dataDir . '/' . $name . '/theme.json') ?: 0;
        $themes[] = $theme;
    }
    usort($themes, static fn($a, $b) => strcmp($a['name'], $b['name']));
    return $themes;
}

/** @return list<array{file:string,width:int,height:int,bytes:int}> */
function map_theme_file_listings(string $dataDir, string $id): array
{
    $dir = map_theme_dir($dataDir, $id);
    $out = [];
    foreach (scandir($dir) ?: [] as $name) {
        if (!map_theme_valid_file($name)) {
            continue;
        }
        $path = $dir . '/' . $name;
        $info = null;
        try {
            $png = @file_get_contents($path);
            if (is_string($png)) {
                $info = map_theme_png_info($png);
            }
        } catch (Throwable) {
            $info = null;
        }
        $out[] = [
            'file' => $name,
            'width' => $info['width'] ?? 0,
            'height' => $info['height'] ?? 0,
            'bytes' => @filesize($path) ?: 0,
        ];
    }
    return $out;
}

/**
 * Validate an incoming theme payload (with optional base64 PNG uploads) and
 * store it in `data/map-themes/<id>/`. Returns the stored theme.
 *
 * @return array<string, mixed>
 */
function map_theme_save(string $dataDir, array $input): array
{
    $theme = map_theme_normalize_theme($input);
    $id = $theme['id'];
    $dir = map_theme_dir($dataDir, $id);
    if (!is_dir($dataDir) && !@mkdir($dataDir, 0700, true) && !is_dir($dataDir)) {
        throw new EditorUserError('Не удалось создать каталог тем оформления.');
    }
    if (!is_file($dataDir . '/.htaccess')) {
        @file_put_contents($dataDir . '/.htaccess', "Require all denied\n");
    }
    if (!is_dir($dir) && !@mkdir($dir, 0700, true) && !is_dir($dir)) {
        throw new EditorUserError('Не удалось создать каталог темы.');
    }

    $uploads = [];
    $rawImages = is_array($input['images'] ?? null) ? $input['images'] : [];
    foreach ($rawImages as $entry) {
        if (!is_array($entry)) {
            continue;
        }
        $file = trim((string)($entry['file'] ?? ''));
        $data = $entry['data'] ?? null;
        if (!map_theme_valid_file($file) || !is_string($data) || trim($data) === '') {
            continue;
        }
        $uploads[map_theme_lower($file)] = $file;
        $uploads['__bytes_' . map_theme_lower($file)] = map_theme_decode_base64_png($data);
    }

    $keep = [];
    foreach ($theme['images'] as $image) {
        $key = map_theme_lower($image['file']);
        $target = $dir . '/' . $image['file'];
        if (isset($uploads[$key])) {
            $bytes = $uploads['__bytes_' . $key];
            // Validate the decoded PNG once more (dims / pixels / RGBA).
            map_theme_png_info($bytes);
            map_theme_png_rgba($bytes);
            if (!@file_put_contents($target, $bytes, LOCK_EX)) {
                throw new EditorUserError('Не удалось сохранить файл изображения «' . $image['file'] . '».');
            }
            @chmod($target, 0600);
        } elseif (!is_file($target)) {
            map_theme_fail('Для текстуры «' . $image['name'] . '» не загружен PNG-файл «' . $image['file'] . '».');
        }
        $keep[$image['file']] = true;
    }
    // Remove PNG files that are no longer referenced by the theme.
    foreach (scandir($dir) ?: [] as $name) {
        if (map_theme_valid_file($name) && !isset($keep[$name])) {
            @unlink($dir . '/' . $name);
        }
    }
    $stored = [
        'version' => MAP_THEME_THEME_VERSION,
        'id' => $theme['id'],
        'name' => $theme['name'],
        'description' => $theme['description'],
        'images' => $theme['images'],
        'rules' => $theme['rules'],
        'plugins' => $theme['plugins'],
    ];
    $json = json_encode($stored, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT);
    if (!is_string($json)) {
        throw new EditorUserError('Не удалось сохранить тему.');
    }
    $temp = @tempnam($dir, '.theme-');
    if (!is_string($temp) || !@file_put_contents($temp, $json, LOCK_EX)) {
        if (is_string($temp)) {
            @unlink($temp);
        }
        throw new EditorUserError('Не удалось записать файл темы.');
    }
    @chmod($temp, 0600);
    if (!@rename($temp, $dir . '/theme.json')) {
        @unlink($temp);
        throw new EditorUserError('Не удалось сохранить файл темы.');
    }
    $theme['files'] = map_theme_file_listings($dataDir, $id);
    return $theme;
}

function map_theme_delete(string $dataDir, string $id): bool
{
    if (!map_theme_valid_id($id)) {
        map_theme_fail('Некорректный идентификатор темы.');
    }
    $dir = map_theme_dir($dataDir, $id);
    if (!is_dir($dir)) {
        return false;
    }
    foreach (scandir($dir) ?: [] as $name) {
        if ($name === '.' || $name === '..') {
            continue;
        }
        $path = $dir . '/' . $name;
        if (is_file($path) && (map_theme_valid_file($name) || $name === 'theme.json')) {
            @unlink($path);
        } elseif (is_file($path) && str_starts_with($name, '.theme-')) {
            @unlink($path);
        }
    }
    @rmdir($dir);
    return !is_dir($dir);
}

function map_theme_decode_base64_png(string $data): string
{
    $data = trim($data);
    if (str_starts_with($data, 'data:')) {
        $comma = strpos($data, ',');
        if ($comma === false) {
            map_theme_fail('Повреждённые данные изображения.');
        }
        $data = substr($data, $comma + 1);
    }
    $data = preg_replace('/\s+/', '', $data) ?? '';
    if ($data === '' || strlen($data) > (int)ceil(MAP_THEME_MAX_IMAGE_BYTES * 4 / 3) + 16) {
        map_theme_fail('PNG-файл пуст или превышает лимит 4 МиБ.');
    }
    $bytes = base64_decode($data, true);
    if (!is_string($bytes) || $bytes === '') {
        map_theme_fail('Не удалось декодировать изображение (ожидается base64 PNG).');
    }
    if (strlen($bytes) > MAP_THEME_MAX_IMAGE_BYTES) {
        map_theme_fail('PNG-файл превышает лимит 4 МиБ.');
    }
    return $bytes;
}

/** Validate PNG bytes once for both uploaded previews and persisted theme files. */
function map_theme_png_bytes_to_rgba(string $bytes, string $file): array
{
    if (strlen($bytes) > MAP_THEME_MAX_IMAGE_BYTES) map_theme_fail('Файл изображения «' . $file . '» превышает лимит 4 МиБ.');
    $decoded = map_theme_png_rgba($bytes);
    if (strlen($decoded['rgba']) !== $decoded['width'] * $decoded['height'] * 4) {
        map_theme_fail('Повреждённые данные изображения «' . $file . '».');
    }
    return $decoded;
}

/** Load theme images from inline uploads first, then fall back to saved files. */
function map_theme_preview_png_loader(string $dataDir, array $theme, array $input): callable
{
    $inline = [];
    foreach (is_array($input['images'] ?? null) ? $input['images'] : [] as $image) {
        if (!is_array($image) || !is_string($image['data'] ?? null) || trim($image['data']) === '') continue;
        $file = trim((string)($image['file'] ?? ''));
        if (!map_theme_valid_file($file)) map_theme_fail('Некорректное имя файла изображения «' . $file . '».');
        $bytes = map_theme_decode_base64_png($image['data']);
        $inline[map_theme_lower($file)] = map_theme_png_bytes_to_rgba($bytes, $file);
    }
    $storedLoader = null;
    if (map_theme_valid_id((string)($theme['id'] ?? '')) && is_dir(map_theme_dir($dataDir, (string)$theme['id']))) {
        $storedLoader = map_theme_png_loader($dataDir, (string)$theme['id']);
    }
    return static function (string $file) use ($inline, $storedLoader): array {
        $key = map_theme_lower($file);
        if (isset($inline[$key])) return $inline[$key];
        if ($storedLoader !== null) return $storedLoader($file);
        map_theme_fail('Для предпросмотра загрузите PNG для каждой новой или заменяемой текстуры.');
    };
}

function map_theme_png_loader(string $dataDir, string $id): callable
{
    $dir = map_theme_dir($dataDir, $id);
    return static function (string $file) use ($dir, $id): array {
        if (!map_theme_valid_file($file)) {
            map_theme_fail('Некорректное имя файла изображения «' . $file . '».');
        }
        $path = $dir . '/' . $file;
        if (!is_file($path) || !is_readable($path)) {
            map_theme_fail('В теме «' . $id . '» нет файла изображения «' . $file . '».');
        }
        $bytes = @file_get_contents($path);
        if (!is_string($bytes) || $bytes === '') {
            map_theme_fail('Не удалось прочитать файл изображения «' . $file . '».');
        }
        return map_theme_png_bytes_to_rgba($bytes, $file);
    };
}

// ── Datafile model ───────────────────────────────────────────────────────────

/**
 * Read the DDNet name field of an envelope (type-3) payload, or '' when the
 * payload is too short to carry one. Shared by describe, exclusions and the
 * template merge so every site decodes names identically.
 */
function map_theme_envelope_name(string $payload): string
{
    return strlen($payload) >= 48 ? ddnet_ints_to_str($payload, 16, 8) : '';
}

/**
 * Split envelope-point (type 6) items into one item per 24-byte CEnvPoint.
 *
 * DDNet and the Teeworlds 0.6 client keep EVERY point of a map inside a single
 * type-6 item (map_io.cpp: AddItem(MAPITEMTYPE_ENVPOINTS, 0, PointCount*24);
 * CMapLayers::LoadEnvPoints reads GetItem(Start)), while the merge and
 * exclusion code addresses points by index in a flat list. Normalizing to the
 * flat layout here keeps index math (envelope start offsets, point counts)
 * correct; map_theme_model_write packs the list back into one item, so a
 * packed file round-trips byte-for-byte.
 */
function map_theme_split_envpoints(array $items): array
{
    $points = [];
    foreach ($items as $item) {
        $payload = (string)($item['payload'] ?? '');
        $size = strlen($payload);
        if ($size > MAP_ENVPOINT_SIZE && $size % MAP_ENVPOINT_SIZE === 0) {
            for ($offset = 0; $offset < $size; $offset += MAP_ENVPOINT_SIZE) {
                $points[] = ['id' => count($points), 'payload' => substr($payload, $offset, MAP_ENVPOINT_SIZE)];
            }
        } else {
            $points[] = ['id' => (int)($item['id'] ?? count($points)), 'payload' => $payload];
        }
    }
    return $points;
}

/**
 * Read a DDNet v4 datafile into an editable model. Raw blocks stay compressed
 * until something asks for their plain bytes; untouched blocks are written
 * back byte-for-byte.
 *
 * @return array{types:list<array{type:int,items:list<array{id:int,payload:string}>}>,raw:list<array{c:string,usize:int,p:?string,dirty:bool}>}
 */
function map_theme_model_read(string $bytes, int $maxBytes = MAP_THEME_MAX_BYTES, int $maxUncompressed = MAP_THEME_MAX_UNCOMPRESSED): array
{
    $hdr = ddnet_parse_header($bytes, $maxBytes);
    $typesStart = $hdr['types_start'];
    $typesEnd = $hdr['types_end'];
    $itemStart = $hdr['item_start'];
    $itemSize = $hdr['item_size'];
    $numItems = $hdr['num_items'];
    $types = [];
    for ($t = 0; $t < $hdr['num_types']; $t++) {
        $type = ddnet_u32($bytes, $typesStart + $t * 12);
        $first = ddnet_u32($bytes, $typesStart + $t * 12 + 4);
        $count = ddnet_u32($bytes, $typesStart + $t * 12 + 8);
        if ($count < 1 || $first + $count > $numItems) {
            throw new EditorUserError('Таблица типов элементов карты повреждена.');
        }
        $items = [];
        for ($k = 0; $k < $count; $k++) {
            $off = ddnet_u32($bytes, $typesEnd + ($first + $k) * 4);
            if ($off + 8 > $itemSize) {
                throw new EditorUserError('Смещение элемента карты вне данных.');
            }
            $typeAndId = ddnet_u32($bytes, $itemStart + $off);
            $itemType = ($typeAndId >> 16) & 0xffff;
            $itemId = $typeAndId & 0xffff;
            $size = ddnet_u32($bytes, $itemStart + $off + 4);
            if ($itemType !== $type || $off + 8 + $size > $itemSize || $size % 4 !== 0) {
                throw new EditorUserError('Элемент карты повреждён или не выровнен.');
            }
            $items[] = ['id' => $itemId, 'payload' => substr($bytes, $itemStart + $off + 8, $size)];
        }
        $types[] = ['type' => $type, 'items' => $items];
    }

    $numData = $hdr['num_data'];
    $dataStart = $hdr['data_start'];
    $dataSize = $hdr['data_size'];
    $dataOffsetsStart = $hdr['item_offsets_end'];
    $dataSizesStart = $hdr['data_offsets_end'];
    $raw = [];
    $total = 0;
    for ($i = 0; $i < $numData; $i++) {
        $off = ddnet_u32($bytes, $dataOffsetsStart + $i * 4);
        $usize = ddnet_u32($bytes, $dataSizesStart + $i * 4);
        $next = $i + 1 < $numData ? ddnet_u32($bytes, $dataOffsetsStart + ($i + 1) * 4) : $dataSize;
        if ($next < $off || $next > $dataSize || $off < 0) {
            throw new EditorUserError('Таблица ресурсов карты повреждена.');
        }
        $total += $usize;
        if ($usize > $maxUncompressed || $total > $maxUncompressed) {
            throw new EditorUserError('Распакованные данные карты превышают допустимый предел.');
        }
        $raw[] = [
            'c' => substr($bytes, $dataStart + $off, $next - $off),
            'usize' => $usize,
            'p' => null,
            'dirty' => false,
        ];
    }
    return ['types' => $types, 'raw' => $raw];
}

/** Serialize a model back into a valid DDNet v4 datafile. */
function map_theme_model_write(array $model): string
{
    // Keep the original type order: a no-op theme pass must be byte-stable, and
    // the engine only requires cumulative item starts, not a sorted type table.
    $types = $model['types'];
    // Envelope points must be emitted as ONE type-6 item: both DDNet and the
    // game client read GetItem(Start) only, so a per-point item list would
    // hide every point after the first from the renderer.
    foreach ($types as $typeIndex => $typeEntry) {
        if ((int)$typeEntry['type'] !== 6 || !$typeEntry['items']) continue;
        $packed = '';
        foreach ($typeEntry['items'] as $item) {
            $packed .= (string)$item['payload'];
        }
        $types[$typeIndex]['items'] = [['id' => 0, 'payload' => $packed]];
    }
    // The reader rejects empty type tables (count < 1); code paths that strip
    // every item of a type must not emit such a table.
    $types = array_values(array_filter($types, static fn(array $t): bool => $t['items'] !== []));
    $numTypes = count($types);
    $numItems = 0;
    $itemSize = 0;
    foreach ($types as $t) {
        foreach ($t['items'] as $item) {
            $numItems++;
            $itemSize += 8 + strlen($item['payload']);
        }
    }
    $numData = count($model['raw']);
    $blobs = [];
    $offsets = [];
    $sizes = [];
    $dataOffset = 0;
    foreach ($model['raw'] as $entry) {
        if (!empty($entry['dirty'])) {
            $plain = (string)($entry['p'] ?? '');
            $blob = gzcompress($plain, 6);
            if (!is_string($blob) || $blob === '') {
                throw new EditorUserError('Не удалось сжать блок данных карты.');
            }
            $usize = strlen($plain);
        } else {
            $blob = (string)$entry['c'];
            $usize = (int)$entry['usize'];
        }
        $offsets[] = $dataOffset;
        $sizes[] = $usize;
        $blobs[] = $blob;
        $dataOffset += strlen($blob);
    }
    $dataSize = $dataOffset;
    $tablesSize = $numTypes * 12 + $numItems * 4 + $numData * 8;
    $swapSize = 36 + $tablesSize + $itemSize;
    $fileSize = $swapSize + $dataSize;
    if ($fileSize > MAP_THEME_MAX_BYTES) {
        throw new EditorUserError('Карта с темой превышает лимит 48 МиБ.');
    }
    $out = 'DATA' . pack('VVVVVVVV', 4, $fileSize - 16, $swapSize - 16, $numTypes, $numItems, $numData, $itemSize, $dataSize);
    $itemCursor = 0;
    foreach ($types as $t) {
        $out .= pack('VVV', $t['type'], $itemCursor, count($t['items']));
        $itemCursor += count($t['items']);
    }
    $itemOffset = 0;
    foreach ($types as $t) {
        foreach ($t['items'] as $item) {
            $out .= pack('V', $itemOffset);
            $itemOffset += 8 + strlen($item['payload']);
        }
    }
    foreach ($offsets as $value) {
        $out .= pack('V', $value);
    }
    foreach ($sizes as $value) {
        $out .= pack('V', $value);
    }
    foreach ($types as $t) {
        foreach ($t['items'] as $item) {
            $out .= pack('VV', (($t['type'] & 0xffff) << 16) | ($item['id'] & 0xffff), strlen($item['payload']));
            $out .= $item['payload'];
        }
    }
    foreach ($blobs as $blob) {
        $out .= $blob;
    }
    return $out;
}

/** Plain bytes of a raw block (decompressed on demand, cached in the model). */
function map_theme_raw_plain(array &$model, int $index): string
{
    if (!isset($model['raw'][$index])) {
        throw new EditorUserError('Ссылка на блок данных карты вне диапазона.');
    }
    if ($model['raw'][$index]['p'] !== null) {
        return (string)$model['raw'][$index]['p'];
    }
    $usize = (int)$model['raw'][$index]['usize'];
    if ($usize <= 0) {
        return '';
    }
    $plain = @gzuncompress((string)$model['raw'][$index]['c'], min($usize + 1, MAP_THEME_MAX_UNCOMPRESSED));
    if (!is_string($plain) || strlen($plain) !== $usize) {
        throw new EditorUserError('Сжатый блок карты повреждён.');
    }
    $model['raw'][$index]['p'] = $plain;
    return $plain;
}

/** Replace plain bytes of a raw block and mark it dirty. */
function map_theme_raw_set(array &$model, int $index, string $plain): void
{
    if (!isset($model['raw'][$index])) {
        throw new EditorUserError('Ссылка на блок данных карты вне диапазона.');
    }
    $model['raw'][$index]['p'] = $plain;
    $model['raw'][$index]['dirty'] = true;
}

/** Append a new raw block; returns its index. */
function map_theme_raw_append(array &$model, string $plain): int
{
    $model['raw'][] = ['c' => '', 'usize' => strlen($plain), 'p' => $plain, 'dirty' => true];
    return count($model['raw']) - 1;
}

function map_theme_raw_fingerprint(array $model, int $index): string
{
    $entry = $model['raw'][$index] ?? null;
    if ($entry === null) {
        return 'missing';
    }
    if (!empty($entry['dirty'])) {
        return 'p:' . hash('sha256', (string)($entry['p'] ?? ''));
    }
    return 'c:' . hash('sha256', (string)($entry['c'] ?? ''));
}

/** Plain-content fingerprint: equal even if the zlib stream differs. */
function map_theme_raw_content_hash(array &$model, int $index): string
{
    if (!empty($model['raw'][$index]['dirty'])) {
        return 'p:' . hash('sha256', (string)($model['raw'][$index]['p'] ?? ''));
    }
    $usize = (int)$model['raw'][$index]['usize'];
    if ($usize <= 0) {
        return 'z:' . (string)$usize;
    }
    $plain = map_theme_raw_plain($model, $index);
    return 'p:' . hash('sha256', $plain);
}

/**
 * Rewrite m_PosEnv/m_ColorEnv inside every 152-byte CQuad of a raw quad
 * layer. $resolve maps a source envelope ordinal to its target ordinal
 * (-1 clears the reference) and may abort the operation itself. Returns the
 * rewritten plain data, whether anything changed, and how many colour
 * references were cleared.
 *
 * @param callable(int): int $resolve
 * @return array{0: string, 1: bool, 2: int}
 */
function map_theme_remap_quad_envelopes(string $plain, int $quadCount, callable $resolve): array
{
    $changed = false;
    $colorCleared = 0;
    for ($q = 0; $q < $quadCount; $q++) {
        $base = $q * 152;
        foreach ([MAP_QUAD_POS_ENV_OFFSET, MAP_QUAD_COLOR_ENV_OFFSET] as $offset) {
            $sourceEnvelope = ddnet_i32($plain, $base + $offset);
            if ($sourceEnvelope < 0) continue;
            $targetEnvelope = $resolve($sourceEnvelope);
            if ($targetEnvelope === $sourceEnvelope) continue;
            if ($offset === MAP_QUAD_COLOR_ENV_OFFSET && $targetEnvelope < 0) $colorCleared++;
            $plain = map_theme_payload_put_u32($plain, $base + $offset, $targetEnvelope);
            $changed = true;
        }
    }
    return [$plain, $changed, $colorCleared];
}

function map_theme_payload_put_u32(string $payload, int $offset, int $value): string
{
    if ($offset < 0 || $offset + 4 > strlen($payload)) {
        map_theme_fail('Элемент карты короче ожидаемого поля.');
    }
    return substr_replace($payload, pack('V', $value & 0xffffffff), $offset, 4);
}

function map_theme_type_index(array $model, int $type): ?int
{
    foreach ($model['types'] as $idx => $t) {
        if ($t['type'] === $type) {
            return $idx;
        }
    }
    return null;
}

// ── Map description for theme rules ──────────────────────────────────────────

/**
 * Describe images, groups and layers of a model. Layer `group`, colour,
 * parallax and role come from the raw item payloads, exactly as the engine
 * reads them.
 *
 * @return array<string, mixed>
 */
function map_theme_describe_map(array &$model): array
{
    $images = [];
    $sounds = [];
    $animations = [];
    $hasExtendedItems = false;
    $groups = [];
    $layers = [];
    $gameplayRaw = [];
    $gameplayGroups = [];

    $imageTypeIdx = map_theme_type_index($model, 2);
    if ($imageTypeIdx !== null) {
        $type = $model['types'][$imageTypeIdx];
        foreach ($type['items'] as $itemIndex => $item) {
            $p = $item['payload'];
            $size = strlen($p);
            if ($size < 24) {
                $images[] = [
                    'ordinal' => $itemIndex, 'typeIndex' => $imageTypeIdx, 'itemIndex' => $itemIndex,
                    'id' => $item['id'], 'name' => '', 'version' => 0, 'width' => 0, 'height' => 0,
                    'external' => false, 'imageNameIndex' => -1, 'imageDataIndex' => -1, 'payloadSize' => $size,
                ];
                continue;
            }
            $nameIdx = ddnet_i32($p, 16);
            $name = '';
            if ($nameIdx >= 0 && isset($model['raw'][$nameIdx])) {
                try {
                    $rawName = map_theme_raw_plain($model, $nameIdx);
                    $name = trim(rtrim($rawName, "\x00"));
                } catch (Throwable) {
                    $name = '';
                }
            }
            $images[] = [
                'ordinal' => $itemIndex,
                'typeIndex' => $imageTypeIdx,
                'itemIndex' => $itemIndex,
                'id' => $item['id'],
                'name' => $name,
                'version' => ddnet_i32($p, 0),
                'width' => ddnet_i32($p, 4),
                'height' => ddnet_i32($p, 8),
                'external' => ddnet_i32($p, 12) !== 0,
                'imageNameIndex' => $nameIdx,
                'imageDataIndex' => ddnet_i32($p, 20),
                'payloadSize' => $size,
            ];
        }
    }

    foreach ($model['types'] as $typeEntry) {
        $itemType = (int)$typeEntry['type'];
        if ($itemType >= 0xff00 && $typeEntry['items']) $hasExtendedItems = true;
        if ($itemType === 7) {
            foreach ($typeEntry['items'] as $ordinal => $item) {
                $payload = (string)$item['payload'];
                // CMapItemSound (DDNet mapitems.h): Version@0, External@4,
                // SoundName@8 (raw string index), SoundData@12, DataSize@16.
                $nameIndex = strlen($payload) >= 12 ? ddnet_i32($payload, 8) : -1;
                $name = '';
                if ($nameIndex >= 0 && isset($model['raw'][$nameIndex])) {
                    try { $name = trim(rtrim(map_theme_raw_plain($model, $nameIndex), "\0")); } catch (Throwable) {}
                }
                $sounds[] = [
                    'ordinal' => $ordinal,
                    'id' => $item['id'],
                    'name' => $name,
                    'external' => strlen($payload) >= 8 ? ddnet_i32($payload, 4) !== 0 : false,
                    'soundNameIndex' => $nameIndex,
                    'soundDataIndex' => strlen($payload) >= 16 ? ddnet_i32($payload, 12) : -1,
                    'dataSize' => strlen($payload) >= 20 ? ddnet_i32($payload, 16) : -1,
                    'payloadSize' => strlen($payload),
                ];
            }
        } elseif ($itemType === 3) {
            foreach ($typeEntry['items'] as $ordinal => $item) {
                $payload = (string)$item['payload'];
                $animations[] = [
                    'ordinal' => $ordinal,
                    'id' => $item['id'],
                    'name' => map_theme_envelope_name($payload),
                    'channels' => strlen($payload) >= 8 ? ddnet_i32($payload, 4) : 0,
                ];
            }
        }
    }

    $groupTypeIdx = map_theme_type_index($model, 4);
    if ($groupTypeIdx !== null) {
        $type = $model['types'][$groupTypeIdx];
        foreach ($type['items'] as $itemIndex => $item) {
            $p = $item['payload'];
            if (strlen($p) < 28) {
                $groups[] = [
                    'ordinal' => $itemIndex, 'typeIndex' => $groupTypeIdx, 'itemIndex' => $itemIndex,
                    'id' => $item['id'], 'version' => 0, 'payloadSize' => strlen($p),
                    'offsetX' => 0, 'offsetY' => 0, 'parallaxX' => 100, 'parallaxY' => 100,
                    'startLayer' => 0, 'numLayers' => 0, 'name' => '',
                ];
                continue;
            }
            $version = ddnet_i32($p, 0);
            $groups[] = [
                'ordinal' => $itemIndex,
                'typeIndex' => $groupTypeIdx,
                'itemIndex' => $itemIndex,
                'id' => $item['id'],
                'version' => $version,
                'payloadSize' => strlen($p),
                'offsetX' => ddnet_i32($p, 4),
                'offsetY' => ddnet_i32($p, 8),
                'parallaxX' => ddnet_i32($p, 12),
                'parallaxY' => ddnet_i32($p, 16),
                'startLayer' => ddnet_i32($p, 20),
                'numLayers' => ddnet_i32($p, 24),
                'name' => ($version >= 3 && strlen($p) >= 60) ? ddnet_ints_to_str($p, 48, 3) : '',
            ];
        }
    }

    $layerTypeIdx = map_theme_type_index($model, 5);
    if ($layerTypeIdx !== null) {
        $type = $model['types'][$layerTypeIdx];
        foreach ($type['items'] as $itemIndex => $item) {
            $p = $item['payload'];
            if (strlen($p) < 12) {
                $layers[] = [
                    'ordinal' => $itemIndex, 'typeIndex' => $layerTypeIdx, 'itemIndex' => $itemIndex,
                    'id' => $item['id'], 'layerType' => 0, 'layerFlags' => 0, 'payloadSize' => strlen($p),
                    'kind' => 'other', 'name' => '', 'image' => -1, 'dataIndex' => -1,
                    'isVisual' => false, 'role' => 'other', 'groupOrdinal' => null, 'groupName' => '',
                    'color' => null, 'width' => 0, 'height' => 0, 'tileFlags' => 0, 'tileVersion' => 0,
                    'numQuads' => 0, 'gameplayRaw' => [],
                ];
                continue;
            }
            $layerType = ddnet_i32($p, 4);
            $entry = [
                'ordinal' => $itemIndex,
                'typeIndex' => $layerTypeIdx,
                'itemIndex' => $itemIndex,
                'id' => $item['id'],
                'layerType' => $layerType,
                'layerFlags' => ddnet_u32($p, 8),
                'payloadSize' => strlen($p),
                'kind' => 'other',
                'name' => '',
                'image' => -1,
                'dataIndex' => -1,
                'isVisual' => false,
                'role' => 'other',
                'groupOrdinal' => null,
                'groupName' => '',
                'color' => null,
                'width' => 0,
                'height' => 0,
                'tileFlags' => 0,
                'tileVersion' => 0,
                'numQuads' => 0,
                'gameplayRaw' => [],
            ];
            if ($layerType === 2 && strlen($p) >= 60) {
                $tileVersion = ddnet_i32($p, 12);
                $flags = ddnet_u32($p, 24);
                $color = [ddnet_i32($p, 28), ddnet_i32($p, 32), ddnet_i32($p, 36), ddnet_i32($p, 40)];
                $image = ddnet_i32($p, 52);
                $dataIndex = ddnet_i32($p, 56);
                $name = ($tileVersion >= 3 && strlen($p) >= 72) ? ddnet_ints_to_str($p, 60, 3) : '';
                $extOffsets = $tileVersion <= 2
                    ? ['tele' => 60, 'speedup' => 64, 'front' => 68, 'switch' => 72, 'tune' => 76]
                    : ['tele' => 72, 'speedup' => 76, 'front' => 80, 'switch' => 84, 'tune' => 88];
                $ext = [];
                foreach ($extOffsets as $key => $offset) {
                    $ext[$key] = strlen($p) >= $offset + 4 ? ddnet_i32($p, $offset) : -1;
                }
                $role = 'tiles';
                if (($flags & 1) !== 0) {
                    $role = 'game';
                } elseif (($flags & 16) !== 0) {
                    $role = 'switch';
                } elseif (($flags & 8) !== 0) {
                    $role = 'front';
                } elseif (($flags & 2) !== 0) {
                    $role = 'tele';
                } elseif (($flags & 4) !== 0) {
                    $role = 'speedup';
                } elseif (($flags & 32) !== 0) {
                    $role = 'tune';
                }
                $isVisual = (($flags & 0x3f) === 0) && $image >= 0;
                if ($isVisual) {
                    $role = 'visual_tiles';
                }
                $gameplayRaw = [];
                if (!$isVisual) {
                    foreach (array_merge([$dataIndex], array_values($ext)) as $rawIndex) {
                        if ($rawIndex >= 0) {
                            $gameplayRaw[] = $rawIndex;
                        }
                    }
                }
                $entry = array_merge($entry, [
                    'kind' => 'tiles',
                    'name' => $name,
                    'image' => $image,
                    'dataIndex' => $dataIndex,
                    'tileVersion' => $tileVersion,
                    'tileFlags' => $flags,
                    'color' => $color,
                    'width' => ddnet_i32($p, 16),
                    'height' => ddnet_i32($p, 20),
                    'isVisual' => $isVisual,
                    'role' => $role,
                    'ext' => $ext,
                    'gameplayRaw' => $gameplayRaw,
                ]);
            } elseif ($layerType === 3) {
                $qVersion = strlen($p) >= 16 ? ddnet_i32($p, 12) : 0;
                $entry = array_merge($entry, [
                    'kind' => 'quads',
                    'name' => ($qVersion >= 2 && strlen($p) >= 40) ? ddnet_ints_to_str($p, 28, 3) : '',
                    'numQuads' => strlen($p) >= 20 ? ddnet_i32($p, 16) : 0,
                    'dataIndex' => strlen($p) >= 24 ? ddnet_i32($p, 20) : -1,
                    'image' => strlen($p) >= 28 ? ddnet_i32($p, 24) : -1,
                    'isVisual' => true,
                    'role' => 'visual_quads',
                    'quadsVersion' => $qVersion,
                ]);
            } elseif ($layerType === 9 || $layerType === 8) {
                // DDNet sound layers; the deprecated type shares the layout.
                $entry = array_merge($entry, [
                    'kind' => 'sounds',
                    'name' => strlen($p) >= 40 ? ddnet_ints_to_str($p, 28, 3) : '',
                    'soundIndex' => strlen($p) >= 28 ? ddnet_i32($p, 24) : -1,
                    'numSources' => strlen($p) >= 20 ? ddnet_i32($p, 16) : 0,
                ]);
            }
            $layers[] = $entry;
        }
    }

    foreach ($groups as $gIdx => $group) {
        $start = (int)$group['startLayer'];
        $end = $start + max(0, (int)$group['numLayers']);
        for ($li = $start; $li < $end; $li++) {
            if (!isset($layers[$li])) {
                continue;
            }
            $layers[$li]['groupOrdinal'] = $gIdx;
            $layers[$li]['groupName'] = (string)$group['name'];
            if (!$layers[$li]['isVisual']) {
                $gameplayGroups[$gIdx] = true;
            }
        }
    }
    foreach ($layers as $layer) {
        foreach ($layer['gameplayRaw'] as $rawIndex) {
            $gameplayRaw[$rawIndex] = true;
        }
    }
    // A tiles layer that is not visual but sits outside any group is still gameplay.
    $desc = [
        'images' => $images,
        'sounds' => $sounds,
        'animations' => $animations,
        'has_extended_items' => $hasExtendedItems,
        'groups' => $groups,
        'layers' => $layers,
        'gameplay_raw' => $gameplayRaw,
        'gameplay_groups' => $gameplayGroups,
    ];
    return $desc;
}

/** Raw block indices the theme must never touch (landscape, gameplay, physics). */
function map_theme_gameplay_raw_indices(array $model): array
{
    $desc = map_theme_describe_map($model);
    $indices = array_keys($desc['gameplay_raw']);
    sort($indices);
    return $indices;
}

// ── Theme application ────────────────────────────────────────────────────────

function map_theme_int_to_rgba(array $color): array
{
    return [
        max(0, min(255, (int)$color[0])),
        max(0, min(255, (int)$color[1])),
        max(0, min(255, (int)$color[2])),
        max(0, min(255, (int)$color[3])),
    ];
}

function map_theme_rgba_text(array $rgba): string
{
    return sprintf('#%02x%02x%02x%02x', $rgba[0], $rgba[1], $rgba[2], $rgba[3]);
}

/**
 * Apply a normalized theme to a model in place. Only visual layers are
 * eligible; gameplay layers (game/switch/tele/speedup/front/tune) and groups
 * that contain them are rejected. Returns the change log plus the raw block
 * indices that were allowed to change (for the appearance-only assertion).
 *
 * @param array{images:list<array{name:string,file:string}>,rules:list<array<string,mixed>>} $theme
 * @param callable(string):array{width:int,height:int,rgba:string} $pngLoader
 * @return array{changes:list<array<string,mixed>>,warnings:list<string>,allowed_raw:array<int,bool>}
 */
function map_theme_apply_model(array &$model, array $theme, callable $pngLoader, array $excludeGroups = [], array $excludeLayers = []): array
{
    $changes = [];
    $warnings = [];
    $allowedRaw = [];
    $desc = map_theme_describe_map($model);
    $excludedGroups = [];
    foreach (array_map('intval', $excludeGroups) as $groupOrdinal) {
        if (!isset($desc['gameplay_groups'][$groupOrdinal])) $excludedGroups[$groupOrdinal] = true;
    }
    $excludedGroups = array_fill_keys(array_keys($excludedGroups), true);
    $excludedLayers = array_fill_keys(array_map('intval', $excludeLayers), true);
    $isExcluded = static fn(array $layer): bool => $layer['isVisual'] && (isset($excludedLayers[(int)$layer['ordinal']]) || ($layer['groupOrdinal'] !== null && isset($excludedGroups[(int)$layer['groupOrdinal']])));

    // Image names → image entries, by ordinal.
    $imagesByName = [];
    $imagesByOrdinal = [];
    foreach ($desc['images'] as $image) {
        $imagesByOrdinal[$image['ordinal']] = $image;
        if ($image['name'] !== '') {
            $imagesByName[map_theme_lower($image['name'])][] = $image['ordinal'];
        }
    }

    // Image names referenced by rules as layer textures.
    $ruleImageRefs = [];
    $themeFileNames = [];
    foreach ($theme['images'] as $entry) {
        $themeFileNames[map_theme_lower($entry['name'])] = $entry['file'];
    }
    foreach ($theme['rules'] as $rule) {
        if (isset($rule['image'])) {
            $key = map_theme_lower((string)$rule['image']);
            $ruleImageRefs[$key] = $ruleImageRefs[$key] ?? 0;
            $ruleImageRefs[$key]++;
        }
    }

    // Which images are used by which layers (to validate dimensions).
    $usageByImageName = []; // lower name => ['tiles'=>bool, 'gameplay'=>bool]
    $noteUsage = static function (string $name, string $kind) use (&$usageByImageName): void {
        $key = map_theme_lower($name);
        $usageByImageName[$key] ??= ['tiles' => false, 'gameplay' => false];
        $usageByImageName[$key][$kind] = true;
    };
    foreach ($desc['layers'] as $layer) {
        if ($layer['image'] < 0) {
            continue;
        }
        $image = $imagesByOrdinal[$layer['image']] ?? null;
        if ($image === null || $image['name'] === '') {
            continue;
        }
        if ($layer['isVisual']) {
            if ($layer['kind'] === 'tiles') {
                $noteUsage($image['name'], 'tiles');
            }
        } else {
            $noteUsage($image['name'], 'gameplay');
        }
    }
    foreach ($desc['layers'] as $layer) {
        if (!$layer['isVisual'] || $isExcluded($layer)) {
            continue;
        }
        foreach ($theme['rules'] as $rule) {
            if (!isset($rule['image']) || !map_theme_rule_matches_layer($rule, $layer)) {
                continue;
            }
            $name = (string)$rule['image'];
            $key = map_theme_lower($name);
            if (isset($imagesByName[$key]) || isset($themeFileNames[$key])) {
                if ($layer['kind'] === 'tiles') {
                    $noteUsage($name, 'tiles');
                }
            }
        }
    }

    // Load PNGs we are going to need.
    $loaded = [];
    $loadedDims = [];
    $themeImageFiles = $themeFileNames;
    $neededNames = [];
    $bundleOnly = [];
    $rawBudget = 0;
    $budgetNote = static function (int $bytes) use (&$rawBudget): void {
        $rawBudget += $bytes;
        if ($rawBudget > MAP_THEME_MAX_THEME_RAW_BYTES) {
            map_theme_fail('Суммарный размер изображений темы превышает предел 64 МиБ (в распакованном виде).');
        }
    };
    foreach ($theme['images'] as $entry) {
        $key = map_theme_lower($entry['name']);
        if (isset($imagesByName[$key]) || isset($ruleImageRefs[$key])) {
            $neededNames[$key] = $entry;
        } else {
            // Not in the map and not assigned to any layer: bundle it into the
            // map anyway (embedded) so it is available for later layer rules
            // and exported previews, without failing the apply.
            $warnings[] = 'Текстура «' . $entry['name'] . '» не найдена в карте и не назначена слоям — добавлена в карту без использования.';
            $decoded = $pngLoader($entry['file']);
            $loaded[$key] = $decoded;
            $loadedDims[$key] = [(int)$decoded['width'], (int)$decoded['height']];
            $bundleOnly[$key] = $entry;
            $budgetNote(strlen((string)$decoded['rgba']));
        }
    }
    foreach ($ruleImageRefs as $key => $_) {
        if (!isset($imagesByName[$key]) && !isset($themeImageFiles[$key])) {
            map_theme_fail('Правило ссылается на текстуру «' . $key . '», которой нет ни в карте, ни в теме.');
        }
    }
    foreach ($neededNames as $key => $entry) {
        $decoded = $pngLoader($entry['file']);
        $width = (int)$decoded['width'];
        $height = (int)$decoded['height'];
        $rgba = (string)$decoded['rgba'];
        if ($width < 1 || $height < 1 || $width > MAP_THEME_MAX_IMAGE_SIDE || $height > MAP_THEME_MAX_IMAGE_SIDE
            || $width * $height > MAP_THEME_MAX_IMAGE_PIXELS) {
            map_theme_fail('Размер изображения «' . $entry['file'] . '» вне допустимых пределов.');
        }
        if (strlen($rgba) !== $width * $height * 4) {
            map_theme_fail('Повреждённые данные изображения «' . $entry['file'] . '».');
        }
        $budgetNote(strlen($rgba));
        $usage = $usageByImageName[$key] ?? ['tiles' => false, 'gameplay' => false];
        if ($usage['gameplay']) {
            map_theme_fail('Текстура «' . $entry['name'] . '» используется игровым слоем и не может быть заменена темой.');
        }
        if ($usage['tiles'] && ($width % 16 !== 0 || $height % 16 !== 0)) {
            map_theme_fail('Текстура «' . $entry['name'] . '» используется тайловым слоем: ширина и высота PNG должны делиться на 16 (сейчас ' . $width . '×' . $height . ').');
        }
        $loaded[$key] = $decoded;
        $loadedDims[$key] = [$width, $height];
    }

    // Resolve every image name a rule refers to (existing or being added).
    $imageOrdinalByName = [];
    foreach ($imagesByName as $key => $ordinals) {
        $imageOrdinalByName[$key] = $ordinals[0];
    }

    // Append new images (IMAGE type) whose names are not in the map.
    $imageTypeIdx = map_theme_type_index($model, 2);
    $nextImageOrdinal = $imageTypeIdx === null ? 0 : count($model['types'][$imageTypeIdx]['items']);
    $nextImageId = 0;
    foreach ($desc['images'] as $image) {
        $nextImageId = max($nextImageId, (int)$image['id'] + 1);
    }
    foreach (array_merge($neededNames, $bundleOnly) as $key => $entry) {
        if (isset($imagesByName[$key])) {
            continue;
        }
        if (!isset($ruleImageRefs[$key]) && !isset($bundleOnly[$key])) {
            continue;
        }
        [$width, $height] = $loadedDims[$key];
        $usage = $usageByImageName[$key] ?? ['tiles' => false, 'gameplay' => false];
        if ($usage['tiles'] && ($width % 16 !== 0 || $height % 16 !== 0)) {
            map_theme_fail('Текстура «' . $entry['name'] . '» назначена тайловому слою: ширина и высота PNG должны делиться на 16 (сейчас ' . $width . '×' . $height . ').');
        }
        $rgbaIndex = map_theme_raw_append($model, $loaded[$key]['rgba']);
        $allowedRaw[$rgbaIndex] = true;
        $nameIndex = map_theme_raw_append($model, $entry['name'] . "\x00");
        $allowedRaw[$nameIndex] = true;
        if ($imageTypeIdx === null) {
            $model['types'][] = ['type' => 2, 'items' => []];
            $imageTypeIdx = count($model['types']) - 1;
        }
        $payload = pack('V6', 1, $width, $height, 0, $nameIndex, $rgbaIndex);
        $model['types'][$imageTypeIdx]['items'][] = ['id' => $nextImageId, 'payload' => $payload];
        $imageOrdinalByName[$key] = $nextImageOrdinal;
        $newImage = [
            'ordinal' => $nextImageOrdinal,
            'typeIndex' => $imageTypeIdx,
            'itemIndex' => count($model['types'][$imageTypeIdx]['items']) - 1,
            'name' => $entry['name'],
            'width' => $width,
            'height' => $height,
            'external' => false,
            'payloadSize' => 24,
        ];
        $desc['images'][] = $newImage;
        $imagesByOrdinal[$nextImageOrdinal] = $newImage;
        $imagesByName[$key][] = $nextImageOrdinal;
        $changes[] = [
            'kind' => 'image.add',
            'image' => $entry['name'],
            'to' => ['width' => $width, 'height' => $height, 'file' => $entry['file'], 'embedded' => true],
        ];
        $nextImageOrdinal++;
        $nextImageId++;
    }

    // Replace existing images (by name) with the theme PNG, embedded as RGBA.
    foreach ($neededNames as $key => $entry) {
        if (!isset($imagesByName[$key])) {
            continue;
        }
        [$width, $height] = $loadedDims[$key];
        $rgbaIndex = map_theme_raw_append($model, $loaded[$key]['rgba']);
        $allowedRaw[$rgbaIndex] = true;
        foreach ($imagesByName[$key] as $ordinal) {
            $image = $imagesByOrdinal[$ordinal] ?? null;
            if ($image === null) {
                continue;
            }
            $typeIdx = $image['typeIndex'] ?? null;
            $itemIndex = $image['itemIndex'] ?? null;
            if ($typeIdx === null || $itemIndex === null) {
                continue;
            }
            $item = &$model['types'][$typeIdx]['items'][$itemIndex];
            $payload = $item['payload'];
            $payload = map_theme_payload_put_u32($payload, 4, $width);
            $payload = map_theme_payload_put_u32($payload, 8, $height);
            // A PNG uploaded into a theme is stored in the map's data section,
            // so Replacing a mapres/external image must clear External —
            // otherwise renderers ignore this embedded RGBA payload and keep
            // showing the old mapres file.
            $payload = map_theme_payload_put_u32($payload, 12, 0);
            $payload = map_theme_payload_put_u32($payload, 20, $rgbaIndex);
            if (strlen($payload) >= 28) {
                $payload = map_theme_payload_put_u32($payload, 24, 1);
            }
            $item['payload'] = $payload;
            unset($item);
            $imagesByOrdinal[$ordinal]['external'] = false;
            if (isset($desc['images'][$ordinal])) {
                $desc['images'][$ordinal]['external'] = false;
            }
            $changes[] = [
                'kind' => 'image.replace',
                'image' => $image['name'],
                'from' => [
                    'width' => $image['width'],
                    'height' => $image['height'],
                    'external' => $image['external'],
                ],
                'to' => ['width' => $width, 'height' => $height, 'file' => $entry['file'], 'embedded' => true],
            ];
        }
    }

    // Rules: match visual layers only.
    foreach ($theme['rules'] as $ruleIndex => $rule) {
        $matched = [];
        foreach ($desc['layers'] as $layer) {
            if (!$layer['isVisual'] || $isExcluded($layer)) {
                continue;
            }
            if (!map_theme_rule_matches_layer($rule, $layer)) {
                continue;
            }
            $matched[] = $layer;
        }
        if (!$matched) {
            $warnings[] = 'Правило №' . ($ruleIndex + 1) . ': не найдено подходящих слоёв.';
            continue;
        }

        // Group parallax / offsets.
        $groupKeys = ['parallaxX' => 12, 'parallaxY' => 16, 'offsetX' => 4, 'offsetY' => 8];
        $hasGroupFields = false;
        foreach ($groupKeys as $key => $_) {
            if (array_key_exists($key, $rule)) {
                $hasGroupFields = true;
            }
        }
        if ($hasGroupFields) {
            $seenGroups = [];
            foreach ($matched as $layer) {
                $gOrdinal = $layer['groupOrdinal'];
                if ($gOrdinal === null) {
                    $warnings[] = 'Правило №' . ($ruleIndex + 1) . ': у слоя «' . $layer['name'] . '» нет группы — параллакс не изменён.';
                    continue;
                }
                if (isset($seenGroups[$gOrdinal])) {
                    continue;
                }
                $seenGroups[$gOrdinal] = true;
                if (isset($desc['gameplay_groups'][$gOrdinal])) {
                    map_theme_fail('Группа «' . $desc['groups'][$gOrdinal]['name'] . '» содержит игровые слои — параллакс и смещение менять нельзя.');
                }
                $group = $desc['groups'][$gOrdinal];
                $typeIdx = $group['typeIndex'];
                $itemIdx = $group['itemIndex'];
                $payload = $model['types'][$typeIdx]['items'][$itemIdx]['payload'];
                $changesGroup = [];
                foreach ($groupKeys as $key => $offset) {
                    if (!array_key_exists($key, $rule)) {
                        continue;
                    }
                    $newValue = (int)$rule[$key];
                    $currentValue = match ($key) {
                        'parallaxX' => $group['parallaxX'],
                        'parallaxY' => $group['parallaxY'],
                        'offsetX' => $group['offsetX'],
                        default => $group['offsetY'],
                    };
                    if ($newValue === $currentValue) {
                        continue;
                    }
                    $payload = map_theme_payload_put_u32($payload, $offset, $newValue);
                    $changesGroup[$key] = ['from' => $currentValue, 'to' => $newValue];
                }
                if ($changesGroup) {
                    $model['types'][$typeIdx]['items'][$itemIdx]['payload'] = $payload;
                    if (isset($changesGroup['parallaxX']) || isset($changesGroup['parallaxY'])) {
                        $changes[] = [
                            'kind' => 'group.parallax',
                            'group' => $group['name'],
                            'from' => [
                                'x' => $changesGroup['parallaxX']['from'] ?? $group['parallaxX'],
                                'y' => $changesGroup['parallaxY']['from'] ?? $group['parallaxY'],
                            ],
                            'to' => [
                                'x' => $changesGroup['parallaxX']['to'] ?? $group['parallaxX'],
                                'y' => $changesGroup['parallaxY']['to'] ?? $group['parallaxY'],
                            ],
                        ];
                    }
                    if (isset($changesGroup['offsetX']) || isset($changesGroup['offsetY'])) {
                        $changes[] = [
                            'kind' => 'group.offset',
                            'group' => $group['name'],
                            'from' => [
                                'x' => $changesGroup['offsetX']['from'] ?? $group['offsetX'],
                                'y' => $changesGroup['offsetY']['from'] ?? $group['offsetY'],
                            ],
                            'to' => [
                                'x' => $changesGroup['offsetX']['to'] ?? $group['offsetX'],
                                'y' => $changesGroup['offsetY']['to'] ?? $group['offsetY'],
                            ],
                        ];
                    }
                    // Keep the described group in sync for later rules.
                    foreach (['parallaxX', 'parallaxY', 'offsetX', 'offsetY'] as $key) {
                        if (isset($changesGroup[$key])) {
                            $desc['groups'][$gOrdinal][$key] = $changesGroup[$key]['to'];
                        }
                    }
                }
            }
        }

        foreach ($matched as $layer) {
            $typeIdx = $layer['typeIndex'];
            $itemIdx = $layer['itemIndex'];
            $payload = $model['types'][$typeIdx]['items'][$itemIdx]['payload'];

            if (array_key_exists('image', $rule)) {
                $key = map_theme_lower((string)$rule['image']);
                if (!isset($imageOrdinalByName[$key])) {
                    map_theme_fail('Текстура «' . $rule['image'] . '» не найдена ни в карте, ни в теме.');
                }
                $newImage = $imageOrdinalByName[$key];
                $oldImage = $layer['image'];
                if ($newImage !== $oldImage) {
                    $offset = $layer['kind'] === 'tiles' ? 52 : 24;
                    $payload = map_theme_payload_put_u32($payload, $offset, $newImage);
                    $oldName = $imagesByOrdinal[$oldImage]['name'] ?? null;
                    $newName = $imagesByOrdinal[$newImage]['name'] ?? (string)$rule['image'];
                    $changes[] = [
                        'kind' => 'layer.image',
                        'group' => $layer['groupName'],
                        'layer' => $layer['name'],
                        'from' => $oldName,
                        'to' => $newName,
                    ];
                }
            }

            if (array_key_exists('color', $rule) && $layer['kind'] === 'tiles') {
                $color = map_theme_int_to_rgba($rule['color']);
                $old = map_theme_int_to_rgba($layer['color'] ?? [255, 255, 255, 255]);
                if ($color !== $old) {
                    foreach ([28, 32, 36, 40] as $i => $offset) {
                        $payload = map_theme_payload_put_u32($payload, $offset, $color[$i]);
                    }
                    $changes[] = [
                        'kind' => 'layer.color',
                        'group' => $layer['groupName'],
                        'layer' => $layer['name'],
                        'from' => map_theme_rgba_text($old),
                        'to' => map_theme_rgba_text($color),
                        'rgba' => $color,
                    ];
                }
            }

            if ((array_key_exists('color', $rule) || array_key_exists('quadColors', $rule)) && $layer['kind'] === 'quads') {
                $uniformTint = map_theme_int_to_rgba($rule['color'] ?? [255, 255, 255, 255]);
                $hasQuadColors = array_key_exists('quadColors', $rule);
                // Vertex colours either multiply the stored RGBA like a uniform
                // tint (default) or overwrite it when the rule asks for replace.
                $quadReplace = $hasQuadColors && ($rule['quadColorsMode'] ?? 'tint') === 'replace';
                $vertexTints = $hasQuadColors
                    ? array_map('map_theme_int_to_rgba', $rule['quadColors'])
                    : array_fill(0, 4, $uniformTint);
                $dataIndex = $layer['dataIndex'];
                $numQuads = (int)$layer['numQuads'];
                if ($dataIndex >= 0 && $numQuads > 0 && isset($model['raw'][$dataIndex])) {
                    $plain = map_theme_raw_plain($model, $dataIndex);
                    if (strlen($plain) !== $numQuads * 152) {
                        map_theme_fail('Данные квадов слоя «' . $layer['name'] . '» повреждены.');
                    }
                    $changed = false;
                    $out = $plain;
                    for ($q = 0; $q < $numQuads; $q++) {
                        $base = $q * 152;
                        for ($c = 0; $c < 4; $c++) {
                            $tint = $vertexTints[$c] ?? $uniformTint;
                            $colorBase = $base + 40 + $c * 16;
                            $components = [];
                            for ($k = 0; $k < 4; $k++) {
                                $value = ddnet_u32($out, $colorBase + $k * 4) & 0xff;
                                $components[$k] = $value;
                            }
                            $next = $quadReplace
                                ? $tint
                                : [
                                    (int)round($components[0] * $tint[0] / 255),
                                    (int)round($components[1] * $tint[1] / 255),
                                    (int)round($components[2] * $tint[2] / 255),
                                    (int)round($components[3] * $tint[3] / 255),
                                ];
                            if ($next !== $components) {
                                $changed = true;
                                for ($k = 0; $k < 4; $k++) {
                                    $out = substr_replace($out, pack('V', $next[$k] & 0xffffffff), $colorBase + $k * 4, 4);
                                }
                            }
                        }
                    }
                    if ($changed) {
                        map_theme_raw_set($model, $dataIndex, $out);
                        $allowedRaw[$dataIndex] = true;
                        $changes[] = [
                            'kind' => $hasQuadColors ? ($quadReplace ? 'layer.quad_colors' : 'layer.quad_tint') : 'layer.tint',
                            'group' => $layer['groupName'],
                            'layer' => $layer['name'],
                            'to' => $hasQuadColors
                                ? array_map('map_theme_rgba_text', $vertexTints)
                                : map_theme_rgba_text($uniformTint),
                            'rgba' => $hasQuadColors ? $vertexTints : $uniformTint,
                        ];
                    }
                }
            }

            $model['types'][$typeIdx]['items'][$itemIdx]['payload'] = $payload;
        }
    }

    return ['changes' => $changes, 'warnings' => $warnings, 'allowed_raw' => $allowedRaw];
}

/** @param array<string,mixed> $rule */
function map_theme_rule_matches_layer(array $rule, array $layer): bool
{
    if (isset($rule['type'])) {
        if ((string)$rule['type'] !== $layer['kind']) {
            return false;
        }
    }
    if (array_key_exists('group', $rule) && !map_theme_pattern_matches((string)$rule['group'], (string)$layer['groupName'])) {
        return false;
    }
    if (array_key_exists('layerOrdinal', $rule) && (int)$rule['layerOrdinal'] !== (int)$layer['ordinal']) {
        return false;
    }
    if (array_key_exists('layer', $rule) && !map_theme_pattern_matches((string)$rule['layer'], (string)$layer['name'])) {
        return false;
    }
    return true;
}

// ── Appearance-only assertion ────────────────────────────────────────────────

/**
 * Verify that a theme application changed only appearance fields: item
 * payloads differ only in whitelisted field ranges, new items are IMAGE items,
 * and only allowed raw blocks were added or changed.
 *
 * @param array<int,bool> $allowedRaw raw indices allowed to differ (theme-changed / appended)
 * @param array<int,bool> $allowPlayRaw gameplay raw indices allowed to differ (transplanted from current)
 */
function map_theme_assert_appearance_only(array $before, array $after, array $allowedRaw, array $allowPlayRaw = []): void
{
    $beforeTypes = [];
    foreach ($before['types'] as $t) {
        $beforeTypes[$t['type']] = $t;
    }
    $afterTypes = [];
    foreach ($after['types'] as $t) {
        $afterTypes[$t['type']] = $t;
    }
    foreach ($beforeTypes as $type => $t) {
        if (!isset($afterTypes[$type])) {
            map_theme_fail('Тема удалила тип элементов карты; изменение отклонено.');
        }
        $beforeCount = count($t['items']);
        $afterCount = count($afterTypes[$type]['items']);
        if ($afterCount < $beforeCount) {
            map_theme_fail('Тема удалила элементы карты; изменение отклонено.');
        }
        if ($afterCount > $beforeCount && $type !== 2) {
            map_theme_fail('Тема добавила посторонние элементы карты; изменение отклонено.');
        }
        if ($afterCount > $beforeCount + MAP_THEME_MAX_IMAGES) {
            map_theme_fail('Тема добавила слишком много изображений.');
        }
        for ($i = 0; $i < $beforeCount; $i++) {
            $old = $t['items'][$i];
            $new = $afterTypes[$type]['items'][$i];
            if ($old['id'] !== $new['id']) {
                map_theme_fail('Тема изменила идентификатор элемента карты; изменение отклонено.');
            }
            if (map_theme_payloads_equal($old['payload'], $new['payload'])) {
                continue;
            }
            map_theme_assert_payload_change_allowed($type, $old['payload'], $new['payload']);
        }
        if ($type === 2) {
            $seenIds = [];
            foreach ($t['items'] as $item) {
                $seenIds[$item['id']] = true;
            }
            for ($i = $beforeCount; $i < $afterCount; $i++) {
                $added = $afterTypes[$type]['items'][$i];
                if (isset($seenIds[$added['id']])) {
                    map_theme_fail('Тема добавила изображение с занятым идентификатором.');
                }
                $seenIds[$added['id']] = true;
                $payload = $added['payload'];
                if (!in_array(strlen($payload), [24, 28], true)) {
                    map_theme_fail('Тема добавила изображение неверного формата.');
                }
                if (ddnet_i32($payload, 0) !== 1 && ddnet_i32($payload, 0) !== 2) {
                    map_theme_fail('Тема добавила изображение неверной версии.');
                }
                if (ddnet_i32($payload, 4) < 1 || ddnet_i32($payload, 8) < 1) {
                    map_theme_fail('Тема добавила изображение без размеров.');
                }
                if (ddnet_i32($payload, 12) !== 0) {
                    map_theme_fail('Тема добавила внешнее изображение; изменение отклонено.');
                }
                $dataIndex = ddnet_i32($payload, 20);
                $nameIndex = ddnet_i32($payload, 16);
                if ($dataIndex < count($before['raw']) || !isset($allowedRaw[$dataIndex])) {
                    map_theme_fail('Тема добавила изображение с посторонним блоком данных.');
                }
                if ($nameIndex < count($before['raw']) || !isset($allowedRaw[$nameIndex])) {
                    map_theme_fail('Тема добавила изображение с посторонним блоком имени.');
                }
            }
        }
    }
    foreach ($afterTypes as $type => $t) {
        if (!isset($beforeTypes[$type])) {
            map_theme_fail('Тема добавила посторонний тип элементов карты; изменение отклонено.');
        }
    }

    $beforeRaw = count($before['raw']);
    $afterRaw = count($after['raw']);
    if ($afterRaw < $beforeRaw) {
        map_theme_fail('Тема удалила блоки данных карты; изменение отклонено.');
    }
    for ($i = 0; $i < $beforeRaw; $i++) {
        $oldHash = map_theme_raw_fingerprint($before, $i);
        $newHash = map_theme_raw_fingerprint($after, $i);
        if ($oldHash === $newHash) {
            continue;
        }
        if (isset($allowPlayRaw[$i])) {
            continue;
        }
        if (!isset($allowedRaw[$i])) {
            map_theme_fail('Тема изменила посторонний блок данных карты (#' . $i . '); изменение отклонено.');
        }
    }
    for ($i = $beforeRaw; $i < $afterRaw; $i++) {
        if (!isset($allowedRaw[$i])) {
            map_theme_fail('Тема добавила посторонний блок данных карты; изменение отклонено.');
        }
    }
}

function map_theme_payloads_equal(string $a, string $b): bool
{
    return $a === $b;
}

/**
 * Every byte that differs between two payloads of the same item must fall into
 * the allowed field ranges for that item type.
 */
function map_theme_assert_payload_change_allowed(int $type, string $old, string $new): void
{
    if (strlen($old) !== strlen($new)) {
        map_theme_fail('Тема изменила размер элемента карты; изменение отклонено.');
    }
    $allowedRanges = match ($type) {
        2 => [[4, 16], [20, 28]],        // IMAGE: width, height, external, imageData (and MustBe1@24 for v2)
        4 => [[4, 20]],                  // GROUP: offsetX/Y, parallaxX/Y
        5 => map_theme_layer_allowed_ranges($old),
        default => [],
    };
    $length = strlen($old);
    for ($offset = 0; $offset < $length; $offset++) {
        if ($old[$offset] === $new[$offset]) {
            continue;
        }
        $allowed = false;
        foreach ($allowedRanges as [$from, $to]) {
            if ($offset >= $from && $offset < $to) {
                $allowed = true;
                break;
            }
        }
        if (!$allowed) {
            map_theme_fail('Тема изменила посторонние поля элемента карты; изменение отклонено.');
        }
    }
}

/** @return list<array{0:int,1:int}> */
function map_theme_layer_allowed_ranges(string $payload): array
{
    $layerType = ddnet_i32($payload, 4);
    if ($layerType === 2) {
        // Tiles: colour RGBA (28..44) and image index (52..56).
        return [[28, 44], [52, 56]];
    }
    if ($layerType === 3) {
        // Quads: image index (24..28).
        return [[24, 28]];
    }
    return [];
}

// ── Baseline / current orchestration ─────────────────────────────────────────

/**
 * Apply (or clear, when $theme is null) a theme on top of the baseline and
 * transplant gameplay raw blocks from the current map file.
 *
 * Returns the new file bytes and the report. `baseline_reset` is true when the
 * current file is not compatible with the stored baseline (it then becomes the
 * new baseline).
 *
 * @param array<string,mixed>|null $theme normalized theme or null for restore
 * @param callable(string):array{width:int,height:int,rgba:string} $pngLoader
 * @return array{bytes:string,changes:list<array<string,mixed>>,warnings:list<string>,baseline_bytes:string,baseline_reset:bool,gameplay_preserved:bool,gameplay_changed:bool}
 */
/** Remove selected visual layers/groups after appearance edits, preserving all gameplay layers. */
function map_theme_remove_visual_exclusions(array &$model, array $excludeGroups, array $excludeLayers): int
{
    $desc = map_theme_describe_map($model);
    $requestedGroups = array_fill_keys(array_map('intval', $excludeGroups), true);
    $excludeGroups = [];
    foreach ($requestedGroups as $ordinal => $_) {
        if (isset($desc['groups'][$ordinal]) && !isset($desc['gameplay_groups'][$ordinal])) $excludeGroups[$ordinal] = true;
    }
    $excludeLayers = array_fill_keys(array_map('intval', $excludeLayers), true);
    if (!$excludeGroups && !$excludeLayers) return 0;
    $removed = [];
    foreach ($desc['layers'] as $ordinal => $layer) {
        if (!$layer['isVisual']) continue;
        if (isset($excludeLayers[$ordinal]) || ($layer['groupOrdinal'] !== null && isset($excludeGroups[(int)$layer['groupOrdinal']]))) {
            $removed[$ordinal] = true;
        }
    }
    if (!$removed) return 0;
    $layerTypeIdx = map_theme_type_index($model, 5);
    if ($layerTypeIdx === null) return 0;
    $oldLayers = $model['types'][$layerTypeIdx]['items'];
    $oldToNew = [];
    $newLayers = [];
    foreach ($oldLayers as $ordinal => $item) {
        if (isset($removed[$ordinal])) continue;
        $oldToNew[$ordinal] = count($newLayers);
        $newLayers[] = ['id' => count($newLayers), 'payload' => (string)$item['payload']];
    }
    $model['types'][$layerTypeIdx]['items'] = $newLayers;
    $groupTypeIdx = map_theme_type_index($model, 4);
    if ($groupTypeIdx !== null) {
        $newGroups = [];
        foreach ($model['types'][$groupTypeIdx]['items'] as $groupOrdinal => $item) {
            $group = $desc['groups'][$groupOrdinal] ?? null;
            if ($group === null || isset($excludeGroups[$groupOrdinal])) continue;
            $start = (int)$group['startLayer']; $count = (int)$group['numLayers'];
            $kept = [];
            for ($i = 0; $i < $count; $i++) if (isset($oldToNew[$start + $i])) $kept[] = $oldToNew[$start + $i];
            if ($count > 0 && !$kept) continue;
            $payload = (string)$item['payload'];
            if ($count > 0) {
                // Group ranges remain contiguous under layer deletion. Guard malformed ranges conservatively.
                if ($kept && $kept !== range($kept[0], $kept[0] + count($kept) - 1)) continue;
                $payload = map_theme_payload_put_u32($payload, 20, $kept[0]);
                $payload = map_theme_payload_put_u32($payload, 24, count($kept));
            }
            $newGroups[] = ['id' => count($newGroups), 'payload' => $payload];
        }
        $model['types'][$groupTypeIdx]['items'] = $newGroups;
    }
    return count($removed);
}

/** Remove named map resources and repair all references to their new ordinals. */
function map_theme_remove_resource_exclusions(array &$model, array $excludeImages, array $excludeSounds, array $excludeAnimations): array
{
    $counts = ['images' => 0, 'sounds' => 0, 'animations' => 0, 'layers' => 0, 'animation_names' => [], 'color_env_cleared' => 0];
    $desc = map_theme_describe_map($model);
    $imageSet = array_fill_keys(array_map('intval', $excludeImages), true);
    $protectedImages = [];
    $dependentLayers = [];
    foreach ($desc['layers'] as $layer) {
        $image = (int)($layer['image'] ?? -1);
        if ($image < 0 || !isset($imageSet[$image])) continue;
        if (!$layer['isVisual']) $protectedImages[$image] = true;
        else $dependentLayers[] = (int)$layer['ordinal'];
    }
    if ($dependentLayers) $counts['layers'] += map_theme_remove_visual_exclusions($model, [], $dependentLayers);

    $imageTypeIdx = map_theme_type_index($model, 2);
    if ($imageTypeIdx !== null && $imageSet) {
        $imageMap = [];
        $newImages = [];
        foreach ($model['types'][$imageTypeIdx]['items'] as $ordinal => $item) {
            if (isset($imageSet[$ordinal]) && !isset($protectedImages[$ordinal])) {
                $counts['images']++;
                continue;
            }
            $imageMap[$ordinal] = count($newImages);
            $item['id'] = count($newImages);
            $newImages[] = $item;
        }
        $model['types'][$imageTypeIdx]['items'] = $newImages;
        $layerTypeIdx = map_theme_type_index($model, 5);
        if ($layerTypeIdx !== null) {
            foreach ($model['types'][$layerTypeIdx]['items'] as &$item) {
                $payload = (string)$item['payload'];
                if (strlen($payload) < 12) continue;
                $type = ddnet_i32($payload, 4);
                $offset = $type === 2 ? 52 : ($type === 3 ? 24 : -1);
                if ($offset < 0 || strlen($payload) < $offset + 4) continue;
                $oldImage = ddnet_i32($payload, $offset);
                if ($oldImage < 0) continue;
                $newImage = $imageMap[$oldImage] ?? -1;
                $item['payload'] = map_theme_payload_put_u32($payload, $offset, $newImage);
            }
            unset($item);
        }
    }

    $soundSet = array_fill_keys(array_map('intval', $excludeSounds), true);
    $soundTypeIdx = map_theme_type_index($model, 7);
    if ($soundTypeIdx !== null && $soundSet) {
        $soundMap = [];
        $newSounds = [];
        foreach ($model['types'][$soundTypeIdx]['items'] as $ordinal => $item) {
            if (isset($soundSet[$ordinal])) { $counts['sounds']++; continue; }
            $soundMap[$ordinal] = count($newSounds);
            $item['id'] = count($newSounds);
            $newSounds[] = $item;
        }
        $model['types'][$soundTypeIdx]['items'] = $newSounds;
        // Sound layers keep their sound ordinal in the layer item (m_Sound at
        // offset 24, LAYERTYPE_SOUNDS=9 and the deprecated type 8). Removing
        // an item shifts the remaining ordinals, so every reference must be
        // rewritten — cleared to -1 when its sound was excluded — or the layer
        // silently binds to whatever sound now sits at the old index.
        $soundLayerTypeIdx = map_theme_type_index($model, 5);
        if ($soundLayerTypeIdx !== null) {
            foreach ($model['types'][$soundLayerTypeIdx]['items'] as &$soundLayerItem) {
                $layerPayload = (string)$soundLayerItem['payload'];
                if (strlen($layerPayload) < 28) continue;
                $layerKind = ddnet_i32($layerPayload, 4);
                if ($layerKind !== 9 && $layerKind !== 8) continue;
                $oldSound = ddnet_i32($layerPayload, 24);
                if ($oldSound < 0) continue;
                $newSound = $soundMap[$oldSound] ?? -1;
                if ($newSound === $oldSound) continue;
                $soundLayerItem['payload'] = map_theme_payload_put_u32($layerPayload, 24, $newSound);
            }
            unset($soundLayerItem);
        }
    }

    $animationSet = array_fill_keys(array_map('intval', $excludeAnimations), true);
    $envelopeTypeIdx = map_theme_type_index($model, 3);
    if ($envelopeTypeIdx !== null && $animationSet) {
        $desc = map_theme_describe_map($model);
        if ($desc['has_extended_items']) map_theme_fail('Нельзя исключить отдельные анимации: карта использует расширенные элементы анимации.');
        $pointTypeIdx = map_theme_type_index($model, 6);
        // Real maps keep every point in one packed item; flatten it so envelope
        // ranges (start/num are flat point indices) resolve against the true
        // point count instead of the item count.
        $oldPoints = $pointTypeIdx !== null ? map_theme_split_envpoints($model['types'][$pointTypeIdx]['items']) : [];
        $newPoints = [];
        $envelopeMap = [];
        $newEnvelopes = [];
        foreach ($model['types'][$envelopeTypeIdx]['items'] as $ordinal => $item) {
            if (isset($animationSet[$ordinal])) {
                $counts['animations']++;
                // Remember which animations were stripped so the change log can
                // name them instead of only counting them.
                $strippedName = map_theme_envelope_name((string)$item['payload']);
                if ($strippedName !== '') $counts['animation_names'][] = $strippedName;
                continue;
            }
            $payload = (string)$item['payload'];
            if (strlen($payload) >= 16) {
                $start = ddnet_i32($payload, 8); $num = ddnet_i32($payload, 12);
                if ($start >= 0 && $num >= 0 && $start + $num <= count($oldPoints)) {
                    $newStart = count($newPoints);
                    for ($point = $start; $point < $start + $num; $point++) {
                        $pointItem = $oldPoints[$point];
                        $pointItem['id'] = count($newPoints);
                        $newPoints[] = $pointItem;
                    }
                    $payload = map_theme_payload_put_u32($payload, 8, $newStart);
                    $payload = map_theme_payload_put_u32($payload, 12, $num);
                    $item['payload'] = $payload;
                }
            }
            $newOrdinal = count($newEnvelopes);
            $envelopeMap[$ordinal] = $newOrdinal;
            $item['id'] = $newOrdinal;
            $newEnvelopes[] = $item;
        }
        $model['types'][$envelopeTypeIdx]['items'] = $newEnvelopes;
        if ($pointTypeIdx !== null) $model['types'][$pointTypeIdx]['items'] = $newPoints;
        $desc = map_theme_describe_map($model);
        foreach ($desc['layers'] as $layer) {
            if (($layer['kind'] ?? '') !== 'quads' || (int)$layer['dataIndex'] < 0) continue;
            $rawIndex = (int)$layer['dataIndex'];
            try { $plain = map_theme_raw_plain($model, $rawIndex); } catch (Throwable) { continue; }
            $quadCount = max(0, (int)$layer['numQuads']);
            if ($quadCount === 0 || strlen($plain) < $quadCount * 152) continue;
            [$plain, $changed, $colorCleared] = map_theme_remap_quad_envelopes(
                $plain, $quadCount, static fn(int $old): int => $envelopeMap[$old] ?? -1);
            if ($colorCleared > 0) $counts['color_env_cleared'] += $colorCleared;
            if ($changed) map_theme_raw_set($model, $rawIndex, $plain);
        }

        // Tilemap colour envelopes live in the layer item itself (offset 44),
        // not in the quad raw data. Removing envelopes shifts the remaining
        // ordinals, so tile references must be rewritten too — otherwise a
        // tile layer silently binds to whatever animation now sits at its old
        // index, or to a removed one.
        $layerTypeIdx = map_theme_type_index($model, 5);
        if ($layerTypeIdx !== null) {
            foreach ($model['types'][$layerTypeIdx]['items'] as &$layerItem) {
                $layerPayload = (string)$layerItem['payload'];
                if (strlen($layerPayload) < 52 || ddnet_i32($layerPayload, 4) !== 2) continue; // type 2 = tiles
                $oldColorEnv = ddnet_i32($layerPayload, MAP_TILES_COLOR_ENV_OFFSET);
                if ($oldColorEnv < 0) continue;
                $newColorEnv = $envelopeMap[$oldColorEnv] ?? -1;
                if ($newColorEnv === $oldColorEnv) continue;
                if ($newColorEnv < 0) $counts['color_env_cleared']++;
                $layerItem['payload'] = map_theme_payload_put_u32($layerPayload, MAP_TILES_COLOR_ENV_OFFSET, $newColorEnv);
            }
            unset($layerItem);
        }
    }
    $model['types'] = array_values(array_filter($model['types'], static fn(array $type): bool => count($type['items']) > 0));
    return $counts;
}

function map_theme_build(string $currentBytes, ?string $baselineBytes, ?array $theme, callable $pngLoader, array $excludeGroups = [], array $excludeLayers = [], array $plugins = [], array $excludeAssets = [], bool $preserveCurrentGameplay = true): array
{
    $rollbackBaselineBytes = $baselineBytes ?? $currentBytes;
    $currentModel = map_theme_model_read($currentBytes);
    $sourceBytes = $baselineBytes ?? $currentBytes;
    $baselineReset = false;
    $useBaseline = false;
    if ($baselineBytes !== null) {
        try {
            $sourceModel = map_theme_model_read($baselineBytes);
            $useBaseline = map_theme_gameplay_raw_indices($sourceModel) === map_theme_gameplay_raw_indices($currentModel);
            $baselineReset = !$useBaseline;
        } catch (Throwable) {
            $baselineReset = true;
        }
    }
    if (!$useBaseline) {
        $sourceBytes = $currentBytes;
        $baselineBytes = $currentBytes;
    }

    $sourceModel = map_theme_model_read($sourceBytes);
    $originalDesc = map_theme_describe_map($sourceModel);
    $imageExclusions = (array)($excludeAssets['images'] ?? []);
    $selectedImages = array_fill_keys(array_map('intval', $imageExclusions), true);
    foreach ($originalDesc['layers'] as $layer) {
        if (!$layer['isVisual'] || !isset($selectedImages[(int)$layer['image']])) continue;
        $excludeLayers[] = (int)$layer['ordinal'];
    }
    $excludeLayers = array_values(array_unique(array_map('intval', $excludeLayers)));
    $originalToCurrent = [];
    $selectedGroups = array_fill_keys(array_map('intval', $excludeGroups), true);
    $selectedLayers = array_fill_keys($excludeLayers, true);
    foreach ($originalDesc['layers'] as $ordinal => $layer) {
        if ($layer['isVisual'] && isset($selectedImages[(int)($layer['image'] ?? -1)])) $selectedLayers[$ordinal] = true;
    }
    $excludeLayers = array_keys($selectedLayers);
    foreach ($originalDesc['layers'] as $ordinal => $layer) {
        $groupOrdinal = $layer['groupOrdinal'] === null ? null : (int)$layer['groupOrdinal'];
        $exclude = $theme !== null && $layer['isVisual'] && (
            isset($selectedLayers[$ordinal]) ||
            ($groupOrdinal !== null && isset($selectedGroups[$groupOrdinal]) && !isset($originalDesc['gameplay_groups'][$groupOrdinal]))
        );
        if (!$exclude) $originalToCurrent[$ordinal] = count($originalToCurrent);
    }
    $excludedLayersRemoved = 0;
    $excludedAssetsRemoved = ['images' => 0, 'sounds' => 0, 'animations' => 0];
    $excludedAnimationNames = [];
    $colorEnvCleared = 0;
    if ($theme !== null) {
        $excludedLayersRemoved = map_theme_remove_visual_exclusions($sourceModel, $excludeGroups, $excludeLayers);
        $assetCounts = map_theme_remove_resource_exclusions($sourceModel, $imageExclusions, (array)($excludeAssets['sounds'] ?? []), (array)($excludeAssets['animations'] ?? []));
        $excludedLayersRemoved += $assetCounts['layers'];
        $excludedAssetsRemoved = ['images' => $assetCounts['images'], 'sounds' => $assetCounts['sounds'], 'animations' => $assetCounts['animations']];
        $excludedAnimationNames = (array)($assetCounts['animation_names'] ?? []);
        $colorEnvCleared = (int)($assetCounts['color_env_cleared'] ?? 0);
        $sourceBytes = map_theme_model_write($sourceModel);
    }
    // Protect every image still present in the pristine baseline after
    // exclusions. Plugin-to-plugin name priority may replace earlier imported
    // assets, but must never rewrite a texture used by the base map. Without a
    // theme nothing was excluded and the original describe is still current.
    $baselineAssets = $theme === null ? $originalDesc : map_theme_describe_map($sourceModel);
    $protectedImageCount = count($baselineAssets['images']);
    $protectedEnvelopeCount = count($baselineAssets['animations']);
    foreach (array_reverse($plugins) as $priorityIndex => $plugin) {
        $position = (string)$plugin['position'];
        $layerOrdinal = $plugin['layerOrdinal'] ?? null;
        if ($position === 'above' || $position === 'below') {
            $anchor = (int)$layerOrdinal;
            if (isset($originalToCurrent[$anchor])) {
                $layerOrdinal = $originalToCurrent[$anchor];
            } elseif ($position === 'above') {
                $previous = array_filter(array_keys($originalToCurrent), static fn(int $i): bool => $i < $anchor);
                if ($previous) $layerOrdinal = $originalToCurrent[max($previous)];
                else { $position = 'bottom'; $layerOrdinal = null; }
            } else {
                $next = array_filter(array_keys($originalToCurrent), static fn(int $i): bool => $i > $anchor);
                if ($next) $layerOrdinal = $originalToCurrent[min($next)];
                else { $position = 'top'; $layerOrdinal = null; }
            }
        }
        $replaceNamedAssets = $priorityIndex === count($plugins) - 1;
        $merged = map_template_apply_bytes($sourceBytes, (string)$plugin['sourceBytes'], $position, $layerOrdinal, $replaceNamedAssets, $protectedImageCount, $protectedEnvelopeCount, count($baselineAssets['sounds']));
        $sourceBytes = $merged['bytes'];
        $insertAt = (int)$merged['info']['insert_at'];
        $inserted = (int)$merged['info']['layers_inserted'];
        foreach ($originalToCurrent as $originalOrdinal => $currentOrdinal) {
            if ($currentOrdinal >= $insertAt) $originalToCurrent[$originalOrdinal] += $inserted;
        }
    }
    $baselineModel = map_theme_model_read($sourceBytes);

    $changes = [];
    $warnings = [];
    $allowedRaw = [];
    /** @var array<string,mixed> $target */
    $target = $baselineModel;
    if ($theme !== null) {
        // Theme layerOrdinal selectors are authored against the baseline map.
        // Template plugins insert layers before/after those baseline layers, so
        // applying the original ordinal directly can recolor or replace a
        // different (often unrelated quad) layer. Translate baseline ordinals
        // through the same insertion map used for plugin anchors. If a selected
        // baseline layer was excluded, map it to an impossible ordinal rather
        // than accidentally matching an inserted template layer.
        $themeForMergedMap = $theme;
        foreach ($themeForMergedMap['rules'] as &$rule) {
            if (!array_key_exists('layerOrdinal', $rule)) continue;
            $baselineOrdinal = (int)$rule['layerOrdinal'];
            $rule['layerOrdinal'] = $originalToCurrent[$baselineOrdinal] ?? -1;
        }
        unset($rule);
        $result = map_theme_apply_model($target, $themeForMergedMap, $pngLoader, [], []);
        $changes = $result['changes'];
        $warnings = $result['warnings'];
        $allowedRaw = $result['allowed_raw'];
        map_theme_assert_appearance_only($baselineModel, $target, $allowedRaw);
    }

    // Transplant gameplay raw blocks from the current file (tile edits made
    // after the theme was applied must survive).
    $gameplayPreserved = true;
    $gameplayChanged = false;
    if ($preserveCurrentGameplay && $useBaseline && $currentBytes !== $baselineBytes) {
        $gameplayIndices = map_theme_gameplay_raw_indices($baselineModel);
        $playAllowed = [];
        foreach ($gameplayIndices as $index) {
            if (!isset($target['raw'][$index], $currentModel['raw'][$index], $baselineModel['raw'][$index])) {
                continue;
            }
            $baseHash = map_theme_raw_content_hash($baselineModel, $index);
            $currentHash = map_theme_raw_content_hash($currentModel, $index);
            if ($baseHash === $currentHash) {
                continue;
            }
            $target['raw'][$index] = [
                'c' => (string)$currentModel['raw'][$index]['c'],
                'usize' => (int)$currentModel['raw'][$index]['usize'],
                'p' => null,
                'dirty' => false,
            ];
            $playAllowed[$index] = true;
            $gameplayChanged = true;
        }
        if ($playAllowed) {
            map_theme_assert_appearance_only($baselineModel, $target, $allowedRaw, $playAllowed);
        }
    }

    if ($excludedLayersRemoved) $changes[] = ['kind' => 'layers.excluded', 'count' => $excludedLayersRemoved];
    foreach ($excludedAssetsRemoved as $kind => $count) {
        if (!$count) continue;
        $change = ['kind' => $kind . '.excluded', 'count' => $count];
        if ($kind === 'animations' && $excludedAnimationNames) $change['names'] = $excludedAnimationNames;
        $changes[] = $change;
    }
    if ($colorEnvCleared) $changes[] = ['kind' => 'color_env.cleared', 'count' => $colorEnvCleared];

    // A pure revert with no newer gameplay edits can restore the original bytes
    // verbatim. This avoids needless recompression and proves the baseline is
    // never rewritten as part of restoring a style.
    $bytes = ($theme === null && $useBaseline && !$gameplayChanged)
        ? (string)$baselineBytes
        : map_theme_model_write($target);
    ddnet_parse_header($bytes, MAP_THEME_MAX_BYTES);
    return [
        'bytes' => $bytes,
        'changes' => $changes,
        'warnings' => $warnings,
        'baseline_bytes' => (string)$rollbackBaselineBytes,
        'baseline_reset' => $baselineReset,
        'gameplay_preserved' => $gameplayPreserved,
        'gameplay_changed' => $gameplayChanged,
        'excluded_layers_removed' => $excludedLayersRemoved,
        'excluded_assets_removed' => $excludedAssetsRemoved,
        'excluded_animation_names' => $excludedAnimationNames,
        'color_env_cleared' => $colorEnvCleared,
    ];
}

// ── State, locks, backups, atomic writes ─────────────────────────────────────

/** Acquire the per-map advisory lock shared with api/map-edit.php. */
function map_theme_lock(string $lockDir, string $file)
{
    if (!is_dir($lockDir) && !@mkdir($lockDir, 0700, true) && !is_dir($lockDir)) {
        throw new EditorUserError('Не удалось создать папку блокировок карты.');
    }
    if (!is_file($lockDir . '/.htaccess')) {
        @file_put_contents($lockDir . '/.htaccess', "Require all denied\n");
    }
    $lockPath = $lockDir . '/' . hash('sha256', $file) . '.lock';
    $lock = @fopen($lockPath, 'c');
    if (!is_resource($lock) || !flock($lock, LOCK_EX)) {
        throw new EditorUserError('Не удалось заблокировать карту.');
    }
    return $lock;
}

function map_theme_unlock($lock): void
{
    if (is_resource($lock)) {
        @flock($lock, LOCK_UN);
        @fclose($lock);
    }
}

function map_theme_backup(string $backupDir, int $worldId, string $relative, string $bytes): string
{
    if (!is_dir($backupDir) && !@mkdir($backupDir, 0700, true) && !is_dir($backupDir)) {
        throw new EditorUserError('Не удалось создать папку резервных копий карты.');
    }
    if (!is_file($backupDir . '/.htaccess')) {
        @file_put_contents($backupDir . '/.htaccess', "Require all denied\n");
    }
    $safeName = preg_replace('/[^A-Za-z0-9_.-]+/', '_', basename($relative)) ?: 'world.map';
    $path = $backupDir . '/' . $worldId . '-' . gmdate('Ymd-His') . '-' . bin2hex(random_bytes(4)) . '-' . $safeName . '.bak';
    if (!@file_put_contents($path, $bytes, LOCK_EX)) {
        throw new EditorUserError('Не удалось создать резервную копию — карта не сохранена.');
    }
    @chmod($path, 0600);
    return $path;
}

function map_theme_prune_backups(string $backupDir, int $worldId, int $keep = 10): void
{
    $backups = glob($backupDir . '/' . $worldId . '-*.bak') ?: [];
    usort($backups, static fn($a, $b) => (filemtime($b) ?: 0) <=> (filemtime($a) ?: 0));
    foreach (array_slice($backups, $keep) as $stale) {
        @unlink($stale);
    }
}

/** Write the map atomically: temp file in the same folder, then rename(). */
function map_theme_atomic_replace(string $file, string $bytes): void
{
    $temp = @tempnam(dirname($file), '.map-theme-');
    if (!is_string($temp)) {
        throw new EditorUserError('Не удалось подготовить временный файл карты.');
    }
    $mode = @fileperms($file);
    $group = @filegroup($file);
    if (!@file_put_contents($temp, $bytes, LOCK_EX) || @filesize($temp) !== strlen($bytes)) {
        @unlink($temp);
        throw new EditorUserError('Не удалось записать временный файл карты.');
    }
    if ($group !== false) {
        @chgrp($temp, $group);
    }
    if ($mode !== false) {
        @chmod($temp, $mode & 0777);
    }
    if (!@rename($temp, $file)) {
        @unlink($temp);
        throw new EditorUserError('Не удалось атомарно заменить файл карты.');
    }
}
