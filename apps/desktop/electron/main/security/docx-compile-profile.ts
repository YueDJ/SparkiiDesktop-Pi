/**
 * 导出前解析「这个项目按哪套格式走」— 读 `input/requirements.json` → `resolveProfile()`。
 *
 * 为什么要单独一个文件：`ipc.ts` 的 `sparkii:compileDocx` 处理里只留**一行**调用，
 * 这样别处改 compile 处理（素材占位 `pending:`、warnings 通道）时不会互相搅在一起。
 * 读文件这件事靠 `readFile` 注入（工作区读文件必须走 fenced 的 workspaceFiles，
 * 主进程不在这里自己去碰磁盘路径）。
 *
 * 语义：
 * - 文件不存在 / 空 / 读不了 → 默认中文投标格式，**不报错**（老项目没有这份文件）；
 * - 文件在但读不懂（JSON 坏了）→ 仍用默认，但**要告警**：招标要求里可能就有格式条款，
 *   静默回落等于「看起来满足了」；
 * - 识别不了的格式条目 → 原样进 `unresolved` + 一条 warning，绝不猜。
 */
import {
  DEFAULT_BID_PROFILE,
  formatRequirementTexts,
  resolveProfile,
  type DocxFormatProfile,
  type ResolvedDocxProfile,
} from './docx-format-profile.js';
import {
  captionPlacementLabelOf,
  cmLabelOf,
  describeFormatProfile,
  lineLabelOf,
  sizeLabelOf,
  type CompileFormatBinding,
  type CompileFormatSummary,
} from '../../../shared/docx-format-summary.js';

/** 招标要求清单（与 `agents/bid-writing/surface/requirements-store.ts` 同一路径）。 */
export const REQUIREMENTS_FILE = 'input/requirements.json';

export interface ResolvedCompileProfile {
  /** 传给 `compileDocx()` 的排版规格。 */
  profile: DocxFormatProfile;
  /** 回给界面的摘要（一行 + 逐条绑定）。 */
  summary: CompileFormatSummary;
  /** 直接并进导出 warnings 的提示（读不懂的清单 / 识别不了的条款）。 */
  warnings: string[];
}

/** 逐条比对 profile 与默认值的差异 → 「落到哪个设置」。 */
export function describeProfileDiff(
  base: DocxFormatProfile,
  next: DocxFormatProfile,
): string[] {
  const out: string[] = [];
  if (next.font.eastAsia !== base.font.eastAsia) out.push(`正文字体 ${next.font.eastAsia}`);
  if (next.headingFont.eastAsia !== base.headingFont.eastAsia) out.push(`标题字体 ${next.headingFont.eastAsia}`);
  if (next.bodySizeHalfPt !== base.bodySizeHalfPt) {
    out.push(`正文字号 ${sizeLabelOf(next.bodySizeHalfPt)}`);
  }
  if (next.line !== base.line || next.lineRule !== base.lineRule) {
    out.push(`行距 ${lineLabelOf(next.line, next.lineRule)}`);
  }
  const marginLabels: Array<[keyof DocxFormatProfile['margins'], string]> = [
    ['top', '上边距'],
    ['bottom', '下边距'],
    ['left', '左边距'],
    ['right', '右边距'],
    ['gutter', '装订线'],
    ['header', '页眉距边界'],
    ['footer', '页脚距边界'],
  ];
  for (const [key, label] of marginLabels) {
    const value = next.margins[key];
    if (value !== base.margins[key]) out.push(`${label} ${cmLabelOf(value)}`);
  }
  const headingKeys: Array<[keyof DocxFormatProfile['headingSizesHalfPt'], string]> = [
    ['h1', '一级标题字号'],
    ['h2', '二级标题字号'],
    ['h3', '三级标题字号'],
  ];
  for (const [key, label] of headingKeys) {
    const value = next.headingSizesHalfPt[key];
    if (value !== base.headingSizesHalfPt[key]) out.push(`${label} ${sizeLabelOf(value)}`);
  }
  if (next.titleSizeHalfPt !== base.titleSizeHalfPt) out.push(`封面标题字号 ${sizeLabelOf(next.titleSizeHalfPt)}`);
  if (next.captionSizeHalfPt !== base.captionSizeHalfPt) {
    out.push(`图题表题字号 ${sizeLabelOf(next.captionSizeHalfPt)}`);
  }
  if (next.tableTextSizeHalfPt !== base.tableTextSizeHalfPt) {
    out.push(`表格内文字号 ${sizeLabelOf(next.tableTextSizeHalfPt)}`);
  }
  if (next.figureNumbering !== base.figureNumbering) out.push(`图号 ${next.figureNumbering}`);
  if (
    next.captionPlacement.table !== base.captionPlacement.table
    || next.captionPlacement.figure !== base.captionPlacement.figure
  ) {
    out.push(captionPlacementLabelOf(next.captionPlacement));
  }
  if (
    next.pageNumbering.shown !== base.pageNumbering.shown
    || next.pageNumbering.countCover !== base.pageNumbering.countCover
  ) {
    out.push(!next.pageNumbering.shown
      ? '不编页码'
      : next.pageNumbering.countCover ? '页码含封面' : '封面不计页码');
  }
  if ((next.headerText ?? '') !== (base.headerText ?? '')) {
    out.push(`页眉「${next.headerText ?? '项目名'}」`);
  }
  if (next.page.width !== base.page.width || next.page.height !== base.page.height) {
    out.push('纸张尺寸');
  }
  return out;
}

function defaultResolution(warnings: string[] = []): ResolvedCompileProfile {
  return {
    profile: resolveProfile(undefined),
    summary: {
      line: '本次导出格式：默认中文投标格式',
      fromRequirements: false,
      requirementCount: 0,
      unresolved: [],
      bindings: [],
    },
    warnings,
  };
}

/**
 * 读项目工作区的 `input/requirements.json` 并算出导出 profile。
 *
 * `readFile` 只接一个工作区相对路径，返回文本（读不到给 undefined）；由调用方接到
 * workspaceFiles（fenced + audit）上，本模块不碰绝对路径。
 */
export async function resolveCompileProfile(
  readFile: (path: string) => Promise<string | undefined>,
): Promise<ResolvedCompileProfile> {
  let raw: string | undefined;
  try {
    raw = await readFile(REQUIREMENTS_FILE);
  } catch {
    raw = undefined;
  }
  if (!raw || !raw.trim()) return defaultResolution();

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // 文件在但读不懂：不能当「没有格式要求」静默用默认。
    return defaultResolution([
      'input/requirements.json 无法解析（JSON 损坏），本次按默认中文投标格式导出；'
      + '里面的格式要求未被应用，请修复后重新导出。',
    ]);
  }

  const texts = formatRequirementTexts(parsed);
  const resolved: ResolvedDocxProfile = resolveProfile(parsed);
  const unresolved = resolved.unresolved;
  const bindings: CompileFormatBinding[] = texts.map((text) => {
    // 单条单独解一遍再 diff：这条要求改了什么是逐条可归因的，
    // 不是把整份 profile 的差异摊到每一条上。
    const single = resolveProfile({ items: [{ kind: 'format', text }] });
    return {
      text,
      settings: single.unresolved.length > 0
        ? []
        : describeProfileDiff(DEFAULT_BID_PROFILE, single),
    };
  });

  const warnings: string[] = [];
  if (unresolved.length > 0) {
    warnings.push(
      `有 ${unresolved.length} 条格式要求没识别，请人工核对：${
        unresolved.map((text) => `「${text}」`).join('；')
      }`,
    );
  }

  const summary: CompileFormatSummary = {
    // 摘要是「落到文件的真实值」而非「要求原文」：要求写了但和我们默认一样时，
    // 用户看到的应该是文件里实际的那套格式。
    line: texts.length === 0
      ? '本次导出格式：默认中文投标格式'
      : `本次导出格式：${describeFormatProfile(resolved)}（来源：招标要求 ${texts.length} 条）`,
    fromRequirements: true,
    requirementCount: texts.length,
    unresolved: [...unresolved],
    bindings,
  };
  return { profile: resolved, summary, warnings };
}
