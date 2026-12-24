import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalGate, AuditStore } from '@sparkii/approval';
import { loadProfile } from '@sparkii/config';
import { Rbac } from '@sparkii/identity';
import { describe, expect, it } from 'vitest';
import { TENDER_RADAR_TOOL_DECLARATIONS } from '@sparkii/connectors';
import {
  DEFAULT_TOOL_DESCRIPTORS,
  externalToolDescriptors,
} from '../electron/main/security/action-normalizer.js';
import {
  ProfilePolicyError,
  normalizeProfilePolicy,
} from '../electron/main/security/profile-policy.js';

describe('normalizeProfilePolicy', () => {
  it('normalizes only requireApproval and timeoutMs, ignoring retired fields', () => {
    expect(normalizeProfilePolicy({
      requireApproval: ['report.export'], timeoutMs: 300_000,
      highRiskDoubleConfirm: false, autoApprove: ['fs.read'],
      defaultPermissionMode: 'auto_review', allowedPermissionModes: ['ask', 'auto_review'],
      workspaceBoundary: 'strict',
    }, DEFAULT_TOOL_DESCRIPTORS)).toEqual({
      requireApproval: ['report.export'], timeoutMs: 300_000,
    });
  });

  it('still rejects unknown approval entries', () => {
    expect(() => normalizeProfilePolicy({ requireApproval: ['unknown.tool'], timeoutMs: 10_000 }, DEFAULT_TOOL_DESCRIPTORS))
      .toThrow(ProfilePolicyError);
  });

  it('keeps a known tool requirement scoped to that tool instead of all fs.write', () => {
    expect(normalizeProfilePolicy({
      requireApproval: ['report.export'],
      timeoutMs: 60_000,
    }, DEFAULT_TOOL_DESCRIPTORS)).toEqual({
      requireApproval: ['report.export'],
      timeoutMs: 60_000,
    });
  });

  it('accepts capability-level requirements', () => {
    expect(normalizeProfilePolicy({
      requireApproval: ['fs.write', 'net.connect'],
      timeoutMs: 10_000,
    }, DEFAULT_TOOL_DESCRIPTORS)).toEqual({
      requireApproval: ['fs.write', 'net.connect'],
      timeoutMs: 10_000,
    });
  });

  it('accepts declared external service tools but still rejects undeclared names', () => {
    const descriptors = [...DEFAULT_TOOL_DESCRIPTORS, ...externalToolDescriptors(TENDER_RADAR_TOOL_DECLARATIONS)];
    expect(normalizeProfilePolicy({
      requireApproval: ['tender.generate_analysis', 'personal.notes.save', 'bid.create_project'],
      timeoutMs: 60_000,
    }, descriptors).requireApproval).toEqual(['tender.generate_analysis', 'personal.notes.save', 'bid.create_project']);
    expect(() => normalizeProfilePolicy({
      requireApproval: ['tender.undeclared'],
      timeoutMs: 60_000,
    }, descriptors)).toThrow(ProfilePolicyError);
  });

  it('refuses an external tool name that collides with a platform tool', () => {
    expect(() => externalToolDescriptors([{
      name: 'bash', description: '', params: {}, sideEffect: 'read', host: 'main',
    }])).toThrow(/duplicate/);
  });

  it('rejects non-positive approval timeouts', () => {
    expect(() => normalizeProfilePolicy({
      requireApproval: [],
      timeoutMs: 0,
    }, DEFAULT_TOOL_DESCRIPTORS)).toThrow(/timeout/i);
  });
});

import { CAPABILITY_KINDS } from '@sparkii/approval';

it('derives names from CAPABILITY_KINDS and accepts memory capabilities plus known global tools', () => {
  expect(CAPABILITY_KINDS).toContain('memory.read');
  expect(CAPABILITY_KINDS).toContain('memory.write');
  const descriptors = [
    { toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', risk: 'write', reason: 'x' },
    { toolName: 'tender.status', capability: 'connector.invoke', approvalClass: 'human_required', risk: 'write', reason: 'x' },
  ] as any;
  const policy = normalizeProfilePolicy({ requireApproval: ['memory.read', 'memory.write', 'report.export', 'report.export'], timeoutMs: 300000 }, descriptors);
  expect(policy.requireApproval).toEqual(['memory.read', 'memory.write', 'report.export']);
  expect(() => normalizeProfilePolicy({ requireApproval: ['tender.undeclared'], timeoutMs: 300000 }, descriptors)).toThrow(ProfilePolicyError);
  expect(() => normalizeProfilePolicy({ requireApproval: [], timeoutMs: 0 }, descriptors)).toThrow(ProfilePolicyError);
});

it('production approval yaml files only contain requireApproval and timeoutMs with empty requireApproval and 300000 timeout', () => {
  const agentsDir = join(__dirname, '..', 'agents');
  const profileNames = readdirSync(agentsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  expect(profileNames).toEqual(['bid-writing', 'contract-review', 'general', 'knowledge-qa', 'procurement-review', 'tender-radar']);
  for (const profileName of profileNames) {
    const raw = readFileSync(join(agentsDir, profileName, 'security', 'approval.yaml'), 'utf8');
    const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
    expect(lines, profileName).toHaveLength(2);
    expect(lines[0], profileName).toMatch(/^requireApproval:\s*\[\]$/);
    expect(lines[1], profileName).toMatch(/^timeoutMs:\s*300000$/);
    if (profileName === 'bid-writing') {
      expect(raw).toContain('unified action engine');
      expect(raw).not.toContain('P0b will wire it');
      expect(raw).not.toContain('workspace CRUD 免审');
      expect(raw).not.toContain('区外拒绝');
    }
  }
});

it('production bid-writing roles grant write and high-risk approval to reviewer and admin', async () => {
  const raw = readFileSync(join(__dirname, '..', 'agents', 'bid-writing', 'security', 'roles.yaml'), 'utf8');
  expect(raw).toMatch(/name:\s*reviewer[\s\S]*?canApprove:\s*\['write',\s*'high-risk'\]/);
  expect(raw).toMatch(/name:\s*admin[\s\S]*?canApprove:\s*\['write',\s*'high-risk'\]/);
  const profile = await loadProfile(join(__dirname, '..', 'agents', 'bid-writing'), { allowUnsigned: true });
  const rbac = new Rbac(profile.security.roles);
  for (const role of ['reviewer', 'admin']) {
    const subject = { userId: `user-${role}`, roles: [role] };
    expect(rbac.canApprove(subject, 'write')).toBe(true);
    expect(rbac.canApprove(subject, 'high-risk')).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), `bid-writing-role-${role}-`));
    const audit = new AuditStore(join(dir, 'audit.db'));
    try {
      const gate = new ApprovalGate({ audit, policy: profile.security.approval, rbac });
      gate.configureProfile('bid-writing', { policy: profile.security.approval, rbac });
      const proposal = await gate.submit({
        requestId: `req-${role}`, toolName: 'report.export', targetSystem: 'platform:connector.invoke',
        summary: '导出报告', payload: { title: '报告', format: 'docx' }, risk: 'high-risk',
      }, { profileId: 'bid-writing', sessionId: 's1', actor: subject.userId });
      const decided = await gate.decide(proposal.id, subject, true);
      expect(decided.status).toBe('approved');
    } finally {
      audit.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
