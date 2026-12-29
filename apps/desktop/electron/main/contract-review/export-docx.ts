/**
 * 合同审核导出 docx 生成器（W5）。
 *
 * 三种产物：
 * - opinion：审查意见书（模板结论、四数摘要、合同要素、发现分组、需法务专组、已忽略附录、法规依据附录）
 * - revised：基于 DocumentStructure blocks/tables 重建的修订版合同（w:ins/w:del 真修订 + comments.xml 批注）
 * - clean：同一 EditableDocModel 直接应用 accepted 的 finalText（无修订标记/批注；正文=接受全部修改）
 *
 * docx@9.7.1 原生支持 comments + InsertedTextRun/DeletedTextRun；其打包会总是带上空
 * comments.xml，故无批注产物用 jszip 移除 comments 部件（content types / rels / 文件）。
 */
import {
  BorderStyle,
  CommentRangeEnd,
  CommentRangeStart,
  CommentReference,
  DeletedTextRun,
  Document,
  HeadingLevel,
  InsertedTextRun,
  LineRuleType,
  Packer,
  PageBreak,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  WidthType,
  type IStylesOptions,
  type ParagraphChild,
} from 'docx';
import JSZip from 'jszip';
import type { DocumentStructure } from '@sparkii/connectors';
import type {
  ContractElements,
  ReviewDecisionsFile,
  ReviewItem,
  ReviewResultPackage,
  TemplateCheckSummary,
} from '../../../shared/contract-review/domain.js';
import {
  businessLineLabel,
  contractTypeLabel,
  negotiationTierLabel,
  ourRoleLabel,
  severityLabel,
} from '../../../shared/contract-review/domain.js';
import type { ContractExportKind, PinnedConfigSnapshot } from '../../../shared/contract-review/types-config.js';
import { formatLocalDate } from '../../../shared/contract-review/datetime.js';
import {
  EXPORT_AUTHOR,
  applyPlanToUnitText,
  editableModelFromStructure,
  formatExportCommentText,
  isQuoteLocatedInModel,
  legalBasisInline,
  planEditableDoc,
  renderUnitTokens,
  resolveDecisionForItem,
  ruleLabelOf as ruleTitleOf,
  sanitizeUserFacingRationale,
  type EditableDocModel,
  type EditablePlan,
  type EditableUnit,
  type UnitToken,
} from '../../../shared/contract-review/export/model.js';

export interface ContractExportDocxInput {
  result: ReviewResultPackage;
  decisions: ReviewDecisionsFile | null;
  snapshot?: PinnedConfigSnapshot | null;
  structure?: DocumentStructure | null;
  exportedAt?: string;
  /** 测试/确定性用：覆盖批注与修订时间。 */
  timestamp?: string;
}

export interface ContractExportDocxOutput {
  buffer: Buffer;
  warnings: string[];
  unappliedCount: number;
}

const TITLE = '合同审查意见书';

// ── 统一 DOCX 样式系统（意见书 / 修订版 / 清洁版共用）────────────────────
// 正文微软雅黑（eastAsia 微软雅黑）/ 12pt / 1.5 倍行距 / 段后 6pt；标题分级间距；
// A4 2cm 页边距；表格固定列宽 + 单元格边距 + 边框，避免 gridCol 被压成 100 twips。
export const EXPORT_DOCX_STYLE = {
  font: {
    ascii: 'Microsoft YaHei',
    hAnsi: 'Microsoft YaHei',
    eastAsia: '微软雅黑',
    cs: 'Microsoft YaHei',
  } as const,
  bodySize: 24, // half-points = 12pt
  metaSize: 22, // 11pt
  bodyLine: 360, // 1.5 倍行距
  bodyAfter: 120, // 6pt
  tableLine: 300,
  tableAfter: 80,
  pageMargin: 1134, // 2cm
  contentWidth: 9638, // A4 11906 - 2 * 1134
} as const;

const FONT = EXPORT_DOCX_STYLE.font;
const BODY_SIZE = EXPORT_DOCX_STYLE.bodySize;
const META_SIZE = EXPORT_DOCX_STYLE.metaSize;
const BODY_LINE = EXPORT_DOCX_STYLE.bodyLine;
const BODY_AFTER = EXPORT_DOCX_STYLE.bodyAfter;
const TABLE_LINE = EXPORT_DOCX_STYLE.tableLine;
const TABLE_AFTER = EXPORT_DOCX_STYLE.tableAfter;
const TABLE_BORDER = {
  style: BorderStyle.SINGLE,
  size: 4,
  space: 0,
  color: 'CBD5E1',
} as const;
const TABLE_CELL_MARGIN = { top: 80, bottom: 80, left: 120, right: 120 } as const;
const EXPORT_SECTION_PROPERTIES = {
  page: {
    size: { width: 11906, height: 16838 },
    margin: {
      top: EXPORT_DOCX_STYLE.pageMargin,
      right: EXPORT_DOCX_STYLE.pageMargin,
      bottom: EXPORT_DOCX_STYLE.pageMargin,
      left: EXPORT_DOCX_STYLE.pageMargin,
      header: 720,
      footer: 720,
    },
  },
} as const;

function spacing(after: number = BODY_AFTER, before = 0, line: number = BODY_LINE) {
  return { before, after, line, lineRule: LineRuleType.AUTO } as const;
}

function createExportStyles(): IStylesOptions {
  return {
    default: {
      document: {
        run: { font: FONT, size: BODY_SIZE, color: '1F2937' },
        paragraph: { spacing: spacing(BODY_AFTER) },
      },
      title: {
        run: { font: FONT, size: 36, bold: true, color: '111827' },
        paragraph: { spacing: spacing(240), keepNext: true },
      },
      heading1: {
        run: { font: FONT, size: 30, bold: true, color: '111827' },
        paragraph: { spacing: spacing(120, 240), keepNext: true },
      },
      heading2: {
        run: { font: FONT, size: 26, bold: true, color: '1F2937' },
        paragraph: { spacing: spacing(100, 180), keepNext: true },
      },
      listParagraph: {
        run: { font: FONT, size: BODY_SIZE },
        paragraph: { spacing: spacing(BODY_AFTER), indent: { left: 360 } },
      },
    },
    paragraphStyles: [
      {
        id: 'ExportBody',
        name: '导出正文',
        basedOn: 'Normal',
        quickFormat: true,
        run: { font: FONT, size: BODY_SIZE, color: '1F2937' },
        paragraph: { spacing: spacing(BODY_AFTER) },
      },
      {
        id: 'ExportMeta',
        name: '导出元信息',
        basedOn: 'Normal',
        quickFormat: true,
        run: { font: FONT, size: META_SIZE, color: '475569' },
        paragraph: { spacing: spacing(80) },
      },
      {
        id: 'ExportFindingTitle',
        name: '发现条目标题',
        basedOn: 'Normal',
        quickFormat: true,
        run: { font: FONT, size: BODY_SIZE, bold: true, color: '0F172A' },
        paragraph: { spacing: spacing(80, 160), keepNext: true },
      },
    ],
  };
}

const TEMPLATE_UNAVAILABLE_TEXT = '模板不可用，已退回基础清单审查（未执行模板检查）';
const TEMPLATE_DISABLED_TEXT = '模板检查未启用';
const TEMPLATE_SKIPPED_TEXT = '未配置/未启用模板检查（已跳过）';
const NO_LEGAL_BASIS_TEXT = '未在法规库找到对应依据';

const STATUS_LABELS: Record<string, string> = {
  pending: '待复核',
  accepted: '已采纳',
  ignored: '已忽略',
};

function sourceLabel(source: string): string {
  switch (source) {
    case 'platform': return '平台';
    case 'cache': return '本地缓存';
    case 'bundled': return '内置';
    default: return '无';
  }
}

function configLabel(result: ReviewResultPackage): string {
  if (result.configSource === 'builtin' || result.configVersion === null) return '通用内置清单';
  return `企业配置 v${result.configVersion}`;
}

function itemTitleLine(item: ReviewItem): string {
  return ruleTitleOf(item);
}

/** 人类可读法规依据：法规名 + 条号 + 版本 + 片段；不输出 entryId/checksum。 */
function legalRefsDetail(item: ReviewItem): string {
  if (item.legalBasisStatus === 'not_found' || !item.legalBasisRefs || item.legalBasisRefs.length === 0) {
    return NO_LEGAL_BASIS_TEXT;
  }
  return item.legalBasisRefs
    .map((ref) => `《${ref.lawName}》${ref.articleNo}（v${ref.version}）；片段：${ref.quote}`)
    .join('；');
}

function knowledgeEvidenceLines(item: ReviewItem): string[] {
  const lines: string[] = [];
  for (const ev of item.evidence ?? []) {
    if (ev.kind === 'knowledge') {
      lines.push(`知识库引用：${ev.documentName}：${ev.quote}`);
    }
  }
  return lines;
}

function elementRows(elements: ContractElements): Array<[string, string]> {
  const rows: Array<[string, string]> = [];
  const parties = (elements.parties ?? [])
    .map((party) => `${party.roleLabel}${party.name ? `：${party.name}` : ''}`)
    .join('；');
  if (parties) rows.push(['合同主体', parties]);
  if (elements.contractNo) rows.push(['合同编号', elements.contractNo]);
  if (elements.signDate) rows.push(['签署日期', elements.signDate]);
  if (elements.effectiveDate) rows.push(['生效日期', elements.effectiveDate]);
  if (elements.amount) {
    const amount = elements.amount;
    const parts = [
      amount.numeric !== undefined ? String(amount.numeric) : '',
      amount.currency ?? '',
      amount.upperCase ?? '',
    ].filter(Boolean);
    if (parts.length) rows.push(['合同金额', parts.join(' / ')]);
  }
  if (elements.taxRate?.value) rows.push(['税率', elements.taxRate.value]);
  if ((elements.paymentNodes ?? []).length) {
    rows.push([
      '付款节点',
      elements.paymentNodes.map((node) => {
        const parts = [`第${node.index}期`];
        if (node.percent !== undefined) parts.push(`${node.percent}%`);
        if (node.amount !== undefined) parts.push(`金额 ${node.amount}`);
        if (node.condition) parts.push(node.condition);
        if (node.days !== undefined) parts.push(`${node.days}日内`);
        return parts.join(' ');
      }).join('；'),
    ]);
  }
  if (elements.delivery?.period) rows.push(['交付期限', elements.delivery.period]);
  if (elements.acceptance) {
    const parts = [elements.acceptance.period ?? '', elements.acceptance.standard ?? ''].filter(Boolean);
    if (parts.length) rows.push(['验收', parts.join('；')]);
  }
  if (elements.breach) {
    const parts = [elements.breach.rate ?? '', elements.breach.cap ?? ''].filter(Boolean);
    if (parts.length) rows.push(['违约责任', parts.join('；')]);
  }
  if (elements.jurisdiction?.text) rows.push(['争议解决', elements.jurisdiction.text]);
  if (elements.ip?.ownership) rows.push(['知识产权', elements.ip.ownership]);
  if (elements.confidentiality?.term) rows.push(['保密期限', elements.confidentiality.term]);
  if ((elements.attachments ?? []).length) {
    rows.push(['附件', elements.attachments.map((a) => a.name).join('；')]);
  }
  return rows;
}

function runOptions(opts?: { bold?: boolean; size?: number; color?: string; italics?: boolean }) {
  return {
    font: FONT,
    size: opts?.size ?? BODY_SIZE,
    ...(opts?.bold ? { bold: true } : {}),
    ...(opts?.italics ? { italics: true } : {}),
    ...(opts?.color ? { color: opts.color } : {}),
  };
}

function headingSize(heading?: (typeof HeadingLevel)[keyof typeof HeadingLevel]): number | undefined {
  if (heading === HeadingLevel.TITLE) return 36;
  if (heading === HeadingLevel.HEADING_1) return 30;
  if (heading === HeadingLevel.HEADING_2) return 26;
  return undefined;
}

function headingSpacing(heading?: (typeof HeadingLevel)[keyof typeof HeadingLevel]) {
  if (heading === HeadingLevel.TITLE) return spacing(240, 0);
  if (heading === HeadingLevel.HEADING_1) return spacing(120, 240);
  if (heading === HeadingLevel.HEADING_2) return spacing(100, 180);
  return spacing(BODY_AFTER);
}

function paragraph(
  text: string,
  opts?: {
    bold?: boolean;
    heading?: (typeof HeadingLevel)[keyof typeof HeadingLevel];
    size?: number;
    color?: string;
    indent?: { left?: number; firstLine?: number };
  },
): Paragraph {
  const isHeading = opts?.heading !== undefined;
  return new Paragraph({
    ...(opts?.heading ? { heading: opts.heading } : {}),
    spacing: headingSpacing(opts?.heading),
    ...(isHeading ? { keepNext: true } : {}),
    ...(opts?.indent ? { indent: opts.indent } : {}),
    children: text
      ? [new TextRun({ text, ...runOptions({ bold: opts?.bold ?? isHeading, size: opts?.size ?? headingSize(opts?.heading), color: opts?.color }) })]
      : [],
  });
}

function kvParagraph(label: string, value: string): Paragraph {
  return new Paragraph({
    spacing: spacing(BODY_AFTER),
    children: [
      new TextRun({ text: `${label}：`, ...runOptions({ bold: true }) }),
      new TextRun({ text: value, ...runOptions() }),
    ],
  });
}

function columnWidthsFor(columns: number, weights?: number[]): number[] {
  const count = Math.max(0, Math.floor(columns));
  if (count === 0) return [];
  const normalized = weights && weights.length === count && weights.every((w) => w > 0)
    ? weights
    : Array.from({ length: count }, () => 1);
  const totalWeight = normalized.reduce((sum, w) => sum + w, 0);
  if (totalWeight <= 0) return columnWidthsFor(count);
  const widths: number[] = [];
  let used = 0;
  for (let i = 0; i < count; i += 1) {
    if (i === count - 1) {
      widths.push(Math.max(1, EXPORT_DOCX_STYLE.contentWidth - used));
      break;
    }
    const width = Math.max(1, Math.floor((EXPORT_DOCX_STYLE.contentWidth * normalized[i]!) / totalWeight));
    widths.push(width);
    used += width;
  }
  // 任意列数下总宽都不超过版心宽度，避免多列表格溢出。
  return widths;
}

function tableCell(text: string, width: number, opts?: { header?: boolean }): TableCell {
  return new TableCell({
    width: { size: width, type: WidthType.DXA },
    margins: { ...TABLE_CELL_MARGIN },
    ...(opts?.header
      ? { shading: { type: ShadingType.CLEAR, fill: 'F1F5F9', color: 'auto' } }
      : {}),
    children: [new Paragraph({
      spacing: spacing(TABLE_AFTER, 0, TABLE_LINE),
      children: text
        ? [new TextRun({ text, ...runOptions({ bold: opts?.header, size: META_SIZE }) })]
        : [],
    })],
  });
}

function simpleTable(headers: string[] | null, rows: string[][], opts?: { columnWeights?: number[] }): Table {
  const columns = Math.max(headers?.length ?? 0, ...rows.map((r) => r.length), 1);
  const weights = opts?.columnWeights ?? (columns === 2 ? [0.24, 0.76] : undefined);
  const columnWidths = columnWidthsFor(columns, weights);
  const tableRows: TableRow[] = [];
  if (headers && headers.length) {
    tableRows.push(new TableRow({
      tableHeader: true,
      children: headers.map((h, i) => tableCell(h, columnWidths[i] ?? 0, { header: true })),
    }));
  }
  for (const row of rows) {
    const cells: TableCell[] = [];
    for (let i = 0; i < columns; i += 1) cells.push(tableCell(row[i] ?? '', columnWidths[i] ?? 0));
    tableRows.push(new TableRow({ children: cells }));
  }
  return new Table({
    width: { size: EXPORT_DOCX_STYLE.contentWidth, type: WidthType.DXA },
    columnWidths,
    layout: TableLayoutType.FIXED,
    margins: { ...TABLE_CELL_MARGIN },
    borders: {
      top: { ...TABLE_BORDER },
      bottom: { ...TABLE_BORDER },
      left: { ...TABLE_BORDER },
      right: { ...TABLE_BORDER },
      insideHorizontal: { ...TABLE_BORDER },
      insideVertical: { ...TABLE_BORDER },
    },
    rows: tableRows,
  });
}

/** 模板结论块（B6=A）：不可用/未启用/跳过绝不写通过结论，也不泄露受限模板名/版本。 */
export function templateConclusionLines(check: TemplateCheckSummary): string[] {
  if (
    check.templateAccess === 'forbidden'
    || check.templateAccess === 'missing'
    || check.status === 'unavailable'
  ) {
    return [
      TEMPLATE_UNAVAILABLE_TEXT,
      `锁定条款 ${check.lockedClauseCount ?? 0} / 可填字段 ${check.fillableFieldCount ?? 0}`,
    ];
  }
  if (check.status === 'evaluated' && check.templateAccess === 'ok' && check.comparisonEnabled === true) {
    const name = check.template?.documentName ?? '当前模板';
    const version = check.template?.version ?? '未知版本';
    const verdict = check.usesCurrentTemplate?.verdict;
    const verdictText = verdict === 'yes' ? '是' : verdict === 'no' ? '否' : '待确认';
    const locked = check.locked ?? { total: 0, passed: 0, changed: 0, missing: 0 };
    const fillable = check.fillable ?? { total: 0, filled: 0, missing: 0 };
    const lines = [
      `模板：${name}（版本 ${version}）`,
      `是否使用当前模板：${verdictText}`,
      `锁定条款 ${locked.total} 条：通过 ${locked.passed} 条，改动 ${locked.changed} 条，缺失 ${locked.missing} 条`,
      `可填字段 ${fillable.total} 个：已填 ${fillable.filled} 个，缺失 ${fillable.missing} 个`,
    ];
    if ((fillable.unresolved ?? 0) > 0) lines.push(`可填字段待人工确认 ${fillable.unresolved} 项`);
    return lines;
  }
  if (check.reason === 'no_template' || check.templateAccess === 'none'
    || (check.status === 'skipped' && typeof check.reason === 'string' && check.reason !== 'comparison_disabled')) {
    return [TEMPLATE_SKIPPED_TEXT];
  }
  if (check.comparisonEnabled === false || check.reason === 'comparison_disabled') {
    return [TEMPLATE_DISABLED_TEXT];
  }
  return [TEMPLATE_SKIPPED_TEXT];
}

function templateEvaluatedHeaderLines(result: ReviewResultPackage): string[] {
  const check = result.templateCheck;
  if (!check) return [];
  if (check.status !== 'evaluated' || check.templateAccess !== 'ok' || check.comparisonEnabled !== true) return [];
  const name = check.template?.documentName ?? '当前模板';
  const version = check.template?.version ?? '未知版本';
  return [`模板：${name}（版本 ${version}）`];
}

const UNLOCATED_QUOTE_TEXT = '原文未定位（缺少可引用原文，请人工核对合同原文）';

function quoteDisplay(item: ReviewItem): string {
  return item.unlocated === true || !item.quote.trim() ? UNLOCATED_QUOTE_TEXT : item.quote;
}

function isUnlocatedItem(item: ReviewItem): boolean {
  return item.unlocated === true || !item.quote.trim();
}

function unlocatedItemCount(
  items: readonly ReviewItem[],
  decisions?: ReviewDecisionsFile | null,
): number {
  return items.filter((item) => {
    if (!isUnlocatedItem(item)) return false;
    if (decisions && resolveDecisionForItem(item, decisions).status === 'ignored') return false;
    return true;
  }).length;
}

export async function buildOpinionDocx(input: ContractExportDocxInput): Promise<ContractExportDocxOutput> {
  const { result, decisions, snapshot } = input;
  const children: Array<Paragraph | Table> = [];
  const resolved = new Map<string, ReturnType<typeof resolveDecisionForItem>>();
  for (const item of result.items) resolved.set(item.reviewPointId, resolveDecisionForItem(item, decisions));
  const legalCount = result.items.filter((item) => resolved.get(item.reviewPointId)?.needsLegal === true).length;

  children.push(paragraph(TITLE, { bold: true, heading: HeadingLevel.TITLE }));
  // 审查日期按本地日期（UTC Z 在东八区凌晨会落到前一天，不能直接 slice(0,10)）。
  const generatedSource = typeof result.generatedAt === 'string' && result.generatedAt
    ? result.generatedAt
    : (input.timestamp ?? new Date().toISOString());
  const generatedDate = formatLocalDate(generatedSource) || new Date().toISOString().slice(0, 10);
  children.push(kvParagraph('审查日期', generatedDate));
  children.push(kvParagraph('合同名称', result.document.fileName));
  children.push(kvParagraph('合同类型', contractTypeLabel(result.input.contractType)));
  children.push(kvParagraph('我方身份', ourRoleLabel(result.input.myRole)));
  children.push(kvParagraph('配置来源与版本', configLabel(result)));
  children.push(kvParagraph('审查清单', result.input.checklistLabel || '通用内置清单'));
  if (result.configPublishedBy?.displayName) {
    const publishedAt = result.configPublishedAt ? `（${result.configPublishedAt}）` : '';
    children.push(kvParagraph('配置发布人', `${result.configPublishedBy.displayName}${publishedAt}`));
  }
  const businessLines = (result.input.businessLines ?? []).map((line) => businessLineLabel(line));
  if (businessLines.length) children.push(kvParagraph('业务线', businessLines.join('、')));
  const lawStatus = result.lawLibraryStatus;
  if (lawStatus) {
    const aligned = lawStatus.versionAligned ? '' : '；快照版本 ≠ 平台版本';
    children.push(kvParagraph(
      '法规库快照',
      `v${lawStatus.snapshotVersion}（来源：${sourceLabel(lawStatus.snapshotSource)}${aligned}）`,
    ));
  }
  for (const line of templateEvaluatedHeaderLines(result)) children.push(paragraph(line));

  children.push(paragraph('一、审查摘要', { bold: true, heading: HeadingLevel.HEADING_1 }));
  children.push(simpleTable(null, [
    ['发现总数', String(result.summary.total)],
    ['必改', String(result.summary.mustFix)],
    ['建议争取', String(result.summary.negotiate)],
    ['需确认', String(result.summary.lowConfirm)],
    ['需法务确认', `生成时 ${result.summary.needsLegal} 项；复核后 ${legalCount} 项`],
  ]));

  children.push(paragraph('二、模板检查结论', { bold: true, heading: HeadingLevel.HEADING_1 }));
  for (const line of templateConclusionLines(result.templateCheck)) children.push(paragraph(line));

  children.push(paragraph('三、合同要素', { bold: true, heading: HeadingLevel.HEADING_1 }));
  const elements = elementRows(result.elements ?? {
    parties: [],
    paymentNodes: [],
    attachments: [],
  });
  if (elements.length) children.push(simpleTable(['要素', '内容'], elements.map(([k, v]) => [k, v])));
  else children.push(paragraph('未提取到合同要素。'));

  children.push(paragraph('四、发现与建议', { bold: true, heading: HeadingLevel.HEADING_1 }));
  const nonIgnored = result.items.filter((item) => resolved.get(item.reviewPointId)?.status !== 'ignored');
  const groups: Array<{ severity: ReviewItem['severity']; title: string }> = [
    { severity: 'high', title: '必改' },
    { severity: 'medium', title: '建议争取' },
    { severity: 'low', title: '需确认' },
  ];
  let sequence = 0;
  for (const group of groups) {
    const items = nonIgnored.filter((item) => item.severity === group.severity);
    children.push(paragraph(`${group.title}：${items.length} 项`, {
      bold: true,
      heading: HeadingLevel.HEADING_2,
    }));
    if (items.length === 0) {
      children.push(paragraph('无'));
      continue;
    }
    for (const item of items) {
      sequence += 1;
      const decision = resolved.get(item.reviewPointId)!;
      const tier = decision.chosenTier ?? item.negotiationTier;
      children.push(paragraph(`【${sequence}】${itemTitleLine(item)}`, { bold: true }));
      children.push(paragraph(
        `级别：${severityLabel(item.severity)}；谈判档位：${negotiationTierLabel(tier)}；`
        + `需确认：${item.needsConfirm ? '是' : '否'}；需法务确认：${decision.needsLegal ? '是' : '否'}`,
      ));
      const anchor = item.anchor ?? { charStart: 0, charEnd: 0 };
      const anchorBits = [
        anchor.clauseNo ? `条款 ${anchor.clauseNo}` : '',
        anchor.page ? `第 ${anchor.page} 页` : '',
        anchor.paragraph !== undefined ? `段落 ${anchor.paragraph}` : '',
      ].filter(Boolean).join('，');
      children.push(paragraph(`原文引用：${quoteDisplay(item)}${anchorBits ? `（${anchorBits}）` : ''}`));
      children.push(paragraph(`为什么：${sanitizeUserFacingRationale(item)}`));
      const statusLabel = STATUS_LABELS[decision.status] ?? decision.status;
      let suggestionLabel = '建议改法';
      if (decision.status === 'accepted') {
        suggestionLabel = decision.edited
          ? `已采纳（用户编辑，${negotiationTierLabel(tier)}）`
          : tier === 'concede'
            ? `已采纳（让步版，${negotiationTierLabel(tier)}）`
            : `已采纳（${negotiationTierLabel(tier)}）`;
      } else {
        suggestionLabel = `建议改法（${negotiationTierLabel(tier)}）`;
      }
      const finalText = decision.finalText && decision.finalText.length > 0 ? decision.finalText : item.proposedText;
      children.push(paragraph(`${suggestionLabel}：${finalText}`));
      const ruleBasis = `公司审查规则「${ruleTitleOf(item)}」`;
      children.push(paragraph(`依据：${ruleBasis}；法条：${legalRefsDetail(item)}`));
      for (const line of knowledgeEvidenceLines(item)) children.push(paragraph(`依据：${line}`));
      children.push(paragraph(`复核状态：${statusLabel}${decision.note ? `；备注：${decision.note}` : ''}`));
    }
  }

  children.push(paragraph('五、需法务确认事项', { bold: true, heading: HeadingLevel.HEADING_1 }));
  children.push(paragraph('随审查意见书导出给法务；本期不做平台待办或通知。'));
  const escalationTargets = snapshot?.config?.role?.escalationTargets ?? [];
  if (escalationTargets.length) {
    children.push(paragraph(
      `升级对象：${escalationTargets.map((target) => `${target.department}${target.name ? ` ${target.name}` : ''}`).join('、')}`,
    ));
  }
  const legalItems = result.items.filter((item) => resolved.get(item.reviewPointId)?.needsLegal === true);
  if (legalItems.length === 0) {
    children.push(paragraph('无需法务确认事项。'));
  } else {
    for (const item of legalItems) {
      const decision = resolved.get(item.reviewPointId)!;
      children.push(paragraph(
        `- ${itemTitleLine(item)}；级别：${severityLabel(item.severity)}；状态：${STATUS_LABELS[decision.status] ?? decision.status}`,
      ));
    }
  }

  children.push(paragraph('六、已忽略项（不要求修改）', { bold: true, heading: HeadingLevel.HEADING_1 }));
  const ignoredItems = result.items.filter((item) => resolved.get(item.reviewPointId)?.status === 'ignored');
  if (ignoredItems.length === 0) {
    children.push(paragraph('无。'));
  } else {
    for (const item of ignoredItems) {
      children.push(paragraph(`- ${itemTitleLine(item)}；原文：${quoteDisplay(item)}`));
    }
  }

  children.push(paragraph('七、法规依据附录', { bold: true, heading: HeadingLevel.HEADING_1 }));
  if (lawStatus) {
    const aligned = lawStatus.versionAligned ? '' : '（快照版本 ≠ 平台版本）';
    children.push(paragraph(
      `法规库快照：v${lawStatus.snapshotVersion}，来源：${sourceLabel(lawStatus.snapshotSource)}${aligned}`,
    ));
  }
  const seenRefs = new Set<string>();
  const refs: Array<NonNullable<ReviewItem['legalBasisRefs']>[number]> = [];
  for (const item of result.items) {
    if (item.legalBasisStatus === 'not_found') continue;
    for (const ref of item.legalBasisRefs ?? []) {
      const key = `${ref.entryId}|${ref.checksum}|${ref.version}|${ref.lawName}|${ref.articleNo}`;
      if (seenRefs.has(key)) continue;
      seenRefs.add(key);
      refs.push(ref);
    }
  }
  if (refs.length === 0) {
    children.push(paragraph(NO_LEGAL_BASIS_TEXT));
  } else {
    for (const ref of refs) {
      children.push(paragraph(
        `《${ref.lawName}》${ref.articleNo}（v${ref.version}）；片段：${ref.quote}`,
      ));
    }
  }

  const doc = new Document({
    creator: 'Sparkii',
    title: TITLE,
    styles: createExportStyles(),
    sections: [{ properties: EXPORT_SECTION_PROPERTIES, children }],
  });
  let buffer = await Packer.toBuffer(doc);
  buffer = await stripCommentsParts(buffer);
  const unlocatedCount = unlocatedItemCount(result.items, decisions);
  const warnings = unlocatedCount > 0
    ? [`有 ${unlocatedCount} 条发现原文未定位（未生成原文引用），请人工核对合同原文`]
    : [];
  return { buffer, warnings, unappliedCount: 0 };
}

interface RenderState {
  nextRevisionId: number;
  timestamp: string;
}

function tokenChildren(tokens: UnitToken[], state: RenderState): ParagraphChild[] {
  const out: ParagraphChild[] = [];
  for (const token of tokens) {
    switch (token.type) {
      case 'text':
        if (token.text) out.push(new TextRun({ text: token.text, ...runOptions() }));
        break;
      case 'del':
        out.push(new DeletedTextRun({
          id: state.nextRevisionId++,
          author: EXPORT_AUTHOR,
          date: state.timestamp,
          text: token.text,
          ...runOptions(),
        }));
        break;
      case 'ins':
        if (token.text) {
          out.push(new InsertedTextRun({
            id: state.nextRevisionId++,
            author: EXPORT_AUTHOR,
            date: state.timestamp,
            text: token.text,
            ...runOptions(),
          }));
        }
        break;
      case 'commentStart':
        out.push(new CommentRangeStart(token.id));
        break;
      case 'commentEnd':
        out.push(new CommentRangeEnd(token.id));
        break;
      case 'commentRef':
        out.push(new TextRun({ children: [new CommentReference(token.id)], ...runOptions() }));
        break;
    }
  }
  return out;
}

function unitParagraph(
  unit: EditableUnit,
  plan: EditablePlan,
  mode: 'revised' | 'clean',
  state: RenderState,
  opts?: { heading?: (typeof HeadingLevel)[keyof typeof HeadingLevel] },
): Paragraph {
  const tokens = renderUnitTokens(unit, plan, mode);
  const heading = opts?.heading;
  return new Paragraph({
    ...(heading ? { heading } : {}),
    spacing: headingSpacing(heading),
    ...(heading ? { keepNext: true } : {}),
    ...(unit.kind === 'listItem' ? { indent: { left: 360 } } : {}),
    children: tokenChildren(tokens, state),
  });
}

function renderEditableBlocks(
  model: EditableDocModel,
  plan: EditablePlan,
  mode: 'revised' | 'clean',
  state: RenderState,
): Array<Paragraph | Table> {
  const out: Array<Paragraph | Table> = [];
  for (const block of model.blocks) {
    if (block.kind === 'table' && block.tableId) {
      const table = model.tables[block.tableId];
      if (!table) continue;
      if (table.caption) out.push(paragraph(table.caption, { bold: true }));
      const columns = Math.max(
        1,
        ...table.rows.map((row) => row.cells.reduce((sum, cell) => sum + (cell.colSpan && cell.colSpan > 1 ? cell.colSpan : 1), 0)),
      );
      const columnWeights = Array.from({ length: columns }, () => 1);
      for (const row of table.rows) {
        for (const cell of row.cells) {
          const span = cell.colSpan && cell.colSpan > 1 ? cell.colSpan : 1;
          if (span !== 1 || cell.colIndex < 0 || cell.colIndex >= columns) continue;
          const unit = model.units[cell.unitId];
          const length = unit?.text?.trim().length ?? 0;
          columnWeights[cell.colIndex] = Math.min(60, Math.max(1, columnWeights[cell.colIndex]! + length));
        }
      }
      const columnWidths = columnWidthsFor(columns, columnWeights);
      const rows = table.rows.map((row, rowIndex) => {
        let colCursor = 0;
        const cells = row.cells.map((cell) => {
          const span = cell.colSpan && cell.colSpan > 1 ? cell.colSpan : 1;
          const startCol = cell.colIndex >= 0 && cell.colIndex < columns ? cell.colIndex : colCursor;
          colCursor = startCol + span;
          const cellWidth = columnWidths.slice(startCol, startCol + span).reduce((sum, w) => sum + w, 0)
            || Math.floor(EXPORT_DOCX_STYLE.contentWidth / columns);
          const unit = model.units[cell.unitId];
          const children = unit
            ? [unitParagraph(unit, plan, mode, state)]
            : [new Paragraph({ spacing: spacing(TABLE_AFTER, 0, TABLE_LINE), children: [] })];
          return new TableCell({
            width: { size: cellWidth, type: WidthType.DXA },
            margins: { ...TABLE_CELL_MARGIN },
            children,
            ...(cell.rowSpan && cell.rowSpan > 1 ? { rowSpan: cell.rowSpan } : {}),
            ...(cell.colSpan && cell.colSpan > 1 ? { columnSpan: cell.colSpan } : {}),
          });
        });
        return new TableRow({ ...(rowIndex === 0 ? { tableHeader: true } : {}), children: cells });
      });
      out.push(new Table({
        width: { size: EXPORT_DOCX_STYLE.contentWidth, type: WidthType.DXA },
        columnWidths,
        layout: TableLayoutType.FIXED,
        margins: { ...TABLE_CELL_MARGIN },
        borders: {
          top: { ...TABLE_BORDER },
          bottom: { ...TABLE_BORDER },
          left: { ...TABLE_BORDER },
          right: { ...TABLE_BORDER },
          insideHorizontal: { ...TABLE_BORDER },
          insideVertical: { ...TABLE_BORDER },
        },
        rows,
      }));
      continue;
    }
    if (block.kind === 'pageBreak') {
      out.push(new Paragraph({ children: [new PageBreak()] }));
      continue;
    }
    if (!block.unitId) continue;
    const unit = model.units[block.unitId];
    if (!unit) continue;
    out.push(unitParagraph(
      unit,
      plan,
      mode,
      state,
      block.kind === 'heading' ? { heading: HeadingLevel.HEADING_1 } : undefined,
    ));
  }
  return out;
}

function appendixBlocks(plan: EditablePlan, state: RenderState): Array<Paragraph> {
  if (plan.unapplied.length === 0) return [];
  const out: Paragraph[] = [
    paragraph('未自动应用的建议', { bold: true, heading: HeadingLevel.HEADING_1 }),
  ];
  for (const entry of plan.unapplied) {
    const { item, decision, reason } = entry;
    const text = decision.status === 'accepted'
      ? decision.finalText && decision.finalText.length > 0 ? decision.finalText : item.proposedText
      : item.proposedText;
    const reasonText = reason === 'overlap' ? '原文位置与其它修改重叠' : '未能回查定位原文位置';
    out.push(paragraph(
      `${itemTitleLine(item)}：${reasonText}；原文：${quoteDisplay(item)}；建议改法：${text}`,
      { size: META_SIZE },
    ));
    // 保持 state 参数在签名中使用，避免未来扩展时遗漏。
    void state;
  }
  return out;
}

async function buildEditableDocx(
  mode: 'revised' | 'clean',
  input: ContractExportDocxInput,
): Promise<ContractExportDocxOutput> {
  if (!input.structure) throw new Error('DOCUMENT_STRUCTURE_UNAVAILABLE');
  if (!Array.isArray(input.structure.blocks) || input.structure.blocks.length === 0 || !input.structure.text.trim()) {
    throw new Error('DOCUMENT_STRUCTURE_EMPTY');
  }
  const model = editableModelFromStructure(input.structure);
  const plan = planEditableDoc(model, input.result.items, input.decisions);
  const timestamp = input.timestamp ?? input.exportedAt ?? new Date().toISOString();
  const state: RenderState = { nextRevisionId: 1, timestamp };
  const children: Array<Paragraph | Table> = renderEditableBlocks(model, plan, mode, state);
  children.push(...appendixBlocks(plan, state));

  const comments = mode === 'revised' ? plan.comments : [];
  const doc = new Document({
    creator: 'Sparkii',
    title: mode === 'revised' ? '合同修订版' : '合同清洁版',
    styles: createExportStyles(),
    ...(mode === 'revised' ? { features: { trackRevisions: true } } : {}),
    ...(comments.length > 0
      ? {
          comments: {
            children: comments.map((comment) => ({
              id: comment.id,
              author: comment.author,
              initials: '审',
              date: new Date(timestamp),
              children: [new Paragraph({
                spacing: spacing(BODY_AFTER),
                children: [new TextRun({ text: comment.text, ...runOptions() })],
              })],
            })),
          },
        }
      : {}),
    sections: [{ properties: EXPORT_SECTION_PROPERTIES, children }],
  });
  let buffer = await Packer.toBuffer(doc);
  if (comments.length === 0) buffer = await stripCommentsParts(buffer);

  const resolvedItems = input.result.items.map((item) => ({
    item,
    decision: resolveDecisionForItem(item, input.decisions),
  }));
  const acceptedCount = resolvedItems.filter((entry) => entry.decision.status === 'accepted').length;
  const pendingLegalCount = resolvedItems.filter((entry) =>
    entry.decision.status !== 'ignored'
    && entry.decision.status !== 'accepted'
    && entry.decision.needsLegal === true,
  ).length;
  const pendingNonLegalUnlocated = resolvedItems.filter((entry) =>
    entry.decision.status === 'pending'
    && entry.decision.needsLegal !== true
    && !isUnlocatedItem(entry.item)
    && !isQuoteLocatedInModel(model, entry.item),
  ).length;
  const unappliedAccepted = plan.unapplied.filter((entry) => entry.decision.status === 'accepted');
  const unappliedAcceptedNonUnlocated = unappliedAccepted.filter((entry) => !isUnlocatedItem(entry.item));
  const unappliedLegal = plan.unapplied.filter((entry) => entry.decision.status !== 'accepted' && entry.decision.needsLegal);
  const warnings: string[] = [];
  const unlocatedCount = unlocatedItemCount(input.result.items, input.decisions);
  if (unlocatedCount > 0) {
    warnings.push(`有 ${unlocatedCount} 条发现原文未定位（未生成原文引用），请人工核对合同原文`);
  }
  const legalLocatedCount = Math.max(0, pendingLegalCount - unappliedLegal.length);
  if (acceptedCount === 0) {
    if (pendingLegalCount > 0) {
      warnings.push(mode === 'clean'
        ? '当前没有已采纳的修改，清洁版保留原合同正文（需法务确认项保留原文）。'
        : legalLocatedCount > 0
          ? '当前没有已采纳的修改，修订版保留原合同正文，已定位的需法务确认项以批注标出。'
          : '当前没有已采纳的修改，修订版保留原合同正文；需法务确认项未能定位或重叠，已列入文末附录。');
    } else {
      warnings.push(mode === 'clean'
        ? '当前没有已采纳的修改，清洁版仅包含原合同正文。'
        : '当前没有已采纳的修改，修订版仅包含原合同正文。');
    }
  }
  if (pendingLegalCount > 0) {
    if (mode === 'clean') {
      warnings.push(unappliedLegal.length > 0
        ? `有 ${pendingLegalCount} 项需法务确认事项尚未采纳，清洁版保留原合同原文；其中 ${unappliedLegal.length} 项未能定位或与其他批注重叠，请查看文末「未自动应用的建议」。`
        : `有 ${pendingLegalCount} 项需法务确认事项尚未采纳，清洁版保留原合同原文。`);
    } else if (legalLocatedCount === 0) {
      warnings.push(`有 ${pendingLegalCount} 项需法务确认事项未能定位或与其他批注重叠，请查看文末「未自动应用的建议」`);
    } else if (unappliedLegal.length > 0) {
      warnings.push(`有 ${pendingLegalCount} 项需法务确认事项：${legalLocatedCount} 项已以批注标出，${unappliedLegal.length} 项未能定位或与其他批注重叠，请查看文末「未自动应用的建议」并请法务确认后再定稿。`);
    } else {
      warnings.push(`有 ${pendingLegalCount} 项需法务确认事项，修订版已以批注标出，请法务确认后再定稿。`);
    }
  }
  if (unappliedAcceptedNonUnlocated.length > 0) {
    warnings.push(`有 ${unappliedAcceptedNonUnlocated.length} 项已采纳建议未能自动应用（原文无法定位或与其他修改重叠），请查看文末「未自动应用的建议」`);
  }
  if (pendingNonLegalUnlocated > 0) {
    warnings.push(`另有 ${pendingNonLegalUnlocated} 项待复核建议未能定位到原文，未自动应用（仅保留原合同正文）。`);
  }
  return { buffer, warnings, unappliedCount: plan.unapplied.length };
}

export async function buildContractExportDocx(
  kind: ContractExportKind,
  input: ContractExportDocxInput,
): Promise<ContractExportDocxOutput> {
  if (kind === 'opinion') return buildOpinionDocx(input);
  if (kind === 'revised') return buildEditableDocx('revised', input);
  return buildEditableDocx('clean', input);
}

/**
 * 移除 docx 包总会生成的空 comments 部件（清洁版/意见书/无批注修订版）。
 * 同时清理 [Content_Types].xml 与 word/_rels/document.xml.rels 中对 comments 的引用。
 */
export async function stripCommentsParts(buffer: Buffer): Promise<Buffer> {
  const zip = await JSZip.loadAsync(buffer);
  const removeNames = new Set([
    'word/comments.xml',
    'word/_rels/comments.xml.rels',
    'word/commentsExtended.xml',
    'word/_rels/commentsExtended.xml.rels',
  ]);
  let changed = false;
  for (const name of Object.keys(zip.files)) {
    if (removeNames.has(name)) {
      zip.remove(name);
      changed = true;
    }
  }
  const contentTypeFile = zip.file('[Content_Types].xml');
  if (contentTypeFile) {
    const raw = await contentTypeFile.async('string');
    const patched = raw
      .replace(/<Override[^>]*PartName="\/word\/comments\.xml"[^>]*\/>/g, '')
      .replace(/<Override[^>]*PartName="\/word\/commentsExtended\.xml"[^>]*\/>/g, '');
    if (patched !== raw) {
      zip.file('[Content_Types].xml', patched);
      changed = true;
    }
  }
  const relsFile = zip.file('word/_rels/document.xml.rels');
  if (relsFile) {
    const raw = await relsFile.async('string');
    const patched = raw
      .replace(/<Relationship[^>]*Type="[^"]*\/relationships\/comments"[^>]*\/>/g, '')
      .replace(/<Relationship[^>]*Type="[^"]*\/relationships\/commentsExtended"[^>]*\/>/g, '');
    if (patched !== raw) {
      zip.file('word/_rels/document.xml.rels', patched);
      changed = true;
    }
  }
  if (!changed) return buffer;
  const out = await zip.generateAsync({ type: 'uint8array' });
  return Buffer.from(out);
}

/** 导出用：测试/预览可从模型与计划核对清洁版文本。 */
export function editableModelCleanText(model: EditableDocModel, plan: EditablePlan): string[] {
  const texts: string[] = [];
  for (const block of model.blocks) {
    if (block.kind === 'table' && block.tableId) {
      const table = model.tables[block.tableId];
      if (!table) continue;
      for (const row of table.rows) {
        for (const cell of row.cells) {
          const unit = model.units[cell.unitId];
          if (unit) texts.push(applyPlanToUnitText(unit, plan));
        }
      }
      continue;
    }
    if (!block.unitId) continue;
    const unit = model.units[block.unitId];
    if (unit) texts.push(applyPlanToUnitText(unit, plan));
  }
  return texts;
}

export { formatExportCommentText, legalBasisInline };
