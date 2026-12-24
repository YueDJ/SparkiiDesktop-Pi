import { describe, expect, it } from 'vitest';
import { parseApprovalPolicy } from '../src/schema.js';

describe('approval policy schema (P0)', () => {
  it('ignores legacy fields and defaults missing ones', () => {
    expect(parseApprovalPolicy({
      autoApprove: ['fs.read'], requireApproval: [], timeoutMs: 300000,
      highRiskDoubleConfirm: true, defaultPermissionMode: 'auto_review',
      allowedPermissionModes: ['ask', 'auto_review'], workspaceBoundary: 'strict', mode: 'strict',
    })).toEqual({ requireApproval: [], timeoutMs: 300000 });
    expect(parseApprovalPolicy({})).toEqual({ requireApproval: [], timeoutMs: 300_000 });
  });
  it('rejects a non-positive timeout', () => {
    expect(() => parseApprovalPolicy({ requireApproval: [], timeoutMs: 0 })).toThrow();
  });
  it('keeps requireApproval entries for the profile normalizer to validate', () => {
    expect(parseApprovalPolicy({ requireApproval: ['report.export'], timeoutMs: 60_000 }))
      .toEqual({ requireApproval: ['report.export'], timeoutMs: 60_000 });
  });
});
