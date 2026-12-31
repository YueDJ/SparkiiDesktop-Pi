/**
 * Test-only entry (item 381 track B): re-exports the real document-parse
 * consumption functions so the production build's esbuild splitting/CJS
 * interop can be exercised against real docx/xlsx fixtures in Vitest.
 *
 * NOT part of the production main entry or electron-builder `files` list:
 * never import this file from production code and never add it to `files`/
 * app.asar. p1-build-packaging tests assert it is absent from dist-electron/
 * app.asar.
 */
export {
  parseDocxWithStructure,
  docxToMarkdown,
  xlsxToMarkdown,
  parseDocument,
} from '@sparkii/connectors';
export { executeDocumentRead } from './document-read.js';
export { runContractPreflight } from './contract-review/preflight.js';
export { rebuildContractStructure } from './contract-review/structure-rebuild.js';
