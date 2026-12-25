/**
 * 模板模型辅助（纯函数，不联网/不调文档接口）：
 * - 文本归一化（NFKC、去空白、去中英文标点、仅拉丁大小写折叠；保留 % 与币种符号）；
 * - 占位符字面段拆分（allow_fillable_values 不误报锁定条款被改）；
 * - 模板条款与合同条款对齐（先 clause_no，再文本指纹/字面段；不猜）；
 * - 模板声明提取（模板名/版本；无声明返回空，不猜测）；
 * - 受限态 TemplateModel → 脱敏 ConfigSummaryTemplate（forbidden/missing 不含 name/version）。
 */
import type { DocumentStructure } from '../../../../../packages/connectors/src/document/types.js';
import type { FillableField, LockedClause, TemplateAccess, TemplateClause, TemplateModel } from '../domain.js';
import type { ConfigSummaryTemplate } from '../types-config.js';
import { parseClauseNumber, splitClauses } from '../engine/clause-split.js';
import type { EngineClause } from '../engine/types.js';
import { lineRangeAt } from '../engine/extract-elements.js';

import {
  containsInOrder,
  normalizeTemplateText,
  splitTemplateLiteralSegments,
} from './normalize.js';

export {
  DEFAULT_BLANK_PATTERNS,
  PLACEHOLDER_SPLIT_RE,
  containsInOrder,
  normalizeTemplateText,
  splitTemplateLiteralSegments,
  templateClauseMatchesContract,
} from './normalize.js';

export interface TemplateClauseAlignment {
  templateClause: TemplateClause;
  contractClause?: EngineClause;
  status: 'matched' | 'missing';
  method: 'clause_no' | 'text' | 'segments' | 'none';
  /** 归一化后的模板字面段 */
  literalSegments: string[];
}

export function alignTemplateClauses(
  structure: DocumentStructure,
  template: TemplateModel,
  clauses: EngineClause[] = splitClauses(structure),
): TemplateClauseAlignment[] {
  const byNumber = new Map<number, EngineClause>();
  const clauseRank = (clauseNo?: string): number => {
    if (!clauseNo) return 0;
    if (/^第[一二三四五六七八九十百千零〇两0-9]+条/.test(clauseNo)) return 4;
    if (/^\d+[.、]?$/.test(clauseNo)) return 3;
    if (/^\d+(?:\.\d+)+/.test(clauseNo)) return 2;
    if (/^[一二三四五六七八九十]+[、.．]/.test(clauseNo)) return 1;
    if (/^[（(]/.test(clauseNo)) return 0;
    return 1;
  };
  // 只合并相邻且 clauseNo 完全相同的续条（OCR 跨页/噪声 gap 断条）；
  // 不把不同编号体系（如 1. 与 第1条、或误识别的（二））按数字硬并。
  let cursor = 0;
  while (cursor < clauses.length) {
    const first = clauses[cursor]!;
    const no = parseClauseNumber(first.clauseNo);
    if (no === null) {
      cursor += 1;
      continue;
    }
    let end = cursor + 1;
    while (end < clauses.length) {
      const next = clauses[end]!;
      if (next.clauseNo !== first.clauseNo) break;
      if (parseClauseNumber(next.clauseNo) !== no) break;
      end += 1;
    }
    const candidate = end > cursor + 1
      ? { ...first, text: clauses.slice(cursor, end).map((clause) => clause.text).join('\n') }
      : first;
    const existing = byNumber.get(no);
    // 编号别名冲突（如独立 bracket（二） 与 第2条 都解析为 2）时优先 第N条/顶层数字。
    if (!existing || clauseRank(candidate.clauseNo) > clauseRank(existing.clauseNo)) {
      byNumber.set(no, candidate);
    }
    cursor = end;
  }
  const normalizedContract = clauses.map((clause) => ({
    clause,
    normalized: normalizeTemplateText(clause.text),
    segments: splitTemplateLiteralSegments(clause.text),
  }));

  return (template.clauses ?? []).map((templateClause) => {
    const literalSegments = splitTemplateLiteralSegments(templateClause.text);
    if (templateClause.clauseNo > 0) {
      const byNo = byNumber.get(templateClause.clauseNo);
      if (byNo) {
        return { templateClause, contractClause: byNo, status: 'matched', method: 'clause_no', literalSegments };
      }
    }

    // 无对应编号：先归一化文本指纹（整段），再字面段顺序匹配；必须唯一命中，不猜。
    if (literalSegments.length > 0) {
      const fullNorm = normalizeTemplateText(templateClause.text);
      if (fullNorm.length > 0 && !/[_＿]{2,}|待填/.test(templateClause.text)) {
        const exactMatches = normalizedContract.filter((entry) => entry.normalized.includes(fullNorm));
        if (exactMatches.length === 1) {
          return {
            templateClause,
            contractClause: exactMatches[0]!.clause,
            status: 'matched',
            method: 'text',
            literalSegments,
          };
        }
      }
      const segmentMatches = normalizedContract.filter((entry) => containsInOrder(entry.normalized, literalSegments));
      if (segmentMatches.length === 1) {
        return {
          templateClause,
          contractClause: segmentMatches[0]!.clause,
          status: 'matched',
          method: 'segments',
          literalSegments,
        };
      }
    }
    return { templateClause, status: 'missing', method: 'none', literalSegments };
  });
}

export interface TemplateDeclaration {
  declaredName?: string;
  declaredVersion?: string;
  quote?: string;
  anchor?: { clauseNo?: string; paragraph?: number; charStart: number; charEnd: number; verified: boolean; confidence: 'exact' };
  /** 声明确实存在（即使只声明了名称或版本之一） */
  declared: boolean;
}

function cleanQuoted(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/^[《“"「]/, '').replace(/[》”"」]$/, '').trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

/** 从合同首部/正文中确定性提取模板声明（名称/版本）。 */
export function extractTemplateDeclaration(
  structure: DocumentStructure,
  clauses: EngineClause[] = splitClauses(structure),
): TemplateDeclaration {
  const text = structure.text;
  const lineRe = /模板名称|模板版本|合同模板|模板名称为|标准合同模板|采用[^。\n]*《/;
  const lines: Array<{ start: number; end: number; text: string }> = [];
  let offset = 0;
  for (const raw of text.split('\n')) {
    const start = offset;
    const end = start + raw.length;
    lines.push({ start, end, text: raw });
    offset = end + 1;
  }
  for (const line of lines) {
    if (!lineRe.test(line.text)) continue;
    let declaredName: string | undefined;
    let declaredVersion: string | undefined;
    const nameLabel = /模板名称\s*(?:为|[:：])?\s*[“"「《]?([^”"」》\n，。；;]+)[”"」》]?/.exec(line.text);
    if (nameLabel) declaredName = cleanQuoted(nameLabel[1]);
    if (!declaredName) {
      const bracket = /(?:采用|使用)[^《\n]*《([^》]+)》/.exec(line.text);
      if (bracket) declaredName = cleanQuoted(bracket[1]);
    }
    if (!declaredName) {
      const label2 = /合同模板\s*[:：]\s*[“"「《]?([^”"」》\n，。；;]+)[”"」》]?/.exec(line.text);
      if (label2) declaredName = cleanQuoted(label2[1]);
    }
    const versionLabel = /模板版本\s*(?:为|[:：])?\s*([0-9]{4}\.[0-9]{2}|[^\s，。；;\n]+)/.exec(line.text);
    if (versionLabel) declaredVersion = cleanQuoted(versionLabel[1]);
    if (!declaredVersion) {
      const versionMatch = /(\d{4}\.\d{2})\s*版/.exec(line.text);
      if (versionMatch) declaredVersion = versionMatch[1];
    }
    if (!declaredName && !declaredVersion) continue;
    const range = lineRangeAt(text, line.start);
    const clause = clauses.find((c) => range.start >= c.charStart && range.start < c.charEnd);
    const quote = text.slice(range.start, range.end);
    return {
      ...(declaredName ? { declaredName } : {}),
      ...(declaredVersion ? { declaredVersion } : {}),
      quote,
      anchor: {
        ...(clause?.clauseNo ? { clauseNo: clause.clauseNo } : {}),
        charStart: range.start,
        charEnd: range.end,
        verified: true,
        confidence: 'exact',
      },
      declared: true,
    };
  }
  return { declared: false };
}

function cleanTemplateNameForCompare(name: string): string {
  return normalizeTemplateText(name)
    .replace(/^20\d{2}版?/, '')
    .replace(/docx$/i, '')
    .replace(/标准/g, '');
}

export function templateNamesMatch(declaredName: string, templateDocumentName: string | undefined): boolean {
  if (!templateDocumentName) return true;
  const a = cleanTemplateNameForCompare(declaredName);
  const b = cleanTemplateNameForCompare(templateDocumentName);
  if (!a || !b) return a === b;
  return a === b || a.includes(b) || b.includes(a);
}

export function templateVersionsMatch(declaredVersion: string, templateVersion: string | undefined): boolean {
  if (!templateVersion) return true;
  return normalizeTemplateText(declaredVersion) === normalizeTemplateText(templateVersion);
}

/** 受限态（forbidden/missing）不得泄露 name/version：只保留 templateId/access/counts。 */
export function summarizeTemplate(template: TemplateModel | null | undefined): ConfigSummaryTemplate | null {
  if (!template) return null;
  const lockedCount = template.templateAccess === 'ok'
    ? (template.clauses?.filter((clause) => clause.locked).length
        || template.lockedClauses?.length
        || template.lockedClauseCount
        || 0)
    : template.lockedClauseCount ?? 0;
  const fillableCount = template.templateAccess === 'ok'
    ? (template.fillableFields?.length
        ?? template.fillableFieldCount
        ?? 0)
    : template.fillableFieldCount ?? 0;
  const summary: ConfigSummaryTemplate = {
    ...(template.templateId ? { templateId: template.templateId } : {}),
    templateAccess: template.templateAccess,
    lockedCount,
    fillableCount,
  };
  if (template.templateAccess === 'ok') {
    if (template.version) summary.version = template.version;
    if (template.documentName) summary.documentName = template.documentName;
    // additive：只有合法 boolean 才透出；null（wire 缺失/非法）不 coercion 为 false。
    if (typeof template.comparisonEnabled === 'boolean') summary.comparisonEnabled = template.comparisonEnabled;
  }
  return summary;
}

export interface TemplateModelValidation {
  valid: boolean;
  reason?: 'template_invalid' | 'clauses_invalid';
  detail?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** B2 优先级 3：ok 必填字段（template_id/version/comparison_enabled 合法 boolean）。 */
export function validateTemplateRequiredFields(template: TemplateModel): TemplateModelValidation {
  if (!template.templateId || typeof template.templateId !== 'string') {
    return { valid: false, reason: 'template_invalid', detail: 'template_id missing' };
  }
  if (!template.version || typeof template.version !== 'string') {
    return { valid: false, reason: 'template_invalid', detail: 'version missing' };
  }
  if (typeof template.comparisonEnabled !== 'boolean') {
    return { valid: false, reason: 'template_invalid', detail: 'comparison_enabled missing/invalid' };
  }
  return { valid: true };
}

/** B2 优先级 5：comparison_enabled=true 后校验 clauses/locked_clauses/fillable_fields 结构。 */
export function validateTemplateClausesStructure(template: TemplateModel): TemplateModelValidation {
  // B4：adapter 保留的原始结构非法标记优先拒绝（不得被默认 false/[] 洗成 evaluated）。
  if (template.structureInvalid === true) {
    return { valid: false, reason: 'clauses_invalid', detail: 'template clauses structure invalid' };
  }
  const clauses = template.clauses as unknown;
  if (!Array.isArray(clauses) || clauses.length === 0) {
    return { valid: false, reason: 'clauses_invalid', detail: 'clauses missing/empty' };
  }
  for (let i = 0; i < clauses.length; i++) {
    const clause = clauses[i];
    if (!isRecord(clause)
      || typeof clause.clauseNo !== 'number'
      || typeof clause.text !== 'string'
      || clause.text.trim().length === 0
      || typeof clause.locked !== 'boolean'
      || typeof clause.fillable !== 'boolean'
      || !Array.isArray(clause.fillableFields)
      || clause.fillableFields.some((field) => typeof field !== 'string')) {
      return { valid: false, reason: 'clauses_invalid', detail: `clauses[${i}] invalid` };
    }
  }
  if (!Array.isArray(template.lockedClauses as unknown)) {
    return { valid: false, reason: 'clauses_invalid', detail: 'locked_clauses missing/invalid' };
  }
  for (let i = 0; i < (template.lockedClauses as LockedClause[]).length; i++) {
    const locked = (template.lockedClauses as LockedClause[])[i] as unknown;
    if (!isRecord(locked) || typeof locked.clauseNo !== 'number') {
      return { valid: false, reason: 'clauses_invalid', detail: `locked_clauses[${i}] invalid` };
    }
  }
  if (!Array.isArray(template.fillableFields as unknown)) {
    return { valid: false, reason: 'clauses_invalid', detail: 'fillable_fields missing/invalid' };
  }
  for (let i = 0; i < (template.fillableFields as FillableField[]).length; i++) {
    const field = (template.fillableFields as FillableField[])[i] as unknown;
    if (!isRecord(field)
      || typeof field.key !== 'string'
      || typeof field.label !== 'string'
      || typeof field.clauseNo !== 'number') {
      return { valid: false, reason: 'clauses_invalid', detail: `fillable_fields[${i}] invalid` };
    }
    if (field.required !== undefined && typeof field.required !== 'boolean') {
      return { valid: false, reason: 'clauses_invalid', detail: `fillable_fields[${i}].required invalid` };
    }
  }
  return { valid: true };
}

export function templateAccessIsRestricted(access: TemplateAccess): boolean {
  return access === 'forbidden' || access === 'missing';
}
