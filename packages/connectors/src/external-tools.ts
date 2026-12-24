import type { JSONSchema, SideEffect, ToolDef, ToolHandler } from './types.js';

/** Serializable declaration carried in a session saddle. Handlers always stay in main. */
export interface ExternalToolDefinition {
  name: string;
  description: string;
  params: JSONSchema;
  sideEffect: SideEffect;
  host: 'main';
  local?: boolean;
  contextHandoff?: { agentId: string; action: string };
  /** User-facing approval text for the chat confirmation card; never derived from model arguments. */
  approval?: { summary: string; details?: string[] };
  /** Trusted non-path target argument names (P0b). */
  resourceArgs?: string[];
}

export function declareExternalTool(
  definition: Omit<ExternalToolDefinition, 'host'>,
  handler: ToolHandler,
): ToolDef & { declaration: ExternalToolDefinition } {
  return {
    ...definition,
    host: 'main',
    handler,
    declaration: { ...definition, host: 'main' },
  };
}

/** Runtime validation complements the model-facing JSON Schema at the main trust boundary. */
export function validateExternalArgs(
  definition: ExternalToolDefinition,
  value: unknown,
): { ok: true; args: Record<string, unknown> } | { ok: false; message: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, message: 'arguments must be an object' };
  const args = value as Record<string, unknown>;
  const properties = definition.params.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
    return { ok: false, message: 'tool declaration has no object schema' };
  }
  const keys = properties as Record<string, { type?: unknown; enum?: unknown; minLength?: unknown; maxLength?: unknown; minimum?: unknown; maximum?: unknown }>;
  const required = Array.isArray(definition.params.required) ? definition.params.required : [];
  for (const key of required) {
    if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(args, key)) {
      return { ok: false, message: `missing argument: ${String(key)}` };
    }
  }
  if (definition.params.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!(key in keys)) return { ok: false, message: `unknown argument: ${key}` };
    }
  }
  for (const [key, schema] of Object.entries(keys)) {
    if (!(key in args) || args[key] === undefined) continue;
    const item = args[key];
    const type = schema.type;
    const valid = type === 'string' ? typeof item === 'string'
      : type === 'integer' || type === 'number' ? typeof item === 'number' && Number.isFinite(item) && (type !== 'integer' || Number.isInteger(item))
        : type === 'boolean' ? typeof item === 'boolean'
          : type === 'array' ? Array.isArray(item) : true;
    if (!valid) return { ok: false, message: `invalid argument: ${key}` };
    if (Array.isArray(schema.enum) && !schema.enum.includes(item)) return { ok: false, message: `invalid argument: ${key}` };
    if (typeof item === 'string') {
      if (typeof schema.minLength === 'number' && item.length < schema.minLength) return { ok: false, message: `invalid argument: ${key}` };
      if (typeof schema.maxLength === 'number' && item.length > schema.maxLength) return { ok: false, message: `invalid argument: ${key}` };
    }
    if (typeof item === 'number') {
      if (typeof schema.minimum === 'number' && item < schema.minimum) return { ok: false, message: `invalid argument: ${key}` };
      if (typeof schema.maximum === 'number' && item > schema.maximum) return { ok: false, message: `invalid argument: ${key}` };
    }
  }
  return { ok: true, args };
}
