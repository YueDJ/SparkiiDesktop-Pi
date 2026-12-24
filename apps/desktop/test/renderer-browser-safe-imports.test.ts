/**
 * 白屏回归守卫：renderer 不许把 Node-only 主进程依赖带进浏览器 bundle。
 *
 * 背景：HighRiskApprovalDialog.tsx 曾从 `@sparkii/approval` 根入口值导入
 * `DEFAULT_APPROVAL_TIMEOUT_MS`（packages/approval/src/index.ts 会 export * from
 * './audit.js'，audit.ts 顶层 `import Database from 'better-sqlite3'`）。Vite 把
 * better-sqlite3 打进 dist/assets/index-*.js；Electron file:// 启动时模块初始化抛
 * `TypeError: i is not a function`，renderer 未挂载、整页 #root 空白。
 * 同类的 Node-only 根入口还有 `@sparkii/config`（node:fs/path/crypto）与
 * `@sparkii/connectors`（node:fs/path/crypto）等，所以守卫按模块图统一检查：
 *   - renderer 值导入不能直接是 node:* / 内置模块 / better-sqlite3 / electron；
 *   - 值导入的 workspace 包（含子路径）沿 import/export 图不得到达上述 Node-only 模块；
 *   - 真实 Vite 产物所有 chunk 不得含 Node-only 标记；
 *   - check-renderer-bundle.mjs 用负例自测（含嵌套目录），确保构建闸门不是空转。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_APPROVAL_TIMEOUT_MS } from '@sparkii/approval/src/constants.js';

const repoRoot = resolve(__dirname, '../../..');
const RENDERER_ROOTS = ['apps/desktop/src', 'apps/desktop/agents'];
const SRC_EXT = /\.(?:ts|tsx)$/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-electron']);
const tempDirs: string[] = [];

const NODE_BUILTINS = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants',
  'crypto', 'dgram', 'diagnostics_channel', 'dns', 'domain', 'events', 'fs', 'http',
  'http2', 'https', 'inspector', 'module', 'net', 'os', 'path', 'perf_hooks', 'process',
  'punycode', 'querystring', 'readline', 'repl', 'stream', 'string_decoder', 'sys',
  'timers', 'tls', 'trace_events', 'tty', 'url', 'util', 'v8', 'vm', 'wasi',
  'worker_threads', 'zlib',
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out);
      continue;
    }
    if (entry.isFile() && SRC_EXT.test(entry.name)) out.push(full);
  }
  return out;
}

interface ImportRef {
  file: string;
  line: number;
  specifier: string;
  typeOnly: boolean;
  statement: string;
}

const IMPORT_RE = /\b(import|export)\b([\s\S]{0,600}?)\bfrom\s*['"]([^'"\n]+)['"]/g;
const SIDE_EFFECT_RE = /\bimport\s*['"]([^'"\n]+)['"]/g;

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/.*$/gm, (m, p1) => `${p1}${' '.repeat(Math.max(0, m.length - p1.length))}`);
}

export function isTypeOnlyClause(keyword: string, clause: string): boolean {
  if (new RegExp(`^${keyword}\\s+type\\b`).test(`${keyword}${clause}`)) return true;
  const trimmed = clause.trim();
  if (!trimmed) return false;
  // 默认导入或命名空间导入是运行时绑定；即使同时带了 { type X } 也不能当 type-only。
  if (/^[A-Za-z_$][\w$]*\s*(?:,|$)/.test(trimmed)) return false;
  if (/^\*\s+as\b/.test(trimmed)) return false;
  const named = /\{([^}]*)\}/.exec(trimmed)?.[1];
  if (named === undefined) return false;
  const parts = named.split(',').map((p) => p.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((p) => /^type\s+/.test(p));
}

function extractImports(source: string): Array<{ keyword: string; clause: string; specifier: string; line: number; typeOnly: boolean; statement: string }> {
  const clean = stripComments(source);
  const out: Array<{ keyword: string; clause: string; specifier: string; line: number; typeOnly: boolean; statement: string }> = [];
  for (const match of clean.matchAll(IMPORT_RE)) {
    const [statement, keyword, clause, specifier] = match;
    const line = clean.slice(0, match.index ?? 0).split('\n').length;
    out.push({ keyword, clause, specifier, line, typeOnly: isTypeOnlyClause(keyword, clause), statement });
  }
  for (const match of clean.matchAll(SIDE_EFFECT_RE)) {
    const specifier = match[1];
    // 已被 FROM 形式匹配过的 import 不重复计（side-effect 形态不含 from）。
    const line = clean.slice(0, match.index ?? 0).split('\n').length;
    out.push({ keyword: 'import', clause: '', specifier, line, typeOnly: false, statement: match[0] });
  }
  return out;
}

function collectImports(): ImportRef[] {
  const files = RENDERER_ROOTS.flatMap((rel) => walk(join(repoRoot, rel)));
  const refs: ImportRef[] = [];
  for (const full of files) {
    const source = readFileSync(full, 'utf8');
    const file = relative(repoRoot, full).replace(/\\/g, '/');
    for (const item of extractImports(source)) {
      refs.push({
        file,
        line: item.line,
        specifier: item.specifier,
        typeOnly: item.typeOnly,
        statement: item.statement,
      });
    }
  }
  return refs;
}

function isForbiddenModuleSpecifier(specifier: string): boolean {
  if (specifier.startsWith('node:')) return true;
  if (specifier === 'better-sqlite3' || specifier === 'electron') return true;
  const base = specifier.split('/')[0];
  return NODE_BUILTINS.has(specifier) || NODE_BUILTINS.has(base);
}

interface WorkspacePackage {
  name: string;
  root: string;
  main: string;
  exports?: Record<string, unknown>;
}

function loadWorkspacePackages(): Map<string, WorkspacePackage> {
  const packagesRoot = join(repoRoot, 'packages');
  const map = new Map<string, WorkspacePackage>();
  for (const name of readdirSync(packagesRoot)) {
    const root = join(packagesRoot, name);
    const pkgFile = join(root, 'package.json');
    if (!existsSync(pkgFile)) continue;
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as { name?: string; main?: string; exports?: Record<string, unknown> };
    if (!pkg.name) continue;
    map.set(pkg.name, {
      name: pkg.name,
      root,
      main: pkg.main ?? 'src/index.ts',
      ...(pkg.exports ? { exports: pkg.exports } : {}),
    });
  }
  return map;
}

const WORKSPACE_PACKAGES = loadWorkspacePackages();

function resolveCandidate(base: string): string | null {
  const bases = [base];
  if (/\.[cm]?js$/.test(base)) {
    const stem = base.replace(/\.[cm]?js$/, '');
    bases.push(`${stem}.ts`, `${stem}.tsx`);
  }
  for (const candidate of bases) {
    for (const path of [candidate, join(candidate, 'index.ts'), join(candidate, 'index.tsx'), join(candidate, 'index.js')]) {
      if (existsSync(path) && statSync(path).isFile()) return path;
    }
  }
  return null;
}

function resolveWorkspaceSpecifier(specifier: string): string | null {
  const match = /^(@sparkii\/[^/]+)(?:\/(.*))?$/.exec(specifier);
  if (!match) return null;
  const pkg = WORKSPACE_PACKAGES.get(match[1]);
  if (!pkg) return null;
  const subpath = match[2] ?? '';
  if (!subpath) {
    const dot = pkg.exports && typeof pkg.exports === 'object' ? pkg.exports['.'] : undefined;
    if (typeof dot === 'string') return resolveCandidate(join(pkg.root, dot));
    return resolveCandidate(join(pkg.root, pkg.main));
  }
  const exportValue = pkg.exports && typeof pkg.exports === 'object' ? pkg.exports[`./${subpath}`] : undefined;
  const direct = typeof exportValue === 'string'
    ? join(pkg.root, exportValue)
    : join(pkg.root, subpath);
  return resolveCandidate(direct);
}

/** 沿模块图找 Node-only 依赖；返回命中链路（空数组 = 浏览器安全）。 */
function findUnsafeModuleChains(entryFile: string, entryLabel: string, seen = new Set<string>()): string[] {
  const abs = resolve(entryFile);
  if (seen.has(abs)) return [];
  seen.add(abs);
  const source = readFileSync(abs, 'utf8');
  const relFile = relative(repoRoot, abs).replace(/\\/g, '/');
  const hits: string[] = [];
  for (const item of extractImports(source)) {
    if (item.typeOnly) continue;
    const spec = item.specifier;
    if (isForbiddenModuleSpecifier(spec)) {
      hits.push(`${entryLabel} -> ${relFile}:${item.line} -> ${spec}`);
      continue;
    }
    if (spec.startsWith('@sparkii/')) {
      const target = resolveWorkspaceSpecifier(spec);
      if (target) {
        for (const chain of findUnsafeModuleChains(target, entryLabel, seen)) hits.push(chain);
      }
      continue;
    }
    if (spec.startsWith('.')) {
      const target = resolveCandidate(resolve(dirname(abs), spec));
      if (target) {
        for (const chain of findUnsafeModuleChains(target, entryLabel, seen)) hits.push(chain);
      }
    }
  }
  return hits;
}

function unsafeWorkspaceImportChains(specifier: string): string[] {
  const entry = resolveWorkspaceSpecifier(specifier);
  if (!entry) return [];
  return findUnsafeModuleChains(entry, specifier);
}

afterAll(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('renderer browser-safe imports（白屏/Node-only 回归守卫）', () => {
  it('renderer 值导入不能直接是 node:* / 内置模块 / better-sqlite3 / electron', () => {
    const offenders = collectImports().filter((ref) => !ref.typeOnly && isForbiddenModuleSpecifier(ref.specifier));
    expect(offenders.map((o) => `${o.file}:${o.line} → ${o.specifier}`)).toEqual([]);
  });

  it('renderer 值导入的 workspace 包根入口/子路径模块图不得含 Node-only 依赖', () => {
    const specifiers = [...new Set(collectImports().filter((r) => !r.typeOnly).map((r) => r.specifier))];
    const workspaceSpecs = specifiers.filter((s) => s.startsWith('@sparkii/'));
    const offenders = workspaceSpecs.flatMap((spec) => unsafeWorkspaceImportChains(spec));
    expect(
      offenders,
      '浏览器安全模块请用无 Node-only 依赖的子路径（例如 @sparkii/approval/src/constants.js）；根入口可能含 node:*/better-sqlite3。',
    ).toEqual([]);
  });

  it('守卫自测：已知 Node-only 根入口被拦，安全子路径放行（不是只针对 approval/sqlite）', () => {
    expect(isForbiddenModuleSpecifier('node:fs')).toBe(true);
    expect(isForbiddenModuleSpecifier('fs/promises')).toBe(true);
    expect(isForbiddenModuleSpecifier('electron')).toBe(true);
    expect(isForbiddenModuleSpecifier('better-sqlite3')).toBe(true);
    expect(isForbiddenModuleSpecifier('react')).toBe(false);
    expect(unsafeWorkspaceImportChains('@sparkii/approval').join('\n')).toMatch(/better-sqlite3/);
    expect(unsafeWorkspaceImportChains('@sparkii/config').join('\n')).toMatch(/node:crypto|node:fs/);
    expect(unsafeWorkspaceImportChains('@sparkii/connectors').join('\n')).toMatch(/node:fs|node:path|node:crypto/);
    expect(unsafeWorkspaceImportChains('@sparkii/approval/src/constants.js')).toEqual([]);
  });

  it('type-only 判定：默认/命名空间导入搭配 { type X } 仍是运行时导入', () => {
    expect(isTypeOnlyClause('import', ' type Foo')).toBe(true);
    expect(isTypeOnlyClause('import', ' { type X, type Y }')).toBe(true);
    expect(isTypeOnlyClause('import', ' Foo, { type X }')).toBe(false);
    expect(isTypeOnlyClause('import', ' Foo')).toBe(false);
    expect(isTypeOnlyClause('import', ' * as ns')).toBe(false);
    expect(isTypeOnlyClause('export', ' Foo, { type X }')).toBe(false);
    expect(isTypeOnlyClause('export', ' { type X }')).toBe(true);
  });

  it('HighRiskApprovalDialog 使用浏览器安全常量，且常量模块无任何导入', () => {
    const dialog = readFileSync(join(repoRoot, 'apps/desktop/src/trust/HighRiskApprovalDialog.tsx'), 'utf8');
    expect(dialog).toContain("from '@sparkii/approval/src/constants.js'");
    expect(dialog).toContain('DEFAULT_APPROVAL_TIMEOUT_MS');
    expect(DEFAULT_APPROVAL_TIMEOUT_MS).toBe(300_000);
    const constants = readFileSync(join(repoRoot, 'packages/approval/src/constants.ts'), 'utf8');
    expect(constants).not.toMatch(/^\s*import\s/m);
    expect(constants).not.toMatch(/\bfrom\s+['"](?:better-sqlite3|node:)/);
  });

  it('approval 根入口仍导出同一个默认超时常量（主进程调用方不变）', async () => {
    const proposal = await import('@sparkii/approval/src/proposal.js');
    expect(proposal.DEFAULT_APPROVAL_TIMEOUT_MS).toBe(DEFAULT_APPROVAL_TIMEOUT_MS);
  });

  it('实际 Vite renderer bundle 所有 chunk 不含 Node-only 标记', async () => {
    const { build } = await import('vite');
    const res = await build({
      root: join(repoRoot, 'apps/desktop'),
      configFile: join(repoRoot, 'apps/desktop/vite.config.ts'),
      build: { write: false, minify: true },
      logLevel: 'silent',
    });
    const outputs = Array.isArray(res)
      ? res.flatMap((r: any) => r.output ?? [])
      : ((res as any).output ?? []);
    const chunks = outputs.filter((o: any) => o.type === 'chunk' && String(o.fileName).endsWith('.js'));
    expect(chunks.length).toBeGreaterThan(0);
    const { findForbiddenInCode } = await import('../scripts/check-renderer-bundle.mjs');
    const offenders = chunks
      .map((c: any) => ({ file: c.fileName, marker: findForbiddenInCode(String(c.code)) }))
      .filter((x: any) => x.marker);
    expect(offenders, 'renderer bundle 打进 Node-only 模块会导致 Electron 白屏').toEqual([]);
  }, 120_000);

  it('check-renderer-bundle.mjs 负例自测：递归扫描嵌套目录并拦截 Node-only 标记', () => {
    const script = join(repoRoot, 'apps/desktop/scripts/check-renderer-bundle.mjs');
    const run = (assetsDir: string) => {
      try {
        return { ok: true, output: execFileSync(process.execPath, [script, '--dir', assetsDir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
      } catch (error: any) {
        return { ok: false, output: `${String(error?.stdout ?? '')}${String(error?.stderr ?? '')}` };
      }
    };
    const clean = mkdtempSync(join(tmpdir(), 'renderer-bundle-clean-'));
    tempDirs.push(clean);
    mkdirSync(join(clean, 'chunks', 'nested'), { recursive: true });
    writeFileSync(join(clean, 'chunks', 'nested', 'ok.js'), 'export const x = 1;\n', 'utf8');
    expect(run(clean).ok).toBe(true);

    const cases: Array<[string, string, string]> = [
      ['nested-node-builtin', 'bad.js', 'import "node:fs";\n'],
      ['nested-browser-external', 'bad.mjs', 'import x from "__vite-browser-external";\n'],
      ['nested-better-sqlite3', 'bad.cjs', 'const m = "better_sqlite3.node";\n'],
      ['nested-electron', 'bad.js', 'import "electron";\n'],
      ['nested-node-generic', 'bad-node-generic.js', 'import "node:test";\n'],
      ['nested-bare-node-builtin', 'bad-bare.js', 'import fs from "fs/promises";\n'],
      ['nested-require-node', 'bad-require.cjs', 'const path = require("path");\n'],
      ['nested-dynamic-import-node', 'bad-dynamic.js', 'const m = import("node:sqlite");\n'],
    ];
    for (const [label, fileName, code] of cases) {
      const dir = mkdtempSync(join(tmpdir(), `renderer-bundle-${label}-`));
      tempDirs.push(dir);
      mkdirSync(join(dir, 'chunks', 'nested'), { recursive: true });
      writeFileSync(join(dir, 'chunks', 'nested', fileName), code, 'utf8');
      const result = run(join(dir));
      expect(result.ok, `${label} 应被 check-renderer-bundle 拒绝`).toBe(false);
      expect(result.output).toContain(`chunks/nested/${fileName}`);
    }
  });
});
