import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalGate, AuditStore, type TaskGrant } from '@sparkii/approval';
import {
  createActionNormalizer,
  mergeToolDescriptors,
  DEFAULT_TOOL_DESCRIPTORS,
  PLATFORM_CONNECTOR_DESCRIPTORS,
  PLATFORM_MEMORY_DESCRIPTORS,
} from '../../electron/main/security/action-normalizer.js';

export async function makeP0bHarness(opts: {
  toolName: string;
  args?: Record<string, unknown>;
  profileId?: string;
  workspace?: string;
  memoryHits?: Array<{ id: string; text: string }>;
}) {
  const profileId = opts.profileId ?? 'bid-writing';
  const dir = opts.workspace ?? mkdtempSync(join(tmpdir(), 'p0b-acc-'));
  const audit = new AuditStore(join(dir, 'audit.db'));
  const gate = new ApprovalGate({
    audit,
    policy: { requireApproval: [], timeoutMs: 60_000 },
    rbac: { canApprove: () => true } as any,
  });
  gate.configureProfile(profileId, {
    policy: { requireApproval: [], timeoutMs: 60_000 },
    rbac: { canApprove: () => true } as any,
  });
  const grant: TaskGrant = {
    taskId: 't1',
    sessionId: 's1',
    agentId: 'a1',
    profileId,
    actorId: 'u1',
    unattended: false,
    planMode: 'execute',
    permissionMode: 'ask',
    workspaceRoot: dir,
    workspaceIdentity: 'ws',
    inputRoots: [],
    scratchRoot: join(dir, 'scratch'),
    networkDomains: [],
    externalCapabilities: [],
    createdAt: Date.now(),
    expiresAt: Date.now() + 3_600_000,
  };
  const normalizePath = (value: string) => value.replace(/\\/g, '/');
  const probe = {
    inspect: async (path: string) => ({
      displayPath: path,
      canonicalPath: path,
      identity: `id:${path}`,
      nearestExistingAncestor: path,
      isDirectory: false,
      isReparsePoint: false,
      exists: false,
      linkCount: 1,
    }),
    isSameOrDescendant: async (root: string, target: string) => {
      const r = normalizePath(root);
      const t = normalizePath(target);
      return t === r || t.startsWith(`${r}/`);
    },
    isSameObject: async () => false,
  } as any;
  const normalizer = createActionNormalizer({
    descriptors: mergeToolDescriptors(
      DEFAULT_TOOL_DESCRIPTORS,
      PLATFORM_CONNECTOR_DESCRIPTORS,
      PLATFORM_MEMORY_DESCRIPTORS,
    ),
    protectedRoots: [],
    probe,
    trustedDirs: () => [],
    resolveMemoryForgetTargets: () => opts.memoryHits ?? [],
    redactMemoryPreview: (text) => audit.redactText(text),
    containsValue: (value) => audit.containsValue(value),
    recordPreviewDrop: () => {},
  });
  return { dir, profileId, audit, gate, grant, probe, normalizer };
}
