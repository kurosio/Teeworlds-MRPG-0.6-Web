// Browser UI smoke for editor-studio — run by GitHub Actions
// (.github/workflows/editor-studio-tests.yml, job "ui-smoke"), NOT by
// `npm test`: it needs a real browser (Playwright) and a server for
// editor-studio. Two modes, selected by UI_SMOKE_MODE:
//
//   static (default) — any static file server. api.php is absent, so the
//     editor boots into its empty state. This is the GitHub Pages setup.
//   full — the real stack: `php -S ... router.php` with a seeded scenario
//     (tests/fixtures/ui-smoke-scenario.json in scenarios/) and a test
//     admin password in data/db-config.json. The smoke logs in through
//     api/auth.php, loads the seeded scenario, edits it and saves it back
//     through api.php, then checks the graph renders its nodes.
//
//   UI_SMOKE_BASE_URL=http://127.0.0.1:8765 UI_SMOKE_MODE=full node tests/ui-smoke.mjs
//
// Screenshots and a text log land in UI_SMOKE_SHOT_DIR (default
// ./ui-smoke-artifacts) for the workflow to upload as an artifact.
// Exit code 0 = every check passed.

import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const BASE = (process.env.UI_SMOKE_BASE_URL || 'http://127.0.0.1:8765').replace(/\/$/, '');
const MODE = process.env.UI_SMOKE_MODE || 'static';
const FULL = MODE === 'full';
const SHOT_DIR = process.env.UI_SMOKE_SHOT_DIR || 'ui-smoke-artifacts';
fs.mkdirSync(SHOT_DIR, { recursive: true });

const failures = [];
const notes = [];
const logFile = path.join(SHOT_DIR, `ui-smoke-${MODE}.log`);
// Flush every line immediately: the smoke log must survive a hung or killed
// browser step, and ::error:: lines surface failures as GitHub Actions
// annotations instead of burying them in a job log download.
const emit = (line) => {
  notes.push(line);
  try { fs.appendFileSync(logFile, `${line}\n`); } catch { /* artifact dir is best-effort */ }
  console.log(line);
};
const annotate = (msg) => {
  const clean = String(msg).replace(/%/g, '%25').replace(/\r?\n/g, ' ').slice(0, 400);
  console.log(`::error::${clean}`);
};
const check = (cond, label) => {
  if (cond) { emit(`ok   ${label}`); return true; }
  failures.push(label);
  emit(`FAIL ${label}`);
  annotate(`UI smoke (${MODE}): ${label}`);
  return false;
};
const step = async (name, fn) => {
  try { await fn(); }
  catch (err) {
    const text = `${name}: ${err?.message || err}`;
    failures.push(text);
    emit(`FAIL ${text}`);
    annotate(`UI smoke (${MODE}) step failed: ${text}`);
  }
};

// Without the backend, api.php 404s and the scenario-list load fails into a
// toast by design. Those network errors are expected noise, not UI breakage.
// In full mode the pre-login polls (e.g. /api/map-theme.php notifications)
// answer 401 and the login request can be aborted by the reload right after
// it — also expected. A 404 for a CORE module must not hide behind this
// filter, so only api.php//api/ URLs with 401/403/abort count as noise and
// console errors are matched by their source URL, not just their text.
const isExpectedBackendNoise = (text, url = '') => {
  if (/api\.php|favicon|failed to fetch|load failed/i.test(text || '') || /api\.php|favicon/i.test(url || '')) return true;
  const fromApi = /(^|\/)api(\.php|\/)/.test(url || '');
  return fromApi && /401|403|ERR_ABORTED/i.test(text || '');
};

const shot = async (page, name) => {
  const file = path.join(SHOT_DIR, `${MODE}-${name}`);
  await page.screenshot({ path: file });
  notes.push(`shot ${path.basename(file)}`);
};

const browser = await chromium.launch();
try {
  const pageErrors = [];
  const consoleErrors = [];
  // The page tour (below) visits DB-backed editors without a game DB in CI;
  // their backend console errors are gated out of the hard console check.
  let consoleGateIndex = Infinity;

  const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await desktop.newPage();
  page.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push({ text: msg.text(), url: msg.location()?.url || '' });
  });
  page.on('requestfailed', (req) => {
    consoleErrors.push({ text: `requestfailed: ${req.failure()?.errorText || ''}`, url: req.url() });
  });

  await step('open scenario editor (list view)', async () => {
    await page.goto(`${BASE}/scenario-editor.html`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('#scenario-header', { state: 'visible', timeout: 30000 });
    await page.waitForSelector('#view-mode-graph', { state: 'visible', timeout: 30000 });
    await page.waitForSelector('#add-step-button', { state: 'visible', timeout: 30000 });
  });

  if (FULL) {
    await step('log in and load the seeded scenario', async () => {
      const loggedIn = await page.evaluate(async () => {
        const res = await fetch('api/auth.php?action=login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ user: 'admin', password: 'ui-smoke-admin' })
        });
        return res.ok;
      });
      check(loggedIn, 'admin login via api/auth.php');
      await page.reload({ waitUntil: 'domcontentloaded' });
      // An <option> inside a closed <select> is never 'visible' to Playwright
      // (it keeps resolving as 'hidden'), so poll the DOM directly instead.
      await page.waitForFunction(
        () => !!document.querySelector('#scenario-select option[value="zz-ui-smoke.json"]'),
        null,
        { timeout: 30000 }
      );
      // The editor auto-loads files[0] — glob-sorted, that is 4errerer.json
      // in CI, which also has a welcome_start step, so presence of that card
      // proves nothing. Switching files can raise the discard-confirmation
      // dialog (.ec-dialog) when the auto-loaded document was left dirty by
      // load-time fixes (dangling links / legacy component conversion);
      // confirm it if it appears. The 'hallway' step exists only in the
      // seeded fixture — it is the proof the right scenario loaded.
      const currentValue = await page.locator('#scenario-select').inputValue().catch(() => '');
      if (currentValue !== 'zz-ui-smoke.json') {
        await page.selectOption('#scenario-select', 'zz-ui-smoke.json');
        const dialogBtn = page.locator('.ec-dialog .ec-ok').first();
        try {
          await dialogBtn.waitFor({ state: 'visible', timeout: 3000 });
          await dialogBtn.click();
        } catch { /* no discard dialog: clean document, selection proceeded */ }
      }
      try {
        await page.waitForFunction(
          () => !!document.querySelector('.step-card[data-step-id="hallway"]'),
          null,
          { timeout: 30000 }
        );
      } catch {
        const dump = await page.evaluate(() => ({
          select: document.querySelector('#scenario-select')?.value || '',
          cards: Array.from(document.querySelectorAll('.step-card[data-step-id]'))
            .slice(0, 8).map((el) => el.dataset.stepId).join(','),
          dialogs: Array.from(document.querySelectorAll('.ec-dialog button'))
            .filter((b) => b.offsetParent).map((b) => b.textContent.trim()).join('|')
        })).catch(() => ({}));
        throw new Error(`seeded scenario did not load (select="${dump.select}", cards=[${dump.cards}], dialogButtons="${dump.dialogs}")`);
      }
      const cards = await page.locator('.step-card[data-step-id]').count();
      check(cards >= 2, `seeded scenario renders its step cards (got ${cards})`);
      const navCount = ((await page.locator('#navigator-count').textContent()) || '').trim();
      check(/\d+ · \d+/.test(navCount), `navigator count populated ("${navCount}")`);
    });

    await step('edit and save round-trip through api.php', async () => {
      await page.locator('.step-card[data-step-id="welcome_start"] .msg-info-input').first()
        .fill('Find the exit (ui smoke)');
      const saveResponse = page.waitForResponse(
        (r) => r.request().method() === 'POST' && r.url().includes('api.php') && !r.url().includes('auth'),
        { timeout: 30000 }
      );
      let resp;
      try {
        await page.click('#save-button');
        resp = await saveResponse;
      } catch {
        // A validation dialog or an error toast instead of a POST is the
        // usual reason save never fires — dump both before failing.
        const dump = await page.evaluate(() => ({
          dialogs: Array.from(document.querySelectorAll('.ec-dialog button'))
            .filter((b) => b.offsetParent).map((b) => b.textContent.trim()).join('|'),
          toasts: Array.from(document.querySelectorAll('[class*="toast"]'))
            .filter((el) => el.offsetParent).slice(0, 3)
            .map((el) => (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 120)).join(' // ')
        })).catch(() => ({}));
        throw new Error(`save POST never arrived (dialogButtons="${dump.dialogs}", toasts="${dump.toasts}")`);
      }
      check(resp.ok(), `save POST answered OK (HTTP ${resp.status()})`);
    });
  }

  await step('list view state', async () => {
    check(await page.locator('#view-mode-list').evaluate((el) => el.classList.contains('is-active')),
      'List tab active');
    await shot(page, '01-scenario-list.png');
  });

  await step('switch to graph view', async () => {
    await page.click('#view-mode-graph');
    await page.waitForFunction(() => document.body.classList.contains('bp-mode'), null, { timeout: 30000 });
    await page.waitForSelector('#bp-canvas', { state: 'visible', timeout: 30000 });
    // #bp-back-list is touch/narrow-only by design (max-width: 767px in
    // blueprint-view.css); on desktop the header tabs are the way back.
    // The mobile step below asserts it where it actually exists.
    const zoom = await page.locator('#bp-zoom-label').textContent();
    check(/^\d+%$/.test((zoom || '').trim()), `zoom label shows a percentage (got "${zoom}")`);
    if (FULL) {
      await page.waitForSelector('.bp-node[data-step-id="welcome_start"]', { state: 'visible', timeout: 30000 });
      const nodes = await page.locator('.bp-node[data-step-id]').count();
      check(nodes >= 2, `graph renders the seeded steps as nodes (got ${nodes})`);
    } else {
      notes.push(`static host empty-state present: ${await page.locator('.bp-empty').count() > 0}`);
    }
    await shot(page, '02-scenario-graph.png');
  });

  await step('fullscreen graph round-trip, then back to the list via header tab', async () => {
    // Desktop: exit fullscreen with the same toggle, then the header List
    // tab. (The straight fullscreen -> list jump exists on mobile via
    // #bp-back-list and is asserted in the mobile step below.)
    await page.click('#bp-fullscreen');
    await page.waitForFunction(() => document.body.classList.contains('bp-fullscreen'), null, { timeout: 30000 });
    await shot(page, '03-graph-fullscreen.png');
    await page.click('#bp-fullscreen');
    await page.waitForFunction(() => !document.body.classList.contains('bp-fullscreen'), null, { timeout: 30000 });
    await page.click('#view-mode-list');
    await page.waitForFunction(() => !document.body.classList.contains('bp-mode'), null, { timeout: 30000 });
    check(await page.evaluate(() => !document.body.classList.contains('bp-fullscreen')),
      'bp-fullscreen cleared after leaving the graph');
    const headerDisplay = await page.locator('#scenario-top-chrome').evaluate((el) => getComputedStyle(el).display);
    check(headerDisplay !== 'none', `top chrome visible again in list view (display=${headerDisplay})`);
    check(await page.locator('#view-mode-list').evaluate((el) => el.classList.contains('is-active')),
      'List tab active again after returning');
    await shot(page, '04-back-to-list.png');
  });

  if (FULL) await step('manage actors from a scenario block', async () => {
    const actorPage = await desktop.newPage();
    actorPage.on('pageerror', err => pageErrors.push(String(err?.stack || err)));
    await actorPage.route(url => url.pathname.endsWith('/api/db.php') && url.searchParams.get('source') === 'bots', route => {
      const bot = { value: 51, label: 'Guide fixture' };
      return route.fulfill({ json: { ok: true, items: [bot], total: 1, item: bot } });
    });
    try {
      await actorPage.goto(`${BASE}/scenario-editor.html`, { waitUntil: 'domcontentloaded' });
      const file = 'example_03_bridge_escort.json';
      await actorPage.waitForFunction(name => Array.from(document.querySelector('#scenario-select').options)
        .some(option => option.value === name), file);
      await actorPage.selectOption('#scenario-select', file);
      const discard = actorPage.locator('.ec-dialog .ec-ok').first();
      try {
        await discard.waitFor({ timeout: 2500 });
        await discard.click();
      } catch { /* No confirmation when the previous scenario was clean. */ }

      const briefing = actorPage.locator('.step-card[data-step-id="briefing"]');
      await briefing.waitFor();
      const open = actorPage.locator('.sc-strip [data-open-actors]');
      const directory = actorPage.locator('#sc-actors-dialog[open]');
      const modal = actorPage.locator('#modal-backdrop');
      const form = modal.locator('form');
      await open.click();
      await directory.locator('[data-actors-step]').selectOption('briefing');
      await directory.locator('[data-actors-create]').click();
      check(await form.locator('[name="tag"]').inputValue() === 'actor', 'actor creation suggests a free tag');
      await modal.locator('#modal-cancel').click();
      await modal.waitFor({ state: 'hidden' });

      await open.click();
      const tags = directory.locator('[data-actors-tag]');
      check(await tags.locator('option[value="actor"]').count() === 0, 'cancelling creation leaves no actor component');
      await directory.locator('[data-actors-create]').click();
      await form.locator('[data-field-path="bot_id"] .editor-dbcombo-input').fill('Guide fixture');
      // DBCombo portals its dropdown to document.body to avoid clipping inside modal forms.
      const botOption = actorPage.locator('.editor-dbcombo-dropdown-portal .editor-dbcombo-option')
        .filter({ hasText: 'Guide fixture' });
      await botOption.waitFor({ state: 'visible' });
      await botOption.click();
      await modal.locator('#modal-save').click();
      await modal.waitFor({ state: 'hidden' });
      await open.click();
      check(await tags.locator('option[value="actor"]').count() === 1, 'saving creation adds the actor to the selected block');
      await tags.selectOption('guide');
      await directory.locator('[data-actors-add="action"]').click();
      check(await form.locator('[name="tag"]').inputValue() === 'guide', 'new action inherits the chosen actor tag');
      await form.locator('[name="action"]').selectOption('say');
      await form.locator('[name="text"]').fill('Team, follow me.');
      await modal.locator('#modal-save').click();
      await modal.waitFor({ state: 'hidden' });
      await briefing.getByText('Says “Team, follow me.”').waitFor();
      await open.click();
      await tags.selectOption('guide');
      await directory.getByText('Rename actor', { exact: true }).click();
      await directory.locator('[data-actors-rename] [name="tag"]').fill('scout');
      await directory.locator('[data-actors-rename] button').click();
      check(await tags.inputValue() === 'scout' && await tags.locator('option[value="guide"]').count() === 0,
        'renaming updates the actor and its references');
      await directory.locator('[data-actors-close]').click();

      await actorPage.locator('#view-mode-graph').click();
      await actorPage.locator('.bp-toolbar [data-open-actors]').click();
      await directory.waitFor();
      await shot(actorPage, '08-actor-directory.png');
      await actorPage.keyboard.press('Escape');
      await directory.waitFor({ state: 'hidden' });
      check(await actorPage.locator('#bp-canvas').isVisible(), 'actor directory opens and closes in the graph');
    } finally {
      await actorPage.close();
    }
  });

  await step('editor studio page tour (screenshots)', async () => {
    // Screenshots of EVERY editor-studio page, not just the scenario editor.
    // DB-backed pages render their error/empty states in CI (no game DB
    // here) — expected; a JS pageerror while booting a page is not.
    consoleGateIndex = consoleErrors.length;
    const pages = [
      'index', 'accounts-editor', 'aethers-editor', 'bots-info-editor',
      'bots-npc-editor', 'change-requests', 'crafts-editor', 'database',
      'db-history', 'dungeons-editor', 'guests-editor', 'items-editor',
      'map-optimizer-editor', 'map-themes-editor', 'mobs-editor',
      'nodes-collecting-editor', 'quest-boards-editor', 'quests-editor',
      'settings', 'ssh-servers', 'vouchers-editor', 'warehouse-editor',
      'worlds-editor'
    ];
    for (const name of pages) {
      const before = pageErrors.length;
      try {
        await page.goto(`${BASE}/${name}.html`, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForTimeout(1200);
        await shot(page, `page-${name}.png`);
        const errs = pageErrors.slice(before).filter((e) => !isExpectedBackendNoise(e));
        check(errs.length === 0, `page ${name}.html boots without JS errors${errs[0] ? `: ${errs[0].split('\n')[0]}` : ''}`);
      } catch (err) {
        check(false, `page ${name}.html tour failed: ${err?.message || err}`);
      }
    }
  });

  await step('mobile viewport + graph back-to-list', async () => {
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const mpage = await mobile.newPage();
    mpage.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
    await mpage.goto(`${BASE}/scenario-editor.html`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await mpage.waitForSelector('#scenario-header', { state: 'visible', timeout: 30000 });
    const addBox = await mpage.locator('#add-step-button').boundingBox();
    check(!!addBox && addBox.width > 0, 'Add-step button visible on mobile');
    await shot(mpage, '05-scenario-mobile.png');
    // Mobile graph owns the screen (chrome hidden); #bp-back-list is the
    // way back — the exact path that used to strand users in the list with
    // a leaked bp-fullscreen class hiding the header.
    await mpage.click('#view-mode-graph');
    await mpage.waitForFunction(() => document.body.classList.contains('bp-mode'), null, { timeout: 30000 });
    await mpage.waitForSelector('#bp-back-list', { state: 'visible', timeout: 30000 });
    await shot(mpage, '06-mobile-graph.png');
    await mpage.click('#bp-back-list');
    await mpage.waitForFunction(() => !document.body.classList.contains('bp-mode'), null, { timeout: 30000 });
    check(await mpage.evaluate(() => !document.body.classList.contains('bp-fullscreen')),
      'mobile: no bp-fullscreen leak after back-to-list');
    const chromeDisplay = await mpage.locator('#scenario-top-chrome').evaluate((el) => getComputedStyle(el).display);
    check(chromeDisplay !== 'none', `mobile: top chrome back after back-to-list (display=${chromeDisplay})`);
    await shot(mpage, '07-mobile-back-to-list.png');
    await mobile.close();
  });

  const unexpectedPageErrors = pageErrors.filter((e) => !isExpectedBackendNoise(e));
  check(unexpectedPageErrors.length === 0,
    `no unexpected page errors (${unexpectedPageErrors.length}${unexpectedPageErrors[0] ? `: ${unexpectedPageErrors[0].split('\n')[0]}` : ''})`);
  const gatedConsole = consoleErrors.slice(0, consoleGateIndex);
  const unexpectedConsole = gatedConsole.filter((e) => !isExpectedBackendNoise(e.text, e.url));
  notes.push(`console errors (expected backend noise filtered): ${gatedConsole.length - unexpectedConsole.length} ignored, ${unexpectedConsole.length} other (${consoleErrors.length - gatedConsole.length} tour-page errors gated out)`);
  unexpectedConsole.slice(0, 10).forEach((e) => notes.push(`  console: ${e.text} (${e.url})`));
  check(unexpectedConsole.length === 0,
    `no unexpected console errors (${unexpectedConsole.length}${unexpectedConsole[0] ? `: ${unexpectedConsole[0].text}` : ''})`);
} finally {
  await browser.close().catch(() => {});
}

const log = [`mode=${MODE} base=${BASE}`, ...notes].join('\n');
fs.writeFileSync(path.join(SHOT_DIR, `ui-smoke-${MODE}.log`), `${log}\n`);
console.log(log);
if (failures.length) {
  console.error(`\nUI SMOKE (${MODE}) FAILED (${failures.length}):\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log(`\nUI SMOKE (${MODE}) OK`);
