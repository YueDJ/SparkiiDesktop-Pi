/**
 * 目录页码的**测量**（P0-1 的主进程部分）：把导出的 docx 转成 PDF，量出每条
 * 标题/图题/表题落在第几页。
 *
 * 为什么必须量而不能算：页码是**分页引擎的结果**——Word/WPS 的中文断行、标点挤压、
 * 表格行高、图片缩放都在里面，自己写一个「估算器」永远差一两行，误差会沿页累积。
 * 本项目的打印链路是 WPS 12（Word COM 在本机会挂死），所以就用它转一份 PDF，
 * 用 pdfjs 读每页的文字行，再由 `findTocPages()` 定位（纯函数、已单测覆盖）。
 *
 * 产物是**静态数字**：WPS 12 不刷新 `PAGEREF` 域，导出期算好写进 docx，成品打开就是
 * 正确的页码。（上一版成品 123 条目录页码全空，就是域没刷新的结果。）
 *
 * 找不到转换器（没装 WPS/LibreOffice）时**不猜页码**：返回 `CONVERT_UNAVAILABLE`，
 * 导出链路按「目录页码算不出来」拦住并说清楚怎么装/怎么指路（`SPARKII_DOCX_CONVERT`）。
 */
import { spawn } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  bodyDisplayPage,
  findTocPages,
  type TocPageMatch,
  type TocPageTarget,
} from '../../../shared/manuscript/toc-pages.js';

/** 转换器种类：WPS 的 `kwpsconvert` 与 LibreOffice 的 `soffice` 两种命令行。 */
export type DocxConverterKind = 'wps' | 'soffice';

export interface DocxConverter {
  kind: DocxConverterKind;
  path: string;
}

export interface MeasurePagesResult {
  ok: boolean;
  /** key（bookmark）→ 1-based 页码。 */
  pages: Map<string, number>;
  /** 一页里都没找到的条目（导出闸门列清单）。 */
  missed: TocPageTarget[];
  pageCount: number;
  /** 正文第一页（1-based）。 */
  bodyStartPage: number;
  /** 实际用的转换器（证据：哪台引擎量的）。 */
  converter?: DocxConverter;
  /** 失败码：`CONVERT_UNAVAILABLE` 没装转换器 / `CONVERT_FAILED` 转换报错 / `PDF_UNREADABLE`。 */
  code?: 'CONVERT_UNAVAILABLE' | 'CONVERT_FAILED' | 'PDF_UNREADABLE';
  reason?: string;
}

const EMPTY: MeasurePagesResult = { ok: false, pages: new Map(), missed: [], pageCount: 0, bodyStartPage: 1 };

/** 转换超时（秒）：47 页 4 MB 的稿子 WPS 约 4 秒，给足余量但不挂死导出。 */
const CONVERT_TIMEOUT_MS = 120_000;

function existsSyncSafe(path: string): boolean {
  try {
    // 路径不存在/O 盘掉线都当「没有」，发现阶段不抛异常。
    return existsSync(path);
  } catch {
    return false;
  }
}

/** `PATH` 里的可执行文件名（Windows 用 `;` 分隔，也认 POSIX）。 */
async function fromPath(names: string[]): Promise<DocxConverter | null> {
  const dirs = String(process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':');
  for (const name of names) {
    for (const dir of dirs) {
      if (!dir) continue;
      const candidate = join(dir, name);
      if (!existsSyncSafe(candidate)) continue;
      return { kind: name.startsWith('kwps') ? 'wps' : 'soffice', path: candidate };
    }
  }
  return null;
}

/** WPS 的安装根（注册表 InstallRoot）：`<root>\<version>\office6\kwpsconvert.exe`。 */
async function wpsFromRegistry(): Promise<DocxConverter | null> {
  if (process.platform !== 'win32') return null;
  for (const key of [
    'HKLM\\SOFTWARE\\WOW6432Node\\Kingsoft\\Office\\6.0\\common',
    'HKLM\\SOFTWARE\\Kingsoft\\Office\\6.0\\common',
    'HKCU\\SOFTWARE\\Kingsoft\\Office\\6.0\\common',
  ]) {
    const root = await regQuery(key, 'InstallRoot');
    if (!root) continue;
    const found = await findUnder(root, 'office6', 'kwpsconvert.exe');
    if (found) return { kind: 'wps', path: found };
  }
  return null;
}

function regQuery(key: string, value: string): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn('reg', ['query', key, '/v', value], { windowsHide: true });
    let out = '';
    child.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
    child.on('error', () => resolve(null));
    child.on('close', () => {
      const match = new RegExp(`${value}\\s+REG_SZ\\s+(.+)`).exec(out);
      resolve(match ? match[1].trim() : null);
    });
  });
}

/** 版本目录下的 `office6/kwpsconvert.exe`（如 `<root>/12.1.0.29690/office6/kwpsconvert.exe`）。 */
async function findUnder(root: string, middle: string, file: string): Promise<string | null> {
  try {
    const versions = await fs.readdir(root, { withFileTypes: true });
    for (const version of versions) {
      if (!version.isDirectory()) continue;
      const candidate = join(root, version.name, middle, file);
      if (existsSyncSafe(candidate)) return candidate;
    }
    const direct = join(root, middle, file);
    return existsSyncSafe(direct) ? direct : null;
  } catch {
    return null;
  }
}

/** 常见安装位置（注册表读不到时的兜底）。 */
async function fromKnownDirs(): Promise<DocxConverter | null> {
  const roots = [
    process.env['ProgramFiles'],
    process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Kingsoft') : '',
    process.env['ProgramFiles'] ? join(process.env['ProgramFiles'], 'Kingsoft') : '',
    process.env['ProgramFiles(x86)'] ? join(process.env['ProgramFiles(x86)'], 'Kingsoft') : '',
  ].filter((value): value is string => Boolean(value));
  for (const root of roots) {
    for (const sub of ['WPS Office', 'Kingsoft\\WPS Office']) {
      const found = await findUnder(join(root, sub), 'office6', 'kwpsconvert.exe');
      if (found) return { kind: 'wps', path: found };
    }
  }
  const libre = process.env['ProgramFiles'] ? join(process.env['ProgramFiles'], 'LibreOffice', 'program', 'soffice.exe') : '';
  if (libre && existsSyncSafe(libre)) return { kind: 'soffice', path: libre };
  return null;
}

/**
 * 找转换器（顺序）：显式环境变量 → PATH → 注册表里的 WPS 安装根 → 常见目录。
 *
 * `SPARKII_DOCX_CONVERT` 指一个可执行文件：文件名以 `kwps` 开头按 WPS 调，
 * 否则按 LibreOffice 调（这样打包机/CI 可以指到任意位置）。
 */
export async function discoverConverter(): Promise<DocxConverter | null> {
  const explicit = String(process.env.SPARKII_DOCX_CONVERT ?? process.env.SPARKII_WPS_CONVERT ?? '').trim();
  if (explicit && existsSyncSafe(explicit)) {
    return { kind: /kwps/i.test(basename(explicit)) ? 'wps' : 'soffice', path: explicit };
  }
  return (
    (await fromPath(['kwpsconvert.exe', 'kwpsconvert', 'soffice.exe', 'soffice']))
    ?? (await wpsFromRegistry())
    ?? (await fromKnownDirs())
  );
}

function runCapture(command: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const done = (code: number) => {
      if (settled) return;
      settled = true;
      resolve({ code, out: out.slice(-2000) });
    };
    const child = spawn(command, args, { windowsHide: true });
    const timer = setTimeout(() => {
      out += '\n（超时，已结束转换进程）';
      child.kill();
      done(-1);
    }, CONVERT_TIMEOUT_MS);
    child.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
    child.on('error', (error) => { out += `\n${error.message}`; done(-1); });
    child.on('close', (code) => { clearTimeout(timer); done(code ?? -1); });
  });
}

/** 把一份 docx 转成 PDF（WPS `word2pdf` / LibreOffice `--convert-to pdf`）。 */
async function convertToPdf(
  converter: DocxConverter,
  docxPath: string,
  outDir: string,
  outPdf: string,
): Promise<{ ok: boolean; reason?: string }> {
  if (converter.kind === 'wps') {
    const result = await runCapture(converter.path, ['word2pdf', docxPath, '-o', outPdf]);
    return existsSyncSafe(outPdf) ? { ok: true } : { ok: false, reason: `WPS 转换没有产出 PDF（exit ${result.code}）：${result.out.trim().slice(-300)}` };
  }
  const result = await runCapture(converter.path, [
    '--headless', '--norestore', '--convert-to', 'pdf', '--outdir', outDir, docxPath,
  ]);
  return existsSyncSafe(outPdf) ? { ok: true } : { ok: false, reason: `LibreOffice 转换没有产出 PDF（exit ${result.code}）：${result.out.trim().slice(-300)}` };
}

/**
 * PDF 每页的**文字行**（按 y 聚行、按 x 排序拼接）。
 *
 * 只做「页 → 行」这一件事；哪一行是目录项由 `findTocPages()` 判（纯函数）。
 */
export async function pdfPageLines(pdfPath: string): Promise<string[][]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs') as unknown as {
    getDocument(input: { data: Uint8Array; useSystemFonts?: boolean; isEvalSupported?: boolean }): {
      promise: Promise<{
        numPages: number;
        getPage(page: number): Promise<{
          getTextContent(): Promise<{ items: Array<{ str?: string; transform?: number[] }> }>;
        }>;
      }>;
    };
  };
  const data = new Uint8Array(await fs.readFile(pdfPath));
  const doc = await pdfjs.getDocument({ data, useSystemFonts: false, isEvalSupported: false }).promise;
  const pages: string[][] = [];
  for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
    const page = await doc.getPage(pageNumber);
    const content = await page.getTextContent();
    /**
     * 同一行的 y 不一定逐字相等：WPS 给标题里的「1.1」（西文字体）与汉字排了
     * 不同的基线/字号，按完全相同 y 聚行会把「1.1」拆到另一行（真机：标题只剩「磋商响应函」）。
     * 所以按 y 做**容差聚类**（4 pt；正文行距 23.4 pt，不会把两行并成一行）。
     */
    const clusters: Array<{ y: number; items: Array<{ x: number; text: string }> }> = [];
    for (const item of content.items) {
      const text = String(item.str ?? '');
      if (!text.trim()) continue;
      const transform = item.transform ?? [1, 0, 0, 1, 0, 0];
      const y = Number(transform[5] ?? 0);
      const x = Number(transform[4] ?? 0);
      const cluster = clusters.find((candidate) => Math.abs(candidate.y - y) <= 4);
      if (cluster) cluster.items.push({ x, text });
      else clusters.push({ y, items: [{ x, text }] });
    }
    // PDF 的 y 轴向上：页面上第一行 y 最大；同一行按 x 从左到右。
    const lines = clusters
      .sort((a, b) => b.y - a.y)
      .map((cluster) => cluster.items.sort((a, b) => a.x - b.x).map((item) => item.text).join(''));
    pages.push(lines);
  }
  return pages;
}

export interface MeasurePagesOptions {
  /** 指定转换器（测试注入）。 */
  converter?: DocxConverter;
  /** 转换/读 PDF 的临时目录根（测试注入）。 */
  tempRoot?: string;
  /** 保留临时文件（排障用）。 */
  keepTemp?: boolean;
}

/**
 * 量一份 docx 的分页：转 PDF → 每页文字行 → `findTocPages()`。
 *
 * `targets` 必须是**文档顺序**（标题与图/表题混排），由编译器给（`tocTargets`）。
 */
export async function measureDocxPages(
  docx: Buffer,
  targets: TocPageTarget[],
  options: MeasurePagesOptions = {},
): Promise<MeasurePagesResult> {
  const converter = options.converter ?? await discoverConverter();
  if (!converter) {
    return {
      ...EMPTY,
      code: 'CONVERT_UNAVAILABLE',
      reason: '找不到 WPS/LibreOffice 的 docx→PDF 转换器，算不出目录页码（可装 WPS，或用 SPARKII_DOCX_CONVERT 指到 kwpsconvert.exe/soffice.exe）',
    };
  }
  const dir = await fs.mkdtemp(join(options.tempRoot ?? tmpdir(), 'sparkii-pages-'));
  const docxPath = join(dir, 'document.docx');
  const pdfPath = join(dir, 'document.pdf');
  try {
    await fs.writeFile(docxPath, docx);
    const converted = await convertToPdf(converter, docxPath, dir, pdfPath);
    if (!converted.ok) {
      return { ...EMPTY, code: 'CONVERT_FAILED', converter, reason: converted.reason ?? 'docx→PDF 转换失败' };
    }
    let pages: string[][];
    try {
      pages = await pdfPageLines(pdfPath);
    } catch (error) {
      return {
        ...EMPTY,
        code: 'PDF_UNREADABLE',
        converter,
        reason: `PDF 读不出来：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const match: TocPageMatch = findTocPages(targets, pages);
    // P1-11：成品正文另起一节、页码从第 1 页起，目录里必须写**正文节显示的页码**，
    // 不是 PDF 物理页（物理页含封面与目录）。
    const displayed = new Map<string, number>();
    for (const [key, physical] of match.pages) displayed.set(key, bodyDisplayPage(physical, match.bodyStartPage));
    return {
      ok: true,
      pages: displayed,
      missed: match.missing,
      pageCount: pages.length,
      bodyStartPage: match.bodyStartPage,
      converter,
    };
  } finally {
    if (!options.keepTemp) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
