/**
 * 结果包解析入口（spec §4.4.6 文件清单）：薄包装 schema 的 parseReviewPackage，
 * 额外提供 UI/编排常用的安全解析辅助；v2 校验/legacy/invalid 语义完全由 schema.ts 决定。
 */
import {
  parseReviewPackage as parseReviewPackageFromSchema,
  type ReviewPackageParseResult,
} from './schema.js';
import type { ReviewResultPackage } from '../domain.js';

export {
  RESULT_SCHEMA_VERSION,
  isReviewPackageV2,
  normalizeReviewPackage,
  validateReviewPackage,
} from './schema.js';
export type {
  ReviewPackageInvalidParseResult,
  ReviewPackageLegacyParseResult,
  ReviewPackageParseResult,
  ReviewPackageV2ParseResult,
  ReviewPackageValidation,
} from './schema.js';

/** 解析 review package（v2 严格校验 / legacy v1 / invalid）。 */
export function parseReviewPackage(raw: unknown): ReviewPackageParseResult {
  return parseReviewPackageFromSchema(raw);
}

/** 仅当 v2 合法时返回结果包，否则 null（UI/导出兜底用）。 */
export function parseReviewPackageV2(raw: unknown): ReviewResultPackage | null {
  const parsed = parseReviewPackageFromSchema(raw);
  return parsed.kind === 'v2' ? parsed.package : null;
}

/** 判断是否为旧版 v1 结果（riskFindings/comparisons），用于 legacy 视图分流。 */
export function isLegacyReviewResult(raw: unknown): boolean {
  return parseReviewPackageFromSchema(raw).kind === 'legacy';
}
