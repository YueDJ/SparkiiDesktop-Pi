/**
 * Real profile-loading test for the bid-writing agent.
 *
 * The surface unit tests mock the preload API, so they can never catch a
 * profile that is missing files the platform loader requires at startup (e.g.
 * `agent/tools.yaml`, `agent/workflow.yaml`, `agent/knowledge/corpus.json`).
 * This test runs the REAL `loadProfile` against the real profile directory, so
 * a missing/!invalid file fails here instead of at Electron launch.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadProfile } from '@sparkii/config';
import { bidWritingAgentTools } from '../agents/bid-writing/agent/capabilities.js';
import { toolLabel } from '../agents/bid-writing/surface/tool-labels.js';
import { DEFAULT_TOOL_DESCRIPTORS } from '../electron/main/security/action-normalizer.js';
import { normalizeProfilePolicy } from '../electron/main/security/profile-policy.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROFILE_DIR = join(HERE, '..', 'agents', 'bid-writing');
const GENERAL_DIR = join(HERE, '..', 'agents', 'general');

describe('bid-writing profile — real platform loader', () => {
  it('satisfies every file loadProfile requires and resolves correctly', async () => {
    const p = await loadProfile(PROFILE_DIR, { allowUnsigned: true });

    // manifest
    expect(p.manifest.name).toBe('bid-writing');
    expect(p.manifest.surface?.type).toBe('custom');

    // agent/tools.yaml must match the capabilities declared in the manifest
    expect(p.agent.tools).toEqual([
      'read', 'ls', 'write', 'edit', 'delete', 'move',
      'document.read', 'knowledge.search', 'report.export',
    ]);

    // 招标文件要能被模型读进来：manifest / tools.yaml / capabilities.ts 三处对齐
    expect(p.manifest.capabilities.tools).toEqual(p.agent.tools);
    expect(bidWritingAgentTools).toEqual(p.agent.tools);
    expect(p.agent.tools).toContain('document.read');
    expect(p.agent.tools).toContain('ls');

    // agent/skills/** — 排版纪律（typography）与五个写作技能都在，且带 frontmatter description
    expect(p.agent.skills.map((s) => s.name).sort()).toEqual([
      'chapter_draft', 'diagram', 'outline', 'requirement_check', 'requirements_extract', 'typography',
    ]);
    expect(p.agent.skills.every((s) => Boolean(s.description))).toBe(true);

    // agent/prompts/system.md + agent/workflow.yaml + corpus.json all load
    expect(p.agent.prompts.system).toBeTruthy();
    expect(p.agent.workflow).toBeTruthy();
    expect(Array.isArray(p.agent.knowledge)).toBe(true);

    // ui/theme.yaml → names the platform theme source, no duplicated token file
    expect(p.ui.theme).toEqual({ source: '@sparkii/theme' });
    expect(p.ui.pages.home).toBeTruthy();

    // security policy parses
    expect(Array.isArray(p.security.roles)).toBe(true);
    expect(toolLabel('ls')).toBe('列出目录');
    for (const role of p.security.roles as Array<{ tools?: string[] }>) {
      if (Array.isArray(role.tools)) expect(role.tools).toContain('ls');
    }
  });

  it('declares the fixed workspace boundary and nothing else opts in', async () => {
    const bid = await loadProfile(PROFILE_DIR, { allowUnsigned: true });
    expect(bid.security.approval.workspaceBoundary).toBe('strict');
    expect(normalizeProfilePolicy(bid.security.approval, DEFAULT_TOOL_DESCRIPTORS))
      .toMatchObject({ workspaceBoundary: 'strict' });

    const general = await loadProfile(GENERAL_DIR, { allowUnsigned: true });
    expect(general.security.approval.workspaceBoundary).toBeUndefined();
    expect(normalizeProfilePolicy(general.security.approval, DEFAULT_TOOL_DESCRIPTORS))
      .not.toHaveProperty('workspaceBoundary');
  });
});
