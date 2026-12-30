/**
 * 单写者静态守卫（设计 §5 尾注 / 附录 C2 "artifact-single-writer"，**P3 口径**）。
 *
 * P1 的口径是「新代码不得新增 PNG 写者」+ 现存写者逐条 allowlist（带到期期次）；
 * P3 把 allowlist **清零**，守卫收紧成两条硬结论：
 *  1. 全仓写 `output/figures/*.png` 的地方**只剩** `apps/desktop/electron/main/artifacts/**`
 *     （管线自己的唯一写者目录）；
 *  2. `agents/bid-writing/**` 里没有任何 `renderDiagram(` 的 **runtime 调用/导入**
 *     （`renderDiagram` IPC 作为平台能力保留）。
 *
 * 匹配口径（否则会永远假红）：
 *  - **定义处**豁免：`ipc.ts` 的 `sparkii:renderDiagram` handler 本身是平台能力的定义，
 *    它按调用方给的路径写盘，不是标书图产物写者；
 *  - **类型声明处**豁免：`preload/api-types.ts` 的 `renderDiagram(req: …): Promise<…>;`
 *    是签名，不是调用点；
 *  - 只认 **runtime**：`import type` / 纯类型上下文不算。
 *
 * 为什么这条测试必须会红：写者一多，"output/figures/<name>.png 只有管线写" 就不成立，
 * 派生键会被不带 `sparkii` 的图覆盖，manual 判定与自动提升全部失效。
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const repoRoot = resolve(__dirname, '../../..');
/** 全仓（app + packages）：P3 不再只看 `apps/desktop`。 */
const SCAN_ROOTS = ['apps', 'packages'] as const;
const SOURCE_EXT = /\.(?:ts|tsx|mts|cts)$/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-electron', 'coverage', '.turbo', '.vite', 'test', 'e2e']);

/** 唯一合法的 PNG 写者目录（管线内部 principal）。 */
const WRITER_HOME = 'apps/desktop/electron/main/artifacts/';
/** 标书智能体层的图相关代码：这里不许出现 runtime 的 `renderDiagram`。 */
const AGENT_ROOT = 'apps/desktop/agents/bid-writing/';

/** 写盘入口（名字本身就是"写文件"）；命中后再看目标是不是 `.png`。 */
const WRITE_CALLS = /\b(writeBytes|workspaceWriteBytes|writeDerived|writeUserConfirmed|promoteFigurePng|writeFileSync|copyFileSync|renameSync)\b/g;

function walk(dir: string, out: string[] = []): string[] {
  let entries: ReturnType<typeof readdirSync>;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out);
      continue;
    }
    if (entry.isFile() && SOURCE_EXT.test(entry.name)) out.push(full);
  }
  return out;
}

/** 去掉注释：注释里写路径/函数名不是写者，也不是调用点。 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/**
 * 摘掉 `sparkii:renderDiagram` 的 handler 定义（平台能力定义处，豁免）。
 * 只在这个文件里出现；没有就原样返回。
 */
export function withoutRenderDiagramHandler(source: string): string {
  const start = source.indexOf("ipcMain.handle('sparkii:renderDiagram'");
  if (start < 0) return source;
  for (const marker of ['\n  });', '\n    });', '\n        });']) {
    const close = source.indexOf(marker, start);
    if (close >= 0) return `${source.slice(0, start)}\n${source.slice(close + marker.length)}`;
  }
  return source;
}

/**
 * runtime 的 `renderDiagram` 用法计数。
 *
 * 排除两类「不是调用」的形态（否则守卫永远是红的）：
 *  - 类型声明：`renderDiagram(req: {...}): Promise<…>;`
 *  - `import type { renderDiagram }` / `typeof renderDiagram`
 */
export function renderDiagramRuntimeUses(source: string): number {
  const code = stripComments(source);
  let count = 0;
  for (const match of code.matchAll(/\brenderDiagram\s*(?:\(|:|\b)/g)) {
    const index = match.index ?? 0;
    const lineStart = code.lastIndexOf('\n', index) + 1;
    const line = code.slice(lineStart, code.indexOf('\n', index) === -1 ? undefined : code.indexOf('\n', index));
    // 签名（`renderDiagram(req: …): Promise<…>;`）——类型声明，不是调用。
    if (/^\s*renderDiagram\s*\(\s*req\s*:/.test(line) || /\brenderDiagram\s*\(\s*req\s*:/.test(line)) continue;
    // `import type { renderDiagram }` 不是 runtime 导入。
    if (/^\s*import\s+type\b/.test(line)) continue;
    count += 1;
  }
  return count;
}

/** 写入口附近（同一段代码）出现 `.png` / figures 路径 ⇒ 这个文件写图产物。 */
export function isPngWriter(source: string): boolean {
  const code = stripComments(source);
  for (const match of code.matchAll(WRITE_CALLS)) {
    const start = Math.max(0, (match.index ?? 0) - 400);
    const end = Math.min(code.length, (match.index ?? 0) + 800);
    if (/\.png\b|figures\//.test(code.slice(start, end))) return true;
  }
  return false;
}

interface Detected {
  file: string;
  kind: 'renderDiagram' | 'png-write';
}

function detect(files?: string[]): Detected[] {
  const scanned = files ?? SCAN_ROOTS.flatMap((root) => walk(join(repoRoot, root)));
  const found: Detected[] = [];
  for (const absolute of scanned) {
    const file = relative(repoRoot, absolute).replace(/\\/g, '/');
    // 定义处：平台能力的 handler 按调用方路径写盘，不是图产物写者。
    const source = stripComments(readFileSync(absolute, 'utf8'));
    const code = (file === 'apps/desktop/electron/main/ipc.ts' || file.startsWith('apps/desktop/electron/main/ipc/'))
      ? withoutRenderDiagramHandler(source)
      : source;
    if (file.startsWith(AGENT_ROOT) && renderDiagramRuntimeUses(source) > 0) {
      found.push({ file, kind: 'renderDiagram' });
    }
    if (file.startsWith(WRITER_HOME)) continue;
    if (isPngWriter(code)) found.push({ file, kind: 'png-write' });
  }
  return found;
}

describe('P3 单写者守卫：全仓 PNG 写者只剩 electron/main/artifacts/**', () => {
  const detected = detect();

  it('扫描不是空转（确实扫到了源码）', () => {
    const files = SCAN_ROOTS.flatMap((root) => walk(join(repoRoot, root)));
    expect(files.length).toBeGreaterThan(300);
  });

  it('allowlist 已清零：检测到的写者集合必须为空', () => {
    expect(detected).toEqual([]);
  });

  it('agents/bid-writing/** 里没有 renderDiagram 的 runtime 调用', () => {
    const agentFiles = walk(join(repoRoot, AGENT_ROOT));
    expect(agentFiles.length).toBeGreaterThan(20);
    for (const absolute of agentFiles) {
      const source = readFileSync(absolute, 'utf8');
      expect(
        renderDiagramRuntimeUses(source),
        `${relative(repoRoot, absolute)} 里还有 renderDiagram 调用`,
      ).toBe(0);
    }
  });

  it('守卫能抓住一个新写的 PNG 写者（自检，防假绿）', () => {
    const newCaller = "const result = await sparkii.renderDiagram({\n  sessionId, path: 'output/figures/x.png',\n});";
    expect(renderDiagramRuntimeUses(newCaller)).toBe(1);
    const newWrite = "await workspaceFiles.execute('writeBytes', { path: 'output/figures/x.png' });";
    expect(isPngWriter(newWrite)).toBe(true);
    // 类型声明 / type-only 导入不算 runtime。
    expect(renderDiagramRuntimeUses('renderDiagram(req: { sessionId: string }): Promise<void>;')).toBe(0);
    expect(renderDiagramRuntimeUses("import type { renderDiagram } from './x.js';")).toBe(0);
    // 注释里的路径不是写者。
    expect(isPngWriter("// 以前这里写 output/figures/x.png（已删）\nconst x = 1;")).toBe(false);
    // 定义处豁免：handler 自己那段不算写者。
    const handler = [
      "  ipcMain.handle('sparkii:renderDiagram', async (_e, req) => {",
      "    return workspaceFiles.execute('writeBytes', { path: req.path });",
      '  });',
      '  const after = 1;',
    ].join('\n');
    expect(withoutRenderDiagramHandler(handler)).not.toContain('writeBytes');
    expect(withoutRenderDiagramHandler(handler)).toContain('const after = 1;');
  });
});
