'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const candidates = [
  process.env.MRPG_SERVER_ROOT,
  path.resolve(ROOT, '../..'),
  path.resolve(ROOT, '../../..'),
].filter(Boolean);
const serverRoot = candidates.find(candidate =>
  fs.existsSync(path.join(candidate, 'src/game/mapitems.h')) &&
  fs.existsSync(path.join(candidate, 'mrpg_shared.sql'))
) || process.env.MRPG_SERVER_ROOT || null;

test('engine rules stay synchronized with authoritative server C++ and SQL', {
  skip: !serverRoot ? 'MRPG server checkout is not available' : false,
}, () => {
  const result = spawnSync(process.execPath, [
    path.join(ROOT, 'tools/sync-server-schema.mjs'),
    '--server-root', serverRoot,
    '--check',
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /server schema: ok/);
});
