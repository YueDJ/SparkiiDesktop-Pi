import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, waitFor, cleanup, act, screen, fireEvent } from '@testing-library/react';
import GeneralAgentSurface from '../agents/general/surface/index.js';
import { placeholderOf, shortTitlePrompt } from '../agents/general/surface/title.js';
import type { AgentSession } from '../src/surface/contract.js';
import { ApprovalInboxProvider } from '../src/trust/ApprovalInbox.js';

afterEach(() => {
  cleanup();
  delete (window as any).sparkii;
});

function makeApi(over: Record<string, unknown> = {}) {
  return {
    on: vi.fn(() => () => {}),
    listPendingApprovals: vi.fn().mockResolvedValue([]),
    decideApproval: vi.fn().mockResolvedValue({}),
    openChatSession: vi.fn().mockResolvedValue({ entries: [], streamingMessage: null, streaming: false }),
    getChatSession: vi.fn().mockResolvedValue({}),
    getChatState: vi.fn().mockResolvedValue({ streaming: false, steering: [], followUp: [] }),
    promptSession: vi.fn().mockResolvedValue({ ok: true }),
    abortChat: vi.fn().mockResolvedValue({ ok: true, cleared: { steering: [], followUp: [] } }),
    queueMutate: vi.fn().mockResolvedValue({ ok: true }),
    setChatModel: vi.fn().mockResolvedValue({ ok: true }),
    setChatThinkingLevel: vi.fn().mockResolvedValue({ ok: true }),
    listThinkingLevels: vi.fn().mockResolvedValue(['off', 'medium', 'high']),
    setChatWorkspace: vi.fn().mockResolvedValue({ ok: true }),
    chooseWorkspace: vi.fn().mockResolvedValue({}),
    allocateAutoWorkspace: vi.fn().mockResolvedValue({ workspacePath: 'C:/ws' }),
    getModelOptions: vi.fn().mockResolvedValue({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek' }),
    getSettings: vi.fn().mockResolvedValue({ chatDetailLevel: 'standard' }),
    setChatTitle: vi.fn().mockResolvedValue({ ok: true }),
    completeText: vi.fn().mockResolvedValue({ ok: false }),
    ...over,
  };
}

const actions = {
  newSession: vi.fn(),
  openSession: vi.fn(),
  startWorkflow: vi.fn(),
  review: vi.fn(),
  requestExport: vi.fn(),
  chooseDocument: vi.fn().mockResolvedValue({}),
  readDocumentBytes: vi.fn().mockResolvedValue({ error: 'denied' }),
};

function session(entries: AgentSession['entries']): AgentSession {
  return { entries, streaming: false, meta: {} };
}

function renderGeneral(opts: {
  api: ReturnType<typeof makeApi>;
  sessionId?: string | null;
  title?: string;
  entries?: AgentSession['entries'];
}) {
  return render(
    <ApprovalInboxProvider api={opts.api as any}>
      <GeneralAgentSurface
        agent={{ id: 'general', name: '通用智能体', surfaceType: 'chat' }}
        sessionId={opts.sessionId === undefined ? 'g1' : opts.sessionId}
        mode="live"
        session={session(opts.entries ?? [])}
        actions={actions}
        title={opts.title}
        api={opts.api as any}
      />
    </ApprovalInboxProvider>,
  );
}

describe('GeneralAgentSurface titles', () => {
  it('publishes a placeholder from promptSession when the viewport never receives the id', async () => {
    const api = makeApi({
      promptSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 'g-left' }),
    });
    render(
      <ApprovalInboxProvider api={api as any}>
        <GeneralAgentSurface
          agent={{ id: 'general', name: '通用智能体', surfaceType: 'chat' }}
          sessionId={null}
          mode="live"
          draft
          session={{ entries: [], streaming: false, meta: {} }}
          actions={actions}
          api={api as any}
        />
      </ApprovalInboxProvider>,
    );
    const input = await screen.findByTestId('composer-input');
    fireEvent.change(input, { target: { value: '你好世界' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.promptSession).toHaveBeenCalled());
    await waitFor(() => expect(api.setChatTitle).toHaveBeenCalledWith('g-left', '你好世界', 'agent'));
    expect(actions.openSession).toHaveBeenCalledWith('g-left');
  });

  it('publishes a placeholder title from the first user message', async () => {
    const api = makeApi();
    renderGeneral({
      api,
      entries: [{ kind: 'message', id: 'u1', role: 'user', text: '你好', streaming: false }],
    });
    await waitFor(() => expect(api.setChatTitle).toHaveBeenCalledWith('g1', '你好', 'agent'));
    expect(api.completeText).not.toHaveBeenCalled();
  });

  it('asks for a short title after the first assistant reply while the placeholder is still showing', async () => {
    const api = makeApi({
      completeText: vi.fn().mockResolvedValue({ ok: true, text: '违约责任条款修改' }),
    });
    const userText = '帮我看看这份合同的违约责任条款怎么改';
    const assistantText = '建议把赔偿上限写清楚';
    renderGeneral({
      api,
      title: placeholderOf(userText),
      entries: [
        { kind: 'message', id: 'u1', role: 'user', text: userText, streaming: false },
        { kind: 'message', id: 'a1', role: 'assistant', text: assistantText, streaming: false },
      ],
    });
    await waitFor(() => expect(api.completeText).toHaveBeenCalledWith('g1', shortTitlePrompt(userText, assistantText)));
    await waitFor(() => expect(api.setChatTitle).toHaveBeenCalledWith('g1', '违约责任条款修改', 'agent'));
  });

  it('truncates a completed short title to 20 characters', async () => {
    const long = '这是一个非常非常长的短名应该被截断到二十个字以外';
    const api = makeApi({
      completeText: vi.fn().mockResolvedValue({ ok: true, text: long }),
    });
    renderGeneral({
      api,
      title: '你好',
      entries: [
        { kind: 'message', id: 'u1', role: 'user', text: '你好', streaming: false },
        { kind: 'message', id: 'a1', role: 'assistant', text: '在的', streaming: false },
      ],
    });
    await waitFor(() => expect(api.setChatTitle).toHaveBeenCalledWith('g1', long.slice(0, 20), 'agent'));
  });

  it('does not complete or rename when the user already changed the title', async () => {
    const api = makeApi({
      completeText: vi.fn().mockResolvedValue({ ok: true, text: '不该用' }),
    });
    renderGeneral({
      api,
      title: '用户改的',
      entries: [
        { kind: 'message', id: 'u1', role: 'user', text: '你好', streaming: false },
        { kind: 'message', id: 'a1', role: 'assistant', text: '在的', streaming: false },
      ],
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
    expect(api.completeText).not.toHaveBeenCalled();
    expect(api.setChatTitle).not.toHaveBeenCalled();
  });

  it('keeps the placeholder when completeText fails', async () => {
    const api = makeApi({
      completeText: vi.fn().mockResolvedValue({ ok: false }),
    });
    const { rerender } = renderGeneral({
      api,
      entries: [{ kind: 'message', id: 'u1', role: 'user', text: '你好', streaming: false }],
    });
    await waitFor(() => expect(api.setChatTitle).toHaveBeenCalledWith('g1', '你好', 'agent'));

    rerender(
      <ApprovalInboxProvider api={api as any}>
        <GeneralAgentSurface
          agent={{ id: 'general', name: '通用智能体', surfaceType: 'chat' }}
          sessionId="g1"
          mode="live"
          session={session([
            { kind: 'message', id: 'u1', role: 'user', text: '你好', streaming: false },
            { kind: 'message', id: 'a1', role: 'assistant', text: '在的', streaming: false },
          ])}
          actions={actions}
          title="你好"
          api={api as any}
        />
      </ApprovalInboxProvider>,
    );
    await waitFor(() => expect(api.completeText).toHaveBeenCalled());
    await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
    expect(api.setChatTitle).toHaveBeenCalledTimes(1);
    expect(api.setChatTitle).toHaveBeenCalledWith('g1', '你好', 'agent');
  });

  it('strips trailing [DONE] from the title prompt, completed title and rendered assistant text', async () => {
    const api = makeApi({
      completeText: vi.fn().mockResolvedValue({ ok: true, text: '采购合同[DONE]', provider: 'sparkii-gateway' }),
    });
    const longUser = '帮我看看这份合同的违约责任条款怎么改';
    renderGeneral({
      api,
      title: placeholderOf(longUser),
      entries: [
        { kind: 'message', id: 'u1', role: 'user', text: longUser, streaming: false },
        { kind: 'message', id: 'a1', role: 'assistant', text: '建议修改[DONE][DONE]', streaming: false, provider: 'sparkii-gateway' },
      ],
    });
    await waitFor(() => expect(api.completeText).toHaveBeenCalled());
    const prompt = api.completeText.mock.calls[0][1];
    expect(prompt).toContain('建议修改');
    expect(prompt).not.toContain('[DONE]');
    await waitFor(() => expect(api.setChatTitle).toHaveBeenCalledWith('g1', '采购合同', 'agent'));
    expect(document.body.textContent).not.toContain('[DONE]');
  });

  it('keeps normal [DONE] mentions in body text in the title prompt and UI', async () => {
    const api = makeApi();
    const longUser = '请解释 [DONE] 标记';
    renderGeneral({
      api,
      title: placeholderOf(longUser),
      entries: [
        { kind: 'message', id: 'u1', role: 'user', text: longUser, streaming: false },
        { kind: 'message', id: 'a1', role: 'assistant', text: '请解释 [DONE] 标记', streaming: false, provider: 'sparkii-gateway' },
      ],
    });
    await waitFor(() => expect(api.completeText).toHaveBeenCalled());
    expect(api.completeText.mock.calls[0][1]).toContain('请解释 [DONE] 标记');
    expect(document.body.textContent).toContain('请解释 [DONE] 标记');
  });

  it('keeps local-provider trailing [DONE] in completed titles and rendered text', async () => {
    const api = makeApi({
      completeText: vi.fn().mockResolvedValue({ ok: true, text: '标题[DONE]', provider: 'ollama' }),
    });
    const longUser = '帮我看看这份合同的违约责任条款怎么改';
    renderGeneral({
      api,
      title: placeholderOf(longUser),
      entries: [
        { kind: 'message', id: 'u1', role: 'user', text: longUser, streaming: false },
        { kind: 'message', id: 'a1', role: 'assistant', text: '本地回答[DONE]', streaming: false, provider: 'ollama' },
      ],
    });
    await waitFor(() => expect(api.completeText).toHaveBeenCalled());
    expect(api.completeText.mock.calls[0][1]).toContain('本地回答[DONE]');
    await waitFor(() => expect(api.setChatTitle).toHaveBeenCalledWith('g1', '标题[DONE]', 'agent'));
    expect(document.body.textContent).toContain('本地回答[DONE]');
  });

  it('keeps platform body endings like 结束标记是 [DONE] and data: [DONE] unstripped', async () => {
    const api = makeApi({
      completeText: vi.fn().mockResolvedValue({ ok: true, text: '结束标记是 [DONE]', provider: 'sparkii-gateway' }),
    });
    const longUser = '帮我看看这份合同的违约责任条款怎么改';
    renderGeneral({
      api,
      title: placeholderOf(longUser),
      entries: [
        { kind: 'message', id: 'u1', role: 'user', text: longUser, streaming: false },
        { kind: 'message', id: 'a1', role: 'assistant', text: 'data: [DONE]', streaming: false, provider: 'sparkii-gateway' },
      ],
    });
    await waitFor(() => expect(api.completeText).toHaveBeenCalled());
    expect(api.completeText.mock.calls[0][1]).toContain('data: [DONE]');
    await waitFor(() => expect(api.setChatTitle).toHaveBeenCalledWith('g1', '结束标记是 [DONE]', 'agent'));
    expect(document.body.textContent).toContain('data: [DONE]');
  });

  it('does not render an empty assistant bubble but still renders thinking, tool and text content', async () => {
    const api = makeApi();
    renderGeneral({
      api,
      entries: [
        { kind: 'message', id: 'u1', role: 'user', text: '列一下目录', streaming: false },
        { kind: 'message', id: 'a-empty', role: 'assistant', text: '', streaming: false },
        { kind: 'tool', id: 't1', toolName: 'ls', input: { path: '.' }, result: { content: [{ type: 'text', text: 'child.txt' }] } },
        { kind: 'message', id: 'a-thinking', role: 'assistant', text: '', thinking: '先看看目录', streaming: false },
        { kind: 'message', id: 'a-text', role: 'assistant', text: '目录里有 child.txt', streaming: false },
      ],
    });
    await screen.findByText('目录里有 child.txt');
    expect(screen.getByTestId('tool-card')).toBeTruthy();
    expect(screen.getByText('先看看目录')).toBeTruthy();
    const bubbles = [...document.querySelectorAll('.ui-chat-message--assistant')];
    // 空内容占位完全不渲染；有 thinking / 文本的两条正常显示。
    expect(bubbles).toHaveLength(2);
    expect(bubbles.every((el) => (el.textContent ?? '').trim().length > 0)).toBe(true);
    expect(bubbles.some((el) => el.textContent?.includes('先看看目录'))).toBe(true);
    expect(bubbles.some((el) => el.textContent?.includes('目录里有 child.txt'))).toBe(true);
  });

  it('does not project legacy approval_required onto the tool card', async () => {
    const api = makeApi();
    renderGeneral({
      api,
      entries: [
        { kind: 'tool', id: 't1', toolName: 'write', input: { path: 'a.ts' }, toolCallId: 'c1' },
        { kind: 'custom', id: 'e1', customType: 'approval_required', data: { requestId: 'r1', toolName: 'write', status: 'pending', toolCallId: 'c1' } },
      ],
    });
    await waitFor(() => expect(screen.queryByText(/等待审批/)).toBeNull());
  });

  it('renders a pending proposal with the shared ApprovalCard claimOnMount', async () => {
    const api = makeApi({
      listPendingApprovals: vi.fn().mockResolvedValue([{
        id: 'p1', requestId: 'r1', sessionId: 'g1', risk: 'write', status: 'pending',
        summary: '写入 a.ts', toolName: 'write', targetSystem: 'platform:fs.write', payload: {}, payloadHash: 'h',
        profileId: 'general', createdAt: Date.now(),
      }]),
    });
    renderGeneral({ api, entries: [] });
    expect(await screen.findByTestId('approval-queue-item')).toBeTruthy();
    expect(screen.getByText('写入 a.ts')).toBeTruthy();
  });
});
