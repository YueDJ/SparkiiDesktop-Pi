import type { CheckerContext, CheckerOutcome } from '../types.js';
import {
  getOcrNoiseOptions,
  isOcrDocumentStructure,
  isOcrNoiseLine,
  isOcrNoiseQuote,
  isOcrWeakHeaderFooterLine,
} from '../../../../../../packages/connectors/src/document/ocr-noise.js';
import { anchorForRange, lineRangeAt, signatureTailAnchor, unlocatedEvidence } from '../extract-elements.js';
import { passOutcome } from './helpers.js';

const CN_NUM: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

function parseSmallChinese(text: string): number | null {
  if (/^\d+$/.test(text)) return Number(text);
  if (text === '十') return 10;
  if (text.length === 2 && text[0] === '十') {
    const tail = CN_NUM[text[1]!];
    return tail !== undefined ? 10 + tail : null;
  }
  if (text.length === 1 && text in CN_NUM) return CN_NUM[text]!;
  return null;
}

function extractRates(line: string): number[] {
  const rates: number[] = [];
  const perTenThousand = /万分之\s*([零一二两三四五六七八九十0-9]+)/g;
  let match: RegExpExecArray | null;
  while ((match = perTenThousand.exec(line)) !== null) {
    const n = parseSmallChinese(match[1]!);
    if (n !== null) rates.push(n / 10000);
  }
  const perThousand = /千分之\s*([零一二两三四五六七八九十0-9]+)/g;
  while ((match = perThousand.exec(line)) !== null) {
    const n = parseSmallChinese(match[1]!);
    if (n !== null) rates.push(n / 1000);
  }
  const percent = /(\d+(?:\.\d+)?)\s*%/g;
  while ((match = percent.exec(line)) !== null) {
    const n = Number(match[1]);
    if (Number.isFinite(n)) rates.push(n / 100);
  }
  return rates;
}

export function checkRateThreshold(ctx: CheckerContext): CheckerOutcome {
  const params = ctx.checkPoint.checker?.params ?? {};
  const threshold = typeof params.threshold === 'number' ? params.threshold : null;
  const mode = typeof params.mode === 'string' ? params.mode : 'flag_excessive_or_missing';
  const ocr = isOcrDocumentStructure(ctx.structure);
  const noiseOptions = getOcrNoiseOptions(ctx.structure);
  const lines = ctx.structure.text.split('\n');
  const rates: number[] = [];
  let breachLine: { text: string; start: number } | null = null;
  let penaltyLine: { text: string; start: number } | null = null;
  let obviousLine: { text: string; start: number } | null = null;
  let offset = 0;
  for (const raw of lines) {
    const start = offset;
    offset += raw.length + 1;
    if (ocr && (isOcrNoiseLine(raw, noiseOptions) || isOcrWeakHeaderFooterLine(raw, noiseOptions))) continue;
    if (/违约金|逾期|违约责任|赔偿/.test(raw)) {
      if (!breachLine) breachLine = { text: raw, start };
      if (/违约金|逾期付款|逾期交付|逾期交货|逾期支付/.test(raw) && !penaltyLine) {
        penaltyLine = { text: raw, start };
      }
      const found = extractRates(raw);
      rates.push(...found);
      if (/不承担[^。\n]*违约金|无需承担[^。\n]*违约金|不承担逾期利息|无上限赔偿|无限责任/.test(raw)) {
        if (!obviousLine) obviousLine = { text: raw, start };
      }
    }
  }

  const makeFinding = (lineStart: number, rationale: string, details: Record<string, unknown>) => {
    const line = lineRangeAt(ctx.structure.text, lineStart);
    const anchor = anchorForRange(ctx.structure, ctx.clauses, line.start, line.end);
    const quote = ctx.structure.text.slice(anchor.charStart, anchor.charEnd);
    return { quote, anchor, rationale, details };
  };

  if (threshold !== null) {
    const excessive = rates.filter((rate) => rate > threshold);
    if (excessive.length > 0) {
      const maxRate = Math.max(...excessive);
      const line = breachLine ?? { text: '', start: 0 };
      const finding = makeFinding(line.start, `违约金/赔偿比例 ${(maxRate * 100).toFixed(2)}% 超过规则阈值 ${(threshold * 100).toFixed(2)}%。`, {
        threshold, rate: maxRate, mode,
      });
      return { status: 'fail', quote: finding.quote, anchor: finding.anchor, details: finding.details, findings: [finding] };
    }
    if (rates.length === 0) {
      const line = penaltyLine ?? breachLine;
      const rationale = `未见可量化的违约金/赔偿比例，未达到规则阈值要求（阈值 ${(threshold * 100).toFixed(2)}%）。`;
      const details = { threshold, rate: null, mode, reason: 'missing_rate' };
      if (line && !isOcrNoiseQuote(line.text, noiseOptions)) {
        const finding = makeFinding(line.start, rationale, details);
        return { status: 'fail', quote: finding.quote, anchor: finding.anchor, details: finding.details, findings: [finding] };
      }
      const located = signatureTailAnchor(ctx.structure, ctx.clauses);
      const tail = located ?? unlocatedEvidence();
      const finding = {
        quote: tail.quote,
        anchor: tail.anchor,
        rationale,
        details: { ...details, anchorStatus: located ? 'located' : 'unlocated' },
      };
      return { status: 'fail', quote: finding.quote, anchor: finding.anchor, details: finding.details, findings: [finding] };
    }
    return passOutcome(ctx, { threshold, rates, mode });
  }

  // 无阈值：只标缺失/明显不合理，不编造比例阈值。
  if (!penaltyLine) {
    const located = signatureTailAnchor(ctx.structure, ctx.clauses);
    const tail = located ?? unlocatedEvidence();
    const details = {
      threshold: null,
      mode,
      reason: 'missing_penalty',
      anchorStatus: located ? 'located' : 'unlocated',
    };
    const finding = { quote: tail.quote, anchor: tail.anchor, rationale: '未见违约金/逾期付款违约责任约定；规则未给出固定比例阈值，不编造比例，请人工/法务确认。', details };
    return { status: 'fail', quote: tail.quote, anchor: tail.anchor, details, findings: [finding] };
  }
  if (obviousLine) {
    const finding = makeFinding(obviousLine.start, '违约责任条款存在明显不合理约定（不承担违约金/无上限赔偿等），规则未给出固定比例阈值，需人工/法务确认具体比例。', {
      threshold: null, mode, reason: 'obvious_unreasonable',
    });
    return { status: 'fail', quote: finding.quote, anchor: finding.anchor, details: finding.details, findings: [finding] };
  }
  return passOutcome(ctx, { threshold: null, rates, mode, reason: 'no_threshold_no_obvious_issue' });
}
