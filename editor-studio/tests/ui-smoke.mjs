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
const check = (cond, label) => {
  if (cond) notes.push(`ok   ${label}`);
  else { failures.push(label); notes.push(`FAIL ${label}`); }
  return !!cond;
};
const step = async (name, fn) => {
  try { await fn(); }
  catch (err) { failures.push(`${name}: ${err?.message || err}`); notes.push(`FAIL ${name}: ${err?.message || err}`); }
};

// Without the backend, api.php 404s and the scenario-list load fails into a
// toast by design. Those network errors are expected noise, not UI breakage.
// A 404 for a CORE module must not hide behind this filter, so console
// errors are matched by their source URL, not just their text.
const isExpectedBackendNoise = (text) => /api\.php|favicon|failed to fetch|load failed/i.test(text || '');

const shot = async (page, name) => {
  const file = path.join(SHOT_DIR, `${MODE}-${name}`);
  await page.screenshot({ path: file });
  notes.push(`shot ${path.basename(file)}`);
};

const browser = await chromium.launch();
try {
  const pageErrors = [];
  const consoleErrors = [];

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
      await page.waitForSelector('#scenario-select option[value="zz-ui-smoke.json"]', { timeout: 30000 });
      await page.selectOption('#scenario-select', 'zz-ui-smoke.json');
      await page.waitForSelector('.step-card[data-step-id="welcome_start"]', { timeout: 30000 });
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
      await page.click('#save-button');
      const resp = await saveResponse;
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
    await page.waitForSelector('#bp-back-list', { state: 'visible', timeout: 30000 });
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

  await step('fullscreen graph, then back to the list (no stranded header)', async () => {
    await page.click('#bp-fullscreen');
    await page.waitForFunction(() => document.body.classList.contains('bp-fullscreen'), null, { timeout: 30000 });
    await shot(page, '03-graph-fullscreen.png');
    await page.click('#bp-back-list');
    await page.waitForFunction(() => !document.body.classList.contains('bp-mode'), null, { timeout: 30000 });
    check(await page.evaluate(() => !document.body.classList.contains('bp-fullscreen')),
      'bp-fullscreen cleared after leaving the graph');
    const headerDisplay = await page.locator('#scenario-top-chrome').evaluate((el) => getComputedStyle(el).display);
    check(headerDisplay !== 'none', `top chrome visible again in list view (display=${headerDisplay})`);
    check(await page.locator('#view-mode-list').evaluate((el) => el.classList.contains('is-active')),
      'List tab active again after returning');
    await shot(page, '04-back-to-list.png');
  });

  await step('mobile viewport', async () => {
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const mpage = await mobile.newPage();
    mpage.on('pageerror', (err) => pageErrors.push(String(err?.stack || err)));
    await mpage.goto(`${BASE}/scenario-editor.html`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await mpage.waitForSelector('#scenario-header', { state: 'visible', timeout: 30000 });
    const addBox = await mpage.locator('#add-step-button').boundingBox();
    check(!!addBox && addBox.width > 0, 'Add-step button visible on mobile');
    await shot(mpage, '05-scenario-mobile.png');
    await mobile.close();
  });

  const unexpectedPageErrors = pageErrors.filter((e) => !isExpectedBackendNoise(e));
  check(unexpectedPageErrors.length === 0,
    `no unexpected page errors (${unexpectedPageErrors.length}${unexpectedPageErrors[0] ? `: ${unexpectedPageErrors[0].split('\n')[0]}` : ''})`);
  const unexpectedConsole = consoleErrors.filter((e) => !isExpectedBackendNoise(e.url) && !isExpectedBackendNoise(e.text));
  notes.push(`console errors (expected backend noise filtered): ${consoleErrors.length - unexpectedConsole.length} ignored, ${unexpectedConsole.length} other`);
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
