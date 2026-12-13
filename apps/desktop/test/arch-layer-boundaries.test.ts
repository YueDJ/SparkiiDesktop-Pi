/**
 * 分层守卫：**主进程 / shared / packages 不许 import 智能体层**。
 *
 * 为什么要这条测试：`electron/main/ipc.ts` 曾经直接
 * `import { renderPlaceholderHtml } from '../../agents/bid-writing/surface/figure-placeholder.js'`。
 * 主进程的导出链路是产品主干，智能体层是会不断增减的插件面——主干依赖插件面以后
 * 每加一个智能体都更难拆，而且 `agents → shared`（模板用共用外框）与
 * `shared → agents`（再借点常量）一旦同时存在，就是目录级双向边，没人记得它为什么存在。
 * 所以那三个模块搬到了 `shared/figures/`，这条测试负责"不许再长回来"。
 *
 * 允许的方向（唯一的例外逐条列在 `TYPE_ONLY_ALLOW` 里）：
 *   electron/** ──▶ shared/**         （主干可以用中立工具）
 *   shared/**   ──▶ shared/**         （中立层内部）
 *   agents/**   ──▶ shared/**         （智能体可以用中立工具）
 *   agents/**   ──▶ agents/**         （智能体内部）
 *   packages/** ──▶ packages/**       （包之间按 workspace 依赖走）
 *
 * 禁止的方向：electron/**、shared/**、packages/** ──▶ agents/**
 *
 * 注：本条只判 **import 语句**。按路径字符串取数据（`readFileSync(join(..., 'agents/...'))`）
 * 不是模块依赖，不在管辖范围内——例如 `electron/main/security/docx-compile-profile.ts`
 * 里那句注释提到的 `agents/bid-writing/surface/requirements-store.ts` 只是"同一个文件名口径"。
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, relative, resolve } from 'node:path';

/** 被守卫的源码根（相对仓库根）。 */
const GUARDED_ROOTS = ['apps/desktop/electron', 'apps/desktop/shared', 'packages'];
/** 智能体层的目录（相对仓库根，posix）。 */
const AGENTS_DIR = 'apps/desktop/agents';
const SOURCE_EXT = /\.(?:ts|tsx|mts|cts)$/;

/** 扫描时跳过的目录名（构建产物 / 依赖 / 夹具里的第三方代码）。 */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-electron', 'coverage', '.turbo', '.vite']);

/**
 * 白名单：**只允许 `import type` / `export type`**，编译后不产生任何 import，
 * 所以既不会把智能体层代码拉进主进程 bundle，也不会形成运行时依赖环。
 * 每条都必须写清原因；条目失效（文件没了 / 不再 import / 不再是 type-only）会被下面的测试揪出来。
 */
const TYPE_ONLY_ALLOW: ReadonlyArray<{ file: string; specifier: string; why: string }> = [
  {
    file: 'apps/desktop/shared/bid-project/project-list-cache.ts',
    specifier: '../../agents/bid-writing/surface/requirement-coverage.js',
    why: '项目列表的持久缓存只借 `RequirementSummary` 类型来标注缓存里的摘要快照；type-only。这个模块搬到 shared 是为了让主进程（PR-2 导入命令）复用同一个 `project.json` 写路径，运行时不引用智能体层。',
  },
  {
    file: 'apps/desktop/shared/bid-project/project-list-cache.ts',
    specifier: '../../agents/bid-writing/surface/project-list.js',
    why: '同上：只借 `UnreadableProjectRef` 类型（缓存里存一份读不到的项目列表），type-only，运行时不引用智能体层。',
  },
];

interface Violation {
  /** 仓库相对路径（posix）。 */
  file: string;
  /** 1 起的行号。 */
  line: number;
  /** 原样写在 import 里的模块说明符。 */
  specifier: string;
  /** 解析后的仓库相对路径（posix）。 */
  resolved: string;
  /** `import type` / `export type`（编译后会被擦掉）。 */
  typeOnly: boolean;
}

/** 源码里所有「语句 → 模块说明符」；跨行的 `import {\n a,\n b\n} from '…'` 也要认。 */
const FROM_RE = /\b(import|export)\b([\s\S]{0,500}?)\bfrom\s*['"]([^'"\n]+)['"]/g;
/** 动态 `import('…')` 与 `require('…')`：同样是运行时的模块依赖。 */
const CALL_RE = /\b(?:import|require)\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g;

/**
 * 一条 import 是否落在智能体层里。
 * 只按**相对路径**判断（裸包名 / 别名走各自 package 的解析，不在这里猜）。
 */
function agentsTargetOf(fileRel: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const normalized = posix.normalize(posix.join(posix.dirname(fileRel), specifier));
  // 跑出仓库根的相对路径不算（那种说明写法本身已经不对，不在这里判）。
  if (normalized.startsWith('../')) return null;
  return normalized === AGENTS_DIR || normalized.startsWith(`${AGENTS_DIR}/`) ? normalized : null;
}

/** 扫一段源码，返回它 import 了哪些智能体层模块。 */
function scanSource(fileRel: string, source: string): Violation[] {
  const found: Violation[] = [];
  const lineOf = (index: number) => source.slice(0, index).split('\n').length;
  for (const match of source.matchAll(FROM_RE)) {
    const [, keyword, clause, specifier] = match;
    const target = agentsTargetOf(fileRel, specifier);
    if (!target) continue;
    // `import type {…} from '…'` / `export type {…} from '…'`：整条语句编译后被擦掉。
    const typeOnly = new RegExp(`^${keyword}\\s+type\\b`).test(`${keyword}${clause}`);
    found.push({ file: fileRel, line: lineOf(match.index ?? 0), specifier, resolved: target, typeOnly });
  }
  for (const match of source.matchAll(CALL_RE)) {
    const specifier = match[1];
    const target = agentsTargetOf(fileRel, specifier);
    if (!target) continue;
    // 动态导入在运行时才解析，一样算依赖；`require` 同理。
    found.push({ file: fileRel, line: lineOf(match.index ?? 0), specifier, resolved: target, typeOnly: false });
  }
  return found;
}

/** 递归收集被守卫的源码文件（仓库相对路径，posix）。 */
function guardedFiles(repoRoot: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full);
        continue;
      }
      if (!entry.isFile() || !SOURCE_EXT.test(entry.name)) continue;
      out.push(relative(repoRoot, full).replace(/\\/g, '/'));
    }
  };
  for (const root of GUARDED_ROOTS) {
    const full = join(repoRoot, root);
    try {
      if (statSync(full).isDirectory()) walk(full);
    } catch {
      // 根不存在（比如某个 workspace 被裁掉）就跳过，不让守卫本身变成噪音。
    }
  }
  return out.sort();
}

/** `__dirname` 是 `apps/desktop/test`；仓库根在它上面三层（有 `pnpm-workspace.yaml` 的那层）。 */
const repoRoot = resolve(__dirname, '../../..');
const allowKey = (entry: { file: string; specifier: string }) => `${entry.file} → ${entry.specifier}`;
const ALLOWED = new Set(TYPE_ONLY_ALLOW.map(allowKey));

describe('分层守卫：main / shared / packages 不许 import agents', () => {
  const files = guardedFiles(repoRoot);
  const violations = files.flatMap((file) => scanSource(file, readFileSync(join(repoRoot, file), 'utf8')));

  it('这条守卫确实扫到了源码（不是空转）', () => {
    expect(files.length).toBeGreaterThan(50);
    expect(files).toContain('apps/desktop/electron/main/ipc.ts');
    expect(files).toContain('apps/desktop/shared/figures/figure-frame.ts');
  });

  it('没有指向 agents 层的运行时 import', () => {
    const offenders = violations.filter((v) => !v.typeOnly && !ALLOWED.has(allowKey(v)));
    expect(
      offenders.map((v) => `${v.file}:${v.line} → ${v.specifier}（解析为 ${v.resolved}）`),
      `主进程 / 中立层不许依赖智能体层：把用到的模块搬到 shared/ 再 import；` +
        `确实只能借类型时用 \`import type\` 并加进 TYPE_ONLY_ALLOW 写清原因。`,
    ).toEqual([]);
  });

  it('允许的例外只有白名单里那几条，且都是 type-only', () => {
    const typeOnly = violations.filter((v) => v.typeOnly);
    expect(typeOnly.map(allowKey).sort()).toEqual([...ALLOWED].sort());
    for (const violation of typeOnly) {
      const entry = TYPE_ONLY_ALLOW.find((e) => allowKey(e) === allowKey(violation));
      expect(entry?.why, `${allowKey(violation)} 白名单缺原因`).toMatch(/\S/);
    }
  });

  it('白名单没有过期条目（文件还在、import 还在、原因非空）', () => {
    for (const entry of TYPE_ONLY_ALLOW) {
      const source = readFileSync(join(repoRoot, entry.file), 'utf8');
      expect(source, `${entry.file} 里已经没有 ${entry.specifier} 的 import，删掉这条白名单`).toContain(
        `from '${entry.specifier}'`,
      );
      expect(entry.why.length, `${entry.file} 的白名单原因太短`).toBeGreaterThan(20);
    }
  });

  it('扫描器自身认得跨行 import / 动态 import / 非 agents 的引用', () => {
    const sample = [
      "import {\n  a,\n  b,\n} from '../../agents/bid-writing/surface/figure-html.js';",
      "import type { DiagramSpec } from '../../agents/bid-writing/surface/figure-converter.js';",
      "const lazy = await import('../../agents/x/y.js');",
      "import { esc } from './figure-frame.js';",
      "import { host } from '@sparkii/agent-host';",
    ].join('\n');
    const hits = scanSource('apps/desktop/electron/main/x.ts', sample);
    expect(hits.map((h) => [h.specifier, h.typeOnly])).toEqual([
      ['../../agents/bid-writing/surface/figure-html.js', false],
      ['../../agents/bid-writing/surface/figure-converter.js', true],
      ['../../agents/x/y.js', false],
    ]);
    expect(hits[0].resolved).toBe('apps/desktop/agents/bid-writing/surface/figure-html.js');
  });

  it('导出链路的起点在 shared/figures（搬家后的形状，防止悄悄搬回 agents）', () => {
    const ipc = readFileSync(join(repoRoot, 'apps/desktop/electron/main/ipc.ts'), 'utf8');
    // 占位图渲染（P1 起）在管线编排层，仍然从 shared/figures 取，不从 agents 取。
    const pipeline = readFileSync(join(repoRoot, 'apps/desktop/electron/main/artifacts/pipeline.ts'), 'utf8');
    expect(pipeline).toContain("from '../../../shared/figures/figure-placeholder.js'");
    expect(ipc).toContain("from '../../shared/figures/pending-figures.js'");
    expect(ipc).not.toMatch(/from\s+['"][^'"]*agents\//);
  });

  it('shared/figures 自己对 agents 的 **runtime** import 为 0（P1 搬迁后的口径）', () => {
    // 与上面的总守卫同口径，但抽出来单钉一次：`figure-frame.ts` / `figure-placeholder.ts`
    // 曾经借 figure-converter 的类型；P1 把 converter 搬进 shared 之后就应一条都不剩。
    const figureFiles = files.filter((file) => file.startsWith('apps/desktop/shared/figures/'));
    expect(figureFiles.length).toBeGreaterThan(5);
    const runtimeHits = figureFiles
      .flatMap((file) => scanSource(file, readFileSync(join(repoRoot, file), 'utf8')))
      .filter((hit) => !hit.typeOnly);
    expect(runtimeHits.map((hit) => `${hit.file}:${hit.line} → ${hit.specifier}`)).toEqual([]);
  });
});
