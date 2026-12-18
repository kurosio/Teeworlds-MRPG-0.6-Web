# Editor Studio UX/UI redesign — status

This document tracks how the plan in
[`editor-studio-ux-redesign-plan.md`](./editor-studio-ux-redesign-plan.md) is being applied.
It is intentionally short: the plan is the specification, this file is the state of the work.

Last updated: 2026-12-17 (structural pass included) · branch `arena/b3c3ead1-teeworlds-mrpg-0-6-web`

## Done

### Design tokens (plan §9, stage 1)

- Type scale in `editor-core/editor-theme.css` was raised to 11.5 / 13 / 14 / 16 / 24 px, so
  body text and field values sit at 14 px and hints never drop below 11.5 px.
- The save-state chip, palette groups and tab dots are built from existing tokens; no new
  local palettes were introduced.

### Shell and navigation (plan §5, stage 2)

- `studio.manifest.js` now groups editors by the user's task: *Game content*, *Characters and
  creatures*, *Quests and progression*, *World and maps*, *Administration*. Technical ids
  (`content`, `characters`, `progress`, `map_editors`, `system`), `key`, `src`, `adminOnly`,
  `guestTitle` and deep links are unchanged; `map_editors` and `system` keep their ids because
  stored collapse state and tests rely on them.
- Favourites, recents, collapsible groups, filter and the icon rail already existed and keep
  working with the new group ids.
- Tabs show an unsaved-changes dot and an accessible label. The state is seeded by asking every
  open frame when a tab is activated and refreshed by the editor frames themselves
  (`editor-shell:dirty-changed`), so no polling timer is needed.

### Command palette (plan §5.3)

- `editor-core/studio-palette.js` renders grouped results: open tabs (*Recent*), editor groups,
  *Actions*. Headers appear only when there is more than one block.
- Actions display their shortcut (`Ctrl Shift T`, `Alt+Left`, `Alt+Right`, `?`) on the right.
- Search also matches the active translation, so a Russian query (`предметы`, `крафты`) finds
  the English source titles and hints.

### Save states (plan §6.4, P0.2)

- New `editor-core/save-state.js` with the six shared states: Saved, Unsaved changes, Saving…,
  Saved just now, Save failed (+ Retry), Draft — awaiting review. The chip uses text and an
  icon, is announced through `role="status"`/`aria-live`, and never relies on colour alone.
- `EditorCore.DbEditor` mounts it next to **Save** and updates it on edit, save, validation
  failure, network failure, delete and guest drafts.
- `EditorCore.Dirty` (the shared page-level tracker used by hand-written editors) reuses the
  same chip, so editors outside `DbEditor` get the same status line for free.
- The old `#dirty-pill` stays as-is for compatibility.

### CRUD pattern (plan §6, stage 3)

- Items, Worlds, Aethers, Dungeons, Collecting nodes, Warehouse, Vouchers and Mobs use the
  shared `ui.section` metadata of `FieldRenderer`, so their forms read as *Basic information* →
  gameplay → relations → advanced instead of one flat grid. No page draws its own section
  dividers.
- Items and Worlds list rows now show the type as well as the group, so the local search matches
  it and a record can be identified without opening it.

### Quests (plan §7.2, stage 4 — first slice)

- Every step card has **Move up / Move down** buttons next to the drag handle. They reuse the
  existing `moveStepTo` logic, compute the position across all steps of the quest (also while a
  search filter hides some), are disabled at the edges and return keyboard focus to the same
  button after the move. Drag-and-drop stays as before.
- Icon-only step actions (pin, drag, duplicate, delete) now have `aria-label`; the pin is
  `aria-pressed`.

### Map themes (plan §8.1–8.4, stage 5 — first slice)

- **Apply** first shows a short summary: world, theme, number of textures and layer rules,
  excluded groups/layers, the baseline note and a warning when an installed theme is replaced.
- The theme card shows a **Modified — not saved** status (text, `role="status"`) as soon as the
  preset is edited, and clears it on save/reload. The already applied theme keeps the
  *Active* marker in the theme list and in “Currently applied”.
- The preview has a **Base map / Preview result** switch. Both variants reuse the single map
  renderer: the base map is remembered when the world loads, the preview result when the dry
  run returns, and switching makes no new requests.

### Map optimizer (plan §8.5)

- The result line now leads with the saved size **and** the saved percentage, is rendered as the
  primary result and is coloured by meaning (success/warning/muted) in addition to the text.

### Accessibility (plan §11, stage 6 — first slice)

- New `editor-core/a11y.js` (loaded by every page and by the shell): a `title` on an icon-only
  control becomes its `aria-label`, decorative Font Awesome icons inside labelled buttons get
  `aria-hidden`, and the same rules apply to nodes rendered later (lists, cards, dialogs).
  Explicit `aria-label` values are never overwritten.

### Structure and dead code (technical pass, next to the plan)

The plan asks not to mix a mass refactor with UX work, so this pass touched only copies that
already had a shared home:

- `editor-core/utils.js` gained `storage` (`readJson` / `writeJson` / `readText` / `writeText` /
  `remove`) and `Page.storage` is its page-level alias. Crafts, Quests, Map themes, Settings,
  Change requests and the Studio shell now use it instead of six different
  `try { localStorage } catch {}` blocks; a private mode and a quota overflow behave the same
  everywhere.
- The 18 hand-written `JSON.parse(JSON.stringify(...))` copies in pages became
  `EditorCore.utils.cloneData()` (it keeps `Date`/`undefined` and falls back safely).
- `point-map.js` and `position-picker.js` lost their local copies of the HTML-escaping map; the
  scenario graph got one pointer-drag measurement (`dragOrigin` / `selectionStart`) instead of
  the same offset, scale division and "moved" threshold in six handlers.
- Dead code removed: an unused `templateApi()` helper in the Map themes page, the CSS of the
  deleted map-template admin form, the map-optimizer checkbox rule and the unused
  `position-picker__axis--empty` states; `tests/reference-fixtures.mjs` is now a re-export of
  `reference-fixtures.cjs` instead of a second copy of the same PHP/JS parity data.
- `tools/check.mjs` fails on the regressions: a JSON copy or a direct `localStorage` call in a
  page, and a second HTML-escaping implementation in a core module.

## Not done yet (next stages)

These items from the plan are deliberately untouched; each needs a live editor session with
test data and its own small change set.

1. **Scenario editor (plan §7.3, stage 4)** — navigator / work area / inspector zones and a
   fixed action bar; the step model must not change.
2. **Quests, deeper (plan §7.2)** — per-step validation summary and a quest header with step
   count and next quest; the move buttons and `aria-label`s are already in place.
3. **Map Themes library (plan §8.1–8.3)** — per-theme cards with thumbnails and a side-by-side
   split compare (the current switch already compares base and preview without a second
   renderer).
4. **Remaining CRUD editors (plan §6)** — NPC and Crafts still have their own tabbed/sectioned
   layouts; bring them to the same section vocabulary and add relation cards where useful.
5. **Responsive and zoom regression (plan §11)** — widths 360/390/768/1024/1440/1920 and 200 %
   text, preferably in a live signed-in session.
6. **Contextual help and empty states (plan §12)** — per-editor hints for technical fields.

## Verification

```bash
cd editor-studio
npm test          # 547 tests (+31 new: save-state, palette groups, manifest groups, a11y, form sections, storage, graph drags)
npm run check     # syntax + i18n rules + no copy-paste rules: OK
npm run test:php  # skipped: @php-wasm/node is not installed
npm run test:store# skipped: @php-wasm/node is not installed
npm run test:browser  # could not run: puppeteer-core / browser is not installed
```

`npm test` currently reports 482 passing and 7 failures, all in the map-template rendering suite
(`template card renders the server-stored template`, `preview/apply POST …`, etc.). They are
unrelated to this change and fail the same way on the base commit; the suite needs a browser
environment that is not available here. The duplicated `Active` key in the Russian dictionary
was removed, so that pre-existing audit failure is gone.
