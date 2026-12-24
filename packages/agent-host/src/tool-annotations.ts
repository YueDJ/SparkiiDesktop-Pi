export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export const TOOL_ANNOTATIONS = {
  readOnly: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  write: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  destructive: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  destructiveOpenWorld: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  remember: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
} as const satisfies Record<string, ToolAnnotations>;

export function withToolAnnotations<T extends object>(
  definition: T,
  annotations: ToolAnnotations,
): T & { annotations: ToolAnnotations } {
  return { ...definition, annotations };
}
