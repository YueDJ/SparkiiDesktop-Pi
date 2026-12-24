import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadProfile } from '@sparkii/config';

const AGENTS = ['general', 'contract-review', 'procurement-review', 'knowledge-qa'] as const;
const agentDir = (id: string) => join(process.cwd(), 'apps', 'desktop', 'agents', id);

describe.each(AGENTS)('%s approval.yaml uses only P0 keys', (agentId) => {
  it('parses legacy YAML into only requireApproval and timeoutMs', async () => {
    const profile = await loadProfile(agentDir(agentId), { allowUnsigned: true });
    expect(Object.keys(profile.security.approval).sort()).toEqual(['requireApproval', 'timeoutMs']);
  });
});

describe('dead permission-mode / reviewer code is gone', () => {
  it('does not ship reviewer, mode select, or shell grant store modules', () => {
    for (const relative of [
      'apps/desktop/electron/main/security/shell-reviewer.ts',
      'apps/desktop/electron/main/security/reviewer-policy.ts',
      'apps/desktop/electron/main/security/session-permission-mode.ts',
      'apps/desktop/electron/main/security/shell-grant-store.ts',
      'apps/desktop/src/trust/PermissionModeSelect.tsx',
    ]) expect(existsSync(resolve(process.cwd(), relative)), relative).toBe(false);
  });
});

describe('general prompt states the P0 rules', () => {
  const prompt = readFileSync(resolve(process.cwd(), 'apps/desktop/agents/general/agent/prompts/system.md'), 'utf8');
  it('describes workspace direct CRUD, external write confirmation, high-risk confirmation and shell non-sandbox', () => {
    expect(prompt).toContain('Workspace 内普通文件操作直接执行');
    expect(prompt).toContain('未授权外部目录写会弹出一次确认');
    expect(prompt).toContain('高危目录每次都会再次询问');
    expect(prompt).toContain('Shell 不是沙箱');
    expect(prompt).not.toMatch(/Auto review|独立 Reviewer|允许一次或当前任务/);
  });
});
