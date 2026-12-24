import { z } from 'zod';
import type { ApprovalPolicy, ProfileManifest, ThemeRef } from './types.js';

const modelTarget = z.object({ provider: z.string().min(1), modelId: z.string().min(1) });
export const manifestSchema = z.object({
  name: z.string().min(1),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  displayName: z.string().optional(),
  sortOrder: z.number().optional(),
  extends: z.string().optional(),
  surface: z.object({
    type: z.enum(['chat', 'workflow', 'dashboard', 'custom']),
    entry: z.string().optional(),
    projectScoped: z.boolean().optional(),
  }).optional(),
  capabilities: z.object({
    entry: z.string().optional(),
    tools: z.array(z.string()).optional(),
  }).optional(),
  modelRequirements: z.object({
    requires: z.array(z.string()),
    prefers: z.array(z.string()).optional(),
  }).optional(),
  memory: z.object({ enabled: z.boolean() }).optional(),
  modelRouting: z.object({
    tasks: z.record(z.string(), z.array(modelTarget)),
  }),
  integrity: z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/) }).optional(),
  skillLibrary: z.enum(['package', 'user']).optional(),
  knowledge: z.object({
    enabled: z.boolean(),
    picker: z.enum(['hidden', 'session']),
    backend: z.enum(['bm25', 'sparkiirag']),
  }).optional(),
});

export function parseProfileManifest(raw: unknown): ProfileManifest {
  return manifestSchema.parse(raw);
}

/**
 * `ui/theme.yaml` must name a theme, either the platform source or a package-local
 * file. A theme that names nothing silently keeps working with whatever CSS the
 * surface hardcodes, which is exactly the drift this schema rejects.
 */
export const themeRefSchema = z.object({
  file: z.string().min(1).optional(),
  source: z.string().min(1).optional(),
}).refine((value) => Boolean(value.file || value.source), {
  message: 'theme must declare file or source',
});

export function parseThemeRef(raw: unknown): ThemeRef {
  return themeRefSchema.parse(raw);
}

export const approvalPolicySchema = z.object({
  requireApproval: z.array(z.string()).default([]),
  timeoutMs: z.number().positive().default(300_000),
});

export function parseApprovalPolicy(raw: unknown): ApprovalPolicy {
  const value = approvalPolicySchema.parse(raw ?? {});
  return { requireApproval: value.requireApproval, timeoutMs: value.timeoutMs };
}
