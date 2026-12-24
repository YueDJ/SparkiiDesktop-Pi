/**
 * 白屏回归守卫：renderer 不许把 Node-only 主进程依赖（@sparkii/approval 根入口 ->
 * audit.ts -> better-sqlite3）带进浏览器 bundle。
 *
 * 背景：HighRiskApprovalDialog.tsx 曾从 `@sparkii/approval` 根入口值导入
 * `DEFAULT_APPROVAL_TIMEOUT_MS`（packages/approval/src/index.ts 会 export * from
 * './audit.js'，audit.ts 顶层 `import Database from 'better-sqlite3'`）。Vite 把
 * better-sqlite3 打进 dist/assets/index-*.js；Electron file:// 启动时模块初始化抛
 * `TypeError: i is not a function`，renderer 未挂载、整页 #root 空白。
 * 单测在 Node 里跑，better-sqlite3 能正常加载，所以只有这条静态 import 守卫能在 CI 拦住。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_APPROVAL_TIMEOUT_MS } from '@sparkii/approval/src/constants.js';

const repoRoot = resolve(__dirname, '../../..');
const RENDERER_ROOTS = ['apps/desktop/src', 'apps/desktop/agents'];
const SRC_EXT = /\.(?:ts|tsx)$/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-electron']);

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

const IMPORT_RE = /\b(import|export)\b([\s\S]{0,400}?)\bfrom\s*['"]([^'"\n]+)['"]/g;

function collectImports(): ImportRef[] {
  const files = RENDERER_ROOTS.flatMap((rel) => walk(join(repoRoot, rel)));
  const refs: ImportRef[] = [];
  for (const full of files) {
    const source = readFileSync(full, 'utf8');
    const file = relative(repoRoot, full).replace(/\\/g, '/');
    for (const match of source.matchAll(IMPORT_RE)) {
      const [statement, keyword, clause, specifier] = match;
      const line = source.slice(0, match.index ?? 0).split('\n').length;
      const typeOnly = new RegExp(`^${keyword}\\s+type\\b`).test(`${keyword}${clause}`);
      // `import { type X, value }` 仍会产生运行时 import（除非全是 type 项）
      const named = /\{([^}]*)\}/.exec(clause)?.[1] ?? '';
      const hasRuntimeBinding = !typeOnly && (named.trim().length > 0
        ? named.split(',').some((part) => part.trim() && !/^type\s+/.test(part.trim()))
        : true);
      refs.push({ file, line, specifier, typeOnly: typeOnly || !hasRuntimeBinding, statement });
    }
  }
  return refs;
}

describe('renderer browser-safe imports（白屏回归守卫）', () => {
  it('renderer 不通过包根入口值导入 @sparkii/approval（会把 better-sqlite3 打进 bundle）', () => {
    const offenders = collectImports().filter((ref) =>
      !ref.typeOnly && (ref.specifier === '@sparkii/approval' || ref.specifier === '@sparkii/approval/src/index.js'));
    expect(
      offenders.map((o) => `${o.file}:${o.line} → ${o.specifier}`),
      '浏览器安全的常量请从 @sparkii/approval/src/constants.js 导入；根入口含 Node-only 的 audit.ts/better-sqlite3。',
    ).toEqual([]);
  });

  it('renderer 不直接导入 better-sqlite3 或 node:* 主进程存储模块', () => {
    const offenders = collectImports().filter((ref) =>
      !ref.typeOnly && (ref.specifier === 'better-sqlite3' || ref.specifier.endsWith('better-sqlite3')));
    expect(offenders.map((o) => `${o.file}:${o.line} → ${o.specifier}`)).toEqual([]);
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

  it('实际 Vite renderer bundle 不含 better-sqlite3（Electron file:// 白屏源）', async () => {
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
    const offenders = chunks
      .filter((c: any) => /better[-_]sqlite3/.test(String(c.code)))
      .map((c: any) => c.fileName);
    expect(offenders, 'renderer bundle 打进了 better-sqlite3 会导致 Electron 白屏').toEqual([]);
  }, 120_000);
});
