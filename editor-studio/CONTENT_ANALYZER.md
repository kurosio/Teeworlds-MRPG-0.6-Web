# Dynamic content analyzer

`tools/content-analyzer.mjs` analyzes content supplied by a bot or exported from a database. It does not contain a catalogue of shops, maps, bots, coordinates, or expected test answers.

## Run

```bash
cd editor-studio
npm run analyze:content -- --input content.json --format text
npm run analyze:content -- --input content.json --format json --output report.json
cat content.json | npm run analyze:content -- --input - --format json
```

Maps can be supplied in three ways (including nested `map: {name, data}` objects):

- `maps` in the input JSON as paths or inline objects;
- repeated `--map FILE` options;
- `--maps-dir DIR`, which recursively discovers every `.map` file below `DIR`.

An inline map object has `name` (or `id`) and `data` as base64, a Node `{type: "Buffer", data: [...]}` value, or byte data when the module is called from JavaScript. A database world row with `Path: "...map"` is also a map reference. Relative paths are resolved from the input JSON file directory. Remote URLs are not fetched.

## Input shape

The input can be an array or any JSON object. Records are discovered by their fields rather than by a fixed resource list. Common DB-style names are accepted, including `ID`, `Name`, `BotID`, `WorldID`, `PosX`/`PosY`, and `PositionX`/`PositionY`. Other IDs, kinds, labels, reference fields, and coordinate fields are retained.

```json
{
  "resources": [
    { "ID": 41, "Name": "example", "BotID": 42, "WorldID": 7, "PosX": 80, "PosY": 48 },
    { "ID": 42, "Name": "another record" },
    { "ID": 7, "Name": "world", "Path": "runtime.map" }
  ],
  "maps": [
    { "id": 7, "name": "runtime.map", "data": "BASE64_DDNET_V4_MAP" }
  ]
}
```

The example is only an input-shape illustration; the analyzer does not require these IDs, names, or values. Recognizable JSON strings in DB columns such as `Data`, `DialogData`, and `JsonTeeInfo` — or in any other field — are decoded recursively by the analyzer as well.

## Report

The JSON report has:

- `resources`: discovered records, their inferred kind, coordinates, and associated map;
- `maps`: DDNet groups, layers, gameplay/switch entities, visual tile counts, quads, images, bounds, and SHA-256;
- `relationships`: `references`, `located_on`, and exact `co_located` relationships with source/target IDs and JSON paths;
- `problems`: structured `invalid_coordinate`, `coordinate_out_of_bounds`, `unresolved_reference`, `duplicate_resource_id`, `map_unavailable`, and map parsing errors;
- `summary` and `verdict`: counts and `ok`/`warn`/`error` status.

Text mode prints the same resources, map entities, relationships, and problems for a person to read. Unknown tile numbers are reported as `tile_<number>` instead of being discarded. The analyzer is read-only and does not modify content.

DDNet map reading uses the repository's vendored DDNet v4 parser and does not create WebGL textures. Compressed map size, total uncompressed size, table bounds, and tile-cell limits protect against malformed or zip-bomb data. The corresponding CLI options are `--max-map-bytes`, `--max-map-uncompressed-bytes`, and `--max-tile-cells`. Use `--fail-on-error` in automation when errors should produce a nonzero exit status.
