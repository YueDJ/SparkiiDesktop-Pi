// @vitest-environment node
// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { AuditStore, ApprovalGate } from '@sparkii/approval';
import { loadProfile } from '@sparkii/config';
import { Rbac } from '@sparkii/identity';
import { TENDER_RADAR_TOOL_DECLARATIONS } from '@sparkii/connectors';
import { resolveToolDefinitions } from '../../../packages/agent-host/src/tool-registry.js';
import type { AgentRuntime } from '../electron/main/agent-registry.js';
import { buildAgentSaddle } from '../electron/main/saddle.js';

const agentDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'agents', 'tender-radar');
const expectedTools = [
  'tender.search', 'tender.get', 'analysis.get', 'news.list', 'sources.health',
  'knowledge.search', 'tender.generate_analysis', 'tender.claim', 'tender.status', 'tender.feedback',
  'personal.notes.get', 'personal.notes.save', 'personal.manual.update', 'personal.followup', 'radar.view.get', 'bid.create_project',
];

describe('tender-radar profile registration', () => {
  it('loads the complete custom profile and declares only executable tools', async () => {
    const profile = await loadProfile(agentDir, { allowUnsigned: true });

    expect(profile.manifest.surface).toEqual({ type: 'custom', entry: 'surface/index.tsx', projectScoped: false });
    expect(profile.manifest.memory).toEqual({ enabled: false });
    expect(profile.manifest.capabilities?.tools).toEqual(expectedTools);
    expect(profile.agent.tools).toEqual(expectedTools);
    expect(profile.agent.workflow).toEqual({ version: 1, engine: 'linear', steps: [] });
    expect(profile.ui.theme).toEqual({ file: 'theme/tokens.json' });
    expect(profile.agent.knowledge.length).toBeGreaterThan(0);
    expect(profile.agent.prompts.system).toContain('数据边界');
    expect(TENDER_RADAR_TOOL_DECLARATIONS.find((tool) => tool.name === 'tender.generate_analysis')?.approval).toEqual({
      summary: '生成团队详评',
      details: ['预计成本 ¥2 · 约 1–3 分钟 · 缓存优先', '额度已用尽时继续生成可能产生超额费用'],
    });
  });

  it('carries the declared tools through the real saddle and child registry', async () => {
    const profile = await loadProfile(agentDir, { allowUnsigned: true });
    const agent: AgentRuntime = {
      id: 'tender-radar',
      dir: agentDir,
      tools: profile.agent.tools,
      skillsDir: join(agentDir, 'agent', 'skills'),
      systemPrompt: profile.agent.prompts.system,
      manifest: {
        id: 'tender-radar',
        version: profile.manifest.version,
        surface: profile.manifest.surface!,
        capabilities: profile.manifest.capabilities!,
        memory: profile.manifest.memory,
      },
    };
    const saddle = buildAgentSaddle(agent, join(agentDir, 'anchor'), undefined, undefined, undefined, undefined, false, [...TENDER_RADAR_TOOL_DECLARATIONS]);
    const definitions = resolveToolDefinitions(saddle.tools, {
      cwd: saddle.cwd,
      workspaceRoot: saddle.workspaceRoot,
      skillsDir: saddle.skillsDir,
      extraTools: saddle.extraTools,
      propose: vi.fn(async () => { throw new Error('not used by read registration'); }),
    });

    expect(saddle.workspaceRoot).toBeUndefined();
    expect(saddle.tools).toEqual(expectedTools);
    expect(definitions.map((definition) => definition.name)).toEqual(expectedTools.map((name) => name.replace(/\./g, '_')));
  });

  it('keeps shared writes and expensive analysis behind a sales confirmation card', async () => {
    const profile = await loadProfile(agentDir, { allowUnsigned: true });
    const sales = new Rbac(profile.security.roles);
    const admin = new Rbac(profile.security.roles);

    expect(profile.security.approval.requireApproval).toEqual(['tender.generate_analysis', 'tender.status', 'tender.claim', 'tender.feedback', 'personal.notes.save', 'personal.manual.update', 'personal.followup', 'bid.create_project']);
    expect(profile.security.approval.allowedPermissionModes).toEqual(['ask']);
    expect(sales.canApprove({ userId: 'sales-1', roles: ['sales'] }, 'write')).toBe(true);
    expect(sales.canApprove({ userId: 'sales-1', roles: ['sales'] }, 'high-risk')).toBe(true);
    expect(admin.canApprove({ userId: 'admin-1', roles: ['admin'] }, 'high-risk')).toBe(true);

    const auditDir = mkdtempSync(join(tmpdir(), 'tender-radar-profile-'));
    const audit = new AuditStore(join(auditDir, 'audit.db'));
    try {
      const gate = new ApprovalGate({ audit });
      gate.configureProfile('tender-radar', { policy: profile.security.approval, rbac: sales });
      const proposal = await gate.submit({
        requestId: 'sales-generate-1',
        toolName: 'tender.generate_analysis',
        targetSystem: 'tender-radar',
        summary: '生成团队详评',
        payload: { targetTenderId: 'T-1', analysisType: 'team' },
        risk: 'high-risk',
      }, { profileId: 'tender-radar', sessionId: 's1', actor: 'sales-1' });
      const decided = await gate.decide(proposal.id, { userId: 'sales-1', roles: ['sales'] }, true);
      expect(decided.status).toBe('approved');
    } finally {
      audit.close();
      rmSync(auditDir, { recursive: true, force: true });
    }
  });
});
