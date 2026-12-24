/** 结果包解析入口（re-export schema，供 W5/W6 按 spec 文件清单引用）。 */
export {
  RESULT_SCHEMA_VERSION,
  isReviewPackageV2,
  normalizeReviewPackage,
  parseReviewPackage,
  validateReviewPackage,
  type ReviewPackageInvalidParseResult,
  type ReviewPackageLegacyParseResult,
  type ReviewPackageParseResult,
  type ReviewPackageV2ParseResult,
  type ReviewPackageValidation,
} from './schema.js';
