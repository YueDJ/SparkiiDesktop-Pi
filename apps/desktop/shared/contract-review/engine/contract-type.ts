/**
 * B12 合同类型确定性识别（闭集 ContractType；P0 不用 LLM）。
 *
 * 策略：文件名 + 文档首部/标题 + 正文关键词确定性打分；唯一最高分且达阈值 →
 * `detected`；未知/歧义 → `other` + `fallback`（不得默认当 software/high 规则）。
 */
import type { DocumentStructure } from '../../../../../packages/connectors/src/document/types.js';
import type { ContractType } from '../domain.js';

export interface ContractTypeDetection {
  contractType: ContractType;
  source: 'detected' | 'fallback';
  confidence: number;
}

export interface ContractTypeInput {
  structure?: DocumentStructure | null;
  text?: string;
  fileName?: string;
}

type DetectedType = Exclude<ContractType, 'other'>;

const TITLE_PATTERNS: Array<{ type: DetectedType; patterns: RegExp[] }> = [
  { type: 'nda', patterns: [/保密协议/, /保密合同/, /\bNDA\b/i] },
  { type: 'subcontract', patterns: [/分包合同/, /专业分包/, /劳务分包/, /分包/] },
  { type: 'procurement', patterns: [/采购合同/, /采购订单/, /采购/, /买卖合同/, /供货合同/, /购销合同/] },
  { type: 'software', patterns: [/软件委托开发/, /软件开发/, /软件定制/, /软件合同/, /系统开发/, /软件/] },
  { type: 'bim', patterns: [/\bBIM\b/i, /建筑信息模型/] },
  { type: 'lease', patterns: [/租赁合同/, /租赁/] },
  { type: 'sales', patterns: [/销售合同/, /买卖合同/, /销售/] },
  { type: 'service', patterns: [/服务合同/, /咨询服务/, /技术服务/, /委托服务/, /服务协议/] },
];

const BODY_KEYWORDS: Record<DetectedType, string[]> = {
  bim: ['BIM', '建筑信息模型', '模型深度', 'LOD', '碰撞检查', '管线综合', 'IFC', 'RVT'],
  software: ['软件委托开发', '软件开发', '软件定制开发', '需求规格', '功能清单', '上线试运行', '源代码'],
  procurement: ['采购', '买卖合同', '供货', '交货地点', '到货', '设备清单', '采购数量'],
  subcontract: ['分包', '转包', '总承包', '分包方', '劳务分包', '专业分包'],
  nda: ['保密协议', '保密信息', '保密义务', '披露方', '接收方', 'NDA'],
  service: ['服务范围', '服务内容', '咨询服务', '技术服务', '服务费用'],
  sales: ['销售', '买卖', '货款', '标的物'],
  lease: ['租赁', '租金', '出租方', '承租方', '租期'],
};

const FILENAME_KEYWORDS: Array<{ type: DetectedType; patterns: RegExp[] }> = [
  { type: 'nda', patterns: [/nda/i, /保密/] },
  { type: 'subcontract', patterns: [/subcontract/i, /分包/] },
  { type: 'procurement', patterns: [/procurement/i, /purchase/i, /采购/] },
  { type: 'software', patterns: [/software/i, /软件/] },
  { type: 'bim', patterns: [/bim/i] },
  { type: 'lease', patterns: [/lease/i, /租赁/] },
  { type: 'sales', patterns: [/sales/i, /销售/] },
  { type: 'service', patterns: [/service/i, /服务/] },
];

function firstTitleLine(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  return lines[0] ?? '';
}

function detectFromTitle(title: string): DetectedType | null {
  if (!title) return null;
  const hits: DetectedType[] = [];
  for (const entry of TITLE_PATTERNS) {
    if (entry.patterns.some((pattern) => pattern.test(title))) hits.push(entry.type);
  }
  if (hits.length === 0) return null;
  return hits[0]!;
}

function detectFromFileName(fileName: string): DetectedType | null {
  if (!fileName) return null;
  for (const entry of FILENAME_KEYWORDS) {
    if (entry.patterns.some((pattern) => pattern.test(fileName))) return entry.type;
  }
  return null;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    count++;
    from = at + needle.length;
  }
  return count;
}

export function detectContractType(input: ContractTypeInput): ContractTypeDetection {
  const text = input.structure?.text ?? input.text ?? '';
  const title = firstTitleLine(text);
  const titleType = detectFromTitle(title);
  const fileType = detectFromFileName(input.fileName ?? '');

  const scores: Record<DetectedType, number> = {
    bim: 0, software: 0, procurement: 0, subcontract: 0, nda: 0, service: 0, sales: 0, lease: 0,
  };
  if (titleType) scores[titleType] += 8;
  if (fileType) scores[fileType] += 4;

  const normalizedText = text.normalize('NFKC').toLowerCase();
  for (const type of Object.keys(BODY_KEYWORDS) as DetectedType[]) {
    let bodyScore = 0;
    const seenKeywords = new Set<string>();
    for (const keyword of BODY_KEYWORDS[type]) {
      const normalizedKeyword = keyword.normalize('NFKC').toLowerCase();
      if (seenKeywords.has(normalizedKeyword)) continue;
      seenKeywords.add(normalizedKeyword);
      const count = countOccurrences(normalizedText, normalizedKeyword);
      if (count > 0) bodyScore += Math.min(count, 3) * 0.5;
    }
    scores[type] += Math.min(bodyScore, 3);
  }

  const ranked = (Object.entries(scores) as Array<[DetectedType, number]>)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const [topType, topScore] = ranked[0]!;
  const secondScore = ranked[1]?.[1] ?? 0;

  const strongTitle = titleType !== null && topType === titleType && topScore >= 8 && topScore - secondScore >= 2;
  const strongNoTitle = titleType === null && topScore >= 4 && topScore - secondScore >= 2;
  if (strongTitle || strongNoTitle) {
    const confidence = Math.min(0.99, 0.62 + topScore * 0.02 + (topScore - secondScore) * 0.015);
    return {
      contractType: topType,
      source: 'detected',
      confidence: Math.round(confidence * 100) / 100,
    };
  }

  if (topScore >= 4 && Math.abs(topScore - secondScore) < 0.001) {
    // 明确歧义（并列最高）→ other fallback。
    return { contractType: 'other', source: 'fallback', confidence: 0.3 };
  }
  return {
    contractType: 'other',
    source: 'fallback',
    confidence: topScore > 0 ? Math.min(0.45, 0.2 + topScore * 0.02) : 0.2,
  };
}
