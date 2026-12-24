import type { HighRiskReason, ProtectedRoot } from './types.js';

const CREDENTIAL_NAMES = new Set([
  '.env',
  '.git-credentials',
  '.netrc',
  '.pypirc',
  '.mcp.json',
  'mcp.json',
  'id_rsa',
  'id_ed25519',
]);

const CREDENTIAL_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.codex', '.cursor', '.claude']);
const SHELL_CONFIG_NAMES = new Set([
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.profile',
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.gitconfig',
  '.npmrc',
]);
const POWERSHELL_PROFILE = /^(?:.*[_.])?profile\.ps1$/i;

function pathSegments(value: string): string[] {
  return value
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .map((part) => part.toLowerCase());
}

/**
 * Segment-based credential/shell-config detection. This is intentionally
 * independent of any TaskGrant scope: a `.env` inside the workspace, scratch
 * or a trusted directory is still a high-risk target.
 */
export function classifyHighRiskSegment(canonicalPath: string): HighRiskReason | undefined {
  const segments = pathSegments(canonicalPath);
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    const next = segments[index + 1];
    if (segment === '.git' && (next === 'config' || next === 'hooks')) return 'credentials';
    if (segment === '.config' && next === 'gcloud') return 'credentials';
    if (segment === '.config' && next === 'fish') return 'shell-config';
    if (CREDENTIAL_DIRS.has(segment)) return 'credentials';
    if (CREDENTIAL_NAMES.has(segment) || segment.startsWith('.env.')) return 'credentials';
    if (SHELL_CONFIG_NAMES.has(segment) || POWERSHELL_PROFILE.test(segment)) return 'shell-config';
  }
  return undefined;
}

export function resolveProtectedRootRiskClass(root: ProtectedRoot): 'deny' | 'high-risk' {
  if (root.riskClass) return root.riskClass;
  return root.policy === 'closure' ? 'high-risk' : 'deny';
}
