/**
 * 合同导出可编辑文档模型（纯函数，无 Node/Electron/模型依赖）。
 *
 * 修订版与清洁版共用同一 `EditableDocModel` 与同一 replacement 算法（B8/B16）：
 * - 表格按 DocumentTable.rows/cells 重建（保留 rowSpan/colSpan，不拍平成段落）；
 * - 仅对 decisions.status==='accepted' 的项应用 finalText；
 * - 需法务批注只由 decisions.needsLegal===true 驱动（B9；low/anchor 降级不算需法务）；
 * - 找不到唯一原文位置的已采纳项不应用修订，进「未自动应用的建议」附录，避免错位。
 */
import type { DocumentStructure } from '@sparkii/connectors';
import type {
  NegotiationTier,
  ReviewDecision,
  ReviewDecisionsFile,
  ReviewItem,
} from '../domain.js';
import { negotiationTierLabel, severityLabel } from '../domain.js';

export type EditableUnitKind = 'heading' | 'paragraph' | 'listItem' | 'tableCell';

export interface EditableUnit {
  id: string;
  kind: EditableUnitKind;
  text: string;
  charStart?: number;
  charEnd?: number;
  tableId?: string;
  rowIndex?: number;
  colIndex?: number;
}

export interface EditableTableRowModel {
  rowIndex: number;
  cells: Array<{
    colIndex: number;
    unitId: string;
    rowSpan?: number;
    colSpan?: number;
  }>;
}

export interface EditableTableModel {
  id: string;
  blockId: string;
  caption?: string;
  rows: EditableTableRowModel[];
}

export interface EditableBlockModel {
  id: string;
  kind: 'heading' | 'paragraph' | 'listItem' | 'pageBreak' | 'table';
  unitId?: string;
  tableId?: string;
}

export interface EditableDocModel {
  blocks: EditableBlockModel[];
  units: Record<string, EditableUnit>;
  tables: Record<string, EditableTableModel>;
}

export function editableModelFromStructure(structure: DocumentStructure): EditableDocModel {
  const blocks: EditableBlockModel[] = [];
  const units: Record<string, EditableUnit> = {};
  const tables: Record<string, EditableTableModel> = {};
  const sourceTables = structure.tables ?? [];
  const usedTableIds = new Set<string>();

  for (const block of structure.blocks) {
    if (block.kind === 'table') {
      const table = sourceTables.find((item) => item.id === block.tableId)
        ?? sourceTables.find((item) => item.blockId === block.id)
        ?? sourceTables.find((item) => !usedTableIds.has(item.id));
      if (table && !usedTableIds.has(table.id)) {
        usedTableIds.add(table.id);
        const rows: EditableTableRowModel[] = table.rows.map((row) => ({
          rowIndex: row.rowIndex,
          cells: row.cells.map((cell) => {
            const unitId = `${table.id}:r${row.rowIndex}:c${cell.colIndex}`;
            units[unitId] = {
              id: unitId,
              kind: 'tableCell',
              text: cell.text,
              charStart: cell.charStart,
              charEnd: cell.charEnd,
              tableId: table.id,
              rowIndex: row.rowIndex,
              colIndex: cell.colIndex,
            };
            return {
              colIndex: cell.colIndex,
              unitId,
              ...(cell.rowSpan !== undefined ? { rowSpan: cell.rowSpan } : {}),
              ...(cell.colSpan !== undefined ? { colSpan: cell.colSpan } : {}),
            };
          }),
        }));
        tables[table.id] = {
          id: table.id,
          blockId: table.blockId,
          ...(table.caption ? { caption: table.caption } : {}),
          rows,
        };
        blocks.push({ id: block.id, kind: 'table', tableId: table.id });
        continue;
      }
    }
    if (block.kind === 'pageBreak') {
      blocks.push({ id: block.id, kind: 'pageBreak' });
      continue;
    }
    const kind = block.kind === 'heading' ? 'heading' : block.kind === 'listItem' ? 'listItem' : 'paragraph';
    const unitId = `block:${block.id}`;
    units[unitId] = {
      id: unitId,
      kind,
      text: block.text,
      charStart: block.charStart,
      charEnd: block.charEnd,
    };
    blocks.push({ id: block.id, kind, unitId });
  }
  return { blocks, units, tables };
}

export interface ExportComment {
  id: number;
  itemId: string;
  author: string;
  text: string;
}

export interface PlannedReplacement {
  start: number;
  end: number;
  oldText: string;
  newText: string;
  item: ReviewItem;
  decision: ReviewDecision;
  commentId?: number;
}

export interface PlannedCommentAnchor {
  start: number;
  end: number;
  oldText: string;
  item: ReviewItem;
  decision: ReviewDecision;
  commentId: number;
}

export interface UnitPlan {
  replacements: PlannedReplacement[];
  comments: PlannedCommentAnchor[];
}

export interface UnappliedExportItem {
  item: ReviewItem;
  decision: ReviewDecision;
  reason: 'unlocated' | 'overlap';
}

export interface EditablePlan {
  unitEdits: Record<string, UnitPlan>;
  comments: ExportComment[];
  unapplied: UnappliedExportItem[];
}

export type UnitToken =
  | { type: 'text'; text: string }
  | { type: 'del'; text: string }
  | { type: 'ins'; text: string }
  | { type: 'commentStart'; id: number }
  | { type: 'commentEnd'; id: number }
  | { type: 'commentRef'; id: number };

export const EXPORT_AUTHOR = '合同审核';

export function defaultDecisionForItem(item: ReviewItem): ReviewDecision {
  return {
    reviewPointId: item.reviewPointId,
    status: 'pending',
    chosenTier: item.negotiationTier,
    finalText: item.proposedText,
    edited: false,
    // B9：默认只由 legalConfirmDefault 初始化；low/anchor 降级不得置 needsLegal。
    needsLegal: item.legalConfirmDefault,
    updatedAt: '',
  };
}

export function resolveDecisionForItem(item: ReviewItem, decisions: ReviewDecisionsFile | null): ReviewDecision {
  const found = decisions?.decisions?.[item.reviewPointId];
  if (!found) return defaultDecisionForItem(item);
  return {
    ...found,
    chosenTier: found.chosenTier ?? item.negotiationTier,
    finalText: typeof found.finalText === 'string' ? found.finalText : item.proposedText,
    needsLegal: found.needsLegal === true,
  };
}

/** 原文锚点降级（未验证/模糊/多处匹配）——UI 与导出共用的纯判定。 */
export function isAnchorDegraded(item: ReviewItem): boolean {
  const anchor = item.anchor;
  return anchor?.verified === false || anchor?.ambiguous === true || anchor?.confidence === 'fuzzy';
}

/** 规则的人类可读标题（不暴露 reviewPointId/ruleId）。 */
export function ruleLabelOf(item: ReviewItem): string {
  const ruleEvidence = item.evidence?.find((ev) => ev.kind === 'rule');
  if (ruleEvidence && ruleEvidence.kind === 'rule' && ruleEvidence.title?.trim()) return ruleEvidence.title.trim();
  return '合同审查规则';
}

const INTERNAL_DATE_KEY_LABELS: Record<string, string> = {
  sign_date: '签订日期',
  effective_date: '生效日期',
  start_date: '开始日期',
  delivery_date: '交付日期',
  acceptance_date: '验收日期',
  warranty_end: '质保期截止',
};

/**
 * 导出边界清洗 rationale（仅限已知内部标识，绝不无差别替换 snake_case）：
 * - 旧结果 clause.presence 的 `缺失条款主题「<topic>」` 内部 key → 规则标题；
 * - 旧结果 date-order 的内部日期键（sign_date/effective_date/...）→ 中文日期名；
 * - 其余合法正文术语/主体名（如 acme_corp / service_level_agreement）原样保留。
 */
export function sanitizeUserFacingRationale(item: ReviewItem): string {
  const raw = typeof item.rationale === 'string' ? item.rationale : '';
  if (!raw) return '';
  const label = ruleLabelOf(item);
  let out = raw;
  // clause.presence 旧结果："缺失条款主题「<internal_topic>」…"；只清洗该模式捕获到的 topic key（含同句重复引用）
  const topicMatch = /缺失条款主题「([a-z][a-z0-9]*(?:_[a-z0-9]+)+)」/.exec(out);
  if (topicMatch?.[1]) {
    const key = topicMatch[1];
    out = out.replaceAll(`「${key}」`, `「${label}」`);
  }
  // date-order 已知内部日期键 → 中文标签（其余未知 snake_case 不动）
  out = out.replace(/\b(sign_date|effective_date|start_date|delivery_date|acceptance_date|warranty_end)\b/g, (key) => INTERNAL_DATE_KEY_LABELS[key] ?? key);
  return out.replace(/\s+/g, ' ').trim();
}

/** 面向用户的人类可读依据：法规名 + 条号 + 版本 + 片段；不输出 entryId/checksum 等内部标识。 */
export function legalBasisInline(item: ReviewItem): string {
  if (item.legalBasisStatus === 'not_found' || !item.legalBasisRefs || item.legalBasisRefs.length === 0) {
    return '未在法规库找到对应依据';
  }
  return item.legalBasisRefs
    .map((ref) => `《${ref.lawName}》${ref.articleNo}（v${ref.version}）：${ref.quote}`)
    .join('；');
}

export function formatExportCommentText(
  item: ReviewItem,
  decision: ReviewDecision,
  mode: 'accepted' | 'legal',
): string {
  const tier: NegotiationTier = decision.chosenTier ?? item.negotiationTier;
  const parts: string[] = [];
  if (mode === 'accepted') parts.push(decision.edited ? '已采纳修改（用户编辑）' : '已采纳修改');
  if (decision.needsLegal || mode === 'legal') parts.push('需法务确认');
  parts.push(`级别：${severityLabel(item.severity)}`);
  parts.push(`档位：${negotiationTierLabel(tier)}`);
  parts.push(`理由：${sanitizeUserFacingRationale(item)}`);
  const basis = legalBasisInline(item);
  if (basis) parts.push(`依据：${basis}`);
  return parts.join('；');
}

interface UnitMatch {
  unitId: string;
  start: number;
  end: number;
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  if (!needle) return [];
  const out: number[] = [];
  let from = 0;
  for (;;) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) break;
    out.push(idx);
    from = idx + Math.max(1, needle.length);
  }
  return out;
}

function locateQuote(
  quote: string,
  anchor: ReviewItem['anchor'],
  units: Record<string, EditableUnit>,
): UnitMatch | null {
  if (!quote) return null;
  const candidates: UnitMatch[] = [];
  for (const candidate of Object.values(units)) {
    for (const start of findAllOccurrences(candidate.text, quote)) {
      candidates.push({ unitId: candidate.id, start, end: start + quote.length });
    }
  }
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;
  // 多处匹配：优先用 anchor 的绝对区间消歧（块/单元格自身有结构偏移时）。
  const anchored = candidates.filter((candidate) => {
    const targetUnit = units[candidate.unitId];
    if (!targetUnit || targetUnit.charStart === undefined) return false;
    const absStart = targetUnit.charStart + candidate.start;
    const absEnd = targetUnit.charStart + candidate.end;
    return anchor.charStart <= absStart && anchor.charEnd >= absEnd;
  });
  if (anchored.length === 1) return anchored[0]!;
  // 若 unit 的自身文本完全等于 quote 且唯一，也接受。
  const exactUnit = candidates.filter((candidate) => units[candidate.unitId]?.text === quote);
  if (exactUnit.length === 1) return exactUnit[0]!;
  return null;
}

export function planEditableDoc(
  model: EditableDocModel,
  items: ReviewItem[],
  decisions: ReviewDecisionsFile | null,
): EditablePlan {
  const unitEdits: Record<string, UnitPlan> = {};
  const comments: ExportComment[] = [];
  const unapplied: UnappliedExportItem[] = [];
  const ensureUnit = (unitId: string): UnitPlan => {
    const existing = unitEdits[unitId];
    if (existing) return existing;
    const created: UnitPlan = { replacements: [], comments: [] };
    unitEdits[unitId] = created;
    return created;
  };
  let nextCommentId = 0;

  const addComment = (item: ReviewItem, decision: ReviewDecision, mode: 'accepted' | 'legal'): number => {
    const id = nextCommentId;
    nextCommentId += 1;
    comments.push({
      id,
      itemId: item.reviewPointId,
      author: EXPORT_AUTHOR,
      text: formatExportCommentText(item, decision, mode),
    });
    return id;
  };

  // 先处理已采纳修改：应用 finalText；批注 = 级别/档位/为什么/依据。
  for (const item of items) {
    const decision = resolveDecisionForItem(item, decisions);
    if (decision.status !== 'accepted') continue;
    const quote = item.quote;
    const located = quote ? locateQuote(quote, item.anchor, model.units) : null;
    if (!located) {
      unapplied.push({ item, decision, reason: 'unlocated' });
      continue;
    }
    const unit = model.units[located.unitId]!;
    const plan = ensureUnit(unit.id);
    const overlaps = plan.replacements.some((r) => located.start < r.end && located.end > r.start);
    if (overlaps) {
      unapplied.push({ item, decision, reason: 'overlap' });
      continue;
    }
    const newText = decision.finalText && decision.finalText.length > 0
      ? decision.finalText
      : item.proposedText;
    const commentId = addComment(item, decision, 'accepted');
    plan.replacements.push({
      start: located.start,
      end: located.end,
      oldText: unit.text.slice(located.start, located.end),
      newText,
      item,
      decision,
      commentId,
    });
  }

  // 再处理需法务确认（未采纳但 needsLegal===true）批注；ignored 不加批注（B9/§4.7.1）。
  for (const item of items) {
    const decision = resolveDecisionForItem(item, decisions);
    if (decision.status === 'ignored') continue;
    if (decision.status === 'accepted') continue;
    if (!decision.needsLegal) continue;
    const quote = item.quote;
    const located = quote ? locateQuote(quote, item.anchor, model.units) : null;
    if (!located) {
      unapplied.push({ item, decision, reason: 'unlocated' });
      continue;
    }
    const unit = model.units[located.unitId]!;
    const plan = ensureUnit(unit.id);
    const overlapsReplacement = plan.replacements.some((r) => located.start < r.end && located.end > r.start);
    const overlapsComment = plan.comments.some((c) => located.start < c.end && located.end > c.start);
    if (overlapsReplacement || overlapsComment) {
      // 重绝不静默丢弃：记录进附录并在导出 warnings 说明，避免需法务项无声消失。
      unapplied.push({ item, decision, reason: 'overlap' });
      continue;
    }
    const commentId = addComment(item, decision, 'legal');
    plan.comments.push({
      start: located.start,
      end: located.end,
      oldText: unit.text.slice(located.start, located.end),
      item,
      decision,
      commentId,
    });
  }

  for (const plan of Object.values(unitEdits)) {
    plan.replacements.sort((a, b) => a.start - b.start);
    plan.comments.sort((a, b) => a.start - b.start);
  }
  return { unitEdits, comments, unapplied };
}

function pushToken(tokens: UnitToken[], token: UnitToken): void {
  if (token.type === 'text') {
    if (!token.text) return;
    const last = tokens[tokens.length - 1];
    if (last && last.type === 'text') {
      last.text += token.text;
      return;
    }
  }
  tokens.push(token);
}

/**
 * 生成单元渲染 token。修订版：w:del/w:ins + comments；清洁版：直接内联 accepted finalText，
 * 无修订标记、无批注。两者用同一 replacement 顺序与文本切片，保证清洁版=接受全部修改。
 */
export function renderUnitTokens(
  unit: EditableUnit,
  plan: EditablePlan,
  mode: 'revised' | 'clean',
): UnitToken[] {
  const unitPlan = plan.unitEdits[unit.id];
  const text = unit.text;
  if (!text) return [];
  if (!unitPlan) return [{ type: 'text', text }];

  interface Interval {
    start: number;
    end: number;
    kind: 'replacement' | 'comment';
    replacement?: PlannedReplacement;
    comment?: PlannedCommentAnchor;
  }
  const intervals: Interval[] = [];
  for (const replacement of unitPlan.replacements) {
    intervals.push({ start: replacement.start, end: replacement.end, kind: 'replacement', replacement });
  }
  if (mode === 'revised') {
    for (const comment of unitPlan.comments) {
      if (unitPlan.replacements.some((r) => comment.start < r.end && comment.end > r.start)) continue;
      intervals.push({ start: comment.start, end: comment.end, kind: 'comment', comment });
    }
  }
  intervals.sort((a, b) => a.start - b.start || a.end - b.end);

  const tokens: UnitToken[] = [];
  let cursor = 0;
  for (const interval of intervals) {
    if (interval.start < cursor) continue;
    pushToken(tokens, { type: 'text', text: text.slice(cursor, interval.start) });
    if (interval.kind === 'replacement' && interval.replacement) {
      const r = interval.replacement;
      if (mode === 'clean') {
        pushToken(tokens, { type: 'text', text: r.newText });
      } else {
        if (r.commentId !== undefined) tokens.push({ type: 'commentStart', id: r.commentId });
        tokens.push({ type: 'del', text: r.oldText });
        pushToken(tokens, { type: 'ins', text: r.newText });
        if (r.commentId !== undefined) {
          tokens.push({ type: 'commentEnd', id: r.commentId });
          tokens.push({ type: 'commentRef', id: r.commentId });
        }
      }
    } else if (interval.comment) {
      const c = interval.comment;
      if (mode === 'clean') {
        pushToken(tokens, { type: 'text', text: c.oldText });
      } else {
        tokens.push({ type: 'commentStart', id: c.commentId });
        pushToken(tokens, { type: 'text', text: c.oldText });
        tokens.push({ type: 'commentEnd', id: c.commentId });
        tokens.push({ type: 'commentRef', id: c.commentId });
      }
    }
    cursor = interval.end;
  }
  pushToken(tokens, { type: 'text', text: text.slice(cursor) });
  return tokens;
}

/** 导出时按当前结构实际定位该 item 的 quote（UI/测试/告警共用同一 locate 判定）。 */
export function isQuoteLocatedInModel(model: EditableDocModel, item: ReviewItem): boolean {
  if (!item.quote) return false;
  return locateQuote(item.quote, item.anchor, model.units) !== null;
}

/** 清洁版应用后的纯文本（测试/预期等式用）。 */
export function applyPlanToUnitText(unit: EditableUnit, plan: EditablePlan): string {
  return renderUnitTokens(unit, plan, 'clean')
    .map((token) => (token.type === 'text' || token.type === 'ins' ? token.text : ''))
    .join('');
}
