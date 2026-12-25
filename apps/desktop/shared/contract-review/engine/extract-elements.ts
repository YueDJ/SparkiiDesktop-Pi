/**
 * 合同要素抽取（纯函数；全部带 anchor/quote）。
 *
 * 抽取目标：主体甲乙方/company legalName 识别、合同编号、签署/生效日期、金额
 * （阿拉伯 + 中文大写 + 币种）、税率/发票、付款节点（条件/比例/金额/天数）、
 * 交付/验收/质保、违约金/赔偿上限、争议/管辖、IP、保密期限、附件清单、签署页。
 */
import type { DocumentStructure } from '../../../../../packages/connectors/src/document/types.js';
import {
  getOcrNoiseOptions,
  isOcrDocumentStructure,
  isOcrNoiseLine,
  isOcrNoiseQuote,
  isOcrWeakHeaderFooterLine,
  type OcrNoiseFilterOptions,
} from '../../../../../packages/connectors/src/document/ocr-noise.js';
import type { Anchor, ContractElements, LegalBasisRef, OurRole } from '../domain.js';
import type { EngineClause, EngineCompany } from './types.js';
import { splitClauses } from './clause-split.js';

interface LineInfo {
  text: string;
  start: number;
  end: number;
  /** 去掉首尾空白后的范围 */
  trimStart: number;
  trimEnd: number;
}

function buildLines(
  text: string,
  options: { filterOcrNoise?: boolean; noiseOptions?: OcrNoiseFilterOptions } = {},
): LineInfo[] {
  const out: LineInfo[] = [];
  let offset = 0;
  for (const raw of text.split('\n')) {
    const start = offset;
    const end = start + raw.length;
    const trimmed = raw.trim();
    const trimStart = trimmed.length > 0 ? start + raw.indexOf(trimmed) : start;
    const trimEnd = trimStart + trimmed.length;
    // 只对 OCR 结构过滤水印/页眉页脚/页标题；DOCX/PDF/txt 的表格单元/正文行不受影响。
    if (!options.filterOcrNoise || !isOcrNoiseLine(raw, options.noiseOptions)) {
      out.push({ text: raw, start, end, trimStart, trimEnd });
    }
    offset = end + 1;
  }
  return out;
}

function trimRange(text: string, start: number, end: number): { start: number; end: number } {
  let s = Math.max(0, Math.min(text.length, start));
  let e = Math.max(s, Math.min(text.length, end));
  while (s < e && /\s/.test(text[s]!)) s++;
  while (e > s && /\s/.test(text[e - 1]!)) e--;
  return { start: s, end: e };
}

function clauseAt(clauses: EngineClause[], start: number): EngineClause | undefined {
  return clauses.find((clause) => start >= clause.charStart && start < clause.charEnd)
    ?? clauses.find((clause) => start >= clause.charStart && start <= clause.charEnd);
}

function paragraphAt(structure: DocumentStructure, offset: number): number {
  const blocks = structure.blocks ?? [];
  const block = blocks.find((b) => offset >= b.charStart && offset <= b.charEnd);
  if (block?.paragraph !== undefined) return block.paragraph;
  let paragraph = 0;
  for (let i = 0; i < offset && i < structure.text.length; i++) {
    if (structure.text[i] === '\n') paragraph++;
  }
  return paragraph;
}

export function anchorForRange(
  structure: DocumentStructure,
  clauses: EngineClause[],
  start: number,
  end: number,
): Anchor {
  const range = trimRange(structure.text, start, end);
  const clause = clauseAt(clauses, range.start);
  return {
    ...(clause?.clauseNo ? { clauseNo: clause.clauseNo } : {}),
    paragraph: paragraphAt(structure, range.start),
    charStart: range.start,
    charEnd: range.end,
    verified: true,
    confidence: 'exact',
  };
}

function makeEvidence(
  structure: DocumentStructure,
  clauses: EngineClause[],
  start: number,
  end: number,
): { quote: string; anchor: Anchor } {
  const anchor = anchorForRange(structure, clauses, start, end);
  return { quote: structure.text.slice(anchor.charStart, anchor.charEnd), anchor };
}

export function lineRangeAt(text: string, position: number): { start: number; end: number } {
  const p = Math.max(0, Math.min(text.length, position));
  const lineStart = text.lastIndexOf('\n', Math.max(0, p - 1)) + 1;
  let lineEnd = text.indexOf('\n', p);
  if (lineEnd < 0) lineEnd = text.length;
  return trimRange(text, lineStart, lineEnd);
}

export function lineTextAt(text: string, position: number): string {
  const range = lineRangeAt(text, position);
  return text.slice(range.start, range.end);
}

const CN_DIGIT_MAP: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  壹: 1, 贰: 2, 叁: 3, 肆: 4, 伍: 5, 陆: 6, 柒: 7, 捌: 8, 玖: 9,
};

/** 解析中文大写/小写金额为数值（元，含角分）；无法解析返回 null。 */
export function parseChineseAmount(raw: string): number | null {
  let text = raw
    .trim()
    .replace(/^(?:人民币|RMB|CNY)/i, '')
    .replace(/[整正\s]/g, '');
  if (!text) return null;
  // 去掉币种符号/前缀
  text = text.replace(/^[¥￥]/, '');
  let integerPart = text;
  let fractionText = '';
  const yuanAt = text.search(/[元圆]/);
  if (yuanAt >= 0) {
    integerPart = text.slice(0, yuanAt);
    fractionText = text.slice(yuanAt + 1);
  } else if (/[角分]/.test(text)) {
    integerPart = '';
    fractionText = text;
  } else if (!/[十百千万亿仟佰]/.test(text) && text.length === 1) {
    // 单个数字
  }
  const parseInteger = (part: string): number | null => {
    if (!part) return 0;
    let total = 0;
    let section = 0;
    let number = 0;
    let sawAny = false;
    for (const ch of part) {
      if (ch in CN_DIGIT_MAP) {
        number = CN_DIGIT_MAP[ch]!;
        sawAny = true;
      } else if (ch === '十' || ch === '拾') {
        section += (number || 1) * 10;
        number = 0;
        sawAny = true;
      } else if (ch === '百' || ch === '佰') {
        section += (number || 1) * 100;
        number = 0;
        sawAny = true;
      } else if (ch === '千' || ch === '仟') {
        section += (number || 1) * 1000;
        number = 0;
        sawAny = true;
      } else if (ch === '万') {
        total += (section + number) * 10000;
        section = 0;
        number = 0;
        sawAny = true;
      } else if (ch === '亿') {
        total = (total + section + number) * 100000000;
        section = 0;
        number = 0;
        sawAny = true;
      } else {
        return null;
      }
    }
    if (!sawAny) return null;
    return total + section + number;
  };
  const integer = parseInteger(integerPart);
  if (integer === null) return null;
  let fraction = 0;
  let pendingDigit: number | null = null;
  for (const ch of fractionText) {
    if (ch in CN_DIGIT_MAP) {
      pendingDigit = CN_DIGIT_MAP[ch]!;
    } else if (ch === '角') {
      fraction += (pendingDigit ?? 0) * 0.1;
      pendingDigit = null;
    } else if (ch === '分') {
      fraction += (pendingDigit ?? 0) * 0.01;
      pendingDigit = null;
    }
  }
  return integer + fraction;
}

export function parseChineseDateString(raw: string): string | null {
  const m = /(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})/.exec(raw);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function parseDateToken(token: string): string | null {
  return parseChineseDateString(token);
}

const DATE_TOKEN = '(\\d{4}\\s*[年\\-\\/.]\\s*\\d{1,2}\\s*[月\\-\\/.]\\s*\\d{1,2}\\s*日?)';

export interface DateFacts {
  signDate?: string;
  effectiveDate?: string;
  startDate?: string;
  deliveryDate?: string;
  acceptanceDate?: string;
  warrantyEnd?: string;
  anchors: Partial<Record<keyof Omit<DateFacts, 'anchors'>, { start: number; end: number; quote: string }>>;
}

function findDateFact(
  structure: DocumentStructure,
  clauses: EngineClause[],
  patterns: RegExp[],
): { date: string; quote: string; anchor: Anchor } | undefined {
  const text = structure.text;
  for (const pattern of patterns) {
    const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
    let match: RegExpExecArray | null;
    while ((match = global.exec(text)) !== null) {
      const date = parseDateToken(match[1] ?? match[0]);
      if (!date) continue;
      const line = lineRangeAt(text, match.index);
      const ev = makeEvidence(structure, clauses, line.start, line.end);
      return { date, quote: ev.quote, anchor: ev.anchor };
    }
  }
  return undefined;
}

/** 抽取日期事实（含 anchor）供日期先后 checker 与 elements 复用。 */
export function extractDateFacts(
  structure: DocumentStructure,
  clauses: EngineClause[] = splitClauses(structure),
): DateFacts {
  const facts: DateFacts = { anchors: {} };
  const set = (
    key: keyof Omit<DateFacts, 'anchors'>,
    found: { date: string; quote: string; anchor: Anchor } | undefined,
  ) => {
    if (!found) return;
    facts[key] = found.date;
    facts.anchors[key] = {
      start: found.anchor.charStart,
      end: found.anchor.charEnd,
      quote: found.quote,
    };
  };

  // 签订日期：优先「签订日期」，其次「签署日期」
  set('signDate', findDateFact(structure, clauses, [
    new RegExp(`(?:签订日期|合同签订日期)\\s*[:：]\\s*${DATE_TOKEN}`),
    new RegExp(`签署日期\\s*[:：]\\s*${DATE_TOKEN}`),
  ]));

  // 生效日期：「自...起生效」/「生效日期」
  set('effectiveDate', findDateFact(structure, clauses, [
    new RegExp(`(?:本合同|本协议)?\\s*自\\s*${DATE_TOKEN}\\s*起\\s*生效`),
    new RegExp(`生效日期\\s*[:：]\\s*${DATE_TOKEN}`),
  ]));

  // 开始日期
  set('startDate', findDateFact(structure, clauses, [
    new RegExp(`开始时间\\s*[:：]\\s*${DATE_TOKEN}`),
    new RegExp(`(?:开发周期|工期|服务期)\\s*自\\s*${DATE_TOKEN}\\s*起`),
    new RegExp(`(?:开工日期|启动日期)\\s*[:：]\\s*${DATE_TOKEN}`),
  ]));

  // 交付/完成日期
  set('deliveryDate', findDateFact(structure, clauses, [
    new RegExp(`(?:交付时间|完成时间|交货时间|上线时间)\\s*(?:为|[:：])?\\s*${DATE_TOKEN}`),
  ]));

  // 验收日期
  set('acceptanceDate', findDateFact(structure, clauses, [
    new RegExp(`验收时间\\s*(?:为|[:：])?\\s*${DATE_TOKEN}`),
  ]));

  // 质保期结束
  set('warrantyEnd', findDateFact(structure, clauses, [
    new RegExp(`质保期(?:至|到|截止至|截止|届满至)\\s*[:：]?\\s*${DATE_TOKEN}`),
    new RegExp(`质保期为[^。\\n]*?至\\s*${DATE_TOKEN}`),
  ]));

  return facts;
}

export interface PartyDeclaration {
  role: '甲方' | '乙方';
  roleKey: OurRole;
  name: string;
  quote: string;
  anchor: Anchor;
  /** 是否位于签署区（出现「盖章」或处于文档末尾 25%） */
  isSignature: boolean;
}

export function extractPartyDeclarations(
  structure: DocumentStructure,
  clauses: EngineClause[] = splitClauses(structure),
): PartyDeclaration[] {
  const text = structure.text;
  const signaturePos = findSignatureRange(structure, clauses)?.start ?? text.length;
  const re = /(甲方|乙方)\s*(?:[（(][^）)\n]*[）)])?\s*[:：]\s*([^\n\r]+)/g;
  const out: PartyDeclaration[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const role = match[1] as '甲方' | '乙方';
    const rawName = match[2]!.trim();
    if (!rawName) continue;
    // 排除「甲方：见附件」等过长/异常内容
    const name = rawName.replace(/[。；;，,]+$/u, '').trim();
    if (!name || name.length > 120) continue;
    const roleStart = match.index;
    const line = lineRangeAt(text, roleStart);
    const ev = makeEvidence(structure, clauses, line.start, line.end);
    const isSignature = /盖章/.test(match[0]) || /签署/.test(match[0])
      || roleStart >= signaturePos * 0.85 || roleStart >= text.length * 0.8;
    out.push({
      role,
      roleKey: role === '甲方' ? 'party_a' : 'party_b',
      name,
      quote: ev.quote,
      anchor: ev.anchor,
      isSignature,
    });
  }
  return out;
}

/** 仅用 company.legalName 全文位置识别我方立场（aliases 只作黑名单，不参与匹配）。 */
export function detectMyRoleFromElements(
  structure: DocumentStructure,
  company?: EngineCompany | null,
  clauses: EngineClause[] = splitClauses(structure),
): OurRole | null {
  const legalName = company?.legalName?.trim();
  if (!legalName) return null;
  const declarations = extractPartyDeclarations(structure, clauses);
  const exact = declarations.find((decl) => decl.name.replace(/\s+/g, '') === legalName.replace(/\s+/g, ''));
  if (exact) return exact.roleKey;
  const contains = declarations.find((decl) => decl.name.replace(/\s+/g, '').includes(legalName.replace(/\s+/g, '')));
  if (contains) return contains.roleKey;
  // 兜底：legalName 在全文出现位置之前最近的甲乙方标签
  const text = structure.text;
  const normalizedName = legalName.replace(/\s+/g, '');
  const compact = text.replace(/\s+/g, '');
  const pos = compact.indexOf(normalizedName);
  if (pos < 0) return null;
  const before = text.slice(0, Math.max(0, Math.round(pos * (text.length / Math.max(1, compact.length)))));
  const labels = [...before.matchAll(/(甲方|乙方)/g)];
  const last = labels[labels.length - 1];
  if (!last) return null;
  return last[1] === '甲方' ? 'party_a' : 'party_b';
}

function findSignatureRange(
  structure: DocumentStructure,
  clauses: EngineClause[] = splitClauses(structure),
): { start: number; end: number } | null {
  const text = structure.text;
  const patterns = [
    /(?:甲方|乙方)\s*[（(]\s*盖章\s*[）)]/g,
    /(?:甲方|乙方)\s*[（(]\s*签章\s*[）)]/g,
    /签字盖章/g,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    let lastIndex = -1;
    while ((match = pattern.exec(text)) !== null) lastIndex = match.index;
    if (lastIndex >= 0) {
      const line = lineRangeAt(text, lastIndex);
      return { start: line.start, end: Math.max(line.end, text.length) };
    }
  }
  void clauses;
  return null;
}

export interface SignatureTailEvidence {
  quote: string;
  anchor: Anchor;
}

/** 未定位占位：empty quote + verified=false（不标 fuzzy）；recheck 保留为 unlocated 结果项。 */
export function unlocatedEvidence(): SignatureTailEvidence {
  return {
    quote: '',
    anchor: { charStart: 0, charEnd: 0, verified: false },
  };
}

/** 只保留被 structure.blocks 覆盖的正文行；显式空 blocks + pages 的 OCR 结构不接受 raw text 行。 */
function linesCoveredByBlocks(structure: DocumentStructure, lines: LineInfo[]): LineInfo[] {
  const rawBlocks = structure.blocks;
  if (!Array.isArray(rawBlocks) || rawBlocks.length === 0) {
    if (Array.isArray(rawBlocks) && isOcrDocumentStructure(structure)
      && Array.isArray(structure.pages) && structure.pages.length > 0) {
      return [];
    }
    return lines;
  }
  const blocks = [...rawBlocks].sort((a, b) => a.charStart - b.charStart);
  let b = 0;
  const out: LineInfo[] = [];
  for (const line of lines) {
    while (b < blocks.length && blocks[b]!.charEnd <= line.trimStart) b += 1;
    let j = b;
    let covered = false;
    while (j < blocks.length && blocks[j]!.charStart < line.trimEnd) {
      const block = blocks[j]!;
      if (block.kind !== 'pageBreak') {
        const start = Math.max(line.trimStart, block.charStart);
        const end = Math.min(line.trimEnd, block.charEnd);
        if (end > start && structure.text.slice(start, end).trim().length > 0) {
          covered = true;
          break;
        }
      }
      j += 1;
    }
    if (covered) out.push(line);
  }
  return out;
}

const SIGNATURE_PARTY_RE = /^(?:甲方|乙方|买方|卖方|供方|需方|供应商|采购方|采购人|发包方|承包方|委托方|受托方|需求方|投标人|招标人)\s*(?:[（(][^）)]{0,12}[）)])?\s*[:：].*$/;
const SIGNATURE_PARTY_SEAL_RE = /^(?:甲方|乙方|买方|卖方|供方|需方|供应商|采购方|采购人|发包方|承包方|委托方|受托方|需求方|投标人|招标人)\s*[（(]\s*(?:盖章|签章|公章|签字|签名)\s*[）)]\s*(?:[:：].*)?$/;
const SIGNATURE_SEAL_LABEL_RE = /^(?:[（(]\s*)?(?:盖章|签章|签字|公章|合同专用章|签名|捺印|指印)(?:\s*[）)])?\s*(?:[:：].*)?$/;
const SIGNATURE_ROLE_RE = /^(?:法定代表人|授权代表|委托代理人|经办人|联系人|签署人|签字人)\s*(?:[（(][^）)]{0,12}[）)])?\s*[:：].*$/;
const SIGNATURE_DATE_RE = /^(?:签订时间|签订日期|签署日期|签约日期|签约时间|日期)\s*(?:[:：].*)?$/;

function looksLikeClauseBodyLine(line: string): boolean {
  if (/^第[一二三四五六七八九十百千零〇两0-9]+条/.test(line)) return true;
  if (/^\d+(?:\.\d+)*[.、]/.test(line)) return true;
  if (/^[一二三四五六七八九十]+[、.．]/.test(line)) return true;
  if (line.length > 40) return true;
  if (/(?:本合同|本协议|合同|条款).{0,16}(?:生效|违约|责任|约定)/.test(line)) return true;
  if (/盖章.{0,8}生效|生效.{0,8}盖章/.test(line)) return true;
  const explicitSignatureShape = SIGNATURE_PARTY_SEAL_RE.test(line)
    || SIGNATURE_PARTY_RE.test(line)
    || SIGNATURE_SEAL_LABEL_RE.test(line)
    || SIGNATURE_ROLE_RE.test(line);
  if (!explicitSignatureShape && /(?:应当|应|须|必须|不得|禁止|加盖|生效|确认|报价|投标|文件|条款|本合同|本协议|合同约定)/.test(line)) return true;
  // 句末标点通常是条款正文；但真实签署行（甲方（盖章）：…。）仍按签署标签识别。
  if (/[。！？；;]$/.test(line) && !explicitSignatureShape) return true;
  return false;
}

function isInSignatureRegion(
  line: LineInfo,
  index: number,
  lines: readonly LineInfo[],
  text: string,
): boolean {
  const start = line.trimStart;
  if (start >= text.length * 0.75) return true;
  return index >= Math.max(0, lines.length - 6) && start >= text.length * 0.5;
}

function isStrongSignatureMarkerLine(text: string): boolean {
  const line = text.trim();
  if (!line || isOcrNoiseLine(line)) return false;
  if (looksLikeClauseBodyLine(line)) return false;
  if (SIGNATURE_PARTY_SEAL_RE.test(line)) return true;
  if (SIGNATURE_PARTY_RE.test(line)) return true;
  if (SIGNATURE_SEAL_LABEL_RE.test(line)) return true;
  if (SIGNATURE_ROLE_RE.test(line)) return true;
  return false;
}

/** 首部“甲方：公司名”类型声明不能用宽松文末区；带公司名的裸声明只接受严格末尾 25%。 */
function isSignatureMarkerLineInRegion(
  line: LineInfo,
  index: number,
  lines: readonly LineInfo[],
  text: string,
): boolean {
  if (!isStrongSignatureMarkerLine(line.text)) return false;
  const trimmed = line.text.trim();
  const start = line.trimStart;
  if (start >= text.length * 0.75) return true;
  const hasSeal = SIGNATURE_PARTY_SEAL_RE.test(trimmed) || SIGNATURE_SEAL_LABEL_RE.test(trimmed) || SIGNATURE_ROLE_RE.test(trimmed);
  // 盖章/签字行可位于合同后半段（常见：签署区后还有附件/报价单），不要求落在最后 25%。
  if (hasSeal && start >= text.length * 0.5) return true;
  if (!isInSignatureRegion(line, index, lines, text)) return false;
  if (SIGNATURE_PARTY_RE.test(trimmed)) {
    const colonAt = trimmed.search(/[:：]/);
    const value = colonAt >= 0 ? trimmed.slice(colonAt + 1) : '';
    // 空白签署标签（“甲方：”/“甲方：____”）可接受；带公司名的首部声明只接受严格文末区。
    return /^[\s_＿\-—–…·.()（）]*$/.test(value);
  }
  return hasSeal;
}

function isSignatureDateLineInRegion(
  line: LineInfo,
  index: number,
  lines: readonly LineInfo[],
  text: string,
): boolean {
  if (!isSignatureDateLine(line.text)) return false;
  const start = line.trimStart;
  if (start >= text.length * 0.75) return true;
  return index >= Math.max(0, lines.length - 3) && start >= text.length * 0.6;
}

function isSignatureDateLine(text: string): boolean {
  const line = text.trim();
  if (!line || isOcrNoiseLine(line)) return false;
  if (looksLikeClauseBodyLine(line)) return false;
  return SIGNATURE_DATE_RE.test(line);
}

function looksLikeSignatureContextNextLine(text: string): boolean {
  const line = text.trim();
  if (!line || line.length > 60) return false;
  if (isOcrNoiseLine(line)) return false;
  if (looksLikeClauseBodyLine(line)) return false;
  if (SIGNATURE_PARTY_SEAL_RE.test(line)) return true;
  if (SIGNATURE_PARTY_RE.test(line)) return true;
  if (SIGNATURE_DATE_RE.test(line)) return true;
  if (/^(?:年|月|日|年月日)\s*[年月日]?\s*$/.test(line)) return true;
  if (/^(?:地址|电话|传真|邮编|邮箱|开户行|账号|税号|统一社会信用代码|法定代表人|授权代表|联系人)\s*[:：]/.test(line)) return true;
  return false;
}

/**
 * 缺失条款类 finding 的 anchor：
 * 1) 在文末区域寻找真实签署区标记（盖章/签字行可位于后半段，兼容签署区后附附件；
 *    带公司名的裸甲乙方声明只接受严格末尾 25%，避免把首部声明/正文“盖章后生效”误当签署区）；
 * 2) 无签署区标记时退回最后一条真实条款正文行（排除水印/页眉页脚/弱页脚）；
 * 3) 都定位不到（空文本/只有水印页眉页脚）返回 null（未定位），不编造 quote。
 */
export function signatureTailAnchor(
  structure: DocumentStructure,
  clauses: EngineClause[] = splitClauses(structure),
  noiseOptionsOverride?: OcrNoiseFilterOptions,
): SignatureTailEvidence | null {
  const text = structure.text;
  if (text.trim().length === 0) return null;
  const ocr = isOcrDocumentStructure(structure);
  const noiseOptions = noiseOptionsOverride ?? getOcrNoiseOptions(structure);
  const baseLines = buildLines(text, { filterOcrNoise: ocr, noiseOptions })
    .filter((line) => line.trimEnd > line.trimStart)
    // 单页 OCR 可能有意保留页边弱页脚（如 1/2 表格样式）；缺失条款回退不得把弱页脚当 quote。
    .filter((line) => !ocr || !isOcrWeakHeaderFooterLine(line.text, noiseOptions));
  const lines = linesCoveredByBlocks(structure, baseLines);
  if (lines.length === 0) return null;

  // 1) 真实签署区：仅文末区域；优先盖章/签字/签约主体标记，其次签署日期标记；
  //    再向后吸收连续的签署上下文行（签订时间/年月日/授权代表等）。
  let strongIndex = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (isSignatureMarkerLineInRegion(lines[i]!, i, lines, text)) {
      strongIndex = i;
      break;
    }
  }
  let weakIndex = -1;
  if (strongIndex < 0) {
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (isSignatureDateLineInRegion(lines[i]!, i, lines, text)) {
        weakIndex = i;
        break;
      }
    }
  }
  const markerIndex = strongIndex >= 0 ? strongIndex : weakIndex;
  if (markerIndex >= 0) {
    let endIndex = markerIndex;
    for (let i = markerIndex + 1; i < lines.length && i <= markerIndex + 4; i += 1) {
      const prev = lines[i - 1]!;
      const next = lines[i]!;
      // 不跨过被过滤的噪声/页标题断层延伸（断层里含非空白文本）。
      if (text.slice(prev.trimEnd, next.trimStart).trim().length > 0) break;
      if (!looksLikeSignatureContextNextLine(next.text)) break;
      endIndex = i;
    }
    const ev = makeEvidence(structure, clauses, lines[markerIndex]!.trimStart, lines[endIndex]!.trimEnd);
    if (ev.quote.trim().length > 0 && (!ocr || !isOcrNoiseQuote(ev.quote, noiseOptions))) return ev;
  }

  // 2) 无签署区标记：最后一条真实条款正文行（已排除水印/页眉页脚/页标题），不取全文最后一行。
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    const ev = makeEvidence(structure, clauses, line.trimStart, line.trimEnd);
    if (ev.quote.trim().length > 0 && (!ocr || !isOcrNoiseQuote(ev.quote, noiseOptions))) return ev;
  }
  return null;
}

function extractAmount(
  structure: DocumentStructure,
  clauses: EngineClause[],
): ContractElements['amount'] | undefined {
  const lines = buildLines(structure.text, {
    filterOcrNoise: isOcrDocumentStructure(structure),
    noiseOptions: getOcrNoiseOptions(structure),
  });
  const target = lines.find((line) => /合同总价|合同总额|合同价款|合同金额|总价为/.test(line.text)
    && /[¥￥]|人民币/.test(line.text));
  if (!target) return undefined;
  const text = structure.text;
  const lineText = target.text;
  const upperMatch = /(?:人民币\s*)?([零壹贰叁肆伍陆柒捌玖拾佰仟万亿圆元角分整正]{2,})/.exec(lineText);
  const arabicMatch = /[¥￥]\s*([\d,]+(?:\.\d+)?)/.exec(lineText);
  let upperCase: string | undefined;
  if (upperMatch) {
    const rawUpper = upperMatch[0].trim();
    upperCase = rawUpper.startsWith('人民币') ? rawUpper : `人民币${rawUpper}`;
  }
  let numeric: number | undefined;
  if (arabicMatch) {
    const parsed = Number(arabicMatch[1]!.replace(/,/g, ''));
    if (Number.isFinite(parsed)) numeric = parsed;
  }
  if (numeric === undefined && upperCase) {
    const parsed = parseChineseAmount(upperCase);
    if (parsed !== null) numeric = parsed;
  }
  if (numeric === undefined && !upperCase) return undefined;
  let currency: string | undefined;
  if (/人民币|¥|￥/.test(lineText)) currency = 'CNY';
  else if (/美元|USD|\$/.test(lineText)) currency = 'USD';
  else if (/欧元|EUR|€/.test(lineText)) currency = 'EUR';
  if (!currency && numeric !== undefined) currency = 'CNY';
  const ev = makeEvidence(structure, clauses, target.trimStart, target.trimEnd);
  void text;
  return {
    ...(numeric !== undefined ? { numeric } : {}),
    ...(currency ? { currency } : {}),
    ...(upperCase ? { upperCase } : {}),
    anchor: ev.anchor,
  };
}

interface PaymentSegment {
  text: string;
  start: number;
  end: number;
}

function lineSegments(structure: DocumentStructure, line: LineInfo): PaymentSegment[] {
  const out: PaymentSegment[] = [];
  const raw = structure.text.slice(line.start, line.end);
  const re = /[^，,；;。]+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    const segStart = line.start + match.index;
    const segEnd = segStart + match[0].length;
    const range = trimRange(structure.text, segStart, segEnd);
    if (range.end > range.start) {
      out.push({
        text: structure.text.slice(range.start, range.end),
        start: range.start,
        end: range.end,
      });
    }
  }
  return out;
}

function cleanPaymentCondition(segmentText: string, percentIndex: number): string {
  let before = segmentText.slice(0, percentIndex).trim();
  before = before.replace(/^\d+(?:\.\d+)*\s*/, '').replace(/^(?:付款节点|支付节点)\s*[:：]\s*/, '');
  // 付款动词只匹配「支付」或真正的「付款/付」（排除「交付」「预付款」等名词/复合词），
  // 避免把「需求规格确认并交付原型」截成「需求规格确认并交」、「预付款」截成「预」。
  const payVerb = before.search(/支付|(?<![交预首])付款|(?<![交预首])付/);
  if (payVerb > 0) before = before.slice(0, payVerb);
  return before.replace(/[后时]\s*$/, '').replace(/[，,：:\s]+$/u, '').trim();
}

function extractPaymentNodes(
  structure: DocumentStructure,
  clauses: EngineClause[],
): ContractElements['paymentNodes'] {
  const nodes: ContractElements['paymentNodes'] = [];
  const lines = buildLines(structure.text, {
    filterOcrNoise: isOcrDocumentStructure(structure),
    noiseOptions: getOcrNoiseOptions(structure),
  });
  for (const line of lines) {
    if (!/付款|支付|预付|进度款|验收款|尾款|质保金/.test(line.text)) continue;
    if (/违约金|逾期|违约|税率|增值税/.test(line.text)) continue;
    if (!/%/.test(line.text)) continue;
    for (const segment of lineSegments(structure, line)) {
      if (/税率|增值税/.test(segment.text)) continue;
      const percentRe = /(\d+(?:\.\d+)?)\s*%/g;
      let match: RegExpExecArray | null;
      while ((match = percentRe.exec(segment.text)) !== null) {
        const percent = Number(match[1]);
        if (!Number.isFinite(percent)) continue;
        const condition = cleanPaymentCondition(segment.text, match.index) || undefined;
        const amountMatch = /[¥￥]\s*([\d,]+(?:\.\d+)?)/.exec(segment.text);
        const daysMatch = /(\d+)\s*个?\s*(?:工作)?日/.exec(segment.text.slice(match.index + match[0].length));
        const ev = makeEvidence(structure, clauses, segment.start, segment.end);
        nodes.push({
          index: nodes.length,
          percent,
          ...(amountMatch ? { amount: Number(amountMatch[1]!.replace(/,/g, '')) } : {}),
          ...(condition ? { condition } : {}),
          ...(daysMatch ? { days: Number(daysMatch[1]) } : {}),
          anchor: ev.anchor,
        });
      }
    }
  }
  // 若 paymentNodes 均同一行/段落之外无其他节点；保持顺序。
  return nodes;
}

function extractAttachments(
  structure: DocumentStructure,
  clauses: EngineClause[],
): ContractElements['attachments'] {
  const out: ContractElements['attachments'] = [];
  const text = structure.text;
  const seen = new Set<string>();
  const patterns = [
    /附件\s*[一二三四五六七八九十0-9]+\s*[《“"]([^》”"\n]+)[》”"]/g,
    /附件\s*[一二三四五六七八九十0-9]+\s*[:：]\s*([^\s，,。；;\n]+)/g,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const name = match[1]!.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const line = lineRangeAt(text, match.index);
      const ev = makeEvidence(structure, clauses, line.start, line.end);
      out.push({ name, anchor: ev.anchor });
    }
  }
  return out;
}

function findSentence(
  structure: DocumentStructure,
  clauses: EngineClause[],
  pattern: RegExp,
): { text: string; quote: string; anchor: Anchor } | undefined {
  const text = structure.text;
  const lines = buildLines(text, {
    filterOcrNoise: isOcrDocumentStructure(structure),
    noiseOptions: getOcrNoiseOptions(structure),
  });
  for (const line of lines) {
    if (!pattern.test(line.text)) continue;
    const ev = makeEvidence(structure, clauses, line.trimStart, line.trimEnd);
    return { text: line.text.trim(), quote: ev.quote, anchor: ev.anchor };
  }
  return undefined;
}

export interface AmountCasePair {
  upperCase: string;
  upperNumeric: number | null;
  arabic: number;
  quote: string;
  anchor: Anchor;
}

/** 扫描全文「人民币大写（¥阿拉伯）」金额对，供金额大小写 checker 使用。 */
export function findAmountCasePairs(
  structure: DocumentStructure,
  clauses: EngineClause[] = splitClauses(structure),
): AmountCasePair[] {
  const text = structure.text;
  const pairs: AmountCasePair[] = [];
  const re = /(?:人民币\s*)?([零壹贰叁肆伍陆柒捌玖拾佰仟万亿圆元角分整正]{2,})\s*[^（(\n]{0,20}[（(]\s*[^¥￥\n]{0,10}[¥￥]\s*([\d,]+(?:\.\d+)?)\s*元?\s*[)）]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const upperRaw = match[0].startsWith('人民币') ? match[0].trim() : match[1]!.trim();
    // 仅当大写金额确实包含单位/币种字符时才视为金额，避免误抓普通中文词
    if (!/[元圆拾佰仟万亿]/.test(match[1]!)) continue;
    const arabic = Number(match[2]!.replace(/,/g, ''));
    if (!Number.isFinite(arabic)) continue;
    const line = lineRangeAt(text, match.index);
    const ev = makeEvidence(structure, clauses, line.start, line.end);
    const cleanedUpper = upperRaw.replace(/[（(].*$/, '').trim();
    pairs.push({
      upperCase: cleanedUpper.startsWith('人民币') ? cleanedUpper : `人民币${cleanedUpper}`,
      upperNumeric: parseChineseAmount(cleanedUpper),
      arabic,
      quote: ev.quote,
      anchor: ev.anchor,
    });
  }
  return pairs;
}

export function extractElements(
  structure: DocumentStructure,
  company?: EngineCompany | null,
  clauses: EngineClause[] = splitClauses(structure),
): ContractElements {
  const text = structure.text;
  const lines = buildLines(text, {
    filterOcrNoise: isOcrDocumentStructure(structure),
    noiseOptions: getOcrNoiseOptions(structure),
  });

  // 主体（首部首次声明）
  const declarations = extractPartyDeclarations(structure, clauses);
  const parties: ContractElements['parties'] = [];
  for (const role of ['甲方', '乙方'] as const) {
    const decl = declarations.find((item) => item.role === role);
    if (decl) {
      parties.push({ roleLabel: role, name: decl.name, anchor: decl.anchor });
    } else {
      parties.push({ roleLabel: role });
    }
  }

  // 合同编号
  let contractNo: string | undefined;
  const contractNoMatch = /合同编号\s*[:：]\s*([A-Za-z0-9][A-Za-z0-9\-_/]*)/.exec(text)
    ?? /协议编号\s*[:：]\s*([A-Za-z0-9][A-Za-z0-9\-_/]*)/.exec(text);

  // 税率
  let taxRate: ContractElements['taxRate'];
  const taxMatch = /税率\s*(?:为)?\s*([0-9]+(?:\.[0-9]+)?%|[零一二三四五六七八九十]+%)/.exec(text)
    ?? /适用增值税税率\s*为?\s*([0-9]+(?:\.[0-9]+)?%|[零一二三四五六七八九十]+%)/.exec(text);
  if (taxMatch) {
    const line = lineRangeAt(text, taxMatch.index);
    const ev = makeEvidence(structure, clauses, line.start, line.end);
    taxRate = { value: taxMatch[1]!, anchor: ev.anchor };
  }

  // 日期事实
  const dates = extractDateFacts(structure, clauses);
  const signDate = dates.signDate;
  const effectiveDate = dates.effectiveDate;

  // 付款节点
  const paymentNodes = extractPaymentNodes(structure, clauses);

  // 交付 / 验收
  const deliveryFound = findSentence(structure, clauses, /交付时间|交货时间|完成时间|上线时间/);
  const delivery = deliveryFound
    ? {
        period: deliveryFound.text.replace(/^\d+(?:\.\d+)*\s*/, ''),
        anchor: deliveryFound.anchor,
      }
    : undefined;
  const acceptancePeriodFound = findSentence(structure, clauses, /验收时间|验收期限/);
  const acceptanceStandardFound = findSentence(structure, clauses, /验收标准/);
  const acceptance = (acceptancePeriodFound || acceptanceStandardFound)
    ? {
        ...(acceptancePeriodFound
          ? { period: acceptancePeriodFound.text.replace(/^\d+(?:\.\d+)*\s*/, ''), anchor: acceptancePeriodFound.anchor }
          : {}),
        ...(acceptanceStandardFound
          ? { standard: acceptanceStandardFound.text.replace(/^\d+(?:\.\d+)*\s*/, '') }
          : {}),
        anchor: acceptancePeriodFound?.anchor ?? acceptanceStandardFound!.anchor,
      }
    : undefined;

  // 违约 / 赔偿上限
  const breachFound = findSentence(structure, clauses, /违约金|逾期付款|逾期交付|逾期交货|违约责任/);
  const capFound = findSentence(structure, clauses, /赔偿上限|赔偿限额|责任上限|累计赔偿|无上限赔偿/);
  let breach: ContractElements['breach'];
  if (breachFound || capFound) {
    const rateMatch = breachFound
      ? /(?:万分之[零一二三四五六七八九十0-9]+|[0-9]+(?:\.[0-9]+)?%)/.exec(breachFound.text)
      : null;
    const capMatch = capFound
      ? /(无上限|无上限赔偿|赔偿上限[^，。；;]*|赔偿限额[^，。；;]*|责任上限[^，。；;]*|累计赔偿[^，。；;]*)/.exec(capFound.text)
      : null;
    breach = {
      ...(rateMatch ? { rate: rateMatch[0] } : {}),
      ...(capMatch ? { cap: capMatch[1]!.trim() } : {}),
      anchor: (breachFound ?? capFound)!.anchor,
    };
  }

  // 争议 / 管辖
  const disputeFound = findSentence(structure, clauses, /争议|管辖|仲裁|人民法院|诉讼/);
  const jurisdiction = disputeFound ? { text: disputeFound.text, anchor: disputeFound.anchor } : undefined;

  // 知识产权
  const ipFound = findSentence(structure, clauses, /知识产权|著作权|成果归属/);
  const ip = ipFound ? { ownership: ipFound.text, anchor: ipFound.anchor } : undefined;

  // 保密期限
  let confidentiality: ContractElements['confidentiality'];
  const confidentialityMatch = /保密期限\s*(?:为|是|[:：])\s*([^，。；;\n]+)/.exec(text);
  if (confidentialityMatch) {
    const line = lineRangeAt(text, confidentialityMatch.index);
    const ev = makeEvidence(structure, clauses, line.start, line.end);
    confidentiality = { term: confidentialityMatch[1]!.trim(), anchor: ev.anchor };
  } else {
    const confFound = findSentence(structure, clauses, /保密义务|保密期限/);
    if (confFound) confidentiality = { anchor: confFound.anchor };
  }

  // 附件清单
  const attachments = extractAttachments(structure, clauses);

  // 签署页
  let signature: ContractElements['signature'];
  const signatureLabels = /(?:甲方|乙方)\s*[（(]\s*(?:盖章|签章)\s*[）)]/g;
  let sigMatch: RegExpExecArray | null;
  let sigIndex = -1;
  while ((sigMatch = signatureLabels.exec(text)) !== null) {
    sigIndex = sigMatch.index;
    break;
  }
  if (sigIndex < 0) {
    const fallbackSig = /签字盖章|签署页|盖章/.exec(text);
    if (fallbackSig) sigIndex = fallbackSig.index;
  }
  if (sigIndex >= 0) {
    const line = lineRangeAt(text, sigIndex);
    const ev = makeEvidence(structure, clauses, line.start, line.end);
    signature = { anchor: ev.anchor };
  }

  if (contractNoMatch) contractNo = contractNoMatch[1]!.trim();
  const amount = extractAmount(structure, clauses);

  void company;
  void lines;
  return {
    parties,
    ...(contractNo ? { contractNo } : {}),
    ...(signDate ? { signDate } : {}),
    ...(effectiveDate ? { effectiveDate } : {}),
    ...(amount ? { amount } : {}),
    ...(taxRate ? { taxRate } : {}),
    paymentNodes,
    ...(delivery ? { delivery } : {}),
    ...(acceptance ? { acceptance } : {}),
    ...(breach ? { breach } : {}),
    ...(jurisdiction ? { jurisdiction } : {}),
    ...(ip ? { ip } : {}),
    ...(confidentiality ? { confidentiality } : {}),
    attachments,
    ...(signature ? { signature } : {}),
  };
}

/** 仅供类型检查引用（避免未使用导入） */
export type { LegalBasisRef };
