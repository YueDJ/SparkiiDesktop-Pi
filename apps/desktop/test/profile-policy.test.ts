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
