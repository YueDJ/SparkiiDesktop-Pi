import type { SkillPackage } from './skills.js';

export interface ProfileManifest {
  name: string;
  version: string;
  displayName?: string;
  sortOrder?: number;
  extends?: string;
  surface?: {
    type: 'chat' | 'workflow' | 'dashboard' | 'custom';
    entry?: string;
    projectScoped?: boolean;
  };
  capabilities?: {
    entry?: string;
    tools?: string[];
  };
  modelRequirements?: {
    requires: string[];
    prefers?: string[];
  };
  memory?: { enabled: boolean };
  modelRouting: {
    tasks: Record<string, Array<{ provider: string; modelId: string }>>;
  };
  integrity?: { sha256: string };
  skillLibrary?: 'package' | 'user';
  knowledge?: {
    enabled: boolean;
    picker: 'hidden' | 'session';
    backend: 'bm25' | 'sparkiirag';
  };
}

export type PageSchema = Record<string, unknown>;
/**
 * A profile names the theme it renders with instead of copying token values.
 * - `source`: the platform theme package (`@sparkii/theme`) — the single truth for tokens.
 * - `file`: a profile-local token file that ships inside the package (legacy packages).
 */
export interface ThemeRef { file?: string; source?: string; }

export interface RoleConfig { name: string; pages: string[]; tools: string[]; canApprove: Array<'write' | 'high-risk'>; }
export interface ApprovalPolicy {
  requireApproval: string[];
  timeoutMs: number;
}

export interface AgentConfig {
  skills: SkillPackage[];
  tools: string[];
  prompts: Record<string, string>;
  workflow: Record<string, unknown>;
  knowledge: Array<{ id: string; text: string }>;
}
export interface UiConfig { pages: Record<string, PageSchema>; theme: ThemeRef; }
export interface SecurityConfig { roles: RoleConfig[]; approval: ApprovalPolicy; }
export interface ResolvedProfile {
  manifest: ProfileManifest;
  agent: AgentConfig;
  ui: UiConfig;
  security: SecurityConfig;
}
