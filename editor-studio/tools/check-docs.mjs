#!/usr/bin/env node
/**
 * tools/check-docs.mjs — мёртвые ссылки в документации.
 *
 *   node tools/check-docs.mjs            # все *.md репозитория
 *   node tools/check-docs.mjs --verbose  # плюс проверенные ссылки
 *
 * Что считается ссылкой: путь в обратных кавычках с расширением файла
 * (.php/.js/.cjs/.mjs/.md/.html/.css/.json/.sql/.sh/.yml) и путь в markdown-ссылке
 * `[текст](путь)`. Путь ищется относительно документа, корня репозитория и
 * `editor-studio/`, а для одиночных имён — по всему дереву: документы часто
 * называют файл без каталога.
 *
 * Заведомо внешние и пояснительные пути перечислены в ALLOW: файлы игрового
 * репозитория (их здесь нет), примеры имён («создайте my-editor.html») и
 * конфиги, которые создаются при установке.
 *
 * Код возврата 1, если ссылка не находится — так мёртвая ссылка не переживёт
 * очередную правку.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const verbose = process.argv.includes('--verbose');

/** Пути, которых в репозитории нет намеренно. */
const ALLOW = new Set([
  // документация игрового репозитория (соседний проект, не этот репозиторий)
  'docs/database.md', 'docs/mariadb.md', 'docs/tuning.md',
  'server_data/tutorial_data.json',
  // дампы, которые готовит администратор из игрового репозитория
  'mrpg_shared.sql', 'mrpg_local.sql',
  // файлы, создающиеся при установке или во время работы
  'data/db-config.json', 'data/db-sync-config.json', 'auth-throttle.json',
  'db-config.json', 'db-sync-config.json', 'bridge_disabled.json', 'muted_players.json',
  // примеры имён в инструкциях «создайте страницу/язык»
  'my-editor.html', 'lang_de.js', 'discord.py',
  // адреса публичных точек входа, а не файлы репозитория
  '/openapi.json', 'GET /openapi.json', 'GET /.well-known/ai-plugin.json',
  // прогулка по примерам в AI_API.md: файл вымышлен и служит сюжетом разбора
  'guard_intro.json', '&id=dungeon_gate.json',
  // NOTICE.md перечисляет файлы, которых в vendor намеренно нет
  'crc32.min.js', 'config.js',
]);

const EXTS = ['.php', '.js', '.cjs', '.mjs', '.ts', '.md', '.html', '.css', '.json', '.sql', '.sh', '.yml', '.yaml'];

const files = [];
const walk = (dir) => {
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    if (['node_modules', '.git', 'var'].includes(entry.name)) continue;
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(rel);
    else files.push(rel);
  }
};
walk('');
const byBase = new Map();
const bySuffix = new Set();
for (const file of files) {
  const base = path.basename(file);
  if (!byBase.has(base)) byBase.set(base, []);
  byBase.get(base).push(file);
  const parts = file.split('/');
  for (let i = 0; i < parts.length; i++) bySuffix.add(parts.slice(i).join('/'));
}

// CHANGELOG — исторический журнал: он вправе называть файлы, которых уже нет
// (иначе запись «переименовали X в Y» сама станет мёртвой ссылкой).
const docs = files.filter((f) => f.endsWith('.md') && path.basename(f) !== 'CHANGELOG.md');
const problems = [];
let checked = 0;

const exists = (doc, token) => {
  const clean = token.split('?')[0].split('#')[0].trim();
  if (!clean || clean.includes(' ') && !clean.startsWith('data/db-dumps')) return true; // не путь
  if (clean.startsWith('.') || clean.includes('=')) return true; // «.json» как расширение, параметр URL
  if (!/[A-Za-z0-9_-]{2}/.test(clean.split('/').pop().replace(/\.[a-z0-9]+$/i, ''))) return true; // «.php» без имени
  if (ALLOW.has(clean) || ALLOW.has(path.basename(clean))) return true;
  if (clean.includes('*') || clean.includes('<') || clean.includes('…') || clean.includes('${')) return true;
  if (clean.startsWith('sudo ') || clean.startsWith('node ') || clean.startsWith('npm ') || clean.startsWith('php ') || clean.startsWith('curl ')) return true;
  if (/^[a-z]+:\/\//i.test(clean) || clean.startsWith('/studio/') || clean.startsWith('/opt/')) return true;
  // `var/` — состояние рантайма (кэши, sqlite), его нет в Git: ссылка на него не мёртвая.
  if (/(^|\/)var\//.test(clean)) return true;
  const candidates = [
    path.posix.join(path.posix.dirname(doc), clean),
    clean,
    `editor-studio/${clean}`,
    `${doc.split('/')[0]}/${clean}`,
  ];
  if (candidates.some((c) => c.startsWith('node_modules') ? false : fs.existsSync(path.join(ROOT, c)))) return true;
  if (!clean.includes('/') && byBase.has(clean)) return true;
  if (bySuffix.has(clean.replace(/^\.\//, ''))) return true;
  return false;
};

for (const doc of docs) {
  const source = fs.readFileSync(path.join(ROOT, doc), 'utf8');
  const tokens = new Set();
  for (const match of source.matchAll(/`([^`\n]+)`/g)) tokens.add(match[1]);
  for (const match of source.matchAll(/\]\(([^)\s]+)\)/g)) tokens.add(match[1]);
  for (const token of tokens) {
    const clean = token.trim();
    if (!EXTS.some((ext) => clean.split('?')[0].toLowerCase().endsWith(ext))) continue;
    checked++;
    if (!exists(doc, clean)) problems.push(`${doc}: ${clean}`);
  }
}

if (verbose) console.log(`проверено ссылок: ${checked} в ${docs.length} файлах`);
if (problems.length) {
  console.log(`\nМёртвые ссылки (${problems.length}):`);
  for (const problem of problems) console.log('  ✗', problem);
  process.exit(1);
}
console.log(`документация: ${docs.length} файлов, ${checked} ссылок, мёртвых нет`);
