/**
 * `pending:` 素材占位 → 占位 PNG 的**薄转换层**（P2b）。
 *
 * 位置为什么在主进程、而不是 `docx-compile-service.ts` 里：那个编译器的输入只有
 * markdown + 图片字节，它不该知道渲染器、更不该自己写工作区文件。所以顺序是
 * 「正文先换掉 pending 引用（本模块），再交给 `compileDocx()` 编译」。
 *
 * 三条硬规则：
 *  1. **正文不改**：`.md` 里的 `pending:` 原样留着（人工替换的是 PNG，不是 markdown）。
 *     本模块只产出「本次导出用的」那一份改写结果。
 *  2. **同名素材只渲染一张、只提醒一次**：同一张资质在多个章节引用很常见，
 *     图号各自独立（它们仍是正常图片块），但文件与提示都只有一份。
 *  3. **渲染/写盘全部走注入的 IO**（主进程侧接 `workspaceFiles.execute`），
 *     本模块自己不开文件、不碰路径准入——所以它可以在测试里被完整驱动。
 *
 * 幂等：占位 PNG 与旁边那行指纹（`pending-<slug>.txt`，记录「名称 + 提示」）都在
 * 且对得上就不再重渲；名称/提示变了就重渲一次。
 */
import {
  DEFAULT_PENDING_HINT,
  PLACEHOLDER_HEIGHT,
  PLACEHOLDER_WIDTH,
  parsePendingRef,
  pendingFigureRef,
  pendingStampFile,
} from './figure-placeholder.js';

/** 工作区里占位图的落盘目录（与其它图同目录）。 */
export const PENDING_FIGURES_DIR = 'output/figures';

export interface PendingChapter {
  title: string;
  markdown: string;
  /** 章号（大纲的一级章号，图号用）；这里只**原样透传**，不参与占位图改写。 */
  number?: number;
}

export interface PendingMaterial {
  /** 素材名称（去重后的口径）。 */
  name: string;
  /** 建议规格（`?` 后面那段，或默认值）。 */
  hint: string;
  /** 正文里改写成的引用：`figures/pending-<slug>.png`。 */
  ref: string;
  /** 本次导出是否新渲染了这张占位图（已存在且提示没变就是 false）。 */
  rendered: boolean;
}

export interface PreparedPendingFigures {
  /** 把 `pending:` 换成真实图片引用的正文（顺序/其它内容一字不动）。 */
  chapters: PendingChapter[];
  /** 去重后的素材清单（按首次出现顺序）。 */
  materials: PendingMaterial[];
  /** 渲染失败的素材名（这些引用 tetap 不换成坏路径，见下方说明）。 */
  failures: string[];
  /** 导出体检行（N 处素材待插入）；一条都不需要时是空数组。 */
  warnings: string[];
}

export interface PendingFigureIo {
  /** 目标 PNG 是否已落盘。 */
  exists(pngPath: string): Promise<boolean>;
  /** 上次落盘时记的指纹（`名称\n提示\n`）；文件不在返回 null。 */
  stampOf(stampPath: string): Promise<string | null>;
  /** 渲染并落盘一份占位图 + 指纹（写盘必须走受控写入路径）。 */
  render(input: {
    name: string;
    hint: string;
    pngPath: string;
    stampPath: string;
    stamp: string;
  }): Promise<{ ok: boolean; reason?: string }>;
}

/** 导出体检里那一条汇总的固定开头（UI 靠它把「提醒」与「错误」分开）。 */
export const PENDING_WARNING_PREFIX = '本稿有';
export const PENDING_WARNING_TAIL = '处素材待插入';

/** 这条导出体检是不是「素材待插入」提醒（不是错误）。 */
export function isPendingMaterialWarning(warning: string): boolean {
  return /^本稿有 \d+ 处素材待插入/.test(String(warning ?? ''));
}

/**
 * 一条导出体检的汇总文案：`本稿有 2 处素材待插入：营业执照（副本）、资质证书`。
 *
 * 措辞不用「缺少 / 缺失 / 失败」：这是让人**补材料**的提醒，导出本身是成功的
 * （界面另外用一条独立横幅写「素材待插入（不影响导出）」把它和错误类体检分开）。
 */
export function pendingMaterialWarning(materials: Array<{ name: string }>): string | null {
  if (!materials.length) return null;
  return `${PENDING_WARNING_PREFIX} ${materials.length} ${PENDING_WARNING_TAIL}：${materials
    .map((m) => m.name)
    .join('、')}`;
}

/** 正文里所有 `pending:` 引用（保持出现顺序，不去重）。 */
export function pendingRefsIn(markdown: string): string[] {
  const out: string[] = [];
  for (const match of String(markdown ?? '').matchAll(/\]\((pending:[^)\n]+)\)/g)) out.push(match[1]);
  return out;
}

/**
 * 汇总正文里的素材需求：按素材名去重（首次出现定顺序），
 * 提示取「第一条明确写了建议」的那条（全是缺省就用缺省）。
 */
export function collectPendingMaterials(chapters: PendingChapter[]): Array<{ name: string; hint: string }> {
  const byName = new Map<string, { name: string; hint: string }>();
  for (const chapter of chapters) {
    for (const ref of pendingRefsIn(chapter.markdown)) {
      const parsed = parsePendingRef(ref);
      if (!parsed) continue;
      const found = byName.get(parsed.name);
      if (!found) {
        byName.set(parsed.name, parsed);
        continue;
      }
      // 同一素材多处引用、只在一处写了建议：用那条更具体的。
      if (found.hint === DEFAULT_PENDING_HINT && parsed.hint !== DEFAULT_PENDING_HINT) found.hint = parsed.hint;
    }
  }
  return [...byName.values()];
}

/** 把一份 markdown 里的 `pending:<名称>` 全部换成对应 PNG 引用（其余字符不动）。 */
export function rewritePendingRefs(markdown: string, refOf: (name: string) => string | null): string {
  return String(markdown ?? '').replace(/\]\((pending:[^)\n]+)\)/g, (whole, ref: string) => {
    const parsed = parsePendingRef(ref);
    const target = parsed ? refOf(parsed.name) : null;
    return target ? `](${target})` : whole;
  });
}

/**
 * 导出前的一次预处理：确保每张占位图在盘上，并把正文引用换成真路径。
 *
 * 渲染失败时**保留原文** `pending:` 引用（编译器会把它当成缺失图片跳过并照常报
 * 「引用了不存在的图」），同时在 `failures` 里点名——绝不写一个指向坏文件的路径。
 */
export async function preparePendingFigures(
  chapters: PendingChapter[],
  io: PendingFigureIo,
): Promise<PreparedPendingFigures> {
  const wanted = collectPendingMaterials(chapters);
  const materials: PendingMaterial[] = [];
  const failures: string[] = [];
  for (const material of wanted) {
    const ref = pendingFigureRef(material.name);
    const pngPath = `${PENDING_FIGURES_DIR}/${ref.replace(/^figures\//, '')}`;
    const stampPath = `${PENDING_FIGURES_DIR}/${pendingStampFile(material.name)}`;
    // 指纹除了「名称 + 提示」还带**占位图尺寸**：规范改了占位图的高度（第 2 批：
    // A4 整页 816px → 0.40 版心高 330px）时，老项目盘上那张 816px 的旧占位图
    // 必须重渲，否则「改名/改提示才重渲」会让旧尺寸的占位图永远赖在稿子里。
    const stamp = `${material.name}\n${material.hint}\n${PLACEHOLDER_WIDTH}x${PLACEHOLDER_HEIGHT}\n`;
    let rendered = false;
    const upToDate = (await io.exists(pngPath)) && (await io.stampOf(stampPath)) === stamp;
    if (!upToDate) {
      const result = await io.render({ name: material.name, hint: material.hint, pngPath, stampPath, stamp });
      if (!result.ok) {
        failures.push(`${material.name}（${result.reason ?? '渲染失败'}）`);
        continue;
      }
      rendered = true;
    }
    materials.push({ ...material, ref, rendered });
  }
  const refByName = new Map(materials.map((m) => [m.name, m.ref]));
  const rewritten = chapters.map((chapter) => ({
    ...chapter,
    markdown: rewritePendingRefs(chapter.markdown, (name) => refByName.get(name) ?? null),
  }));
  const warnings: string[] = [];
  const summary = pendingMaterialWarning(materials);
  if (summary) warnings.push(summary);
  if (failures.length) warnings.push(`占位图渲染失败，这几处素材图会缺失：${failures.join('、')}`);
  return { chapters: rewritten, materials, failures, warnings };
}
