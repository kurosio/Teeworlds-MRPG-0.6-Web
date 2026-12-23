'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');

const BRIDGE = path.join(__dirname, '..', 'tools', 'mcp-stdio.mjs');

test('stdio bridge allows independent requests to finish concurrently and suppresses notifications', async () => {
  const started = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const message = JSON.parse(body);
      if (message.method === 'slow') {
        started.push('slow');
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            result: { completed: 'slow' },
          }));
        }, 180);
        return;
      }

      if (message.method === 'notify') {
        started.push('notify');
        res.writeHead(204);
        res.end();
        return;
      }

      started.push(String(message.method));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: { completed: message.method },
      }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  let bridge;

  try {
    bridge = spawn(process.execPath, [
      BRIDGE,
      '--url', `http://127.0.0.1:${port}/api/mcp.php`,
      '--concurrency', '3',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });

    let stdout = '';
    let stderr = '';
    bridge.stdout.setEncoding('utf8');
    bridge.stderr.setEncoding('utf8');
    bridge.stdout.on('data', (chunk) => { stdout += chunk; });
    bridge.stderr.on('data', (chunk) => { stderr += chunk; });

    bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'slow' }) + '\n');
    bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'fast' }) + '\n');
    bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notify' }) + '\n');
    bridge.stdin.end();

    const exitCode = await new Promise((resolve, reject) => {
      bridge.once('error', reject);
      bridge.once('close', (code) => resolve(code));
    });
    assert.equal(exitCode, 0, stderr);

    const responses = stdout.trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(responses.map((response) => response.id), [2, 1],
      'the fast response must not wait for the earlier slow request');
    assert.deepEqual(responses.map((response) => response.result.completed), ['fast', 'slow']);
    assert.ok(started.includes('slow'));
    assert.ok(started.includes('fast'));
    assert.ok(started.includes('notify'));
    assert.equal(responses.length, 2, 'notifications must not generate responses');
  } finally {
    if (bridge && bridge.exitCode === null) bridge.kill('SIGTERM');
    await new Promise((resolve) => server.close(resolve));
  }
});

test('stdio bridge bounds concurrency from configuration', () => {
  const source = require('node:fs').readFileSync(BRIDGE, 'utf8');
  assert.match(source, /EDITOR_STUDIO_CONCURRENCY/);
  assert.match(source, /EDITOR_STUDIO_MAX_QUEUE/);
  assert.match(source, /active < maxInFlight/);
  assert.match(source, /queued\.length \+ active >= maxQueue/);
});
