import { describe, expect, it } from 'vitest';
import {
  classifyHighRiskSegment,
  resolveProtectedRootRiskClass,
  type ProtectedRoot,
} from '../src/security/index.js';

describe('classifyHighRiskSegment', () => {
  it.each([
    'C:/ws/.env',
    'C:/ws/.env.local',
    'C:/ws/.git/config',
    'C:/ws/.git/hooks/pre-commit',
    'C:/ws/.ssh/id_rsa',
    'C:/ws/id_ed25519',
    'C:/ws/.git-credentials',
    'C:/ws/.netrc',
    'C:/ws/.mcp.json',
    'C:/ws/.codex/settings.json',
    'C:/ws/.cursor/rules.md',
    'C:/ws/.claude/settings.json',
  ])('classifies credential/config path %s as high-risk', (path) => {
    expect(classifyHighRiskSegment(path)).toBe('credentials');
  });

  it.each([
    'C:/ws/.bashrc',
    'C:/ws/.bash_profile',
    'C:/ws/.zshrc',
    'C:/ws/.profile',
    'C:/ws/.config/fish/config.fish',
    'C:/Users/me/Documents/PowerShell/Microsoft.PowerShell_profile.ps1',
    'C:/Users/me/Documents/PowerShell/Microsoft.PowerShellISE_profile.ps1',
    'C:/Users/me/Documents/PowerShell/profile.ps1',
    'C:/ws/.gitconfig',
    'C:/ws/.npmrc',
  ])('classifies shell config %s as shell-config', (path) => {
    expect(classifyHighRiskSegment(path)).toBe('shell-config');
  });

  it('does not match ordinary project names that only contain keywords', () => {
    expect(classifyHighRiskSegment('C:/ws/environment.md')).toBeUndefined();
    expect(classifyHighRiskSegment('C:/ws/src/redis_rsa.ts')).toBeUndefined();
    expect(classifyHighRiskSegment('C:/ws/src/config.ts')).toBeUndefined();
  });
});

describe('resolveProtectedRootRiskClass', () => {
  it('derives a risk class for legacy roots and keeps explicit classes', () => {
    const legacyBoundary: ProtectedRoot = { path: 'C:/Users/me', policy: 'boundary' };
    const legacyClosure: ProtectedRoot = { path: 'C:/Windows', policy: 'closure' };
    const explicit: ProtectedRoot = {
      path: 'C:/data',
      policy: 'closure',
      riskClass: 'high-risk',
      highRiskCategory: 'app-data',
    };
    expect(resolveProtectedRootRiskClass(legacyBoundary)).toBe('deny');
    expect(resolveProtectedRootRiskClass(legacyClosure)).toBe('high-risk');
    expect(resolveProtectedRootRiskClass(explicit)).toBe('high-risk');
  });
});
