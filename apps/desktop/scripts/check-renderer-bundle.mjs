/**
 * 构建期闸门：renderer bundle 绝不能再打进 Node-only 模块（better-sqlite3 / node:* /
 * __vite-browser-external / electron）。
 *
 * 背景：2026-12 的审批 UI 重构从 `@sparkii/approval` 根入口值导入常量，Vite 把
 * `audit.ts -> better-sqlite3` 一起打进 dist/assets/index-*.js；Electron file://
 * 加载时在模块初始化抛 `TypeError: i is not a function`，整页白屏（#root 为空）。
 * 这个脚本在 `pnpm build:renderer` 末尾递归扫描 dist/assets 下所有 .js 产物，命中即失败，
 * 避免再发白屏包；`--dir <assetsDir>` 供自动化负例自测使用。
 */
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const NODE_BUILTINS = [
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants',
  'crypto', 'dgram', 'diagnostics_channel', 'dns', 'domain', 'events', 'fs', 'http',
  'http2', 'https', 'inspector', 'module', 'net', 'os', 'path', 'perf_hooks', 'process',
  'punycode', 'querystring', 'readline', 'repl', 'stream', 'string_decoder', 'sys',
  'timers', 'tls', 'trace_events', 'tty', 'url', 'util', 'v8', 'vm', 'wasi',
  'worker_threads', 'zlib',
].join('|');

const SCANNED_EXTENSIONS = ['.js', '.mjs', '.cjs', '.css'];

export const FORBIDDEN_PATTERNS = [
  { marker: 'better_sqlite3.node', pattern: /better_sqlite3\.node/ },
  { marker: 'better-sqlite3', pattern: /better[-_]sqlite3/ },
  { marker: '__vite-browser-external', pattern: /__vite-browser-external/ },
  { marker: 'node-builtin', pattern: new RegExp(`['"\`](?:node:(?:${NODE_BUILTINS}))['"\`]`) },
  { marker: 'node-builtin-bare', pattern: new RegExp(`(?:from\\s*|require\\s*\\(\\s*|import\\s*\\(\\s*|import\\s+)['"\`](?:${NODE_BUILTINS})(?:/[a-z_-]+)?['"\`]`) },
  { marker: 'electron', pattern: /['"`]electron['"`]/ },
];

export function findForbiddenInCode(code) {
  for (const rule of FORBIDDEN_PATTERNS) {
    if (rule.pattern.test(code)) return rule.marker;
  }
  return null;
}

function walkJsFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkJsFiles(full, out);
      continue;
    }
    if (entry.isFile() && SCANNED_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

export function scanRendererAssets(assetsDir) {
  if (!existsSync(assetsDir)) {
    throw new Error(`missing renderer assets dir: ${assetsDir}`);
  }
  const offenders = [];
  for (const full of walkJsFiles(assetsDir)) {
    const text = readFileSync(full, 'utf8');
    const marker = findForbiddenInCode(text);
    if (marker) offenders.push({ file: relative(assetsDir, full).replace(/\\/g, '/'), marker });
  }
  return offenders;
}

function parseDirArg(argv) {
  const here = dirname(fileURLToPath(import.meta.url));
  let dir = join(here, '..', 'dist', 'assets');
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dir' && argv[i + 1]) {
      dir = argv[i + 1];
      i++;
    } else if (argv[i].startsWith('--dir=')) {
      dir = argv[i].slice('--dir='.length);
    }
  }
  return dir;
}

function main(argv) {
  const assetsDir = parseDirArg(argv);
  let offenders;
  try {
    if (!existsSync(assetsDir) || !statSync(assetsDir).isDirectory()) {
      console.error(`[check-renderer-bundle] missing renderer assets dir: ${assetsDir}`);
      process.exit(1);
    }
    offenders = scanRendererAssets(assetsDir);
  } catch (error) {
    console.error(`[check-renderer-bundle] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  if (offenders.length > 0) {
    console.error('[check-renderer-bundle] renderer bundle contains Node-only modules/specifiers (Electron white-screen risk):');
    for (const o of offenders) console.error(`  - ${o.file}: ${o.marker}`);
    process.exit(1);
  }
  console.log('[check-renderer-bundle] OK: no Node-only markers in renderer assets');
}

if (resolve(process.argv[1] ?? '') === resolve(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2));
}
