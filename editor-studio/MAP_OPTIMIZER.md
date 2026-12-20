# DDNet Map optimizer

**Map editors → Map optimizer** is an administrator-only editor. It lists the
map files assigned to `tw_worlds`, including world ID `0`. It optimizes **base
maps only** and only processes **embedded** DDNet image data. Lossless is the
default; three opt-in modes plus a custom degree can reduce RGB colors with
bounded visual error. Any uploaded `.map` file can be optimized the same way
and downloaded without touching a world map.
It never reads, optimizes, embeds, or changes external PNGs. The preview may
still display existing external textures through the normal map renderer.

## Which map is optimized?

- If a world has a stored theme baseline (`data/map-themes/baselines/<id>.map`),
  that file is the base: the optimizer inspects, previews and writes only that
  base. An installed theme's live map and its theme-added textures are never
  optimization inputs. The live file is checked for concurrent changes but is
  otherwise left byte-for-byte unchanged while a theme is installed.
- If there is no stored baseline and no active theme, the world's local map is
  its base and is optimized directly. Remote `map-api` maps can be inspected
  and previewed but are never written.
- If a stored baseline exists but no theme is installed, it remains the base.
  When the live world map is byte-identical to it, explicit apply updates both
  copies atomically; if they differ (for example after gameplay edits), only the
  stored base is updated. The distinct live map is never overwritten.

## Uploaded maps

- **Upload a .map file** sends any `.map` as base64 JSON to `action=upload`.
  The bytes become a private snapshot in the session's job store and run
  through the same inspection, preflight and step/finish drive as world maps —
  same modes, same custom degree, same structural cleanup option.
- An upload job carries `world: null`, `upload: true` and the sanitized file
  name, and stores an empty `target_file`, so it never collides with the active
  world job lookup. `finish` skips the live/theme/hash guards because the
  private snapshot is the only source of truth.
- The outcome is **downloaded**, not applied: `action=download` streams the
  verified candidate as an attachment with a UTF-8 filename, while `apply`
  refuses upload jobs (`job_upload`). The original bytes stay readable through
  `action=source` for the side-by-side preview while the job is running or
  ready and are removed together with the job (cancel/expire). Apache
  `post_max_size` is 70M so a 48 MiB map fits into the base64 JSON body.

## Compression modes

| Mode | RGB palette target | Maximum channel error | Maximum RGB RMS | Notes |
| --- | ---: | ---: | ---: | --- |
| `lossless` (default) | unchanged | 0 | 0 | Exact pixels and alpha; only zlib compression changes. |
| `high` | 256 | 8 / 255 | 2.5 / 255 | Recommended opt-in mode for minimal visible change. |
| `balanced` | 128 | 14 / 255 | 5 / 255 | Stronger reduction with controlled color differences. |
| `maximum` | 64 | 24 / 255 | 9 / 255 | Strongest reduction; compare the preview before applying. |
| `custom` | degree-driven, 16…256 | 8…32 / 255 | 2.5…10 / 255 | Slider 0–100 picks the middle ground: color cutting plus block pixelation. |

- The palette is a target, not a hard cap for every texture. Weighted median-cut
  groups similar colors, including close colors in art already below the target.
  A finer fixed bit-depth fallback is also tried when the palette fails quality
  or the texture exceeds the target (6 bits/channel in `high`, 5 in `balanced`,
  4 or 3 in `maximum`). An unchanged, safe palette below target is left alone
  to remain stable on repeat passes. The real compressed sizes decide which
  candidate wins. The UI reports actual colors before/after and the measured error.
- Alpha is preserved byte-for-byte, including semitransparent pixels. In opt-in
  modes, RGB under fully transparent pixels can be cleared to zero: this is
  visually lossless and is reported separately. Lossless mode never changes
  even hidden RGB bytes.
- The lossless baseline now tries default, filtered, RLE, fixed and Huffman-only
  zlib strategies, plus alternate hash memory for small images. It retains the
  original compressed block on ties. No PNG, WebP, external asset, or custom
  decoder is introduced; the map remains standard DDNet data.
- A visible color change is accepted only if it saves at least 8 bytes and 1%
  compared with the current best for that texture. Invisible RGB cleanup needs
  only a strict reduction. The entire map must still become strictly smaller.
- The editor asks for a second confirmation before applying a result that
  actually changes visible colors. The selected mode is remembered per world;
  a running/ready job cannot switch modes. The API defaults to `lossless` when
  `mode` is omitted and rejects unknown modes or a mode conflict.
- `custom` is driven by the **degree** slider (0–100, remembered globally).
  The degree derives the palette target (`max(16, round(16 + 240·(1−s/100)^1.6))`,
  so 0 → 256 and 100 → 16), the error gates (max 8→32, RMS 2.5→10), the
  palette search box (6→16), the bit depths (always 6/5/4/3) and box
  pixelation (off below 20, then 2, 4 and 8 px blocks). Degree 0 behaves like
  lossless plus invisible cleanup. Pixelated candidates are averaged per block
  over visible pixels only, hidden RGB is zeroed, alpha stays byte-exact, and
  every candidate must still pass its measured error against the original
  pixels before it can win on bytes. The API accepts `strength` only together
  with `mode: custom` (integer 0–100, otherwise `bad_options`).

## Workflow and safety

1. The base map is snapshotted under the same per-world map lock used by map
   editing, themes and templates. The editor checks its SHA-256, validates all
   raw data, and checks all embedded images before creating a job. External
   images are ignored, including missing, corrupt or animated external files.
   An embedded image is eligible only if its own zlib block can become strictly
   smaller and the selected quality gate passes. Shared embedded references are
   processed once; data also referenced by external images, names, layers or
   other known map resources is left untouched. Maps with no safe reduction are
   cancelled immediately without creating a job.
2. The optimizer preserves all item bytes and order, type tables, uncompressed
   sizes and untouched compressed blocks exactly. It never appends data or
   converts an external reference to an embedded image. It verifies original
   and output pixel hashes, alpha, bounded RGB distortion, dimensions and
   supported DDNet pixel formats (RGB/RGBA, including legacy RGB data for
   RGBA-declared images), as well as the full map structure.
3. `finish` writes a private `candidate.map` for preview, never the base or
   live map. The UI shows before/after base sizes and exact bytes and lets the
   administrator switch between the base and optimized candidate. A candidate
   must be strictly smaller than the base. No-op or larger results cannot be
   staged or applied.
4. Only explicit **Apply changes** rechecks the base and live hashes and the
   candidate under the shared lock, backs up the original base, and atomically
   replaces it. **Cancel optimization** discards staged data and leaves the
   base and live map untouched, including while a job is running. Concurrent
   edits, theme changes, missing/invalid/incompatible baselines and shared
   physical files prevent replacement. Applied jobs cannot be cancelled;
   retries are idempotent. A failed state update rolls back replacements.
5. World aliases (including the basename fallback) and hard links are refused
   for writes. Different worlds cannot optimize the same physical file. A second
   administrator cannot start another active optimization for that file; the
   same session can resume its own active job. Old jobs from the live-map or
   external-image workflows cannot be applied or previewed and are discarded
   when accessed.
6. After an installed theme's base is optimized, the optimizer explicitly asks
   to **Reload and update theme**. Nothing is reapplied automatically. The
   prompt persists in the optimizer and Map themes editor, including after a
   reload. The explicit action re-applies the saved theme and its exclusions to
   the updated base, preserving gameplay edits, and clears the pending flag.
   The installed theme ID and settings are not changed by optimization. Theme
   state and baseline hashes are synchronized under the shared mutex; the live
   themed map hash remains unchanged until the explicit theme update.
7. Preflight computes each eligible image once and spools only shrinking
   candidates to a private temporary directory. The workspace reserves a queue
   slot, and the global queue lock is not held during compression; abandoned
   workspaces are pruned after 15 minutes; a lock protects long-running preflights.
   The directory is published as a job only after the queue is rechecked. The UI
   requests one embedded image at a time: each step verifies the saved input/output
   hashes and reports the precomputed metrics without recompressing. Old running
   jobs without a spool can still resume through the compatibility path. Final
   candidate validation decodes changed blocks independently; unchanged blocks
   are compared byte-for-byte.
   Jobs belong to the current session, resume after reload (including a ready
   candidate), and expire after two hours. Working files are private and
   ignored by Git; backups use `data/map-backups/` and shared rotation. The
   binary candidate preview is administrator-only, session-owned and never
   cached. The stored-base preview is administrator-only and never cached as
   well.

Limits: 48 MiB per map, 512 MiB total uncompressed map data, 512 images,
4096 pixels per side and 16 million pixels per embedded image. The palette
histogram is bounded to 262,144 sampled pixels for large images; exact colors
are tracked for low-color art, and the final quality check covers every pixel.
The result's RGB RMS is aggregated over visible pixels in changed textures.
The base must become smaller; external PNG sizes are not part of the result.
The embedded zlib decoder validates size, stream end and trailing bytes in one
pass; large map blocks are read in bounded chunks. Patch assembly keeps disk
stages lazy, and palette merging uses a spatial grid so unrelated colors are
not compared repeatedly.

Compression ratios depend on the content: already optimal or very noisy
textures may not shrink much, and the optimizer never promises a fixed ratio.
The included deterministic 128×128 pixel-art fixture (2,733 visible colors with
small variations) shrinks from 35,267 to 1,029 map bytes in `high` mode (34.3×),
with 8 final colors; the embedded texture alone shrinks from 33,994 to 354 bytes
(96×). A separate 128×128 gradient fixture compresses from 50,182 bytes in
lossless mode to 13,495 (`high`, max channel error 2, RMS 1.2231), 6,031
(`balanced`, max 4, RMS 2.3408), or 896 (`maximum`, max 18, RMS 8.3469).
These are synthetic benchmarks, not claims for every real map.

## Tests

```sh
cd editor-studio
npm test
npm run check
# Optional PHP WASM runtime (also used by existing PHP tests)
npm install --no-save @php-wasm/node @php-wasm/universal
npm run test:php
node --test tests/map-optimizer.test.cjs tests/map-themes-page.test.cjs
```

## Module boundaries

- `api/map-optimizer.php`: administrator routes, base/theme safety, explicit
  apply/cancel and rollback orchestration.
- `api/map-optimizer-core.php`: shared map limits and typed optimizer errors.
- `api/map-optimizer-lib.php`: DDNet inspection, embedded validation, preflight,
  lazy patch assembly and independent candidate verification.
- `api/map-optimizer-jobs.php`: private job/workspace lifecycle, stage files,
  queue pruning and public job serialization.
- `api/map-optimizer-color-modes.php`: mode policy and shared pixel layout.
- `api/map-optimizer-color-palette.php`: exact color counts, bounded histograms,
  deterministic weighted median-cut, nearest-color and spatial merge helpers.
- `api/map-optimizer-colors.php`: pixel transforms, independent quality checks
  and compression-candidate selection.
- `api/map-optimizer-zlib.php`: shared lossless zlib strategies and image limits.
- `api/map-optimizer-png.php` and `tools/optimize-png.php`: a separate
  lossless PNG engine/CLI with their own tests; the map workflow never loads it.
