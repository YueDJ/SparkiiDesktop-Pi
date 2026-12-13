/**
 * 单写者静态守卫（任务 §7 / 设计 §5 尾注 / 附录 C2 "artifact-single-writer"，P1 段）。
 *
 * P1 的口径是**新代码不得新增 PNG 写者**，不是"全仓只剩 artifacts/**"（那是 P3）：
 *  - 新写的 `renderDiagram(` 调用点：只允许出现在 allowlist（现存写者逐条带到期期次）；
 *  - 新写的「PNG 目标 + writeBytes」路径：只允许 `electron/main/artifacts/**`
 *    （管线自己的唯一写者）与 allowlist。
 *
 * 为什么这条测试必须会红：写者一多，"output/figures/<name>.png 只有管线写"就不成立，
 * 派生键会被不带 `sparkii` 的图覆盖，manual 判定与自动提升全部失效。
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const repoRoot = resolve(__dirname, '../../..');
const SCAN_ROOT = 'apps/desktop';
const SOURCE_EXT = /\.(?:ts|tsx|mts|cts)$/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-electron', 'coverage', '.turbo', '.vite', 'test', 'e2e']);

/** 现存 PNG 写者白名单（逐条写清到期期次与原因；P3 收紧到"只有 artifacts/**"）。 */
interface WriterAllowance {
  file: string;
  /** `renderDiagram` = 调渲染 IPC；`png-write` = 以 `.png` 为目标的写盘。 */
  kind: 'renderDiagram' | 'png-write';
  /** 到期期次：P3 收口时删除。 */
  expiresIn: 'P2' | 'P3';
  why: string;
}

const ALLOWLIST: readonly WriterAllowance[] = [
  {
    file: 'apps/desktop/agents/bid-writing/surface/figure-batch.ts',
    kind: 'renderDiagram',
    expiresIn: 'P3',
    why: '历史「重渲图表」按钮的第三处渲染调用；P3 删 figure-batch 与按钮，改走 reconcile。',
  },
  {
    file: 'apps/desktop/electron/main/ipc.ts',
    kind: 'png-write',
    expiresIn: 'P3',
    why: '平台能力 sparkii:renderDiagram 的 handler：把渲染结果写回调用方指定路径（Workspace Admission + 审计）。P1 收回导出期那处 PNG 写者后，只剩这一个通用入口；P3 把标书工作区的调用点归零。',
  },
  {
    file: 'apps/desktop/agents/bid-writing/surface/index.tsx',
    kind: 'renderDiagram',
    expiresIn: 'P3',
    why: '标书面板「生成图表 / 保存图源」两处历史调用点；P3 收口后图只由管线出（本期内管线会在 spec 变化时自动补写 sparkii 出处）。',
  },
];

const allowKey = (entry: { file: string; kind: string }) => `${entry.file}::${entry.kind}`;
const ALLOWED = new Set(ALLOWLIST.map(allowKey));

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out);
      continue;
    }
    if (entry.isFile() && SOURCE_EXT.test(entry.name)) out.push(full);
  }
  return out;
}

/** 只认调用点；`preload/api-types.ts` 的方法签名（类型声明）不是写者。 */
function renderDiagramCallSites(source: string): number {
  const matches = [...source.matchAll(/\brenderDiagram\s*\(/g)];
  return matches.filter((match) => {
    const lineStart = source.lastIndexOf('\n', match.index ?? 0) + 1;
    const line = source.slice(lineStart, source.indexOf('\n', match.index ?? 0) === -1 ? undefined : source.indexOf('\n', match.index ?? 0));
    return !/\brenderDiagram\s*\(\s*req\s*:/.test(line);
  }).length;
}

/** 以 `.png` 为目标的写盘：写入口附近（同一段代码）出现 `.png`/figures 路径。 */
function isPngWriter(source: string): boolean {
  for (const match of source.matchAll(/\b(writeBytes|workspaceWriteBytes|writeDerived|writeUserConfirmed|promoteFigurePng)\b/g)) {
    const start = Math.max(0, (match.index ?? 0) - 400);
    const end = Math.min(source.length, (match.index ?? 0) + 800);
    if (/\.png\b|figures\//.test(source.slice(start, end))) return true;
  }
  return false;
}

interface Detected {
  file: string;
  kind: 'renderDiagram' | 'png-write';
}

function detect(): Detected[] {
  const files = walk(join(repoRoot, SCAN_ROOT));
  const found: Detected[] = [];
  for (const absolute of files) {
    const file = relative(repoRoot, absolute).replace(/\\/g, '/');
    const source = readFileSync(absolute, 'utf8');
    if (renderDiagramCallSites(source) > 0) found.push({ file, kind: 'renderDiagram' });
    // 管线自己的写者目录是唯一合法新家。
    if (file.startsWith('apps/desktop/electron/main/artifacts/')) continue;
    if (isPngWriter(source)) found.push({ file, kind: 'png-write' });
  }
  return found;
}

describe('P1 单写者守卫：新代码不得新增 PNG 写者', () => {
  const detected = detect();

  it('扫描不是空转（确实扫到了源码与已知调用点）', () => {
    expect(detected.length).toBeGreaterThan(0);
    expect(detected.map((entry) => entry.file)).toContain('apps/desktop/agents/bid-writing/surface/figure-batch.ts');
  });

  it('检测到的写者与 allowlist 逐条相等（新增一个 writer 就会红）', () => {
    const detectedKeys = detected.map(allowKey).sort();
    const allowedKeys = [...ALLOWED].sort();
    expect(detectedKeys).toEqual(allowedKeys);
  });

  it('allowlist 每条都写了到期期次与原因（P3 收紧时逐条删）', () => {
    for (const entry of ALLOWLIST) {
      expect(entry.expiresIn, `${entry.file} 缺少到期期次`).toMatch(/^P[23]$/);
      expect(entry.why.length).toBeGreaterThan(20);
    }
  });

  it('守卫能抓住一个新写的 PNG 写者（自检，防假绿）', () => {
    const newCaller = "const result = await sparkii.renderDiagram({\n  sessionId, path: 'output/figures/x.png',\n});";
    expect(renderDiagramCallSites(newCaller)).toBe(1);
    const newWrite = "await workspaceFiles.execute('writeBytes', { path: 'output/figures/x.png' });";
    expect(isPngWriter(newWrite)).toBe(true);
    // 类型声明不算调用点。
    expect(renderDiagramCallSites('renderDiagram(req: { sessionId: string }): Promise<void>;')).toBe(0);
  });
});
