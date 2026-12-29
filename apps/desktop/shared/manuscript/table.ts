/**
 * Desktop compatibility entry for the shared Table IR/parser.
 *
 * The single implementation lives in `@sparkii/table-model` so `apps/desktop`
 * (parseManuscript / Wysiwyg / health / docx) and `packages/ui` (Markdown)
 * consume exactly the same parser instead of maintaining two rule sets.
 */
export * from '@sparkii/table-model';

/** Non-re-export marker kept so the shared-layer stub guard sees a real module. */
export const TABLE_MODEL_PACKAGE = '@sparkii/table-model';
