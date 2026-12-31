# Map themes — implemented feature

Map appearance themes are implemented as an admin-only Editor Studio page (`map-themes-editor.html`) backed by `api/map-theme.php` and `api/map-theme-lib.php`.

## Theme data

A theme lives in `data/map-themes/<id>/theme.json` and may include up to 32 PNG textures (4 MiB each; 64 MiB total decoded RGBA) and 64 visual rules. Rules target named groups/layers and may replace texture references, set visual color/tint, and adjust group parallax/offset. Gameplay layers and gameplay-affecting map data are not editable through this feature.

## Apply and recovery

Before applying, the API validates the map and theme and computes a dry-run preview. Apply uses an optimistic SHA-256 check, locks the world map, writes atomically, preserves a baseline for revert, and creates a bounded backup. Revert restores the baseline. API access is administrator-only; theme image reads are limited to files declared by the selected theme. Storage directories are excluded from Git and protected from direct web access.

## User workflow

1. Create a theme ID and name.
2. Add PNG textures and visual rules.
3. Select a world and theme, inspect the preview/change list, then apply.
4. Use Revert to baseline to restore the map appearance captured before the first apply.

The implementation and contracts are covered by `tests/map-themes-model.test.cjs` (palette,
validation, PNG handling) and `tests/map-themes-page.test.cjs` (the page in jsdom); run
`node --test tests/*.test.cjs` and `node tools/check.mjs` from `editor-studio/`.
