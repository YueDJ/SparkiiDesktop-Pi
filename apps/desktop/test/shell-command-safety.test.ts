import { describe, expect, it } from 'vitest';
import type { WorkspacePathProbe } from '@sparkii/approval';
import { classifyShellCommand } from '../electron/main/security/shell-command-safety.js';

const probe: WorkspacePathProbe = {
  inspect: async (target) => ({
    displayPath: target,
    canonicalPath: target,
    identity: `object:${target.toLowerCase()}`,
    nearestExistingAncestor: target,
    isDirectory: false,
    isReparsePoint: false,
    exists: true,
  }),
  isSameOrDescendant: async (root, target) => {
    const r = root.toLowerCase();
    const t = target.toLowerCase();
    return t === r || t.startsWith(`${r}/`);
  },
  isSameObject: async (a, b) => a.toLowerCase() === b.toLowerCase(),
};

const opts = {
  cwd: 'C:/ws',
  probe,
  inspectPath: async (absolute: string) => {
    const low = absolute.toLowerCase();
    if (low.includes('.ssh') || low.includes('/.env')) {
      return { safeRead: true, highRisk: true, hardDeny: false };
    }
    if (low.startsWith('c:/ws/') || low.startsWith('c:/trusted/')) {
      return { safeRead: true, highRisk: false, hardDeny: false };
    }
    return { safeRead: false, highRisk: false, hardDeny: false };
  },
};

describe('classifyShellCommand allow list', () => {
  it.each([
    'pwd',
    'ls',
    'ls -l',
    'ls -la',
    'ls -al',
    'ls -h',
    'ls -lah src',
    'cat README.md',
    'head -n 5 a.txt',
    'tail -n 10 a.txt',
    'wc -l a.txt',
    'wc -w a.txt',
    'grep -n export src/a.ts',
    'grep -i -F needle src/a.ts',
    'rg -n needle src',
    'find . -name "*.ts" -type f',
    'find src -name "*.md" -type d',
    'node --version',
    'npm --version',
    'pnpm --version',
    'python --version',
    'type node',
    'where node',
    'dir src',
    'cat C:/trusted/a.txt',
  ])('allows safe read-only command: %s', async (command) => {
    const result = await classifyShellCommand(command, opts);
    expect(result.tier).toBe('allow');
    expect(result.sessionEligible).toBe(false);
  });

  it('keeps recursive force delete as high-risk and catastrophic delete as hard deny', async () => {
    expect(await classifyShellCommand('rm -rf src', opts)).toMatchObject({
      tier: 'high-risk',
      risk: 'high-risk',
    });
    const catastrophic = ['rm', '-rf', '/'].join(' ');
    expect(await classifyShellCommand(catastrophic, opts)).toMatchObject({
      tier: 'deny',
      hardDenyRule: 'platform.catastrophic-target',
    });
    expect(await classifyShellCommand('git push origin main', opts)).toMatchObject({
      tier: 'high-risk',
    });
  });

  it('classifies all git commands as at least ask and never session-eligible', async () => {
    for (const command of [
      'git status --porcelain=v1',
      'git log --oneline -n 5',
      'git log --output=x.txt',
      'git diff --ext-diff',
      'git -c core.pager=x log',
    ]) {
      const result = await classifyShellCommand(command, opts);
      expect(result.tier).toBe('ask');
      expect(result.sessionEligible).toBe(false);
    }
  });

  it.each([
    'ls --color',
    'ls | cat',
    'echo hi',
    'find . -exec rm {} ;',
    'grep -f C:/Users/me/.ssh/id_rsa src/a.ts',
    'rg --files',
    'cat /etc/passwd',
    'cat ../outside.txt',
    'rm -rf src && ls',
  ])('never allows dangerous or unknown shape: %s', async (command) => {
    const result = await classifyShellCommand(command, opts);
    expect(result.tier).not.toBe('allow');
  });

  it('marks whitelisted command reading a high-risk path as high-risk', async () => {
    expect(await classifyShellCommand('cat C:/Users/me/.ssh/id_rsa', opts)).toMatchObject({
      tier: 'high-risk',
    });
  });
});
