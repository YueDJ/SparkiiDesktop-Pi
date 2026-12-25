/**
 * 模板检查（B6=A，spec §4.11）：
 * - 状态机优先级：no_template → forbidden/missing(unavailable) → template_invalid →
 *   comparison_disabled → clauses_invalid → rule_missing → evaluated；
 * - 三个 checker：template.lock-changed / template.fillable-missing / template.mismatch；
 * - 合成 finding 绑定 gen-001（severity/tier/proposedText/fallback 锁定规则值）。
 */
import type { DocumentStructure } from '../../../../../packages/connectors/src/document/types.js';
import type {
  Anchor,
  FillableField,
  ReviewItem,
  TemplateCheckSummary,
  TemplateClause,
  TemplateModel,
} from '../domain.js';
import type { EffectiveRule, EffectiveRuleSet } from '../rules/schema.js';
import { splitClauses, parseClauseNumber } from '../engine/clause-split.js';
import type { EngineCheck, EngineClause } from '../engine/types.js';
import { anchorForRange, lineRangeAt, signatureTailAnchor, unlocatedEvidence } from '../engine/extract-elements.js';
import { buildDeterministicReviewItem } from '../engine/review-item.js';
import {
  DEFAULT_BLANK_PATTERNS,
  alignTemplateClauses,
  extractTemplateDeclaration,
  normalizeTemplateText,
  splitTemplateLiteralSegments,
  templateClauseMatchesContract,
  templateNamesMatch,
  templateVersionsMatch,
  validateTemplateClausesStructure,
  validateTemplateRequiredFields,
} from './model.js';

export interface TemplateCheckDiagnostics {
  templateChecksSkipped: boolean;
  templateCheckSkipReason?: string;
  unboundFillableUnresolved: number;
}

export interface TemplateCheckOutcome {
  summary: TemplateCheckSummary;
  findings: ReviewItem[];
  checks: EngineCheck[];
  diagnostics: TemplateCheckDiagnostics;
}

export interface RunTemplateCheckArgs {
  structure: DocumentStructure;
  template?: TemplateModel | null;
  effectiveRules: EffectiveRuleSet | EffectiveRule[];
  clauses?: EngineClause[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rulesFromInput(input: EffectiveRuleSet | EffectiveRule[]): EffectiveRule[] {
  if (Array.isArray(input)) return input;
  return isRecord(input) && Array.isArray(input.rules) ? input.rules : [];
}

function computeCounts(template: TemplateModel | null | undefined): { locked: number; fillable: number } {
  if (!template) return { locked: 0, fillable: 0 };
  if (template.templateAccess === 'ok') {
    const clauses = Array.isArray(template.clauses) ? template.clauses : [];
    const lockedClauses = Array.isArray(template.lockedClauses) ? template.lockedClauses : [];
    const fillableFields = Array.isArray(template.fillableFields) ? template.fillableFields : [];
    const lockedFromArrays = lockedClauses.length || clauses.filter((c) => c.locked).length;
    const fillableFromArrays = fillableFields.length
      || clauses.reduce((count, clause) => {
        if (!clause.fillable) return count;
        return count + Math.max(1, Array.isArray(clause.fillableFields) ? clause.fillableFields.length : 0);
      }, 0);
    return {
      locked: lockedFromArrays || (typeof template.lockedClauseCount === 'number' ? template.lockedClauseCount : 0),
      fillable: fillableFromArrays || (typeof template.fillableFieldCount === 'number' ? template.fillableFieldCount : 0),
    };
  }
  return {
    locked: typeof template.lockedClauseCount === 'number' ? template.lockedClauseCount : 0,
    fillable: typeof template.fillableFieldCount === 'number' ? template.fillableFieldCount : 0,
  };
}

function templateMetadata(
  template: TemplateModel | null | undefined,
  access: TemplateCheckSummary['templateAccess'],
): TemplateCheckSummary['template'] {
  if (!template || access === 'none') return null;
  if (access === 'ok') {
    return {
      ...(template.templateId ? { templateId: template.templateId } : {}),
      ...(template.documentName ? { documentName: template.documentName } : {}),
      ...(template.version ? { version: template.version } : {}),
    };
  }
  // forbidden/missing：只允许 templateId，绝不输出 name/version。
  return template.templateId ? { templateId: template.templateId } : {};
}

function baseSummary(
  template: TemplateModel | null | undefined,
  access: TemplateCheckSummary['templateAccess'],
  threshold: number,
): TemplateCheckSummary {
  const counts = computeCounts(template);
  return {
    template: templateMetadata(template, access),
    templateAccess: access,
    comparisonEnabled: template?.comparisonEnabled === true,
    status: 'skipped',
    lockedClauseCount: counts.locked,
    fillableFieldCount: counts.fillable,
    usesCurrentTemplate: { verdict: 'unknown', reason: 'n/a', threshold },
    locked: { total: 0, passed: 0, changed: 0, missing: 0 },
    fillable: { total: 0, filled: 0, missing: 0, optionalMissing: 0, unresolved: 0 },
  };
}

function skippedOutcome(
  summary: TemplateCheckSummary,
  reason: NonNullable<TemplateCheckSummary['reason']>,
  diagnostics: TemplateCheckDiagnostics = { templateChecksSkipped: true, templateCheckSkipReason: reason, unboundFillableUnresolved: 0 },
): TemplateCheckOutcome {
  return {
    summary: { ...summary, status: 'skipped', reason },
    findings: [],
    checks: [],
    diagnostics,
  };
}

function compileBlankPatterns(params: Record<string, unknown>): RegExp[] {
  const raw = Array.isArray(params.blank_patterns)
    ? params.blank_patterns.filter((p): p is string => typeof p === 'string' && p.length > 0)
    : DEFAULT_BLANK_PATTERNS;
  const list = raw.length > 0 ? raw : DEFAULT_BLANK_PATTERNS;
  const regs: RegExp[] = [];
  for (const pattern of list) {
    try {
      regs.push(new RegExp(pattern, 'g'));
    } catch {
      // 忽略非法参数 pattern，不崩
    }
  }
  return regs;
}

function findBlank(text: string, patterns: RegExp[]): { index: number; length: number } | null {
  let best: { index: number; length: number } | null = null;
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    const match = pattern.exec(text);
    if (!match) continue;
    if (!best || match.index < best.index) {
      best = { index: match.index, length: match[0].length };
    }
  }
  return best;
}


const PLACEHOLDER_PATTERN_RE = /(?:_{2,}|\(\s*\)|【\s*】|\[\s*\]|待填|待补充|待填写)/g;

interface NormalizedWithMap {
  norm: string;
  map: number[];
}

function normalizeTemplateWithMap(text: string): NormalizedWithMap {
  let norm = '';
  const map: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (/\s/.test(ch)) continue;
    const code = ch.charCodeAt(0);
    if (code === 0x200b || code === 0x200c || code === 0x200d || code === 0xfeff) continue;
    if (/\p{P}/u.test(ch) && ch !== '%') continue;
    const expanded = ch.normalize('NFKC').toLowerCase();
    for (const out of expanded) {
      norm += out;
      map.push(i);
    }
  }
  return { norm, map };
}

function countTemplatePlaceholders(templateText: string): number {
  const normalized = templateText.normalize('NFKC');
  const matches = normalized.match(PLACEHOLDER_PATTERN_RE);
  return matches ? matches.length : 0;
}

function analyzeTemplatePlaceholderFills(
  templateText: string,
  contractText: string,
  blankPatterns: RegExp[],
): Array<{ blank: boolean }> {
  const normalizedTemplate = templateText.normalize('NFKC').replace(PLACEHOLDER_PATTERN_RE, '\u0000');
  const rawParts = normalizedTemplate.split('\u0000');
  const contract = normalizeTemplateWithMap(contractText);
  let cursor = 0;
  const segmentPositions: Array<{ start: number; end: number } | null> = [];
  for (const part of rawParts) {
    const segment = normalizeTemplateText(part);
    if (!segment) {
      segmentPositions.push(null);
      continue;
    }
    const at = contract.norm.indexOf(segment, cursor);
    if (at < 0) {
      segmentPositions.push(null);
      continue;
    }
    const pos = { start: at, end: at + segment.length };
    segmentPositions.push(pos);
    cursor = pos.end;
  }
  const fills: Array<{ blank: boolean }> = [];
  const origAt = (normIndex: number, isEnd = false): number => {
    if (normIndex <= 0) return 0;
    if (normIndex >= contract.map.length) return contractText.length;
    if (isEnd) return (contract.map[normIndex - 1] ?? contractText.length - 1) + 1;
    return contract.map[normIndex] ?? contractText.length;
  };
  for (let i = 0; i < rawParts.length - 1; i++) {
    const prev = segmentPositions[i];
    const next = segmentPositions[i + 1];
    if ((rawParts[i] && !prev) || (rawParts[i + 1] && !next)) {
      fills.push({ blank: true });
      continue;
    }
    const gapStartNorm = prev ? prev.end : 0;
    const gapEndNorm = next ? next.start : contract.norm.length;
    if (gapEndNorm < gapStartNorm) {
      fills.push({ blank: true });
      continue;
    }
    const rawStart = prev ? origAt(gapStartNorm, true) : 0;
    const rawEnd = next ? origAt(gapEndNorm) : contractText.length;
    const rawGap = contractText.slice(rawStart, rawEnd);
    const hasBlankPattern = findBlank(rawGap, blankPatterns) !== null;
    const cleaned = rawGap.replace(/[\s:：\-—]/gu, '');
    fills.push({ blank: hasBlankPattern || cleaned.length === 0 });
  }
  return fills;
}

interface FieldBlankResult {
  blank: boolean;
  blankIndex?: number;
}

function inspectFieldInContractClause(
  entry: { key: string; label: string },
  template: TemplateModel,
  contractClause: EngineClause,
  blankPatterns: RegExp[],
  minValueChars: number,
): FieldBlankResult {
  const templateClause = (template.clauses ?? []).find((clause) => clause.clauseNo === parseClauseNumber(contractClause.clauseNo));
  const placeholderCount = templateClause ? countTemplatePlaceholders(templateClause.text) : 0;
  if (templateClause && placeholderCount > 0) {
    const fills = analyzeTemplatePlaceholderFills(templateClause.text, contractClause.text, blankPatterns);
    const clauseFields = (template.fillableFields ?? []).filter((field) => field.clauseNo === templateClause.clauseNo);
    let index = clauseFields.findIndex((field) => field.key === entry.key);
    if (index < 0 && Array.isArray(templateClause.fillableFields)) {
      index = templateClause.fillableFields.indexOf(entry.key);
    }
    if (index >= 0 && index < fills.length) {
      if (!fills[index]!.blank) return { blank: false };
      const blank = findBlank(contractClause.text, blankPatterns);
      return { blank: true, ...(blank ? { blankIndex: blank.index } : {}) };
    }
  }
  // 无模板占位符/槽位越界：按 label/key 在合同条款内定位，或看条款是否仍含空白占位。
  const tokens = [entry.label, entry.key].filter((token) => typeof token === 'string' && token.length > 0);
  for (const token of tokens) {
    const at = contractClause.text.indexOf(token);
    if (at < 0 || contractClause.text.indexOf(token, at + token.length) >= 0) continue;
    const line = lineRangeAt(contractClause.text, at);
    const after = contractClause.text.slice(at + token.length, line.end);
    const blank = findBlank(after, blankPatterns);
    if (blank) return { blank: true, blankIndex: at + token.length + blank.index };
    const cleanedAfter = after.replace(/^[\s:：\-—]+/u, '').replace(/[\s。；;]+$/u, '');
    if (cleanedAfter.length >= Math.max(1, minValueChars)) return { blank: false };
    return { blank: true, blankIndex: at };
  }
  const blank = findBlank(contractClause.text, blankPatterns);
  if (blank) return { blank: true, blankIndex: blank.index };
  return { blank: false };
}

function makeLineAnchor(
  structure: DocumentStructure,
  clauses: EngineClause[],
  position: number,
): { quote: string; anchor: Anchor } {
  const line = lineRangeAt(structure.text, position);
  const anchor = anchorForRange(structure, clauses, line.start, line.end);
  return { quote: structure.text.slice(anchor.charStart, anchor.charEnd), anchor };
}

function makeCheck(
  rule: EffectiveRule,
  checkPointId: string,
  status: EngineCheck['status'],
  quote: string,
  anchor: Anchor,
  details: Record<string, unknown>,
): EngineCheck {
  return {
    ruleId: rule.id,
    checkPointId,
    status,
    severity: rule.severity,
    negotiationTier: rule.defaultTier,
    quote,
    anchor,
    details,
  };
}

function buildTemplateFindingItems(
  rule: EffectiveRule,
  checkPointId: string,
  findings: Array<{ quote: string; anchor: Anchor; rationale: string; details: Record<string, unknown> }>,
): ReviewItem[] {
  return findings.map((finding, index) => buildDeterministicReviewItem({
    rule,
    checkPointId,
    quote: finding.quote,
    anchor: finding.anchor,
    rationale: finding.rationale,
    details: finding.details,
    ...(index === 0 ? {} : { reviewPointIdSuffix: String(index + 1) }),
  }));
}

export function runTemplateCheck(args: RunTemplateCheckArgs): TemplateCheckOutcome {
  const { structure, template } = args;
  const clauses = args.clauses ?? splitClauses(structure);
  let tailCache: { located: boolean; evidence: ReturnType<typeof unlocatedEvidence> } | undefined;
  const tailResult = () => {
    if (tailCache === undefined) {
      const found = signatureTailAnchor(structure, clauses);
      tailCache = found
        ? { located: true, evidence: found }
        : { located: false, evidence: unlocatedEvidence() };
    }
    return tailCache;
  };
  const tailEvidence = () => tailResult().evidence;
  const rules = rulesFromInput(args.effectiveRules);
  const gen001 = rules.find((rule) => rule.id === 'gen-001' && rule.enabled);
  const cpLock = gen001?.checkPoints.find((cp) => cp.checker?.key === 'template.lock-changed');
  const cpFillable = gen001?.checkPoints.find((cp) => cp.checker?.key === 'template.fillable-missing');
  const cpMismatch = gen001?.checkPoints.find((cp) => cp.checker?.key === 'template.mismatch');
  const mismatchParams = cpMismatch?.checker?.params ?? {};
  const threshold = typeof mismatchParams.coverage_threshold === 'number'
    ? mismatchParams.coverage_threshold
    : 0.6;
  const minClauses = typeof mismatchParams.min_clauses === 'number' ? mismatchParams.min_clauses : 3;

  // 1) no_template
  if (!template) {
    const summary = baseSummary(null, 'none', threshold);
    summary.comparisonEnabled = false;
    return skippedOutcome(summary, 'no_template');
  }

  // 2) unavailable：forbidden/missing 优先，不依赖 comparison_enabled 开关
  if (template.templateAccess === 'forbidden' || template.templateAccess === 'missing') {
    const access = template.templateAccess;
    const reason = access === 'forbidden' ? 'template_forbidden' : 'template_missing';
    const summary = baseSummary(template, access, threshold);
    summary.template = templateMetadata(template, access);
    summary.comparisonEnabled = template.comparisonEnabled === true;
    summary.status = 'unavailable';
    return {
      summary: { ...summary, status: 'unavailable', reason },
      findings: [],
      checks: [],
      diagnostics: { templateChecksSkipped: true, templateCheckSkipReason: reason, unboundFillableUnresolved: 0 },
    };
  }

  const access = template.templateAccess;
  const summary = baseSummary(template, access, threshold);
  summary.template = templateMetadata(template, access);
  summary.comparisonEnabled = template.comparisonEnabled === true;

  if (access !== 'ok') {
    const invalid = baseSummary(template, 'none', threshold);
    invalid.template = null;
    invalid.comparisonEnabled = false;
    return skippedOutcome(invalid, 'template_invalid');
  }

  // 3) ok 必填字段（template_id/version/comparison_enabled 合法 boolean）
  const required = validateTemplateRequiredFields(template);
  if (!required.valid) {
    return skippedOutcome(summary, 'template_invalid');
  }

  // 4) comparison_enabled === false → 关闭全部模板检查，不报通过
  if (template.comparisonEnabled === false) {
    summary.comparisonEnabled = false;
    return skippedOutcome(summary, 'comparison_disabled');
  }

  // 5) comparison_enabled === true 后校验 clauses/locked_clauses/fillable_fields
  const clausesStructure = validateTemplateClausesStructure(template);
  if (!clausesStructure.valid) {
    return skippedOutcome(summary, 'clauses_invalid');
  }

  // gen-001 绑定缺失 / match_text 不匹配（解析层未继承到 checker）→ rule_missing
  if (!gen001 || !cpLock || !cpFillable || !cpMismatch) {
    return skippedOutcome(summary, 'rule_missing');
  }

  const alignments = alignTemplateClauses(structure, template, clauses);

  // ---- checker 1: template.lock-changed ----
  const lockParams = cpLock.checker?.params ?? {};
  const minLiteralChars = typeof lockParams.min_literal_chars === 'number' ? lockParams.min_literal_chars : 2;
  const lockedClauses = (template.clauses ?? []).filter((clause) => clause.locked === true);
  const lockedStats = { total: 0, passed: 0, changed: 0, missing: 0 };
  const lockFindings: Array<{ quote: string; anchor: Anchor; rationale: string; details: Record<string, unknown> }> = [];
  for (const templateClause of lockedClauses) {
    lockedStats.total++;
    const alignment = alignments.find((entry) => entry.templateClause === templateClause);
    if (!alignment || alignment.status === 'missing' || !alignment.contractClause) {
      lockedStats.missing++;
      const tailRes = tailResult();
      const tail = tailRes.evidence;
      lockFindings.push({
        quote: tail.quote,
        anchor: tail.anchor,
        rationale: `模板锁定条款第${templateClause.clauseNo}条在合同中缺失（模板内容：${templateClause.text.slice(0, 60)}…）。`,
        details: {
          kind: 'missing',
          clauseNo: templateClause.clauseNo,
          templateText: templateClause.text,
          anchorStatus: tailRes.located ? 'located' : 'unlocated',
        },
      });
      continue;
    }
    const contractClause = alignment.contractClause;
    const result = templateClauseMatchesContract(templateClause.text, contractClause.text, minLiteralChars);
    if (!result.matched) {
      lockedStats.changed++;
      const anchor = anchorForRange(structure, clauses, contractClause.charStart, contractClause.charEnd);
      const quote = structure.text.slice(anchor.charStart, anchor.charEnd);
      lockFindings.push({
        quote,
        anchor,
        rationale: `模板锁定条款第${templateClause.clauseNo}条被修改：合同条款未按顺序包含模板字面内容（模板：${templateClause.text.slice(0, 60)}…）。`,
        details: {
          kind: 'changed',
          clauseNo: templateClause.clauseNo,
          templateText: templateClause.text,
          contractText: contractClause.text,
        },
      });
    } else {
      lockedStats.passed++;
    }
  }
  summary.locked = lockedStats;
  const lockCheck = makeCheck(
    gen001,
    cpLock.id,
    lockFindings.length > 0 ? 'fail' : 'pass',
    lockFindings[0]?.quote ?? tailEvidence().quote,
    lockFindings[0]?.anchor ?? tailEvidence().anchor,
    { ...lockedStats },
  );
  const lockItems = buildTemplateFindingItems(gen001, cpLock.id, lockFindings);

  // ---- checker 2: template.fillable-missing ----
  const fillParams = cpFillable.checker?.params ?? {};
  const requiredOnly = fillParams.required_only !== false;
  const blankPatterns = compileBlankPatterns(fillParams);
  const minValueChars = typeof fillParams.min_value_chars === 'number' ? fillParams.min_value_chars : 1;
  const fillableEntries: Array<{ key: string; label: string; clauseNo: number; required: boolean }> = [];
  for (const field of (template.fillableFields ?? []) as FillableField[]) {
    fillableEntries.push({
      key: field.key,
      label: field.label || field.key,
      clauseNo: field.clauseNo,
      required: field.required !== false,
    });
  }
  for (const clause of (template.clauses ?? []) as TemplateClause[]) {
    if (clause.fillable !== true) continue;
    const keys = Array.isArray(clause.fillableFields) ? clause.fillableFields : [];
    if (keys.length === 0) {
      if (!fillableEntries.some((entry) => entry.clauseNo === clause.clauseNo)) {
        fillableEntries.push({
          key: `clause-${clause.clauseNo}`,
          label: `第${clause.clauseNo}条可填字段`,
          clauseNo: clause.clauseNo,
          required: true,
        });
      }
      continue;
    }
    for (const key of keys) {
      if (fillableEntries.some((entry) => entry.key === key
        && (entry.clauseNo === clause.clauseNo || entry.clauseNo === 0))) continue;
      fillableEntries.push({ key, label: key, clauseNo: clause.clauseNo, required: true });
    }
  }

  const fillableStats = { total: 0, filled: 0, missing: 0, optionalMissing: 0, unresolved: 0 };
  const fillFindings: Array<{ quote: string; anchor: Anchor; rationale: string; details: Record<string, unknown> }> = [];
  for (const entry of fillableEntries) {
    fillableStats.total++;
    const required = requiredOnly ? entry.required !== false : true;
    const isOptional = !required;

    if (entry.clauseNo > 0) {
      const matchingClauses = clauses.filter((clause) => parseClauseNumber(clause.clauseNo) === entry.clauseNo);
      if (matchingClauses.length === 0) {
        if (isOptional) {
          fillableStats.optionalMissing++;
        } else {
          fillableStats.missing++;
          const tailRes = tailResult();
          const tail = tailRes.evidence;
          fillFindings.push({
            quote: tail.quote,
            anchor: tail.anchor,
            rationale: `可填字段「${entry.label}」（${entry.key}）位于第${entry.clauseNo}条，但合同缺少对应条款。`,
            details: {
              kind: 'clause_missing',
              key: entry.key,
              label: entry.label,
              clauseNo: entry.clauseNo,
              anchorStatus: tailRes.located ? 'located' : 'unlocated',
            },
          });
        }
        continue;
      }
      // 跨页续条合并用于模板比对；锚点偏移必须映射回对应续条的真实 charStart，
      // 不能用首条 charStart + 拼接文本下标（会因 gap/换行偏移）。
      let combinedText = '';
      const segments: Array<{ start: number; end: number; clause: EngineClause }> = [];
      matchingClauses.forEach((clause, index) => {
        if (index > 0) combinedText += '\n';
        const start = combinedText.length;
        combinedText += clause.text;
        segments.push({ start, end: combinedText.length, clause });
      });
      const absoluteOffset = (localIndex: number): number => {
        const clamped = Math.max(0, Math.min(combinedText.length, localIndex));
        const segment = segments.find((item) => clamped >= item.start && clamped < item.end)
          ?? segments.find((item) => clamped <= item.end)
          ?? segments[segments.length - 1]!;
        return segment.clause.charStart + (clamped - segment.start);
      };
      const contractClause = { ...matchingClauses[0]!, text: combinedText };
      const inspected = inspectFieldInContractClause(
        entry,
        template,
        contractClause,
        blankPatterns,
        minValueChars,
      );
      if (inspected.blank) {
        if (isOptional) {
          fillableStats.optionalMissing++;
        } else {
          fillableStats.missing++;
          const abs = absoluteOffset(inspected.blankIndex ?? 0);
          const ev = makeLineAnchor(structure, clauses, abs);
          fillFindings.push({
            quote: ev.quote,
            anchor: ev.anchor,
            rationale: `可填字段「${entry.label}」（${entry.key}）在第${entry.clauseNo}条仍为空白占位或未填写有效值。`,
            details: {
              kind: 'blank',
              key: entry.key,
              label: entry.label,
              clauseNo: entry.clauseNo,
              field: entry.key,
            },
          });
        }
      } else {
        fillableStats.filled++;
      }
      continue;
    }

    // clause_no === 0：按 label/key + 空白占位定位；唯一→判断，无法定位/多义→不猜不报 unresolved。
    const findTokenPositions = (token: string): number[] => {
      const out: number[] = [];
      if (!token) return out;
      let from = 0;
      for (;;) {
        const at = structure.text.indexOf(token, from);
        if (at < 0) break;
        out.push(at);
        from = at + token.length;
      }
      return out;
    };
    let token = entry.label || entry.key;
    let positions = findTokenPositions(token);
    if (positions.length === 0 && entry.key && entry.key !== token) {
      token = entry.key;
      positions = findTokenPositions(token);
    }
    if (positions.length !== 1) {
      if (isOptional) {
        fillableStats.optionalMissing++;
      } else {
        fillableStats.unresolved++;
      }
      continue;
    }
    const pos = positions[0]!;
    const line = lineRangeAt(structure.text, pos);
    const lineText = structure.text.slice(line.start, line.end);
    const blankInLine = findBlank(lineText, blankPatterns);
    if (blankInLine) {
      if (isOptional) {
        fillableStats.optionalMissing++;
      } else {
        fillableStats.missing++;
        const ev = makeLineAnchor(structure, clauses, line.start + blankInLine.index);
        fillFindings.push({
          quote: ev.quote,
          anchor: ev.anchor,
          rationale: `可填字段「${entry.label}」（${entry.key}）为未绑定条款字段，按标签唯一定位到空白占位（${lineText.slice(blankInLine.index, blankInLine.index + blankInLine.length)}）。`,
          details: { kind: 'blank', key: entry.key, label: entry.label, clauseNo: 0, unbound: true },
        });
      }
      continue;
    }
    const rel = pos - line.start;
    const restOfLine = (lineText.slice(0, rel) + lineText.slice(rel + token.length))
      .replace(/[\s:：\-—，,。；;]+/gu, '');
    if (restOfLine.length >= Math.max(1, minValueChars)) {
      fillableStats.filled++;
    } else if (isOptional) {
      fillableStats.optionalMissing++;
    } else {
      // 唯一定位到标签但无有效值 → 视为留空
      fillableStats.missing++;
      const ev = makeLineAnchor(structure, clauses, pos);
      fillFindings.push({
        quote: ev.quote,
        anchor: ev.anchor,
        rationale: `可填字段「${entry.label}」（${entry.key}）为未绑定条款字段，按标签唯一定位但未见有效填写值。`,
        details: { kind: 'empty', key: entry.key, label: entry.label, clauseNo: 0, unbound: true },
      });
    }
  }
  summary.fillable = fillableStats;
  const fillCheck = makeCheck(
    gen001,
    cpFillable.id,
    fillFindings.length > 0 ? 'fail' : 'pass',
    fillFindings[0]?.quote ?? tailEvidence().quote,
    fillFindings[0]?.anchor ?? tailEvidence().anchor,
    { ...fillableStats },
  );
  const fillItems = buildTemplateFindingItems(gen001, cpFillable.id, fillFindings);

  // ---- checker 3: template.mismatch ----
  const declaration = extractTemplateDeclaration(structure, clauses);
  const templateClauseCount = (template.clauses ?? []).length;
  const matchedClauseCount = alignments.filter((entry) => entry.status === 'matched').length;
  const coverage = templateClauseCount > 0
    ? Math.round((matchedClauseCount / templateClauseCount) * 10000) / 10000
    : 0;
  const declaredName = declaration.declaredName;
  const declaredVersion = declaration.declaredVersion;
  let declaredMismatch = false;
  if (declaration.declared) {
    if (declaredName && template.documentName && !templateNamesMatch(declaredName, template.documentName)) {
      declaredMismatch = true;
    }
    if (declaredVersion && template.version && !templateVersionsMatch(declaredVersion, template.version)) {
      declaredMismatch = true;
    }
  }

  let mismatchStatus: EngineCheck['status'] = 'pass';
  let mismatchQuote = tailEvidence().quote;
  let mismatchAnchor = tailEvidence().anchor;
  const mismatchFindings: Array<{ quote: string; anchor: Anchor; rationale: string; details: Record<string, unknown> }> = [];
  if (declaredMismatch) {
    const quote = declaration.quote ?? mismatchQuote;
    const anchor = declaration.anchor ?? mismatchAnchor;
    mismatchStatus = 'fail';
    mismatchQuote = quote;
    mismatchAnchor = anchor;
    summary.usesCurrentTemplate = {
      verdict: 'no',
      reason: 'declared_mismatch',
      coverage,
      threshold,
      ...(declaredName ? { declaredName } : {}),
      ...(declaredVersion ? { declaredVersion } : {}),
    };
    mismatchFindings.push({
      quote,
      anchor,
      rationale: `合同声明使用的模板（${declaredName ?? '未声明名称'} / ${declaredVersion ?? '未声明版本'}）与当前模板（${template.documentName ?? ''} / ${template.version ?? ''}）不一致。`,
      details: {
        reason: 'declared_mismatch',
        declaredName,
        declaredVersion,
        templateName: template.documentName,
        templateVersion: template.version,
      },
    });
  } else if (!declaration.declared) {
    summary.usesCurrentTemplate = {
      verdict: 'unknown',
      reason: 'no_declaration',
      coverage,
      threshold,
    };
  } else if (templateClauseCount < minClauses) {
    summary.usesCurrentTemplate = {
      verdict: 'unknown',
      reason: 'n/a',
      coverage,
      threshold,
      ...(declaredName ? { declaredName } : {}),
      ...(declaredVersion ? { declaredVersion } : {}),
    };
  } else if (coverage < threshold) {
    const tail = tailEvidence();
    mismatchStatus = 'fail';
    mismatchQuote = tail.quote;
    mismatchAnchor = tail.anchor;
    summary.usesCurrentTemplate = {
      verdict: 'no',
      reason: 'coverage_low',
      coverage,
      threshold,
      ...(declaredName ? { declaredName } : {}),
      ...(declaredVersion ? { declaredVersion } : {}),
    };
    mismatchFindings.push({
      quote: tail.quote,
      anchor: tail.anchor,
      rationale: `合同声明使用当前模板，但模板条款覆盖率 ${(coverage * 100).toFixed(1)}% 低于阈值 ${(threshold * 100).toFixed(1)}%（匹配 ${matchedClauseCount}/${templateClauseCount} 条）。`,
      details: {
        reason: 'coverage_low',
        coverage,
        threshold,
        matchedClauses: matchedClauseCount,
        templateClauses: templateClauseCount,
        minClauses,
      },
    });
  } else {
    summary.usesCurrentTemplate = {
      verdict: 'yes',
      reason: 'declared_match',
      coverage,
      threshold,
      ...(declaredName ? { declaredName } : {}),
      ...(declaredVersion ? { declaredVersion } : {}),
    };
  }
  const mismatchCheck = makeCheck(
    gen001,
    cpMismatch.id,
    mismatchStatus,
    mismatchQuote,
    mismatchAnchor,
    { verdict: summary.usesCurrentTemplate.verdict, coverage, threshold, ...(declaredVersion ? { declaredVersion } : {}) },
  );
  const mismatchItems = buildTemplateFindingItems(gen001, cpMismatch.id, mismatchFindings);

  summary.status = 'evaluated';
  summary.reason = undefined;
  summary.comparisonEnabled = true;
  return {
    summary,
    findings: [...lockItems, ...fillItems, ...mismatchItems],
    checks: [lockCheck, fillCheck, mismatchCheck],
    diagnostics: {
      templateChecksSkipped: false,
      unboundFillableUnresolved: fillableStats.unresolved,
    },
  };
}

/** 导出供 registry 注册的模板 checker 键。 */
export const TEMPLATE_CHECKER_KEYS = [
  'template.lock-changed',
  'template.fillable-missing',
  'template.mismatch',
] as const;

/** 供 registry 占位调用：实际由 runTemplateCheck 统一编排（需要 summary 计数）。 */
export function templateCheckerNotStandalone(key: string): never {
  throw new Error(`${key} must be executed via runTemplateCheck`);
}

export { splitTemplateLiteralSegments };
