import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuditExporter } from '../src/audit/audit-export.js';
import { App } from '../src/App.js';

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as unknown as { sparkii?: unknown }).sparkii;
});

const AUDIT_ROWS = [
  { id: 'a1', ts: 5000, actor: 'admin', action: 'tool.read.doc-a', sessionId: 's-a', agentId: 'bid-writing', agentName: '标书写作' },
  { id: 'a2', ts: 4000, actor: 'admin', action: 'report.export.two', decision: 'denied', sessionId: 's-b', agentId: 'contract-review', agentName: '合同审核' },
];

function appApi() {
  const listeners: Record<string, Set<(payload: any) => void>> = {};
  return {
    on: vi.fn((channel: string, callback: (payload: any) => void) => {
      (listeners[channel] ??= new Set()).add(callback);
      return () => { listeners[channel]?.delete(callback); };
    }),
    getLocalSubject: vi.fn().mockResolvedValue({ userId: 'admin', roles: ['admin', 'reviewer'] }),
    getProfile: vi.fn().mockResolvedValue({ pages: {} }),
    listPendingApprovals: vi.fn().mockResolvedValue([]),
    listErrors: vi.fn().mockResolvedValue([]),
    appendError: vi.fn().mockResolvedValue({ id: 'e', message: '', source: '', createdAt: 0, read: false }),
    clearError: vi.fn().mockResolvedValue({ ok: true }),
    clearErrors: vi.fn().mockResolvedValue({ ok: true }),
    markAllErrorsRead: vi.fn().mockResolvedValue({ ok: true }),
    listAgents: vi.fn().mockResolvedValue([
      { id: 'general', name: '通用智能体', surfaceType: 'chat' },
      { id: 'contract-review', name: '合同审核智能体', surfaceType: 'workflow' },
    ]),
    chooseDocument: vi.fn().mockResolvedValue({}),
    readDocumentBytes: vi.fn().mockResolvedValue({ error: 'denied' }),
    workspaceRead: vi.fn().mockResolvedValue({ ok: false }),
    listChatSessions: vi.fn().mockResolvedValue([]),
    getChatSession: vi.fn().mockResolvedValue({ workspacePath: 'C:/ws', workspaceKind: 'auto' }),
    openChatSession: vi.fn().mockResolvedValue({ entries: [], streamingMessage: null, streaming: false }),
    getChatState: vi.fn().mockResolvedValue({ streaming: false, steering: [], followUp: [] }),
    getSettings: vi.fn().mockResolvedValue({ chatDetailLevel: 'standard' }),
    getModelOptions: vi.fn().mockResolvedValue({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek' }),
    allocateAutoWorkspace: vi.fn().mockResolvedValue({ workspacePath: 'C:/ws' }),
    chooseWorkspace: vi.fn().mockResolvedValue({}),
    promptSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 'g1', behavior: 'prompt' }),
    abortChat: vi.fn().mockResolvedValue({ ok: true, cleared: { steering: [], followUp: [] } }),
    queueMutate: vi.fn().mockResolvedValue({ ok: true, steering: [], followUp: [] }),
    setChatTitle: vi.fn().mockResolvedValue({ ok: true }),
    completeText: vi.fn().mockResolvedValue({ ok: false }),
    deleteChatSession: vi.fn().mockResolvedValue({ ok: true }),
    decideApproval: vi.fn(),
    queryAudit: vi.fn(async () => AUDIT_ROWS),
    diagnostics: vi.fn(async () => ({ audit: 'DIAGNOSTICS_AUDIT_SHOULD_NOT_BE_USED', logs: 'DIAGNOSTICS_LOG_SHOULD_NOT_BE_USED' })),
  };
}

describe('audit export', () => {
  it('downloads exactly the filtered jsonl passed by AuditView', () => {
    const download = vi.fn();
    const exportAudit = createAuditExporter(download, () => new Date('2026-12-24T08:00:00.000Z'));
    const filtered = '{"id":"1","actor":"agent-a","decision":"denied"}\n';
    exportAudit(filtered);
    expect(download).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledWith('sparkii-audit-2026-12-24.jsonl', filtered);
  });

  it('App audit export path never calls api.diagnostics()', () => {
    const source = readFileSync(join(SRC_DIR, 'App.tsx'), 'utf8');
    expect(source).not.toContain('api.diagnostics()');
    expect(source).toContain('createAuditExporter(downloadText)');
  });

  it('wires App audit export through the filtered JSONL and download without calling diagnostics', async () => {
    const api = appApi();
    (window as unknown as { sparkii: unknown }).sparkii = api;
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:audit-export');
    const revokeObjectURL = vi.fn();
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    try {
      render(createElement(App));
      await screen.findByTestId('home-greeting');
      fireEvent.click(screen.getByRole('button', { name: '账号' }));
      fireEvent.click(within(screen.getByRole('dialog', { name: '账号' })).getByRole('button', { name: /^设置/ }));
      fireEvent.click(await screen.findByRole('button', { name: '审计' }));
      await screen.findByText('tool.read.doc-a');

      fireEvent.click(screen.getByRole('combobox', { name: '智能体' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /合同审核/ }));
      fireEvent.click(screen.getByRole('combobox', { name: '结果' }));
      fireEvent.click(screen.getByRole('menuitem', { name: '未执行' }));
      await screen.findByText('report.export.two');

      fireEvent.click(screen.getByRole('button', { name: '导出' }));
      await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
      const blob = createObjectURL.mock.calls[0][0];
      const exported = await blob.text();
      const lines = exported.split('\n').filter(Boolean);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0])).toMatchObject({ action: 'report.export.two', decision: 'denied' });
      expect(exported).not.toContain('tool.read.doc-a');
      expect(exported).not.toContain('agentId');
      expect(exported).not.toContain('agentName');
      expect(exported).not.toContain('DIAGNOSTICS_');
      expect(api.diagnostics).not.toHaveBeenCalled();
      expect(click).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:audit-export');
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  });
});
