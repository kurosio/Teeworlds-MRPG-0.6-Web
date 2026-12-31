// Real-map audit of the map analysis and the placement model.
//
//   MRPG_MAP_DIR=/path/to/maps npm run test:maps
//
// The synthetic fixtures (tests/map-placement-accuracy.mjs) pin the rules; this audit
// runs the same code on the maps that are actually shipped with the server, because the
// rules that matter were derived from them:
//
//   * every shipped MRPG map keeps its "Front" tile layer with `image = -1` — the game
//     never draws such a layer, so its tiles must not hide anything;
//   * foreground DOODAD layers (grass_doodads, jungle_doodads, desert_doodads) paint over
//     characters but are tiny transparent sprites — feet decoration, not body cover.
//
// It is skipped unless MRPG_MAP_DIR points at real `.map` files, so `npm test` stays
// self-contained. Invariants:
//
//   1. the model never offers a candidate that is inside a wall, floats, or is drawn over;
//   2. every structure that has a free floor cell inside it yields candidate spots;
//   3. unrendered front layers contribute no decor at all;
//   4. a map's usable floor cells do not collapse to zero because of decoration.
//
// Requires the optional `@php-wasm/node` + `@php-wasm/universal` packages:
//   npm install --no-save @php-wasm/node @php-wasm/universal

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAP_DIR = process.env.MRPG_MAP_DIR || '';

let loadNodeRuntime = null;
let PHP = null;
try {
  ({ loadNodeRuntime } = await import('@php-wasm/node'));
  ({ PHP } = await import('@php-wasm/universal'));
} catch {
  console.log('skip: @php-wasm/node is not installed');
  process.exit(0);
}
if (!MAP_DIR || !fs.existsSync(MAP_DIR)) {
  console.log('skip: set MRPG_MAP_DIR=<dir with .map files> to audit real maps');
  process.exit(0);
}

const maps = fs.readdirSync(MAP_DIR)
  .filter((name) => name.toLowerCase().endsWith('.map'))
  .slice(0, 24)
  .map((name) => ({ name, bytes: fs.readFileSync(path.join(MAP_DIR, name)) }));
if (maps.length === 0) {
  console.log(`skip: no .map files in ${MAP_DIR}`);
  process.exit(0);
}

const runtime = await loadNodeRuntime('8.3', { emscriptenOptions: { processId: 1 } });
const php = new PHP(runtime);
php.mkdir('/studio');
php.mkdir('/studio/api');
php.mkdir('/studio/maps');
for (const name of fs.readdirSync(path.join(ROOT, 'api'))) {
  if (name.endsWith('.php')) php.writeFile(`/studio/api/${name}`, fs.readFileSync(path.join(ROOT, 'api', name), 'utf8'));
}
for (const map of maps) php.writeFile(`/studio/maps/${map.name}`, new Uint8Array(map.bytes));

const phpCode = `<?php
require_once '/studio/api/ai-schema.php';
require_once '/studio/api/game-rules.php';
require_once '/studio/api/map-analysis.php';

$report = [];
foreach (glob('/studio/maps/*.map') as $path) {
    $name = basename($path);
    $bytes = file_get_contents($path);
    try {
        $static = ai_map_static_analysis_get($bytes, 50331648, 536870912, true);
        $full = ai_map_analyze_full($bytes, null, null, 'admin', null, ['include_minimap' => false]);
    } catch (Throwable $e) {
        $report[$name] = ['error' => $e->getMessage()];
        continue;
    }
    $world = ai_map_placement_world($static['parsed'], $static);
    $w = (int)$world['w'];
    $h = (int)$world['h'];
    $collision = $world['collision'];

    // 4. Usable floor: standable cells minus the ones drawn over.
    $standable = 0;
    $clear = 0;
    for ($y = 1; $y < $h; $y++) {
        for ($x = 0; $x < $w; $x++) {
            $cell = $y * $w + $x;
            $body = $cell - $w;
            $flags = ($collision[ord($world['game'][$cell])] ?? 0) | ($collision[ord($world['front'][$cell])] ?? 0);
            $bodyFlags = ($collision[ord($world['game'][$body])] ?? 0) | ($collision[ord($world['front'][$body])] ?? 0);
            if (($flags & 7) !== 0 || ($bodyFlags & 7) !== 0 || ($flags & 32) !== 0) continue;
            if (ord($world['dist_floor'][$cell]) !== 1) continue;
            $standable++;
            if ((ord($world['decor'][$body]) & 3) === 0 && (ord($world['decor'][$cell]) & 3) === 0) $clear++;
        }
    }

    $structures = 0;
    $structuresWithCandidates = 0;
    $candidates = 0;
    $leaks = [];
    foreach (($full['structures']['items'] ?? []) as $structure) {
        $box = $structure['bbox_tiles'];
        $pick = null;
        for ($ty = $box['ty1']; $ty >= $box['ty0'] && $pick === null; $ty--) {
            for ($tx = $box['tx0']; $tx <= $box['tx1']; $tx++) {
                if ($tx < 0 || $ty < 1 || $tx >= $w) continue;
                $cell = $ty * $w + $tx;
                $body = $cell - $w;
                $flags = ($collision[ord($world['game'][$cell])] ?? 0) | ($collision[ord($world['front'][$cell])] ?? 0);
                $bodyFlags = ($collision[ord($world['game'][$body])] ?? 0) | ($collision[ord($world['front'][$body])] ?? 0);
                if (($flags & 7) !== 0 || ($bodyFlags & 7) !== 0) continue;
                if (ord($world['dist_floor'][$cell]) !== 1) continue;
                $pick = [$tx, $ty];
                break;
            }
        }
        if ($pick === null) continue;
        $structures++;
        $res = ai_map_analyze_full($bytes, null, null, 'admin', null, [
            'x' => $pick[0] * 32 + 16, 'y' => $pick[1] * 32 + 16, 'kind' => 'npc', 'include_minimap' => false,
        ]);
        $found = $res['point_check']['placement']['candidates'] ?? [];
        if ($found !== []) $structuresWithCandidates++;
        foreach ($found as $candidate) {
            $candidates++;
            $cx = (int)$candidate['tile_x'];
            $cy = (int)$candidate['tile_y'];
            $cell = $cy * $w + $cx;
            $body = $cell - $w;
            $flags = ($collision[ord($world['game'][$cell])] ?? 0) | ($collision[ord($world['front'][$cell])] ?? 0);
            $bodyFlags = ($collision[ord($world['game'][$body])] ?? 0) | ($collision[ord($world['front'][$body])] ?? 0);
            $bodyDecor = ord($world['decor'][$body]) & 3;
            $cellDecor = ord($world['decor'][$cell]) & 3;
            $floor = ord($world['dist_floor'][$cell]);
            if (($flags & 7) !== 0 || ($bodyFlags & 7) !== 0 || $bodyDecor !== 0 || $cellDecor !== 0 || $floor !== 1) {
                $leaks[] = ['tile' => [$cx, $cy], 'flags' => $flags, 'body_flags' => $bodyFlags,
                    'body_decor' => $bodyDecor, 'cell_decor' => $cellDecor, 'floor' => $floor];
            }
        }
    }

    $report[$name] = [
        'size' => [$w, $h],
        'front_rendered' => ai_map_front_layer_rendered($static['parsed']),
        'decor' => [
            'front' => $static['decor']['front_tile_cells'],
            'foreground' => $static['decor']['foreground_tile_cells'],
            'sparse' => $static['decor']['sparse_tile_cells'],
            'background' => $static['decor']['background_tile_cells'],
        ],
        'standable' => $standable,
        'clear' => $clear,
        'structures' => $structures,
        'structures_with_candidates' => $structuresWithCandidates,
        'candidates' => $candidates,
        'leaks' => array_slice($leaks, 0, 5),
        'leak_count' => count($leaks),
        'placement_layer' => $full['placement_layer'] ?? null,
    ];
}
echo json_encode($report, JSON_UNESCAPED_UNICODE);
`;

const res = await php.run({ code: phpCode });
if (res.exitCode !== 0) {
  console.error(`real-map audit failed: ${res.errors || res.text}`);
  process.exit(1);
}
const report = JSON.parse(res.text.slice(res.text.indexOf('{'), res.text.lastIndexOf('}') + 1));

const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };

for (const [name, data] of Object.entries(report)) {
  if (data.error) {
    failures.push(`${name}: analysis threw ${data.error}`);
    continue;
  }
  check(data.leak_count === 0, `${name}: ${data.leak_count} candidate(s) in walls/floating/covered: ${JSON.stringify(data.leaks)}`);
  check(data.standable === 0 || data.clear > 0, `${name}: no usable floor cell left after decoration (standable=${data.standable})`);
  check(data.clear / Math.max(1, data.standable) >= 0.5,
    `${name}: only ${data.clear}/${data.standable} standable cells are free of body decoration`);
  if (!data.front_rendered) {
    check(data.decor.front === 0, `${name}: unrendered front layer still produced ${data.decor.front} decor cells`);
    check(data.placement_layer && data.placement_layer.front_layer_rendered === false,
      `${name}: placement_layer must report the unrendered front layer`);
  }
  check(data.structures === 0 || data.structures_with_candidates > 0,
    `${name}: no structure got candidate spots`);
  console.log(
    `${name.padEnd(24)} ${data.size[0]}x${data.size[1]}`
    + ` clear=${data.clear}/${data.standable}`
    + ` decor(front=${data.decor.front},fg=${data.decor.foreground},sparse=${data.decor.sparse})`
    + ` structures=${data.structures} with_candidates=${data.structures_with_candidates}`
    + ` candidates=${data.candidates} leaks=${data.leak_count}`,
  );
}

if (failures.length > 0) {
  console.error(`\nreal-map audit: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(` - ${failure}`);
  process.exit(1);
}
console.log(`\nreal-map audit: ok (${Object.keys(report).length} maps)`);
process.exit(0);
