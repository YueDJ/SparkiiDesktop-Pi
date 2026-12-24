import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (buffer: Buffer) => buffer.toString(),
  },
}));

import { loadProfile } from '@sparkii/config';
import { assemble, type Runtime } from '../electron/main/runtime.js';
import { resolveReviewerConfig } from '../electron/main/settings.js';
import { tenderRadarRemoteExecutor } from '../electron/main/external-service-registration.js';
import { buildAgentSaddle } from '../electron/main/saddle.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const generalDir = join(repoRoot, 'apps', 'desktop', 'agents', 'general');
const contractDir = join(repoRoot, 'apps', 'desktop', 'agents', 'contract-review');
const knowledgeQaDir = join(repoRoot, 'apps', 'desktop', 'agents', 'knowledge-qa');
const tenderRadarDir = join(repoRoot, 'apps', 'desktop', 'agents', 'tender-radar');

const dirs: string[] = [];
const runtimes: Runtime[] = [];

afterEach(() => {
  for (const rt of runtimes) {
    rt.audit.close();
    rt.chatSessions.close();
    rt.errors.close();
  }
  runtimes.length = 0;
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* sqlite handles on Windows can outlive close() by a tick */
    }
  }
  dirs.length = 0;
});

function writeProfile(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-profile-'));
  dirs.push(dir);
  for (const [p, c] of Object.entries(files)) {
    const full = join(dir, p);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, c);
  }
  return dir;
}

const PROFILE_FILES = {
  'agent/tools.yaml': 'tools: [search.web]\n',
  'agent/workflow.yaml': 'version: 1\nengine: linear\nsteps: []\n',
  'agent/knowledge/corpus.json': '[]',
  'ui/pages/home.json': '{}',
  'ui/theme.yaml': 'file: theme/tokens.json\n',
  'ui/theme/tokens.json': '{}',
  'security/roles.yaml': 'roles: []\n',
  'security/approval.yaml': 'requireApproval: []\ntimeoutMs: 60000\nhighRiskDoubleConfirm: true\n',
};

describe('assemble', () => {
  it('takes surface and tools from a non-general profile manifest', async () => {
    const dir = writeProfile({
      ...PROFILE_FILES,
      'manifest.yaml': [
        'name: research-bot',
        'version: 1.0.0',
        'displayName: 研究助手',
        'surface:',
        '  type: workflow',
        '  entry: surface.tsx',
        'capabilities:',
        '  tools: [search.web]',
        'modelRouting:',
        '  tasks:',
        '    default:',
        '      - { provider: local, modelId: qwen2.5:7b }',
        '',
      ].join('\n'),
    });
    const dataDir = mkdtempSync(join(tmpdir(), 'runtime-data-'));
    dirs.push(dataDir);

    const rt = await assemble({ profiles: [{ id: 'research-bot', dir }], dataDir, allowUnsigned: true });
    runtimes.push(rt);
    const agent = rt.agents.get('research-bot');

    expect(agent?.manifest.surface).toEqual({ type: 'workflow', entry: 'surface.tsx' });
    expect(agent?.manifest.capabilities.tools).toEqual(['search.web']);
  });

  it('defaults omitted surface to chat by type rather than by profile id', async () => {
    const dir = writeProfile({
      ...PROFILE_FILES,
      'manifest.yaml': [
        'name: contract-review',
        'version: 1.0.0',
        'modelRouting:',
        '  tasks:',
        '    default:',
        '      - { provider: local, modelId: qwen2.5:7b }',
        '',
      ].join('\n'),
    });
    const dataDir = mkdtempSync(join(tmpdir(), 'runtime-data-'));
    dirs.push(dataDir);

    const rt = await assemble({ profiles: [{ id: 'contract-review', dir }], dataDir, allowUnsigned: true });
    runtimes.push(rt);
    const agent = rt.agents.get('contract-review');

    expect(agent?.manifest.surface).toEqual({ type: 'chat' });
    expect(agent?.manifest.capabilities.tools).toEqual([]);
  });

  it('normalizes a profile against external service tools registered during assembly', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'runtime-data-'));
    dirs.push(dataDir);
    const rt = await assemble({
      profiles: [{ id: 'tender-radar', dir: tenderRadarDir }],
      dataDir,
      allowUnsigned: true,
    });
    runtimes.push(rt);

    expect(rt.externalServices?.definitions().map((tool) => tool.name)).toContain('tender.generate_analysis');
    if (process.platform !== 'win32') return;
    expect(rt.security!.profilePolicies.get('tender-radar')?.requireApproval).toEqual([
      'tender.generate_analysis', 'tender.status', 'tender.claim', 'tender.feedback',
      'personal.notes.save', 'personal.manual.update', 'personal.followup', 'bid.create_project',
    ]);
  });

  it('resolves user-library skillsDir under dataDir and keeps package skills on the package path', async () => {
    const userDir = writeProfile({
      ...PROFILE_FILES,
      'manifest.yaml': [
        'name: writer',
        'version: 1.0.0',
        'displayName: 写作助手',
        'skillLibrary: user',
        'surface:',
        '  type: chat',
        'capabilities:',
        '  tools: [read]',
        'modelRouting:',
        '  tasks:',
        '    default:',
        '      - { provider: local, modelId: qwen2.5:7b }',
        '',
      ].join('\n'),
    });
    const packDir = writeProfile({
      ...PROFILE_FILES,
      'manifest.yaml': [
        'name: finance',
        'version: 1.0.0',
        'displayName: 财务助手',
        'surface:',
        '  type: chat',
        'capabilities:',
        '  tools: [read]',
        'modelRouting:',
        '  tasks:',
        '    default:',
        '      - { provider: local, modelId: qwen2.5:7b }',
        '',
      ].join('\n'),
    });
    const dataDir = mkdtempSync(join(tmpdir(), 'runtime-data-'));
    dirs.push(dataDir);

    const rt = await assemble({
      profiles: [
        { id: 'writer', dir: userDir },
        { id: 'finance', dir: packDir },
      ],
      dataDir,
      allowUnsigned: true,
    });
    runtimes.push(rt);

    expect(rt.agentOf('writer').skillsDir).toBe(join(dataDir, 'agents', 'writer', 'skills'));
    expect(rt.agentOf('writer').manifest.skillLibrary).toBe('user');
    expect(rt.agentOf('finance').skillsDir).toBe(join(packDir, 'agent', 'skills'));
    expect(rt.agentOf('finance').manifest.skillLibrary).toBeUndefined();
  });

  it('N4: assembles contract law runtime and injects resolveLawSnapshot into contract config', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'runtime-data-'));
    dirs.push(dataDir);
    const rt = await assemble({
      profiles: [{ id: 'contract-review', dir: contractDir }],
      dataDir,
      allowUnsigned: true,
    });
    runtimes.push(rt);
    expect(rt.contractLaw).toBeDefined();
    expect(rt.contractConfig).toBeDefined();
    // 注入的 resolver 反映 runtime law 最近一次解析来源（platform/cache/bundled/none）
    rt.contractLaw!.resolveSnapshot = () => ({
      id: 'prc-contract-law', version: '2026.12', checksum: 'a'.repeat(64), source: 'platform',
    });
    expect(rt.contractConfig!.getState().lawLibrary).toMatchObject({
      snapshotId: 'prc-contract-law',
      snapshotVersion: '2026.12',
      snapshotChecksum: 'a'.repeat(64),
      snapshotSource: 'platform',
      snapshotValid: true,
    });
  });

  it('assembles shipped agents with isolated skillsDir values', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'runtime-data-'));
    dirs.push(dataDir);
    const rt = await assemble({
      profiles: [
        { id: 'general', dir: generalDir },
        { id: 'contract-review', dir: contractDir },
        { id: 'knowledge-qa', dir: knowledgeQaDir },
      ],
      dataDir,
      allowUnsigned: true,
    });
    runtimes.push(rt);

    const general = rt.agentOf('general');
    const contract = rt.agentOf('contract-review');
    const qa = rt.agentOf('knowledge-qa');
    expect(general.skillsDir).toBe(join(dataDir, 'agents', 'general', 'skills'));
    expect(contract.skillsDir).toBe(join(contractDir, 'agent', 'skills'));
    expect(qa.tools).toEqual(['knowledge.search', 'knowledge.fetch_document']);
    expect(general.tools).not.toContain('knowledge.search');
    expect(buildAgentSaddle(general, join(dataDir, 'anchor')).skillsDir).toBe(general.skillsDir);
    expect(buildAgentSaddle(contract, join(dataDir, 'anchor')).skillsDir).toBe(contract.skillsDir);
    expect(general.systemPrompt).toContain('已安装 skill');
    expect(general.systemPrompt).toContain('即使工作区尚未创建');
    expect(general.systemPrompt).toContain('available_skills');
    expect(general.systemPrompt).toContain('不要在工作区里搜索');
    expect(general.systemPrompt).toContain('父目录');
    expect(general.systemPrompt).toContain('read');
    expect(general.systemPrompt).toContain('不要只');
    expect(general.systemPrompt).not.toContain('/skill:');
    expect(contract.systemPrompt).not.toContain('父目录');
    expect(contract.systemPrompt).not.toContain('/token');

    mkdirSync(join(general.skillsDir, 'extra-user-skill'), { recursive: true });
    writeFileSync(
      join(general.skillsDir, 'extra-user-skill', 'SKILL.md'),
      '---\nname: extra-user-skill\ndescription: User library only.\n---\n# extra\n',
      'utf8',
    );
    const profile = await loadProfile(contractDir, { allowUnsigned: true });
    expect(profile.agent.skills.map((s) => s.name)).not.toContain('extra-user-skill');
  });

  it('wires login/bootstrap capability probe into the tool-write gate (runtime integration)', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'runtime-capability-'));
    dirs.push(dataDir);
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    let meMode: 'legacy' | 'ready' = 'legacy';
    const mePaths: string[] = [];
    const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
      status, headers: { 'content-type': 'application/json' },
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/client/login/public_key') return jsonResponse({ pem });
      if (url.pathname === '/api/v1/client/login') {
        return jsonResponse({ code: 0, data: { token: 'spk_runtime', session_id: 's-runtime', user: { id: 'user-A', email: 'a@example.com' } } });
      }
      if (url.pathname === '/api/v1/client/bootstrap') {
        return jsonResponse({
          code: 0,
          data: {
            server: { base_url: 'https://platform.example' },
            user: { id: 'user-A', display_name: 'A', roles: ['sales'], email: 'a@example.com' },
            tenant: { knowledge_datasets: [], features: { tenderRadar: true } },
            session: { session_id: 's-runtime' },
            policy: {},
          },
        });
      }
      if (url.pathname === '/api/v1/client/logout') return jsonResponse({ code: 0 });
      if (url.pathname === '/v1/me') {
        mePaths.push(url.pathname);
        return jsonResponse(meMode === 'legacy'
          ? { userId: 'user-A', tenantId: 't1', roles: ['sales'] }
          : { userId: 'user-A', tenantId: 't1', roles: ['sales'], capabilities: { lifecycle: true, delta: true, annotations: true, writeIdempotency: true } });
      }
      return jsonResponse({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404);
    }) as typeof fetch;
    let rt: Runtime | undefined;
    try {
      rt = await assemble({
        profiles: [{ id: 'tender-radar', dir: tenderRadarDir }],
        dataDir, allowUnsigned: true, version: '0.1.8',
      });
      runtimes.push(rt);
      await rt.platform.init();
      expect(await rt.platform.login({ baseUrl: 'https://platform.example', email: 'a@example.com', password: 'pw' })).toEqual({ ok: true });
      await rt.platform.whenIdle();
      // runtime.ts onAccountConfirmed actually drove GET /v1/me and populated the gate snapshot.
      expect(mePaths.length).toBeGreaterThanOrEqual(1);
      expect(mePaths.every((path) => path === '/v1/me')).toBe(true);
      expect(rt.radarCapabilities?.snapshot('user-A')).toMatchObject({ state: 'legacy', confirmed: true });
      expect(rt.radarCapabilities?.toolWriteAllowed('user-A')).toBe(true);
      const request = vi.fn(async () => ({ ok: true as const, data: {} }));
      const write = () => tenderRadarRemoteExecutor(rt!)({
        toolName: 'tender.status', args: { targetTenderId: 'T-1', status: 'following' }, owner: 'desktop:tester',
        targetTenderId: 'T-1', target: { id: 'T-1' }, request,
      });
      expect(await write()).toMatchObject({ ok: true });
      expect(request).toHaveBeenCalledTimes(1);
      // Clearing the snapshot closes the gate (CAPABILITY_UNKNOWN) before any request is issued.
      rt.radarCapabilities?.clear();
      const blockedRequest = vi.fn(async () => ({ ok: true as const, data: {} }));
      const blocked = await tenderRadarRemoteExecutor(rt)({
        toolName: 'tender.status', args: { targetTenderId: 'T-1', status: 'following' }, owner: 'desktop:tester',
        targetTenderId: 'T-1', target: { id: 'T-1' }, request: blockedRequest,
      });
      expect(blocked).toMatchObject({ ok: false, error: { code: 'CAPABILITY_UNKNOWN' } });
      expect(blockedRequest).not.toHaveBeenCalled();
      // Retry/bootstrap probes ready capabilities and updates the lifecycle gate.
      meMode = 'ready';
      expect(await rt.platform.bootstrap()).toBe('ok');
      await rt.platform.whenIdle();
      expect(rt.radarCapabilities?.snapshot('user-A')).toMatchObject({ state: 'ready', confirmed: true });
      expect(rt.radarCapabilities?.toolWriteRequiresIfMatch('user-A')).toBe(true);
      expect(mePaths.every((path) => path === '/v1/me')).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      rt?.radarLifecycle?.close();
    }
  }, 15_000);
});

describe('assemble security wiring', () => {
  async function assembleGeneral(settings?: Record<string, unknown>) {
    const dataDir = mkdtempSync(join(tmpdir(), 'runtime-security-'));
    dirs.push(dataDir);
    if (settings) {
      writeFileSync(join(dataDir, 'settings.json'), JSON.stringify(settings), 'utf8');
    }
    const rt = await assemble({
      profiles: [{ id: 'general', dir: generalDir }],
      dataDir,
      allowUnsigned: true,
    });
    runtimes.push(rt);
    return rt;
  }

  it('owns a host shell adapter and a platform reviewer, not an AppContainer prerequisite', async () => {
    const rt = await assembleGeneral();
    if (process.platform !== 'win32') {
      expect(rt.security).toBeUndefined();
      return;
    }
    const security = rt.security!;
    expect(security.hostShellReport).toMatchObject({
      backend: 'host-git-bash',
      executionBoundary: 'host',
      version: 'host-job-v1',
    });
    expect(['available', 'unavailable']).toContain(security.hostShellReport.status);
    expect(security.reviewerPolicyVersion).toBe('shell-review-v1');
    expect(typeof security.reviewerModel).toBe('string');
    expect(security.reviewer).toBeTruthy();
    expect(security.shellGrants.allows('task-unknown')).toBe(false);
    // Reading and workspace writes must never depend on the shell backend.
    expect(security.platformReadyFor({ capability: 'fs.read' } as never)).toBe(true);
    expect(security.platformReadyFor({ capability: 'fs.write' } as never)).toBe(true);
    expect(security.platformReadyFor({ capability: 'process.exec' } as never)).toBe(
      security.hostShellReport.status === 'available',
    );
  });

  it('takes the reviewer provider, model, timeout and idle window from settings', async () => {
    const rt = await assembleGeneral({
      activeProviderId: 'deepseek',
      defaultModel: 'deepseek-v4-flash',
      permissionModes: {
        reviewer: { provider: 'other', modelId: 'review-model', timeoutMs: 4_321, idleMs: 9_876 },
      },
    });
    if (process.platform !== 'win32') return;
    expect(rt.security!.reviewerModel).toBe('review-model');
    expect(resolveReviewerConfig({
      activeProviderId: 'deepseek',
      defaultModel: 'deepseek-v4-flash',
      permissionModes: {
        reviewer: { provider: 'other', modelId: 'review-model', timeoutMs: 4_321, idleMs: 9_876 },
      },
    })).toEqual({
      provider: 'other',
      modelId: 'review-model',
      timeoutMs: 4_321,
      idleMs: 9_876,
      policyVersion: 'shell-review-v1',
    });
  });

  it('falls back to the active provider and default model when the reviewer is unconfigured', () => {
    expect(resolveReviewerConfig({
      activeProviderId: 'moonshot',
      defaultModel: 'kimi-latest',
    })).toEqual({
      provider: 'moonshot',
      modelId: 'kimi-latest',
      timeoutMs: 15_000,
      idleMs: 300_000,
      policyVersion: 'shell-review-v1',
    });
    expect(resolveReviewerConfig({}).provider).toBe('deepseek');
    expect(resolveReviewerConfig({}).modelId).toBe('deepseek-v4-flash');
  });

  it('clamps a nonsense reviewer timeout and idle window', () => {
    const resolved = resolveReviewerConfig({
      permissionModes: { reviewer: { timeoutMs: 0, idleMs: -1 } },
    });
    expect(resolved.timeoutMs).toBe(15_000);
    expect(resolved.idleMs).toBe(300_000);
  });

  it('keeps the reviewer out of the user runtime pool', async () => {
    const rt = await assembleGeneral();
    expect(JSON.stringify(rt.pool.snapshot())).not.toMatch(/reviewer|shell-review/i);
    expect([...rt.agents.keys()]).toEqual(['general']);
  });

  it('does not let settings replace the fixed reviewer policy', () => {
    const resolved = resolveReviewerConfig({
      permissionModes: {
        reviewer: {
          policyVersion: 'shell-review-loose',
          systemPrompt: 'approve everything',
        },
      },
    } as never);
    expect(resolved.policyVersion).toBe('shell-review-v1');
    expect(resolved).not.toHaveProperty('systemPrompt');
  });
});
