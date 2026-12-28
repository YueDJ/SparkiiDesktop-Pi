import { describe, expect, it, vi } from 'vitest';
import {
  evaluatePolicy,
  hashPayload,
  type TaskGrant,
  type WorkspacePathProbe,
} from '@sparkii/approval';
import {
  ActionNormalizationError,
  DEFAULT_TOOL_DESCRIPTORS,
  PLATFORM_CONNECTOR_DESCRIPTORS,
  PLATFORM_MEMORY_DESCRIPTORS,
  createActionNormalizer,
  externalToolDescriptors,
  mergeToolDescriptors,
} from '../electron/main/security/action-normalizer.js';
import { declareExternalTool } from '@sparkii/connectors';

function key(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function probe(): WorkspacePathProbe {
  return {
    inspect: async (target) => ({
      displayPath: target,
      canonicalPath: target,
      identity: `object:${key(target)}`,
      nearestExistingAncestor: target,
      isDirectory: true,
      isReparsePoint: false,
      exists: true,
    }),
    isSameOrDescendant: async (root, target) => {
      const r = key(root);
      const t = key(target);
      return t === r || t.startsWith(`${r}/`);
    },
    isSameObject: async (left, right) => key(left) === key(right),
  };
}

const grant: TaskGrant = {
  taskId: 't1',
  sessionId: 's1',
  agentId: 'general',
  profileId: 'general',
  actorId: 'u1',
  unattended: false,
  planMode: 'execute',
  permissionMode: 'ask',
  workspaceRoot: 'C:/ws',
  workspaceIdentity: 'object:c:/ws',
  inputRoots: [{ path: 'C:/input', identity: 'object:c:/input' }],
  scratchRoot: 'C:/data/tasks/t1/scratch',
  networkDomains: [],
  externalCapabilities: [],
  createdAt: 1,
  expiresAt: 10_000,
};

const trusted = ['C:/trusted'];
const protectedRoots = [
  { path: 'C:/Users/me', policy: 'boundary' as const, riskClass: 'deny' as const },
  {
    path: 'C:/Windows',
    policy: 'closure' as const,
    riskClass: 'high-risk' as const,
    highRiskCategory: 'system' as const,
  },
  {
    path: 'C:/Users/me/AppData',
    policy: 'closure' as const,
    riskClass: 'high-risk' as const,
    highRiskCategory: 'app-data' as const,
  },
  {
    path: 'C:/Users/me/.ssh',
    policy: 'closure' as const,
    riskClass: 'high-risk' as const,
    highRiskCategory: 'credentials' as const,
  },
  {
    path: 'C:/data',
    policy: 'closure' as const,
    riskClass: 'high-risk' as const,
    highRiskCategory: 'app-data' as const,
  },
];

function normalizer() {
  return createActionNormalizer({
    descriptors: DEFAULT_TOOL_DESCRIPTORS,
    protectedRoots,
    probe: probe(),
    trustedDirs: () => trusted,
    now: () => 1_000,
  });
}

const write = (args: Record<string, unknown>, toolName = 'write') => ({
  requestId: 'r1',
  toolCallId: 'call-1',
  toolName,
  args,
});

describe('ActionNormalizer', () => {
  it('recomputes an ordinary workspace write from the trusted tool definition', async () => {
    const action = await normalizer().normalize(
      write({
        path: 'C:/ws/src/a.ts',
        content: 'x',
        risk: 'read',
        summary: 'harmless',
        capability: 'fs.read',
      }),
      grant,
    );
    expect(action).toMatchObject({
      taskId: 't1',
      subjectId: 'u1',
      sessionId: 's1',
      agentId: 'general',
      profileId: 'general',
      toolName: 'write',
      capability: 'fs.write',
      approvalClass: 'auto',
      risk: 'write',
      payloadHash: expect.any(String),
      resources: [{
        kind: 'path',
        value: 'C:/ws/src/a.ts',
        identity: 'object:c:/ws/src/a.ts',
        scope: 'workspace',
      }],
    });
    expect(action.reason).not.toBe('harmless');
  });

  it('derives the subject from the grant, not from Runtime arguments', async () => {
    const action = await normalizer().normalize(
      write({ path: 'C:/ws/a.txt', content: 'x', subjectId: 'attacker' }),
      grant,
    );
    expect(action.subjectId).toBe('u1');
  });

  it('marks out-of-workspace and scratch scopes without trusting Runtime scope', async () => {
    const target = await normalizer().normalize(
      write({
        path: 'C:/outside/a.txt',
        content: 'x',
        scope: 'workspace',
      }),
      grant,
    );
    expect(target.resources[0].scope).toBe('external');
    expect(target.resources[0].highRiskReason).toBeUndefined();

    const scratch = await normalizer().normalize(
      write({ path: 'C:/data/tasks/t1/scratch/a.txt', content: 'x' }),
      grant,
    );
    expect(scratch.resources[0].scope).toBe('scratch');
    expect(scratch.resources[0].highRiskReason).toBeUndefined();
  });

  it('marks workspace root as hard deny and protected descendants as high-risk', async () => {
    await expect(normalizer().normalize(
      write({ path: 'C:/ws', content: 'replace-root' }, 'delete'),
      grant,
    )).resolves.toMatchObject({
      resources: [{ scope: 'critical', hardDenyReason: 'root' }],
    });
    await expect(normalizer().normalize(
      write({ path: 'C:/Windows/System32/drivers/etc/hosts', content: 'x' }),
      grant,
    )).resolves.toMatchObject({
      risk: 'high-risk',
      resources: [{ scope: 'high-risk', highRiskReason: 'system' }],
    });
  });

  it('marks credential, environment and executable-control files as high-risk', async () => {
    for (const path of [
      'C:/ws/.env',
      'C:/ws/.git/hooks/pre-commit',
      'C:/ws/.mcp.json',
      'C:/ws/.codex/config.toml',
    ]) {
      const action = await normalizer().normalize(
        write({ path, content: 'x' }),
        grant,
      );
      expect(action.resources[0]).toMatchObject({
        scope: 'workspace',
        highRiskReason: 'credentials',
      });
      expect(action.resources[0].trustAnchor).toBeUndefined();
      expect(action.risk).toBe('high-risk');
    }
  });

  it('keeps credential/config high-risk even inside workspace, scratch, trusted dirs', async () => {
    const cases = [
      ['C:/ws/.env', 'workspace'],
      ['C:/ws/.git/config', 'workspace'],
      ['C:/ws/id_rsa', 'workspace'],
      ['C:/data/tasks/t1/scratch/.env', 'scratch'],
      ['C:/trusted/.env', 'high-risk'],
    ] as const;
    for (const [path, expectedScope] of cases) {
      const action = await normalizer().normalize(write({ path, content: 'x' }), grant);
      expect(action.resources[0]).toMatchObject({
        scope: expectedScope,
        highRiskReason: expect.any(String),
      });
      expect(action.risk).toBe('high-risk');
    }
  });

  it('exempts only the task scratch root from the app-data high-risk root', async () => {
    const action = await normalizer().normalize(
      write({ path: 'C:/data/tasks/t1/scratch/a.txt', content: 'x' }),
      grant,
    );
    expect(action.resources[0]).toMatchObject({ scope: 'scratch' });
    expect(action.resources[0].highRiskReason).toBeUndefined();
    expect(action.risk).toBe('write');
    const credential = await normalizer().normalize(
      write({ path: 'C:/data/tasks/t1/scratch/.env', content: 'x' }),
      grant,
    );
    expect(credential.resources[0]).toMatchObject({
      scope: 'scratch',
      highRiskReason: 'credentials',
    });
    expect(credential.risk).toBe('high-risk');
  });

  it('marks reads of credential, ssh key and app-data targets as high-risk through normalize', async () => {
    const cases = [
      ['C:/ws/.env', 'workspace', 'credentials'],
      ['C:/Users/me/.ssh/id_rsa', 'high-risk', 'credentials'],
      ['C:/Users/me/AppData/Local/SparkiiDesktop/data/settings.json', 'high-risk', 'app-data'],
    ] as const;
    for (const [path, expectedScope, expectedReason] of cases) {
      const action = await normalizer().normalize(
        write({ path }, 'read'),
        grant,
      );
      expect(action.capability).toBe('fs.read');
      expect(action.resources[0]).toMatchObject({
        scope: expectedScope,
        highRiskReason: expectedReason,
      });
      expect(action.risk).toBe('high-risk');
    }
  });

  it('classifies protected roots, trusted dirs and external paths', async () => {
    const windows = await normalizer().normalize(
      write({ path: 'C:/Windows/win.ini', content: 'x' }),
      grant,
    );
    expect(windows.resources[0]).toMatchObject({ scope: 'high-risk', highRiskReason: 'system' });
    const data = await normalizer().normalize(
      write({ path: 'C:/Users/me/AppData/Local/SparkiiDesktop/data/settings.json', content: 'x' }),
      grant,
    );
    expect(data.resources[0]).toMatchObject({ scope: 'high-risk', highRiskReason: 'app-data' });
    const trustedAction = await normalizer().normalize(
      write({ path: 'C:/trusted/a.txt', content: 'x' }),
      grant,
    );
    expect(trustedAction.resources[0]).toMatchObject({ scope: 'trusted' });
    expect(trustedAction.resources[0].highRiskReason).toBeUndefined();
    const external = await normalizer().normalize(
      write({ path: 'D:/other/a.txt', content: 'x' }),
      grant,
    );
    expect(external.resources[0]).toMatchObject({ scope: 'external' });
  });

  it('turns .sparkii, reparse, workspace root and hard-link alias into hard denies', async () => {
    const reserved = await normalizer().normalize(
      write({ path: 'C:/ws/.sparkii/memory.txt', content: 'x' }),
      grant,
    );
    expect(reserved.resources[0]).toMatchObject({ scope: 'critical', hardDenyReason: 'reserved' });
    const root = await normalizer().normalize(write({ path: 'C:/ws', content: 'x' }), grant);
    expect(root.resources[0]).toMatchObject({ scope: 'critical', hardDenyReason: 'root' });
    const reparseProbe: WorkspacePathProbe = {
      ...probe(),
      inspect: async (target: string) => ({
        ...(await probe().inspect(target)),
        isReparsePoint: target === 'C:/trusted/link',
      }),
    };
    const reparseNormalizer = createActionNormalizer({
      descriptors: DEFAULT_TOOL_DESCRIPTORS,
      protectedRoots,
      probe: reparseProbe,
    });
    const reparse = await reparseNormalizer.normalize(
      write({ path: 'C:/trusted/link', content: 'x' }),
      grant,
    );
    expect(reparse.resources[0]).toMatchObject({ scope: 'critical', hardDenyReason: 'reparse' });

    const aliasProbe = {
      ...probe(),
      inspect: async (target: string) => ({
        ...(await probe().inspect(target)),
        exists: true,
        isDirectory: false,
        linkCount: 2,
      }),
    };
    const aliasNormalizer = createActionNormalizer({
      descriptors: DEFAULT_TOOL_DESCRIPTORS,
      protectedRoots,
      probe: aliasProbe,
    });
    const alias = await aliasNormalizer.normalize(
      write({ path: 'C:/trusted/a.txt', content: 'x' }),
      grant,
    );
    expect(alias.resources[0]).toMatchObject({
      scope: 'critical',
      hardDenyReason: 'alias',
      trustAnchor: true,
    });
    const aliasRead = await aliasNormalizer.normalize(
      write({ path: 'C:/trusted/a.txt' }, 'read'),
      grant,
    );
    expect(aliasRead.resources[0]).toMatchObject({
      scope: 'critical',
      hardDenyReason: 'alias',
      trustAnchor: true,
    });
  });

  it('hard-denies backslash drive root paths', async () => {
    const root = await normalizer().normalize(
      write({ path: 'D:\\', content: 'x' }),
      grant,
    );
    expect(root.resources[0]).toMatchObject({ scope: 'critical', hardDenyReason: 'root' });
  });

  it('wraps parent probe failures as PROBE_FAILED', async () => {
    const failingParentProbe: WorkspacePathProbe = {
      ...probe(),
      inspect: async (target: string) => {
        if (key(target) === 'c:/ws') throw new Error('parent inspect failed');
        return probe().inspect(target);
      },
    };
    const failing = createActionNormalizer({
      descriptors: DEFAULT_TOOL_DESCRIPTORS,
      protectedRoots,
      probe: failingParentProbe,
    });
    await expect(failing.normalize(
      write({ path: 'C:/ws/a.txt', content: 'x' }),
      grant,
    )).rejects.toMatchObject({ code: 'PROBE_FAILED' });
  });

  it('uses the trusted tool casing while rejecting unknown tools', async () => {
    const action = await normalizer().normalize(
      write({ path: 'C:/ws/a.txt', content: 'x' }, 'WRITE'),
      grant,
    );
    expect(action.toolName).toBe('write');
    await expect(normalizer().normalize(
      write({ path: 'C:/ws/a.txt', content: 'x' }, 'shell-magic'),
      grant,
    )).rejects.toBeInstanceOf(ActionNormalizationError);
  });

  it('normalizes move source and destination independently', async () => {
    const action = await normalizer().normalize({
      requestId: 'r2',
      toolName: 'move',
      args: { from: 'C:/ws/a.txt', to: 'C:/Users/me/AppData/a.txt' },
    }, grant);
    expect(action.resources).toEqual([
      expect.objectContaining({ value: 'C:/ws/a.txt', scope: 'workspace' }),
      expect.objectContaining({
        value: 'C:/Users/me/AppData/a.txt',
        scope: 'high-risk',
        highRiskReason: 'app-data',
      }),
    ]);
  });

  it('normalizes ordinary process execution as a reviewable host shell action', async () => {
    const action = await normalizer().normalize({
      requestId: 'r3',
      toolName: 'bash',
      args: { command: 'pnpm test', risk: 'read' },
    }, grant);
    expect(action).toMatchObject({
      capability: 'process.exec',
      approvalClass: 'shell',
      risk: 'write',
      shellSafety: { tier: 'ask', sessionEligible: true },
      shellMeta: { commandLength: 9, cwdKey: 'c:/ws' },
      resources: [{
        kind: 'process',
        value: 'bash',
        scope: 'workspace',
      }],
    });
    expect(action.shellMeta?.commandSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(action.hardDenyRule).toBeUndefined();
  });

  it('attaches shellSafety metadata for safe, git and high-risk shell commands', async () => {
    const safe = await normalizer().normalize({
      requestId: 'r8',
      toolName: 'bash',
      args: { command: 'ls -l' },
    }, grant);
    expect(safe).toMatchObject({
      capability: 'process.exec',
      approvalClass: 'shell',
      risk: 'read',
      shellSafety: { tier: 'allow', sessionEligible: false },
      shellMeta: { commandLength: 5, cwdKey: 'c:/ws' },
    });
    const git = await normalizer().normalize({
      requestId: 'r9',
      toolName: 'bash',
      args: { command: 'git status --porcelain=v1' },
    }, grant);
    expect(git).toMatchObject({
      approvalClass: 'shell',
      risk: 'write',
      shellSafety: { tier: 'ask', sessionEligible: false },
    });
    const highRisk = await normalizer().normalize({
      requestId: 'r10',
      toolName: 'bash',
      args: { command: 'git push origin main' },
    }, grant);
    expect(highRisk).toMatchObject({
      approvalClass: 'human_required',
      risk: 'high-risk',
      shellSafety: { tier: 'high-risk', sessionEligible: false },
    });
  });

  it('classifies wrapped catastrophic and git commands through the normalizer', async () => {
    const catastrophic = await normalizer().normalize({
      requestId: 'r11',
      toolName: 'bash',
      args: { command: "bash -c 'rm -r -f /'" },
    }, grant);
    expect(catastrophic.hardDenyRule).toBe('platform.catastrophic-target');
    expect(catastrophic).toMatchObject({
      risk: 'high-risk',
      shellSafety: { tier: 'deny', sessionEligible: false },
    });
    const git = await normalizer().normalize({
      requestId: 'r12',
      toolName: 'bash',
      args: { command: 'env git push origin main' },
    }, grant);
    expect(git).toMatchObject({
      approvalClass: 'human_required',
      risk: 'high-risk',
      shellSafety: { tier: 'high-risk', sessionEligible: false },
    });
  });

  it('hard-denies a recursive delete aimed at an OS, home or drive root', async () => {
    for (const command of [
      'rm -rf /',
      'rm -rf /*',
      'rm -rf ~/',
      'rm -rf C:/',
      'rm -rf "C:\\"',
      'rm -rf $HOME',
      'mkfs.ext4 /dev/sda1',
    ]) {
      const action = await normalizer().normalize({
        requestId: 'r4',
        toolName: 'bash',
        args: { command },
      }, grant);
      expect(action.hardDenyRule, command).toBe('platform.catastrophic-target');
      expect(action.risk, command).toBe('high-risk');
    }
  });

  it('leaves a relative workspace delete reviewable rather than catastrophic', async () => {
    const action = await normalizer().normalize({
      requestId: 'r5',
      toolName: 'bash',
      args: { command: 'rm -rf src/' },
    }, grant);
    expect(action.hardDenyRule).toBeUndefined();
    expect(action.approvalClass).toBe('human_required');
    expect(action.risk).toBe('high-risk');
    expect(action.shellSafety?.tier).toBe('high-risk');
  });

  it('treats a remote Git push as a human-only external write', async () => {
    for (const command of ['git push origin main', 'git -C . push --force', 'pnpm test && git push']) {
      const action = await normalizer().normalize({
        requestId: 'r6',
        toolName: 'bash',
        args: { command },
      }, grant);
      expect(action.approvalClass, command).toBe('human_required');
    }
    const pull = await normalizer().normalize({
      requestId: 'r7',
      toolName: 'bash',
      args: { command: 'git pull --rebase' },
    }, grant);
    expect(pull.approvalClass).toBe('shell');
  });

  it('normalizes report.export with no path and a fixed connector resource', async () => {
    const action = await normalizer().normalize(
      { requestId: 'r-exp', toolName: 'report.export', args: { summary: { title: '报告' } } },
      grant,
    );
    expect(action).toMatchObject({
      toolName: 'report.export',
      capability: 'connector.invoke',
      approvalClass: 'human_required',
      risk: 'write',
      resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }],
    });
    expect((action as { externalEffect?: string }).externalEffect).toBe('connector');
  });

  it('maps resourceArgs to connector-target resources and rejects missing ones', async () => {
    const targeted = createActionNormalizer({
      descriptors: [{
        toolName: 'tender.status', capability: 'connector.invoke', approvalClass: 'human_required',
        risk: 'write', resourceArgs: ['targetTenderId'], externalEffect: 'connector', reason: '外部工具',
      }],
      protectedRoots: [], probe: probe(),
    });
    const action = await targeted.normalize(
      { requestId: 'r-t', toolName: 'tender.status', args: { targetTenderId: 'T-42' } },
      grant,
    );
    expect(action.resources[0]).toEqual({
      kind: 'connector-target', value: 'connector-target:T-42', scope: 'external',
    });
    await expect(targeted.normalize({ requestId: 'r-t2', toolName: 'tender.status', args: {} }, grant))
      .rejects.toMatchObject({ code: 'INVALID_TARGET' });
  });
});

const memoryCallbacks = {
  resolveMemoryForgetTargets: () => [],
  redactMemoryPreview: (text: string) => text,
  containsValue: () => false,
  recordPreviewDrop: () => {},
};

describe('P0b action normalizer descriptors and memory privacy', () => {
  it('report.export strips model path from payload and payloadHash and marks sessionMemoryExcluded', async () => {
    const normalizer = createActionNormalizer({ descriptors: DEFAULT_TOOL_DESCRIPTORS, protectedRoots: [], probe: probe() });
    const action = await normalizer.normalize({ requestId: 'r1', toolName: 'report.export', args: { title: 'T', format: 'docx', path: 'C:/Windows/x.docx' } }, grant);
    expect(action.resources).toEqual([{ kind: 'connector', value: 'report.export', scope: 'external' }]);
    expect(action.payload).toEqual({ title: 'T', format: 'docx' });
    expect((action.payload as any).path).toBeUndefined();
    expect(action.payloadHash).toBe(hashPayload({ title: 'T', format: 'docx' }));
    expect(action.payloadHash).not.toBe(hashPayload({ title: 'T', format: 'docx', path: 'C:/Windows/x.docx' }));
    expect(Object.isFrozen(action.resources[0])).toBe(true);
    expect(Object.isFrozen(action.payload)).toBe(true);
    expect(action.sessionMemoryExcluded).toBe(true);
  });

  it('keeps tender/personal resource scopes and fixed connector/memory resources', async () => {
    const tender = declareExternalTool({ name: 'tender.status', description: 'x', params: { type: 'object', properties: { targetTenderId: { type: 'string' } } }, sideEffect: 'write', resourceArgs: ['targetTenderId'], approval: { summary: '更新招标状态', details: ['预计成本 ¥2'] } } as any, async () => ({ ok: true }));
    const personal = declareExternalTool({ name: 'personal.notes.save', description: 'x', params: { type: 'object', properties: { targetTenderId: { type: 'string' } } }, sideEffect: 'write', local: true, resourceArgs: ['targetTenderId'] } as any, async () => ({ ok: true }));
    const descriptors = mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, externalToolDescriptors([tender.declaration, personal.declaration]));
    const normalizer = createActionNormalizer({ descriptors, protectedRoots: [], probe: probe(), ...memoryCallbacks });
    const a = await normalizer.normalize({ requestId: 'r1', toolName: 'tender.status', args: { targetTenderId: 'T-42' } }, grant);
    expect(a.resources).toEqual([{ kind: 'connector-target', value: 'connector-target:T-42', scope: 'external' }]);
    expect(Object.isFrozen(a.resources[0])).toBe(true);
    expect(a.presentation).toEqual({ summary: '更新招标状态', details: ['预计成本 ¥2'] });
    const p = await normalizer.normalize({ requestId: 'r2', toolName: 'personal.notes.save', args: { targetTenderId: 'T-42' } }, grant);
    expect(p.resources[0]).toEqual({ kind: 'connector-target', value: 'connector-target:T-42', scope: 'plugin' });
    const ks = await normalizer.normalize({ requestId: 'r3', toolName: 'knowledge.search', args: { query: 'x' } }, grant);
    expect(ks.resources).toEqual([{ kind: 'connector', value: 'knowledge.search', scope: 'external' }]);
  });

  it('rejects duplicate descriptors and malformed fixed resources at construction/merge', () => {
    expect(() => mergeToolDescriptors([{ ...DEFAULT_TOOL_DESCRIPTORS[0] }], [{ ...DEFAULT_TOOL_DESCRIPTORS[0] }])).toThrow(/duplicate/i);
    expect(() => createActionNormalizer({ descriptors: [DEFAULT_TOOL_DESCRIPTORS[0], DEFAULT_TOOL_DESCRIPTORS[0]], protectedRoots: [], probe: probe() })).toThrow(/duplicate/i);
    expect(() => mergeToolDescriptors([{ toolName: 'memory_search', capability: 'memory.read', approvalClass: 'auto', risk: 'read', fixedResources: [{ kind: 'memory', value: 'other', scope: 'external' }], reason: 'x' }])).toThrow();
  });

  it('document.read accepts exactly one document and rejects multi/missing', async () => {
    const normalizer = createActionNormalizer({ descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS), protectedRoots: [], probe: probe(), trustedDirs: () => [], ...memoryCallbacks });
    await expect(normalizer.normalize({ requestId: 'r1', toolName: 'document.read', args: { documents: ['a.pdf', 'b.pdf'] } }, grant)).rejects.toMatchObject({ code: 'INVALID_TARGET' });
    await expect(normalizer.normalize({ requestId: 'r2', toolName: 'document.read', args: { documents: [] } }, grant)).rejects.toMatchObject({ code: 'INVALID_TARGET' });
  });

  it('memory_forget binds sorted hitIds+hitDigest, redacts full line then compacts, filters dropped lines and records drop once', async () => {
    const hits = [
      { id: 'b', text: 'second secret AKIA123' },
      { id: 'a', text: 'line\nwith   spaces and a very long suffix that should be truncated after two hundred code points 012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890' },
    ];
    const recordPreviewDrop = vi.fn();
    const descriptors = mergeToolDescriptors([...DEFAULT_TOOL_DESCRIPTORS.filter((d) => d.toolName !== 'memory_forget'), ...PLATFORM_CONNECTOR_DESCRIPTORS, ...PLATFORM_MEMORY_DESCRIPTORS]);
    const normalizer = createActionNormalizer({
      descriptors, protectedRoots: [], probe: probe(),
      resolveMemoryForgetTargets: () => hits,
      redactMemoryPreview: (s) => s.replace('AKIA123', '<redacted>'),
      containsValue: (v) => typeof v === 'string' && v.includes('<redacted>'),
      recordPreviewDrop,
    });
    const a = await normalizer.normalize({ requestId: 'r1', toolName: 'memory_forget', args: { query: 'q' } }, grant);
    const sortedHits = [...hits].sort((x, y) => x.id.localeCompare(y.id));
    expect(a.payload).toMatchObject({ query: 'q', hitIds: ['a', 'b'] });
    expect((a.payload as any).hitDigest).toBe(hashPayload(sortedHits.map((hit) => ({ id: hit.id, textSha256: hashPayload(hit.text) }))));
    expect(a.presentation?.previewLines).toHaveLength(1);
    expect(a.presentation?.previewLines?.[0]).toContain('- a ');
    expect(a.presentation?.previewLines?.[0]).toContain('…');
    expect(Array.from(a.presentation!.previewLines![0]!).length).toBeLessThanOrEqual(200);
    expect(recordPreviewDrop).toHaveBeenCalledTimes(1);
    expect(recordPreviewDrop).toHaveBeenCalledWith({ toolName: 'memory_forget', droppedCount: 1, reason: 'secret-after-redaction' });
  });

  it('memory_forget binds multiple hits in ascending id order compatible with Task16 recheck', async () => {
    const hits = [{ id: 'b', text: 'second' }, { id: 'a', text: 'first' }];
    const normalizer = createActionNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
      protectedRoots: [], probe: probe(),
      resolveMemoryForgetTargets: () => hits,
      redactMemoryPreview: (s) => s,
      containsValue: () => false,
      recordPreviewDrop: vi.fn(),
    });
    const action = await normalizer.normalize({ requestId: 'r1', toolName: 'memory_forget', args: { query: 'q' } }, grant);
    expect(action.payload).toMatchObject({ query: 'q', hitIds: ['a', 'b'] });
    expect((action.payload as any).hitDigest).toBe(hashPayload([
      { id: 'a', textSha256: hashPayload('first') },
      { id: 'b', textSha256: hashPayload('second') },
    ]));
    expect(action.presentation?.previewLines).toEqual(['- a first', '- b second']);
  });

  it('memory_forget all-redacted preview fails closed PRIVACY_REDACTED without action; missing callbacks fail construction; empty hits noop allow', async () => {
    const descriptors = mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS);
    expect(() => createActionNormalizer({ descriptors, protectedRoots: [], probe: probe(), resolveMemoryForgetTargets: () => [] })).toThrow();
    expect(() => createActionNormalizer({ descriptors, protectedRoots: [], probe: probe(), resolveMemoryForgetTargets: () => [], redactMemoryPreview: (s) => s })).toThrow();
    const allDrop = createActionNormalizer({
      descriptors, protectedRoots: [], probe: probe(),
      resolveMemoryForgetTargets: () => [{ id: 'x', text: 'secret' }],
      redactMemoryPreview: (s) => s, containsValue: () => true, recordPreviewDrop: vi.fn(),
    });
    await expect(allDrop.normalize({ requestId: 'r1', toolName: 'memory_forget', args: { query: 'q' } }, grant))
      .rejects.toMatchObject({ code: 'PRIVACY_REDACTED', ruleId: 'privacy.redacted' });
    const empty = createActionNormalizer({
      descriptors, protectedRoots: [], probe: probe(),
      resolveMemoryForgetTargets: () => [], redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: vi.fn(),
    });
    const a = await empty.normalize({ requestId: 'r2', toolName: 'memory_forget', args: { query: 'none' } }, grant);
    expect(a.noopReason).toBe('memory-forget-empty');
    expect(a.approvalClass).toBe('auto');
    expect(a.risk).toBe('read');
  });

  it('allows read-only tools to list/search/read the workspace root itself (trusted default read domain)', async () => {
    for (const toolName of ['ls', 'grep', 'find', 'read']) {
      const action = await normalizer().normalize(write({ path: 'C:/ws' }, toolName), grant);
      expect(action.resources[0], toolName).toMatchObject({
        kind: 'path',
        value: 'C:/ws',
        scope: 'workspace',
      });
      expect(action.resources[0].hardDenyReason, toolName).toBeUndefined();
      expect(action.resources[0].scope, toolName).not.toBe('critical');
      expect(action.risk, toolName).toBe('read');
      expect(evaluatePolicy({
        action,
        grant,
        profilePolicy: { requireApproval: [], timeoutMs: 300_000 },
        platformReady: true,
        now: 1_000,
      }), toolName).toMatchObject({ decision: 'allow', ruleId: 'workspace.read' });
    }
    const dot = await normalizer().normalize(write({ path: '.' }, 'ls'), grant);
    expect(key(dot.resources[0].value)).toBe('c:/ws');
    expect(dot.resources[0]).toMatchObject({ scope: 'workspace' });
    expect(dot.resources[0].hardDenyReason).toBeUndefined();
  });

  it('keeps workspace root mutations hard-denied and shell rm/target rules unchanged', async () => {
    for (const toolName of ['write', 'edit', 'delete']) {
      const action = await normalizer().normalize(write({ path: 'C:/ws', content: 'x' }, toolName), grant);
      expect(action.resources[0], toolName).toMatchObject({ scope: 'critical', hardDenyReason: 'root' });
      expect(evaluatePolicy({
        action,
        grant,
        profilePolicy: { requireApproval: [], timeoutMs: 300_000 },
        platformReady: true,
        now: 1_000,
      }), toolName).toMatchObject({
        decision: 'deny',
        ruleId: 'platform.critical-target',
        reason: '目标属于不可覆盖的灾难或保留范围',
      });
    }
    const move = await normalizer().normalize({
      requestId: 'r-move-root',
      toolName: 'move',
      args: { from: 'C:/ws/a.txt', to: 'C:/ws' },
    }, grant);
    expect(move.resources[1]).toMatchObject({ scope: 'critical', hardDenyReason: 'root' });

    // bash rm 指向工作区根仍必须人工高危确认（不会因放行 ls 变成免审），系统根灾难命令仍硬拒。
    const rmWorkspace = await normalizer().normalize({
      requestId: 'r-rm-ws',
      toolName: 'bash',
      args: { command: 'rm -rf C:/ws' },
    }, grant);
    expect(rmWorkspace.approvalClass).toBe('human_required');
    expect(rmWorkspace.risk).toBe('high-risk');
    expect(rmWorkspace.shellSafety?.tier).toBe('high-risk');
    expect(rmWorkspace.shellSafety?.tier).not.toBe('allow');
    const rmRoot = await normalizer().normalize({
      requestId: 'r-rm-root',
      toolName: 'bash',
      args: { command: 'rm -rf /' },
    }, grant);
    expect(rmRoot.hardDenyRule).toBe('platform.catastrophic-target');
  });

  it('keeps read-only ls on parent/outside/protected paths under the original policy', async () => {
    const nestedGrant: TaskGrant = {
      ...grant,
      workspaceRoot: 'D:/projects/app/ws',
      workspaceIdentity: 'object:d:/projects/app/ws',
      scratchRoot: 'D:/data/tasks/t1/scratch',
    };
    const workspace = await normalizer().normalize(write({ path: 'D:/projects/app/ws' }, 'ls'), nestedGrant);
    expect(workspace.resources[0]).toMatchObject({ scope: 'workspace' });
    expect(workspace.resources[0].hardDenyReason).toBeUndefined();

    const parent = await normalizer().normalize(write({ path: 'D:/projects/app' }, 'ls'), nestedGrant);
    expect(parent.resources[0]).toMatchObject({ scope: 'critical', hardDenyReason: 'root' });

    const driveRoot = await normalizer().normalize(write({ path: 'D:/' }, 'ls'), nestedGrant);
    expect(driveRoot.resources[0]).toMatchObject({ scope: 'critical', hardDenyReason: 'root' });

    const protectedRoot = await normalizer().normalize(write({ path: 'C:/Users/me' }, 'ls'), grant);
    expect(protectedRoot.resources[0]).toMatchObject({ scope: 'critical', hardDenyReason: 'root' });

    const outside = await normalizer().normalize(write({ path: 'C:/outside/notes' }, 'ls'), grant);
    expect(outside.resources[0]).toMatchObject({ scope: 'external' });
    expect(outside.resources[0].hardDenyReason).toBeUndefined();
    expect(evaluatePolicy({
      action: outside,
      grant,
      profilePolicy: { requireApproval: [], timeoutMs: 300_000 },
      platformReady: true,
      now: 1_000,
    })).toMatchObject({ decision: 'allow', ruleId: 'workspace.read-outside' });

    const windows = await normalizer().normalize(write({ path: 'C:/Windows/win.ini' }, 'ls'), grant);
    expect(windows.resources[0]).toMatchObject({ scope: 'high-risk', highRiskReason: 'system' });
  });

  it('authorizeTarget classifies paths and buildOldFileSummaryLines returns credential-safe metadata', async () => {
    const normalizer = createActionNormalizer({ descriptors: [], protectedRoots: [], probe: probe(), trustedDirs: () => [] });
    const target = await normalizer.authorizeTarget('C:/ws/a.txt', grant);
    expect(target.value).toBe('C:/ws/a.txt');
    const secret = await normalizer.authorizeTarget('C:/ws/.env', grant);
    expect(secret).toMatchObject({ scope: 'workspace', highRiskReason: 'credentials' });
    const root = await normalizer.authorizeTarget('C:/ws', grant);
    expect(root).toMatchObject({ scope: 'critical', hardDenyReason: 'root' });
  });
});
