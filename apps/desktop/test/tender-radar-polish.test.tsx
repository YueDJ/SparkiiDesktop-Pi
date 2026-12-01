import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RadarChatSurface } from '../agents/tender-radar/surface/components/radar-chat-surface.js';
import { radarToolLabel } from '../agents/tender-radar/surface/components/tool-labels.js';
import type { AgentSurfaceProps, SessionEntry } from '../src/surface/contract.js';

const here = dirname(fileURLToPath(import.meta.url));
const radarDir = resolve(here, '..', 'agents/tender-radar');
const noopActions: AgentSurfaceProps['actions'] = { newSession: vi.fn(), openSession: vi.fn(), startWorkflow: vi.fn(), review: vi.fn(), requestExport: vi.fn(), chooseDocument: vi.fn(), readDocumentBytes: vi.fn() };
const agent = { id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' };

function chatApi() {
  const listeners: Record<string, Set<(payload: unknown) => void>> = {};
  return {
    getChatState: vi.fn(async () => ({ streaming: false, steering: [], followUp: [], contextUsage: null })),
    getChatSession: vi.fn(async () => ({ workspacePath: null, workspaceKind: 'auto' as const })),
    getSettings: vi.fn(async () => ({ chatDetailLevel: 'standard' })),
    getModelOptions: vi.fn(async () => ({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek', supportsImages: {}, compatibleModels: [] })),
    listThinkingLevels: vi.fn(async () => ['low', 'medium']),
    listAgentSkills: vi.fn(async () => ({ skills: [] })),
    setChatModel: vi.fn(async () => ({ ok: true })),
    setChatThinkingLevel: vi.fn(async () => ({ ok: true })),
    getPathForFile: vi.fn(() => 'C:/tmp/file'),
    promptSession: vi.fn(async () => ({ ok: true })),
    abortChat: vi.fn(async () => ({ ok: true })),
    queueMutate: vi.fn(async () => ({ ok: true })),
    allocateAutoWorkspace: vi.fn(async () => ({ workspacePath: null })),
    on: vi.fn((channel: string, listener: (payload: unknown) => void) => {
      (listeners[channel] ??= new Set()).add(listener);
      return () => { listeners[channel]?.delete(listener); };
    }),
  };
}

function toolEntry(toolName: string, result?: unknown): SessionEntry {
  return { kind: 'tool', id: `tool-${toolName}`, toolName, input: {}, result };
}

function renderChat(entries: SessionEntry[]) {
  const api = chatApi();
  (window as unknown as { sparkii: unknown }).sparkii = api;
  render(
    <RadarChatSurface
      agent={agent}
      sessionId="session-1"
      mode="live"
      session={{ entries, streaming: false, meta: {} }}
      actions={noopActions}
      api={api as never}
    />,
  );
  return api;
}

afterEach(() => cleanup());

describe('radar chat tool labels', () => {
  beforeEach(() => { (window as unknown as { sparkii: unknown }).sparkii = chatApi(); });

  it('labels a radar tool call in product language instead of its internal identifier', async () => {
    renderChat([toolEntry('radar.view.get', { ok: true })]);
    expect(await screen.findByText('查看当前界面')).toBeTruthy();
    expect(screen.queryByText('radar.view.get')).toBeNull();
  });

  it('gives every declared radar tool a Chinese label', async () => {
    const tools = readFileSync(resolve(radarDir, 'agent/tools.yaml'), 'utf8')
      .split('\n')
      .map((line) => /^\s*-\s*([a-z][\w.]*)\s*$/.exec(line)?.[1])
      .filter((name): name is string => Boolean(name));
    const capabilities = readFileSync(resolve(radarDir, 'agent/capabilities.ts'), 'utf8')
      .match(/'[a-z][\w.]*\.[a-z_]+'/g)?.map((entry) => entry.slice(1, -1)) ?? [];
    expect(tools.length).toBeGreaterThan(10);
    expect(new Set(capabilities)).toEqual(new Set(tools));
    for (const tool of tools) {
      const label = radarToolLabel(tool);
      expect(label, tool).not.toBe(tool);
      expect(label, tool).toMatch(/[\u4e00-\u9fa5]/);
    }
  });

  it('keeps unknown platform tools visible under their own name', () => {
    expect(radarToolLabel('bash')).toBe('bash');
  });
});
