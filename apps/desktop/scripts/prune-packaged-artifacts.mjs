// Packaged artifact retention manifest (P0-B/V4-B1 alignment; full pruning is P1-1).
// These runtime resources are required on disk after install and must never be
// dropped by generic `*.json` / `*.md` pruning rules.

export const DOCUMENT_PARSE_RETAINED_RESOURCES = Object.freeze([
  'runtime/document-parse/modules.json',
  'runtime/document-parse/checksums.json',
  'runtime/document-parse/README.md',
  'runtime/document-parse/licenses',
]);

export function isRetainedDocumentParsePath(relativePath) {
  const normalized = String(relativePath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .replace(/^resources\//, '');
  return DOCUMENT_PARSE_RETAINED_RESOURCES.some((entry) =>
    normalized === entry || normalized.startsWith(`${entry}/`));
}
