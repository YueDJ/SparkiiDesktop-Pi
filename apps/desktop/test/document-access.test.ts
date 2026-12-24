import { describe, expect, it } from 'vitest';
import {
  type TaskGrant,
  type WorkspacePathProbe,
} from '@sparkii/approval';
import {
  createActionNormalizer,
  DEFAULT_TOOL_DESCRIPTORS,
} from '../electron/main/security/action-normalizer.js';
import { authorizeDocumentReadPaths, verifyDocumentReadTargets } from '../electron/main/security/document-access.js';

const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

const probe: WorkspacePathProbe = {
  inspect: async (target) => ({
    displayPath: target,
    canonicalPath: target,
    identity: `object:${key(target)}`,
    nearestExistingAncestor: target,
    isDirectory: false,
    isReparsePoint: false,
    exists: true,
  }),
  isSameOrDescendant: async (root, target) => {
    const left = key(root);
    const right = key(target);
    return right === left || right.startsWith(`${left}/`);
  },
  isSameObject: async (left, right) => key(left) === key(right),
};

const grant: TaskGrant = {
  taskId: 't1',
  sessionId: 's1',
  agentId: 'contract-review',
  profileId: 'contract-review',
  actorId: 'u1',
  unattended: false,
  planMode: 'execute',
  permissionMode: 'ask',
  workspaceRoot: 'C:/ws',
  workspaceIdentity: 'object:c:/ws',
  inputRoots: [{ path: 'C:/inputs', identity: 'object:c:/inputs' }],
  scratchRoot: 'C:/scratch/t1',
  networkDomains: [],
  externalCapabilities: [],
  createdAt: 1,
  expiresAt: Date.now() + 60_000,
};

const normalizer = createActionNormalizer({
  descriptors: DEFAULT_TOOL_DESCRIPTORS,
  protectedRoots: [{ path: 'C:/Windows', policy: 'closure' }],
  probe,
});

const normalizerWithTrusted = createActionNormalizer({
  descriptors: DEFAULT_TOOL_DESCRIPTORS,
  protectedRoots: [{ path: 'C:/Windows', policy: 'closure' }],
  probe,
  trustedDirs: () => ['C:/trusted'],
});

describe('authorizeDocumentReadPaths (legacy compatibility until Task 18)', () => {
  it('allows workspace files and bound inputs', async () => {
    await expect(authorizeDocumentReadPaths(
      ['C:/ws/contract.docx', 'C:/inputs/source.pdf'],
      grant,
      normalizer,
    )).resolves.toMatchObject({ ok: true });
  });

  it('denies outside, protected, and trust-anchor documents', async () => {
    await expect(authorizeDocumentReadPaths(
      ['C:/Users/me/secret.docx'],
      grant,
      normalizer,
    )).resolves.toMatchObject({ ok: false, code: 'SCOPE_DENIED' });
    for (const target of [
      'C:/Windows/win.ini',
      'C:/ws/.env',
      'C:/ws/.git/config',
    ]) {
      await expect(authorizeDocumentReadPaths([target], grant, normalizer), target)
        .resolves.toMatchObject({ ok: false, code: 'HIGH_RISK_DENIED' });
    }
    await expect(authorizeDocumentReadPaths(
      ['C:/ws/.sparkii/memory.json'],
      grant,
      normalizer,
    )).resolves.toMatchObject({ ok: false, code: 'TRUST_ANCHOR' });
  });

  it('keeps P0 document.read denied for trusted targets without crashing', async () => {
    await expect(authorizeDocumentReadPaths(
      ['C:/trusted/a.docx'],
      grant,
      normalizerWithTrusted,
    )).resolves.toMatchObject({ ok: false, code: 'SCOPE_DENIED' });
  });
});

describe('verifyDocumentReadTargets', () => {
  it('allows trusted/external and requires high-risk confirm for protected targets', async () => {
    await expect(verifyDocumentReadTargets(['C:/ws/a.docx', 'C:/inputs/b.pdf', 'C:/trusted/c.docx'], grant, normalizerWithTrusted, { approvedHighRisk: false })).resolves.toMatchObject({ ok: true });
    await expect(verifyDocumentReadTargets(['C:/outside/d.docx'], grant, normalizer, { approvedHighRisk: false })).resolves.toMatchObject({ ok: true });
    for (const target of ['C:/Windows/win.ini', 'C:/ws/.env', 'C:/ws/.git/config']) {
      await expect(verifyDocumentReadTargets([target], grant, normalizer, { approvedHighRisk: false })).resolves.toMatchObject({ ok: false, code: 'HIGH_RISK_UNAPPROVED' });
      await expect(verifyDocumentReadTargets([target], grant, normalizer, { approvedHighRisk: true })).resolves.toMatchObject({ ok: true });
    }
    await expect(verifyDocumentReadTargets(['C:/ws/.sparkii/memory.json'], grant, normalizer, { approvedHighRisk: true })).resolves.toMatchObject({ ok: false, code: 'TRUST_ANCHOR' });
  });

  it('fails closed when target identity, parent or list changes after normalization', async () => {
    const resource = await normalizer.authorizeTarget('C:/ws/a.docx', grant);
    await expect(verifyDocumentReadTargets(['C:/ws/a.docx'], grant, normalizer, { approvedHighRisk: false, expectedResources: [resource] })).resolves.toMatchObject({ ok: true });
    await expect(verifyDocumentReadTargets(['C:/ws/a.docx', 'C:/ws/b.docx'], grant, normalizer, { approvedHighRisk: false, expectedResources: [resource] })).resolves.toMatchObject({ ok: false, code: 'TARGET_CHANGED' });
    await expect(verifyDocumentReadTargets(['C:/ws/other.docx'], grant, normalizer, { approvedHighRisk: false, expectedResources: [resource] })).resolves.toMatchObject({ ok: false, code: 'TARGET_CHANGED' });
    await expect(verifyDocumentReadTargets(['C:/ws/a.docx'], grant, { authorizeTarget: async () => ({ ...resource, parentIdentity: 'object:other-parent' }) }, { approvedHighRisk: false, expectedResources: [resource] })).resolves.toMatchObject({ ok: false, code: 'TARGET_CHANGED' });
    await expect(verifyDocumentReadTargets(['C:/ws/a.docx'], grant, { authorizeTarget: async () => ({ ...resource, identity: 'object:replaced' }) }, { approvedHighRisk: false, expectedResources: [resource] })).resolves.toMatchObject({ ok: false, code: 'TARGET_CHANGED' });
  });

  it('hard denies critical/alias/trust-anchor targets and rejects non-allowed scope through unified verify', async () => {
    const resource = await normalizer.authorizeTarget('C:/ws/a.docx', grant);
    await expect(verifyDocumentReadTargets(['C:/ws/a.docx'], grant, { authorizeTarget: async () => ({ ...resource, scope: 'workspace', trustAnchor: true }) }, { approvedHighRisk: true })).resolves.toMatchObject({ ok: false, code: 'TRUST_ANCHOR' });
    await expect(verifyDocumentReadTargets(['C:/ws/a.docx'], grant, { authorizeTarget: async () => ({ ...resource, scope: 'critical' }) }, { approvedHighRisk: true })).resolves.toMatchObject({ ok: false, code: 'TRUST_ANCHOR' });
    await expect(verifyDocumentReadTargets(['C:/ws/a.docx'], grant, { authorizeTarget: async () => ({ ...resource, scope: 'high-risk', highRiskReason: 'credentials' }) }, { approvedHighRisk: false })).resolves.toMatchObject({ ok: false, code: 'HIGH_RISK_UNAPPROVED' });
    await expect(verifyDocumentReadTargets(['C:/ws/a.docx'], grant, { authorizeTarget: async () => ({ ...resource, scope: 'workspace', highRiskReason: 'credentials' }) }, { approvedHighRisk: true })).resolves.toMatchObject({ ok: true });
  });
});
