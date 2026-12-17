# DDNet Map optimizer

**Map editors → Map optimizer** is an administrator-only editor. It lists the
map files assigned to `tw_worlds`, including world ID `0`, and can reduce local,
writable maps. Remote `map-api` maps can be inspected and previewed but are
never written. The optimizer only recompresses **embedded** DDNet image data.
It never reads, optimizes, embeds, or changes external PNGs. The preview may
still display existing external textures through the normal map renderer.

## Workflow and safety

1. A local map is snapshotted under the same per-map lock used by map editing,
   themes and templates. The editor checks its SHA-256, validates all raw data,
   and checks all embedded images before creating a job. External images are
   ignored by optimization, including missing, corrupt or animated external
   files. An embedded image is eligible only if its own zlib block can become
   strictly smaller without changing a single pixel. Shared embedded references
   are processed once; data also referenced by external images, names, layers or
   other known map resources is left untouched. Maps with no safe reduction are
   cancelled immediately without creating a job.
2. The optimizer preserves all item bytes and order, type tables, uncompressed
   sizes and untouched compressed blocks exactly. It never appends data or
   converts an external reference to an embedded image. It verifies pixel hashes,
   dimensions and supported DDNet pixel formats (RGB/RGBA, including legacy
   RGB data for RGBA-declared images), as well as the full map structure.
3. `finish` writes a private `candidate.map` for preview, never the live map.
   The UI shows before/after map sizes and exact bytes, and lets the
   administrator switch between the current map and the optimized candidate.
   A candidate must be strictly smaller than the live map. No-op or larger
   results cannot be staged or applied.
4. Only explicit **Apply changes** rechecks the live file and candidate hashes
   under the shared lock, backs up the original and atomically replaces it.
   **Cancel optimization** discards staged data and leaves the live map
   untouched, including while a job is running. Concurrent edits, theme changes,
   missing, invalid or incompatible baselines and shared physical map files
   prevent replacement.
   Applied jobs cannot be cancelled; retries are idempotent.
5. World aliases (including the basename fallback) and hard links are refused
   for writes. Different worlds cannot optimize the same physical file. A second
   administrator cannot start another active optimization for that file; the
   same session can resume its own active job. Old jobs from the external-image
   workflow cannot be applied or previewed and are discarded when accessed.
6. Applied themes remain applied. The optimizer never modifies a pristine
   baseline. It checks theme state and baseline integrity before start and again
   before finish/apply; a theme change during a job blocks application. For an
   active theme, it updates only the recorded live map hash under the same state
   lock used by theme edits. Baseline hashes and theme settings are preserved.
   Theme application/revert also refuses a physical map shared by multiple
   worlds and never overwrites an incompatible baseline. A failed metadata
   update rolls back the map replacement.
7. The UI requests one embedded image at a time and shows real completed steps,
   then final validation. Jobs belong to the current session, resume after reload
   (including a ready candidate), and expire after two hours. Working files are
   private and ignored by Git; backups use `data/map-backups/` and shared
   rotation. The binary candidate preview is administrator-only, session-owned
   and never cached.

Limits: 48 MiB per map, 512 MiB total uncompressed map data, 512 images,
4096 pixels per side and 16 million pixels per embedded image. The map must
become smaller; external PNG sizes are not part of the result.

## Tests

```sh
cd editor-studio
npm test
npm run check
# Optional PHP WASM runtime (also used by existing PHP tests)
npm install --no-save @php-wasm/node @php-wasm/universal
npm run test:php
```
