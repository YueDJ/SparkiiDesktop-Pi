import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SecurityAction } from '@sparkii/approval';
import { buildApprovalPreview, buildOldFileSummaryLines } from '../electron/main/security/approval-preview.js';

function action(path: string, extra: Partial<SecurityAction> = {}): SecurityAction {
  return {
    id: 'a1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'general', profileId: 'general',
    toolName: 'write', capability: 'fs.write', approvalClass: 'auto',
    resources: [{ kind: 'path', value: path, scope: 'external' }],
    payload: {}, payloadHash: 'h', risk: 'write', reason: 'write', ...extra,
  };
}

describe('buildApprovalPreview', () => {
  it('shows size, sha256 and first 20 lines for an existing overwrite target', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-preview-'));
    const target = join(dir, 'old.txt');
    writeFileSync(target, Array.from({ length: 25 }, (_, i) => `line-${i + 1}`).join('\n'));
    const lines = await buildApprovalPreview(action(target));
    expect(lines.join('\n')).toContain('sha256:');
    expect(lines.join('\n')).toContain('line-1');
    expect(lines.join('\n')).toContain('line-20');
    expect(lines.join('\n')).not.toContain('line-21');
  });

  it('shows metadata but not credential body for a high-risk credential overwrite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-preview-'));
    const target = join(dir, '.env');
    writeFileSync(target, 'API_KEY=SECRET_VALUE\nSECOND=LINE');
    const lines = await buildApprovalPreview(action(target, {
      resources: [{ kind: 'path', value: target, scope: 'workspace', highRiskReason: 'credentials' }],
    }));
    const text = lines.join('\n');
    expect(text).toContain('sha256:');
    expect(text).not.toContain('SECRET_VALUE');
    expect(text).not.toContain('SECOND=LINE');
  });

  it('marks a missing target as a new file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-preview-'));
    const lines = await buildApprovalPreview(action(join(dir, 'new.txt')));
    expect(lines.join('\n')).toContain('目标尚不存在');
  });

  it('adds the other-agent / other-project hint for another Sparkii workspace path, including trusted scope', async () => {
    const lines = await buildApprovalPreview(action('C:/Users/me/Documents/Sparkii/workspaces/other-agent/proj-a/a.txt', { agentId: 'general' }));
    expect(lines.join('\n')).toContain('可能影响其他智能体 other-agent 的项目 proj-a');
    const projectLines = await buildApprovalPreview(action('C:/Users/me/Documents/Sparkii/workspaces/general/proj-b/a.txt', { agentId: 'general' }));
    expect(projectLines.join('\n')).toContain('可能影响项目 proj-b');
    const trustedLines = await buildApprovalPreview(action(
      'C:\\Users\\me\\Documents\\Sparkii\\workspaces\\other-agent\\proj-a\\a.txt',
      { agentId: 'general', resources: [{ kind: 'path', value: 'C:\\Users\\me\\Documents\\Sparkii\\workspaces\\other-agent\\proj-a\\a.txt', scope: 'trusted' }] },
    ));
    expect(trustedLines.join('\n')).toContain('可能影响其他智能体 other-agent');
  });
});

it('buildOldFileSummaryLines returns size/sha256/first 20 lines and suppresses credentials body', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p0b-preview-'));
  const file = join(dir, 'old.txt');
  writeFileSync(file, Array.from({ length: 30 }, (_, i) => `line-${i + 1}`).join('\n'));
  const lines = await buildOldFileSummaryLines(file, { kind: 'path', value: file, scope: 'workspace' });
  expect(lines.join('\n')).toContain('bytes');
  expect(lines.join('\n')).toContain('sha256');
  expect(lines.join('\n')).not.toContain('line-21');
  const secretLines = await buildOldFileSummaryLines(file, { kind: 'path', value: file, scope: 'high-risk', highRiskReason: 'credentials' });
  expect(secretLines.join('\n')).not.toContain('line-1');
  const directory = await buildOldFileSummaryLines(dir, { kind: 'path', value: dir, scope: 'workspace' });
  expect(directory).toEqual([]);
  const missing = await buildOldFileSummaryLines(join(dir, 'missing.txt'), { kind: 'path', value: join(dir, 'missing.txt'), scope: 'workspace' });
  expect(missing).toHaveLength(1);
  expect(missing[0]).toContain('无法读取旧文件摘要（ENOENT）');
});
