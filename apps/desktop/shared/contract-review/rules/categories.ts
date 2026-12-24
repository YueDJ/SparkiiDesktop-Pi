/**
 * 规则分类常量与业务线专项判定（纯函数）。
 */
import {
  REVIEW_CATEGORY_LABELS,
  type BusinessLine,
  type ReviewCategory,
} from '../domain.js';

export const RULE_CATEGORY_ORDER: ReviewCategory[] = [
  'general',
  'parties',
  'scope',
  'payment',
  'delivery',
  'change',
  'ip_confidentiality',
  'breach',
  'dispute',
  'attachments',
  'negotiation',
  'bim_special',
  'software_special',
  'procurement_special',
];

export const SPECIAL_REVIEW_CATEGORIES = new Set<ReviewCategory>([
  'bim_special',
  'software_special',
  'procurement_special',
]);

export const SPECIAL_CATEGORY_BUSINESS_LINE: Partial<Record<ReviewCategory, BusinessLine>> = {
  bim_special: 'bim',
  software_special: 'software',
  procurement_special: 'procurement',
};

export const VALID_BUSINESS_LINES = new Set<BusinessLine>([
  'bim',
  'software',
  'procurement',
  'subcontract',
  'other',
]);

export function isSpecialCategory(category: ReviewCategory): boolean {
  return SPECIAL_REVIEW_CATEGORIES.has(category);
}

export function categoryLabel(category: ReviewCategory): string {
  return REVIEW_CATEGORY_LABELS[category];
}

/**
 * 业务线专项严格按已选业务线装配：未选 bim/software/procurement 时对应专项返回 false。
 */
export function categoryAllowedForBusinessLines(
  category: ReviewCategory,
  businessLines: readonly BusinessLine[],
): boolean {
  const required = SPECIAL_CATEGORY_BUSINESS_LINE[category];
  if (!required) return true;
  return businessLines.includes(required);
}

export function normalizeBusinessLines(raw: unknown): BusinessLine[] {
  if (!Array.isArray(raw)) return [];
  const out: BusinessLine[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && VALID_BUSINESS_LINES.has(item as BusinessLine)) {
      const line = item as BusinessLine;
      if (!out.includes(line)) out.push(line);
    }
  }
  return out;
}
