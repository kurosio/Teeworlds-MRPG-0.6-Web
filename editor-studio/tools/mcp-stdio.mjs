#!/usr/bin/env node
/**
 * Model-agnostic MCP stdio bridge for Teeworlds-MRPG-0.6 Editor Studio.
 *
 * Independent JSON-RPC requests are forwarded concurrently with a bounded
 * in-flight window. Responses are emitted as soon as they complete, so one
 * slow database/map request cannot stall unrelated work. Notifications never
 * produce protocol responses. The HTTP server remains authoritative for
 * authentication, authorization, idempotency and mutation ordering.
 */
import readline from 'node:readline';
import { once } from 'node:events';

const argv = process.argv.slice(2);
function getFlag(name, fallback = '') {
  const idx = argv.indexOf(name);
  if (idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith('--')) return argv[idx + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : fallback;
}
function hasFlag(name) { return argv.includes(name); }

const rawBaseUrl = getFlag('--url', process.env.EDITOR_STUDIO_URL || '').trim();
const token = getFlag('--token', process.env.EDITOR_STUDIO_TOKEN || '').trim();
const timeoutMs = Math.max(2000, Math.min(300000,
  Number(getFlag('--timeout', process.env.EDITOR_STUDIO_TIMEOUT || '30000')) || 30000));
const maxInFlight = Math.max(1, Math.min(32,
  Number(getFlag('--concurrency', process.env.EDITOR_STUDIO_CONCURRENCY || '8')) || 8));
const maxQueue = Math.max(maxInFlight, Math.min(4096,
  Number(getFlag('--max-queue', process.env.EDITOR_STUDIO_MAX_QUEUE || '256')) || 256));
const isHealthCheck = hasFlag('--check') || hasFlag('--health');

if (!rawBaseUrl) {
  process.stderr.write('Error: provide EDITOR_STUDIO_URL or --url https://your-editor-studio\n');
  process.exit(2);
}

const baseUrl = rawBaseUrl.replace(/\/+$/, '');
const primaryEndpoint = baseUrl.endsWith('/mcp') || baseUrl.endsWith('/mcp.php')
  ? baseUrl : `${baseUrl}/api/mcp.php`;
const fallbackEndpoint = baseUrl.endsWith('/api/mcp.php')
  ? baseUrl : `${baseUrl.replace(/\/(mcp|ai)\/?$/, '')}/api/mcp.php`;

let activeEndpoint = primaryEndpoint;
let accepting = true;
let active = 0;
let queued = [];
let closeRequested = false;

function buildHeaders() {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function rpcPost(payload) {
  const doPost = (url) => fetch(url, {
    method: 'POST',
    headers: buildHeaders(),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let res = await doPost(activeEndpoint);
  if (res.status === 404 && activeEndpoint !== fallbackEndpoint) {
    activeEndpoint = fallbackEndpoint;
    res = await doPost(activeEndpoint);
  }
  return res;
}

async function runHealthCheck() {
  try {
    const initRes = await rpcPost({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    if (!initRes.ok) throw new Error(`initialize failed with HTTP ${initRes.status}`);
    const initJson = await initRes.json();
    const toolsRes = await rpcPost({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const toolsJson = toolsRes.ok ? await toolsRes.json() : null;
    const summary = {
      ok: true, endpoint: activeEndpoint,
      server: initJson?.result?.serverInfo || null,
      protocolVersion: initJson?.result?.protocolVersion || null,
      tools_count: toolsJson?.result?.tools?.length ?? 0,
      authenticated: false, session: null,
    };
    if (token) {
      const bootRes = await rpcPost({
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'bootstrap_editor', arguments: { include_schemas: false } },
      });
      const bootJson = await bootRes.json().catch(() => null);
      const bootstrap = bootJson?.result?.structuredContent;
      if (!bootRes.ok || bootJson?.error || bootJson?.result?.isError || !bootstrap?.ready || !bootstrap?.session) {
        summary.ok = false;
        summary.error = bootJson?.error?.message || bootstrap?.error || `Bootstrap check failed (HTTP ${bootRes.status})`;
        process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
        process.exit(1);
      }
      summary.authenticated = true;
      summary.session = bootstrap.session;
      summary.workflow_profiles = Object.keys(bootstrap.workflows || {});
    }
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    process.exit(0);
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ ok: false, endpoint: activeEndpoint, error: err?.message || String(err) }, null, 2)}\n`);
    process.exit(1);
  }
}
if (isHealthCheck) await runHealthCheck();

function requestId(payload) {
  if (Array.isArray(payload)) return null;
  return payload && typeof payload === 'object' && Object.hasOwn(payload, 'id')
    ? payload.id : null;
}
function isNotification(payload) {
  return !Array.isArray(payload) && payload && typeof payload === 'object'
    && payload.jsonrpc === '2.0' && typeof payload.method === 'string'
    && !Object.hasOwn(payload, 'id');
}
function writeLine(value) {
  if (!process.stdout.write(`${JSON.stringify(value)}\n`)) {
    return once(process.stdout, 'drain');
  }
  return Promise.resolve();
}
function errorResponse(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

async function forwardJsonRpc(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    await writeLine(errorResponse(null, -32700, `Parse error: ${err.message}`));
    return;
  }
  if (parsed === null || typeof parsed !== 'object') {
    await writeLine(errorResponse(null, -32600, 'Invalid Request: expected JSON-RPC object or batch array.'));
    return;
  }
  const id = requestId(parsed);
  const notification = isNotification(parsed);
  try {
    const res = await rpcPost(parsed);
    if (res.status === 204) return;
    const body = await res.text();
    if (!res.ok) {
      if (!notification) {
        let message = `HTTP ${res.status}`;
        try {
          const errBody = JSON.parse(body);
          message = errBody?.error?.message || errBody?.error || message;
        } catch { /* retain HTTP status */ }
        await writeLine(errorResponse(id, res.status === 401 ? -32001 : -32000, String(message)));
      }
      return;
    }
    if (!body.trim()) return;
    try {
      const response = JSON.parse(body);
      if (!notification) await writeLine(response);
    } catch {
      if (!notification) {
        const preview = body.trim().slice(0, 160).replace(/\s+/g, ' ');
        await writeLine(errorResponse(id, -32000,
          `Server returned non-JSON response from ${activeEndpoint}: ${preview}`));
      }
    }
  } catch (err) {
    if (notification) return;
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    const message = isTimeout
      ? `Request timed out after ${timeoutMs}ms (${activeEndpoint})`
      : `Network error reaching ${activeEndpoint}: ${err?.message || String(err)}`;
    await writeLine(errorResponse(id, -32002, message));
  }
}

function pump() {
  while (accepting && active < maxInFlight && queued.length) {
    const line = queued.shift();
    active++;
    void forwardJsonRpc(line)
      .catch((err) => process.stderr.write(`MCP bridge error: ${err?.stack || err?.message || err}\n`))
      .finally(() => {
        active--;
        pump();
        finishIfIdle();
      });
  }
  finishIfIdle();
}
function finishIfIdle() {
  if (closeRequested && active === 0 && queued.length === 0) process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!accepting) return;
  if (queued.length + active >= maxQueue) {
    // Refuse excess work rather than allowing unbounded memory growth.
    void writeLine(errorResponse(null, -32005, 'MCP bridge queue is full; retry after pending requests complete.'));
    return;
  }
  queued.push(line);
  pump();
});
rl.on('close', () => {
  accepting = false;
  closeRequested = true;
  finishIfIdle();
});
process.on('SIGINT', () => { accepting = false; closeRequested = true; rl.close(); finishIfIdle(); });
process.on('SIGTERM', () => { accepting = false; closeRequested = true; rl.close(); finishIfIdle(); });
