export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export const TOOL_ANNOTATIONS = Object.freeze({
  readOnly: Object.freeze({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
  write: Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
  destructive: Object.freeze({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }),
  destructiveOpenWorld: Object.freeze({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }),
  remember: Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }),
}) satisfies Record<string, ToolAnnotations>;

export function withToolAnnotations<T extends object>(
  definition: T,
  annotations: ToolAnnotations,
): T & { annotations: ToolAnnotations } {
  return { ...definition, annotations: { ...annotations } };
}
