import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen, cleanup, waitFor, fireEvent, act } from '@testing-library/react';
import { ErrorProvider, createMemoryErrorStore } from '@sparkii/ui';
import { KnowledgeAnswerBubble } from '../src/surface/knowledge-citations.js';
import KnowledgeQaSurface from '../agents/knowledge-qa/surface/index.js';

afterEach(cleanup);

function makeApi(over: Record<string, unknown> = {}) {
  return {
    on: vi.fn(() => () => {}),
    openChatSession: vi.fn().mockResolvedValue({ entries: [], streamingMessage: null, streaming: false }),
    getChatSession: vi.fn().mockResolvedValue({}),
    getChatState: vi.fn().mockResolvedValue({ streaming: false, steering: [], followUp: [] }),
    promptSession: vi.fn().mockResolvedValue({ ok: true }),
    abortChat: vi.fn().mockResolvedValue({ ok: true, cleared: { steering: [], followUp: [] } }),
    queueMutate: vi.fn().mockResolvedValue({ ok: true }),
    setChatModel: vi.fn().mockResolvedValue({ ok: true }),
    setChatThinkingLevel: vi.fn().mockResolvedValue({ ok: true }),
    listThinkingLevels: vi.fn().mockResolvedValue(['off']),
    setChatWorkspace: vi.fn().mockResolvedValue({ ok: true }),
    chooseWorkspace: vi.fn().mockResolvedValue({}),
    allocateAutoWorkspace: vi.fn().mockResolvedValue({ workspacePath: 'C:/ws' }),
    getModelOptions: vi.fn().mockResolvedValue({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek' }),
    getSettings: vi.fn().mockResolvedValue({
      chatDetailLevel: 'standard',
      rag: { bindings: [{ agentId: 'knowledge-qa', defaultDatasetId: 'hr' }] },
    }),
    getPathForFile: vi.fn(),
    listAgentSkills: vi.fn().mockResolvedValue({ skills: [{ name: 'brainstorming', description: 'x' }] }),
    listRagDatasets: vi.fn().mockResolvedValue({
      ok: true,
      datasets: [{ id: 'law', name: '法规库' }, { id: 'hr', name: '制度库' }],
    }),
    getSessionKnowledge: vi.fn().mockResolvedValue({ ok: true, selection: null }),
    setSessionKnowledge: vi.fn().mockResolvedValue({ ok: true }),
    setChatTitle: vi.fn().mockResolvedValue({ ok: true }),
    completeText: vi.fn().mockResolvedValue({ ok: false }),
    ...over,
  };
}

function datasetPicker() {
  return screen.getByTestId('knowledge-dataset-select') as HTMLButtonElement;
}

function chooseDataset(label: string) {
  fireEvent.click(datasetPicker());
  fireEvent.click(screen.getByRole('menuitem', { name: label }));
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

describe('knowledge citations', () => {
  it('folds a knowledge_turn after an assistant message into one bubble', () => {
    render(<KnowledgeAnswerBubble text={'根据办法发放[1]'} documents={[{ documentId: 'd1', documentName: '高温作业津贴办法.pdf', datasetId: 'law' }]} />);
    expect(screen.getByText(/根据办法发放/)).toBeTruthy();
    expect(screen.getByTestId('knowledge-source').textContent).toContain('高温作业津贴办法.pdf');
  });

  it('numbers each retrieved chunk in the source list', () => {
    render(
      <KnowledgeAnswerBubble
        text={'根据办法发放[1][2]'}
        documents={[{ documentId: 'd1', documentName: '高温作业津贴办法.pdf', datasetId: 'law' }]}
        citations={[
          { index: 1, documentId: 'd1', documentName: '高温作业津贴办法.pdf', datasetId: 'law', snippet: '津贴按日计' },
          { index: 2, documentId: 'd1', documentName: '高温作业津贴办法.pdf', datasetId: 'law', snippet: '适用范围本方案' },
        ]}
      />,
    );
    const sources = screen.getAllByTestId('knowledge-source');
    expect(sources).toHaveLength(2);
    expect(sources[0].textContent).toMatch(/\[1\].*高温作业津贴办法\.pdf/);
    expect(sources[1].textContent).toMatch(/\[2\].*高温作业津贴办法\.pdf/);
  });

  it('tells the reader the body must be re-fetched when citations were persisted without snippets', () => {
    render(
      <KnowledgeAnswerBubble
        text={'根据办法发放[1][2]'}
        documents={[{ documentId: 'd1', documentName: '高温作业津贴办法.pdf', datasetId: 'law' }]}
        citations={[
          { index: 1, documentId: 'd1', documentName: '高温作业津贴办法.pdf', datasetId: 'law' },
          { index: 2, documentId: 'd1', documentName: '高温作业津贴办法.pdf', datasetId: 'law' },
        ]}
      />,
    );
    expect(screen.getByTestId('knowledge-body-online').textContent).toContain('命中 2 段 · 正文需在线重取');
    expect(screen.getAllByTestId('knowledge-source')).toHaveLength(2);
  });

  it('opens the source document when the file name is clicked', () => {
    const onOpenDocument = vi.fn();
    render(<KnowledgeAnswerBubble text={'根据办法发放[1]'} documents={[{ documentId: 'd1', documentName: '高温作业津贴办法.pdf', datasetId: 'law' }]} onOpenDocument={onOpenDocument} />);
    screen.getByTestId('knowledge-source').click();
    expect(onOpenDocument).toHaveBeenCalledWith({ documentId: 'd1', documentName: '高温作业津贴办法.pdf', datasetId: 'law' });
  });

  it('collapses long source lists by default, expands scrollably, keeps source buttons clickable and collapses again', () => {
    const citations = Array.from({ length: 25 }, (_, i) => ({
      index: i + 1,
      documentId: `d${i + 1}`,
      documentName: `制度文档${i + 1}.pdf`,
      datasetId: 'law',
      snippet: `命中片段 ${i + 1}`,
    }));
    const onOpenDocument = vi.fn();
    render(
      <KnowledgeAnswerBubble
        text={'这是一段回答正文[1][25]'}
        documents={[]}
        citations={citations}
        onOpenDocument={onOpenDocument}
      />,
    );
    // 回答正文与命中提示始终可见，来源默认折叠不挤占正文。
    expect(screen.getByText('这是一段回答正文[1][25]')).toBeTruthy();
    expect(screen.queryAllByTestId('knowledge-source')).toHaveLength(0);
    const toggle = screen.getByTestId('knowledge-sources-toggle');
    expect(toggle.textContent).toContain('查看全部 25 条来源');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    const controlsId = toggle.getAttribute('aria-controls');
    expect(controlsId).toBeTruthy();

    fireEvent.click(toggle);
    expect(screen.getByTestId('knowledge-sources-toggle').getAttribute('aria-expanded')).toBe('true');
    const items = screen.getAllByTestId('knowledge-source');
    expect(items).toHaveLength(25);
    expect(items[0].textContent).toContain('[1] 制度文档1.pdf');
    const list = screen.getByTestId('knowledge-sources-list');
    expect(list.className).toContain('is-expanded');
    expect(list.getAttribute('id')).toBe(controlsId);
    fireEvent.click(items[0]);
    expect(onOpenDocument).toHaveBeenCalledWith(expect.objectContaining({ documentId: 'd1', documentName: '制度文档1.pdf', datasetId: 'law' }));

    fireEvent.click(screen.getByTestId('knowledge-sources-toggle'));
    expect(screen.queryAllByTestId('knowledge-source')).toHaveLength(0);
    expect(screen.getByTestId('knowledge-sources-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('knowledge-sources-toggle').textContent).toContain('查看全部 25 条来源');
  });

  it('bounds the expanded source list height so answer text stays visible at 1280/1920 widths', () => {
    const css = readFileSync(join(__dirname, '..', 'src', 'styles.css'), 'utf8');
    const rule = css.slice(css.indexOf('.knowledge-sources.is-expanded'), css.indexOf('}', css.indexOf('.knowledge-sources.is-expanded')));
    expect(rule).toMatch(/max-height:/);
    expect(rule).toMatch(/overflow-y:\s*auto/);
  });
});

describe('knowledge-qa surface', () => {
  it('assistant followed by refused knowledge_turn shows only refuse text', () => {
    const api = makeApi();
    render(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId="k1"
        mode="live"
        session={{
          entries: [
            { kind: 'message', id: 'a1', role: 'assistant', text: '模型胡诌', streaming: false },
            { kind: 'custom', id: 't1', customType: 'knowledge_turn', data: { refused: true, text: '知识库没有相关内容，我无法回答。', documents: [] } },
          ],
          streaming: false,
          meta: {},
        }}
        actions={actions}
        api={api as any}
      />,
    );
    expect(screen.getByText('知识库没有相关内容，我无法回答。')).toBeTruthy();
    expect(screen.queryByText('模型胡诌')).toBeNull();
    expect(screen.queryByTestId('knowledge-source')).toBeNull();
  });

  it('restores the session knowledge selection on remount and keeps it for follow-up sends', async () => {
    const api = makeApi({
      getSessionKnowledge: vi.fn().mockResolvedValue({ ok: true, selection: { mode: 'ids', datasetIds: ['hr'] } }),
      getSettings: vi.fn().mockResolvedValue({
        chatDetailLevel: 'standard',
        rag: { bindings: [{ agentId: 'knowledge-qa', defaultDatasetId: 'law' }] },
      }),
      listRagDatasets: vi.fn().mockResolvedValue({
        ok: true,
        datasets: [{ id: 'law', name: '规章制度' }, { id: 'hr', name: 'Test' }],
      }),
    });
    const agent = { id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat' as const, knowledge: { enabled: true, picker: 'session' as const, backend: 'sparkiirag' as const } };
    const baseSession = {
      entries: [{ kind: 'message', id: 'u1', role: 'user', text: 'What is AI engineering?', streaming: false }],
      streaming: false,
      meta: {},
    };
    const first = render(
      <KnowledgeQaSurface agent={agent} sessionId="k1" mode="live" session={baseSession as any} actions={actions} api={api as any} />,
    );
    // 默认绑定是 law；主进程回读会话保存的 hr（Test）后 picker 显示 Test。
    await waitFor(() => expect(datasetPicker().textContent).toContain('Test'));
    expect(api.getSessionKnowledge).toHaveBeenCalledWith('k1');
    first.unmount();

    // 模拟切智能体后重新挂载打开同一历史会话：仍回读 Test，不回落默认库。
    render(
      <KnowledgeQaSurface agent={agent} sessionId="k1" mode="live" session={baseSession as any} actions={actions} api={api as any} />,
    );
    await waitFor(() => expect(datasetPicker().textContent).toContain('Test'));
    const input = screen.getByTestId('composer-input');
    fireEvent.change(input, { target: { value: '继续问' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.setSessionKnowledge).toHaveBeenCalledWith('k1', { mode: 'ids', datasetIds: ['hr'] }));
    expect(api.promptSession).toHaveBeenCalled();
  });

  it('waits for the saved selection readback before sending so an early send cannot overwrite it with the default', async () => {
    let finishRead!: (value: unknown) => void;
    const api = makeApi({
      getSessionKnowledge: vi.fn(() => new Promise((resolve) => { finishRead = resolve; })),
      getSettings: vi.fn().mockResolvedValue({
        chatDetailLevel: 'standard',
        rag: { bindings: [{ agentId: 'knowledge-qa', defaultDatasetId: 'law' }] },
      }),
      listRagDatasets: vi.fn().mockResolvedValue({
        ok: true,
        datasets: [{ id: 'law', name: '规章制度' }, { id: 'hr', name: 'Test' }],
      }),
    });
    render(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId="k-early"
        mode="live"
        session={{ entries: [], streaming: false, meta: {} } as any}
        actions={actions}
        api={api as any}
      />,
    );
    await waitFor(() => expect(datasetPicker().textContent).toContain('规章制度'));
    const input = screen.getByTestId('composer-input');
    fireEvent.change(input, { target: { value: '第一问' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    // 回读未完成前不得把默认库写回会话，也不得抢先发送。
    expect(api.setSessionKnowledge).not.toHaveBeenCalledWith('k-early', { mode: 'ids', datasetIds: ['law'] });
    expect(api.promptSession).not.toHaveBeenCalled();
    await act(async () => { finishRead({ ok: true, selection: { mode: 'ids', datasetIds: ['hr'] } }); });
    await waitFor(() => expect(api.setSessionKnowledge).toHaveBeenCalledWith('k-early', { mode: 'ids', datasetIds: ['hr'] }));
    await waitFor(() => expect(api.promptSession).toHaveBeenCalled());
  });

  it('persists the picked selection immediately for an existing session', async () => {
    const api = makeApi({
      getSessionKnowledge: vi.fn().mockResolvedValue({ ok: true, selection: null }),
      getSettings: vi.fn().mockResolvedValue({
        chatDetailLevel: 'standard',
        rag: { bindings: [{ agentId: 'knowledge-qa', defaultDatasetId: 'law' }] },
      }),
      listRagDatasets: vi.fn().mockResolvedValue({
        ok: true,
        datasets: [{ id: 'law', name: '法规库' }, { id: 'hr', name: 'Test' }],
      }),
    });
    render(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId="k2"
        mode="live"
        session={{ entries: [], streaming: false, meta: {} } as any}
        actions={actions}
        api={api as any}
      />,
    );
    await waitFor(() => expect(datasetPicker().textContent).toContain('法规库'));
    chooseDataset('Test');
    await waitFor(() => expect(api.setSessionKnowledge).toHaveBeenCalledWith('k2', { mode: 'ids', datasetIds: ['hr'] }));
  });

  it('folds sources onto the last assistant in the turn, not an earlier thinking bubble', () => {
    const api = makeApi();
    render(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId="k1"
        mode="live"
        session={{
          entries: [
            { kind: 'message', id: 'u1', role: 'user', text: '汕昆高速的概括', streaming: false },
            { kind: 'message', id: 'a0', role: 'assistant', text: 'The user asks for a general overview', streaming: false },
            { kind: 'custom', id: 't1', customType: 'knowledge_turn', data: { refused: false, documents: [{ documentId: 'd1', documentName: 'TJ5标墩柱专项施工方案.docx', datasetId: 'law' }], citations: [{ index: 1, documentId: 'd1', documentName: 'TJ5标墩柱专项施工方案.docx', datasetId: 'law', snippet: '汕梅高速改扩建' }] } },
            { kind: 'message', id: 'a1', role: 'assistant', text: '该标段起讫里程 K101+700[1]', streaming: false },
          ],
          streaming: false,
          meta: {},
        }}
        actions={actions}
        api={api as any}
      />,
    );
    expect(screen.getByText(/该标段起讫里程/)).toBeTruthy();
    const sources = screen.getAllByTestId('knowledge-source');
    expect(sources).toHaveLength(1);
    expect(sources[0].textContent).toContain('TJ5标墩柱专项施工方案.docx');
    const thinking = screen.getByText(/The user asks for a general overview/);
    expect(thinking.closest('.ui-chat-message')?.querySelector('[data-testid="knowledge-source"]')).toBeNull();
    expect(screen.getByText(/该标段起讫里程/)?.closest('.ui-chat-message')?.querySelector('[data-testid="knowledge-source"]')).toBeTruthy();
  });

  it('folds sources into the assistant bubble when lifecycle events sit between', () => {
    const api = makeApi();
    render(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId="k1"
        mode="live"
        session={{
          entries: [
            { kind: 'message', id: 'u1', role: 'user', text: '津贴怎么发', streaming: false },
            { kind: 'message', id: 'a1', role: 'assistant', text: '根据办法发放[1]', streaming: false },
            { kind: 'event', id: 'e1', event: 'agent_end', label: 'Pi 处理完成' },
            { kind: 'event', id: 'e2', event: 'agent_settled', label: 'Pi 已就绪' },
            { kind: 'custom', id: 't1', customType: 'knowledge_turn', data: { refused: false, documents: [{ documentId: 'd1', documentName: '高温作业津贴办法.pdf', datasetId: 'law' }] } },
          ],
          streaming: false,
          meta: {},
        }}
        actions={actions}
        api={api as any}
      />,
    );
    expect(screen.getByText(/根据办法发放/)).toBeTruthy();
    expect(screen.getByTestId('knowledge-source').textContent).toContain('高温作业津贴办法.pdf');
  });

  it('shows visible error feedback when a citation fails to open and clears it on success', async () => {
    const openRagDocument = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: '原文下载超时（180 秒）' })
      .mockResolvedValueOnce({ ok: true, path: 'C:/cache/a.pdf' });
    const api = makeApi({ openRagDocument });
    render(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId="k1"
        mode="live"
        session={{
          entries: [
            { kind: 'message', id: 'u1', role: 'user', text: '这本书讲什么', streaming: false },
            { kind: 'message', id: 'a1', role: 'assistant', text: '根据原文[1]', streaming: false },
            { kind: 'custom', id: 't1', customType: 'knowledge_turn', data: { refused: false, documents: [{ documentId: 'd1', documentName: 'AI Engineering.pdf', datasetId: 'test', backend: 'sparkiirag' }], citations: [{ index: 1, documentId: 'd1', documentName: 'AI Engineering.pdf', datasetId: 'test', backend: 'sparkiirag' }] } },
          ],
          streaming: false,
          meta: {},
        }}
        actions={actions}
        api={api as any}
      />,
    );
    const source = await screen.findByTestId('knowledge-source');
    fireEvent.click(source);
    const alert = await screen.findByTestId('knowledge-open-error');
    expect(alert.textContent).toContain('打开原文失败');
    expect(alert.textContent).toContain('原文下载超时（180 秒）');
    expect(openRagDocument).toHaveBeenCalledWith({
      backend: 'sparkiirag', datasetId: 'test', documentId: 'd1', fileName: 'AI Engineering.pdf',
    });
    fireEvent.click(source);
    await waitFor(() => expect(screen.queryByTestId('knowledge-open-error')).toBeNull());
    expect(await screen.findByTestId('knowledge-open-ok')).toBeTruthy();
  });

  it('shows an error instead of doing nothing when openRagDocument rejects', async () => {
    const api = makeApi({ openRagDocument: vi.fn().mockRejectedValue(new Error('IPC failed')) });
    render(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId="k1"
        mode="live"
        session={{
          entries: [
            { kind: 'message', id: 'a1', role: 'assistant', text: '根据原文[1]', streaming: false },
            { kind: 'custom', id: 't1', customType: 'knowledge_turn', data: { refused: false, documents: [], citations: [{ index: 1, documentId: 'd1', documentName: 'AI Engineering.pdf', datasetId: 'test' }] } },
          ],
          streaming: false,
          meta: {},
        }}
        actions={actions}
        api={api as any}
      />,
    );
    fireEvent.click(await screen.findByTestId('knowledge-source'));
    expect((await screen.findByTestId('knowledge-open-error')).textContent).toContain('IPC failed');
  });

  it('keeps failed knowledge.search visible as 失败 instead of folding it as completed', async () => {
    const api = makeApi();
    render(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId="k1"
        mode="live"
        session={{
          entries: [
            { kind: 'message', id: 'u1', role: 'user', text: '津贴怎么发', streaming: false },
            { kind: 'tool', id: 'tool1', toolName: 'knowledge.search', input: { query: '津贴' }, result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code: 'CONNECTOR_IO', message: 'timeout' } }) }], details: {} } },
            { kind: 'message', id: 'a1', role: 'assistant', text: '检索失败', streaming: false },
          ],
          streaming: false,
          meta: {},
        }}
        actions={actions}
        api={api as any}
      />,
    );
    const card = await screen.findByTestId('tool-card');
    expect(card.textContent).toContain('失败');
    expect(card.textContent).not.toContain('完成');
  });

  it('hides completed knowledge.search at standard detail', async () => {
    const api = makeApi({
      getSettings: vi.fn().mockResolvedValue({
        chatDetailLevel: 'standard',
        rag: { bindings: [{ agentId: 'knowledge-qa', defaultDatasetId: 'hr' }] },
      }),
    });
    render(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId="k1"
        mode="live"
        session={{
          entries: [
            { kind: 'message', id: 'u1', role: 'user', text: '津贴怎么发', streaming: false },
            { kind: 'tool', id: 'tool1', toolName: 'knowledge.search', input: { query: '津贴' }, result: { ok: true } },
            { kind: 'message', id: 'a1', role: 'assistant', text: '根据办法发放[1]', streaming: false },
          ],
          streaming: false,
          meta: {},
        }}
        actions={actions}
        api={api as any}
      />,
    );
    await waitFor(() => expect(screen.getByText(/根据办法发放/)).toBeTruthy());
    expect(screen.queryByTestId('tool-card')).toBeNull();
  });

  it('shows completed knowledge.search when detail is debug', async () => {
    const api = makeApi({
      getSettings: vi.fn().mockResolvedValue({
        chatDetailLevel: 'debug',
        rag: { bindings: [{ agentId: 'knowledge-qa', defaultDatasetId: 'hr' }] },
      }),
    });
    render(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId="k1"
        mode="live"
        session={{
          entries: [
            { kind: 'message', id: 'u1', role: 'user', text: '津贴怎么发', streaming: false },
            { kind: 'tool', id: 'tool1', toolName: 'knowledge.search', input: { query: '津贴' }, result: { ok: true } },
            { kind: 'message', id: 'a1', role: 'assistant', text: '根据办法发放[1]', streaming: false },
          ],
          streaming: false,
          meta: {},
        }}
        actions={actions}
        api={api as any}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('tool-card')).toBeTruthy());
    expect(screen.getByText(/根据办法发放/)).toBeTruthy();
  });

  it('shows dataset select when knowledge-qa surface mounts picker', async () => {
    const api = makeApi();
    const { container } = render(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId="k1"
        mode="live"
        session={{ entries: [], streaming: false, meta: {} }}
        actions={actions}
        api={api as any}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('knowledge-dataset-select')).toBeTruthy());
    expect(container.querySelector('select')).toBeNull();
    fireEvent.click(screen.getByTestId('knowledge-dataset-select'));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(document.body.querySelector('.ui-menu--fixed')).toBeNull();
  });

  it('selects the agent default dataset instead of all visible libraries', async () => {
    const api = makeApi();
    render(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId="k1"
        mode="live"
        session={{ entries: [], streaming: false, meta: {} }}
        actions={actions}
        api={api as any}
      />,
    );
    await waitFor(() => {
      expect(datasetPicker().value).toBe('hr');
    });
  });

  it('resets picker to the agent default when the session changes', async () => {
    const api = makeApi();
    const view = render(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId="k1"
        mode="live"
        session={{ entries: [], streaming: false, meta: {} }}
        actions={actions}
        api={api as any}
      />,
    );
    await waitFor(() => {
      expect(datasetPicker().value).toBe('hr');
    });
    chooseDataset('全部可见库');
    expect(datasetPicker().value).toBe('__all__');
    view.rerender(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId="k2"
        mode="live"
        session={{ entries: [], streaming: false, meta: {} }}
        actions={actions}
        api={api as any}
      />,
    );
    await waitFor(() => {
      expect(datasetPicker().value).toBe('hr');
    });
  });

  it('does not copy a draft picker choice onto an opened session', async () => {
    const api = makeApi();
    const view = render(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId={null}
        mode="live"
        draft
        session={{ entries: [], streaming: false, meta: {} }}
        actions={actions}
        api={api as any}
      />,
    );
    await waitFor(() => {
      expect(datasetPicker().value).toBe('hr');
    });
    chooseDataset('全部可见库');
    expect(datasetPicker().value).toBe('__all__');
    view.rerender(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId="k-history"
        mode="live"
        session={{ entries: [], streaming: false, meta: {} }}
        actions={actions}
        api={api as any}
      />,
    );
    await waitFor(() => {
      expect(datasetPicker().value).toBe('hr');
    });
  });

  it('keeps an explicit all-libraries draft choice after the session is created', async () => {
    const api = makeApi({
      promptSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 's-new' }),
    });
    const view = render(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId={null}
        mode="live"
        draft
        session={{ entries: [], streaming: false, meta: {} }}
        actions={actions}
        api={api as any}
      />,
    );
    await waitFor(() => {
      expect(datasetPicker().value).toBe('hr');
    });
    chooseDataset('全部可见库');
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '高温津贴怎么发' } });
    fireEvent.keyDown(screen.getByTestId('composer-input'), { key: 'Enter' });
    await waitFor(() => expect(actions.openSession).toHaveBeenCalledWith('s-new'));
    await waitFor(() => expect(api.setChatTitle).toHaveBeenCalledWith('s-new', '高温津贴怎么发', 'agent'));
    view.rerender(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId="s-new"
        mode="live"
        session={{ entries: [], streaming: false, meta: {} }}
        actions={actions}
        api={api as any}
      />,
    );
    expect(datasetPicker().value).toBe('__all__');
  });

  it('publishes a placeholder title when promptSession creates a session', async () => {
    const api = makeApi({
      promptSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 'k-left' }),
    });
    render(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId={null}
        mode="live"
        draft
        session={{ entries: [], streaming: false, meta: {} }}
        actions={actions}
        api={api as any}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('knowledge-dataset-select')).toBeTruthy());
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '汕昆高速的概括' } });
    fireEvent.keyDown(screen.getByTestId('composer-input'), { key: 'Enter' });
    await waitFor(() => expect(api.setChatTitle).toHaveBeenCalledWith('k-left', '汕昆高速的概括', 'agent'));
    expect(actions.openSession).toHaveBeenCalledWith('k-left');
  });

  it('strips trailing [DONE] from the knowledge-qa title prompt and completed title', async () => {
    const api = makeApi({
      completeText: vi.fn().mockResolvedValue({ ok: true, text: '知识标题[DONE]', provider: 'sparkii-gateway' }),
    });
    const userText = '帮我查一下高温津贴发放标准怎么规定';
    const placeholder = userText.slice(0, 20);
    render(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId="k1"
        mode="live"
        session={{
          entries: [
            { kind: 'message', id: 'u1', role: 'user', text: userText, streaming: false },
            { kind: 'message', id: 'a1', role: 'assistant', text: '按日计发[DONE][DONE]', streaming: false, provider: 'sparkii-gateway' },
          ],
          streaming: false,
          meta: {},
        }}
        title={placeholder}
        actions={actions}
        api={api as any}
      />,
    );
    await waitFor(() => expect(api.completeText).toHaveBeenCalled());
    const prompt = api.completeText.mock.calls[0][1];
    expect(prompt).toContain('按日计发');
    expect(prompt).not.toContain('[DONE]');
    await waitFor(() => expect(api.setChatTitle).toHaveBeenCalledWith('k1', '知识标题', 'agent'));
  });

  it('publishes a placeholder title from the first user message', async () => {
    const api = makeApi();
    render(
      <KnowledgeQaSurface
        agent={{ id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } }}
        sessionId="k1"
        mode="live"
        session={{
          entries: [{ kind: 'message', id: 'u1', role: 'user', text: '汕昆高速的概括', streaming: false }],
          streaming: false,
          meta: {},
        }}
        actions={actions}
        api={api as any}
      />,
    );
    await waitFor(() => expect(api.setChatTitle).toHaveBeenCalledWith('k1', '汕昆高速的概括', 'agent'));
    expect(api.completeText).not.toHaveBeenCalled();
  });
});

describe('knowledge-qa 选库加载三态（B-06）', () => {
  const agent = { id: 'knowledge-qa', name: '企业知识问答', surfaceType: 'chat' as const, knowledge: { enabled: true, picker: 'session' as const, backend: 'sparkiirag' as const } };
  const session = { entries: [], streaming: false, meta: {} } as any;

  it('读取失败：显示错误原因与重试，重试成功后恢复选库并可发送', async () => {
    const listRagDatasets = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: 'ECONNREFUSED 平台未启动' })
      .mockResolvedValueOnce({ ok: true, datasets: [{ id: 'law', name: '法规库' }] });
    const api = makeApi({ listRagDatasets });
    render(<KnowledgeQaSurface agent={agent} sessionId="k1" mode="live" session={session} actions={actions} api={api as any} />);

    const error = await screen.findByTestId('knowledge-dataset-error');
    expect(error.textContent).toContain('知识库列表读取失败：ECONNREFUSED 平台未启动');
    expect(screen.queryByTestId('knowledge-dataset-empty')).toBeNull();
    // 失败不是「全部可见库」的空列表假象。
    expect(screen.queryByTestId('knowledge-dataset-select')).toBeNull();
    expect(listRagDatasets).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('knowledge-dataset-retry'));
    await waitFor(() => expect(datasetPicker().textContent).toContain('法规库'));
    expect(screen.queryByTestId('knowledge-dataset-error')).toBeNull();
    expect(listRagDatasets).toHaveBeenCalledTimes(2);

    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '高温津贴怎么发' } });
    fireEvent.keyDown(screen.getByTestId('composer-input'), { key: 'Enter' });
    await waitFor(() => expect(api.setSessionKnowledge).toHaveBeenCalledWith('k1', { mode: 'ids', datasetIds: ['law'] }));
    await waitFor(() => expect(api.promptSession).toHaveBeenCalled());
  });

  it('listRagDatasets reject（网络异常）也显示错误原因与重试，不伪装空库', async () => {
    const listRagDatasets = vi.fn()
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce({ ok: true, datasets: [{ id: 'law', name: '法规库' }] });
    const api = makeApi({ listRagDatasets });
    render(<KnowledgeQaSurface agent={agent} sessionId="k1" mode="live" session={session} actions={actions} api={api as any} />);

    const error = await screen.findByTestId('knowledge-dataset-error');
    expect(error.textContent).toContain('知识库列表读取失败：ECONNRESET');
    expect(screen.queryByTestId('knowledge-dataset-empty')).toBeNull();
    fireEvent.click(screen.getByTestId('knowledge-dataset-retry'));
    await waitFor(() => expect(datasetPicker().textContent).toContain('法规库'));
  });

  it('成功但为空：显示没有可用知识库文案，与平台不可用失败态区分', async () => {
    const api = makeApi({ listRagDatasets: vi.fn().mockResolvedValue({ ok: true, datasets: [] }) });
    render(<KnowledgeQaSurface agent={agent} sessionId="k1" mode="live" session={session} actions={actions} api={api as any} />);

    const empty = await screen.findByTestId('knowledge-dataset-empty');
    expect(empty.textContent).toContain('暂无可用知识库');
    expect(screen.queryByTestId('knowledge-dataset-error')).toBeNull();
    expect(screen.getByTestId('knowledge-dataset-select')).toBeTruthy();
  });

  it('加载失败时发送前提示平台不可用，而不是泛化的「请选择知识库」', async () => {
    const api = makeApi({ listRagDatasets: vi.fn().mockResolvedValue({ ok: false, error: '平台连接超时' }) });
    const records: Array<{ message: string }> = [];
    const base = createMemoryErrorStore();
    const store = {
      ...base,
      append: vi.fn(async (rec: Omit<{ id: string; message: string; source: string; createdAt: number; read: boolean }, 'read'>) => {
        records.push(rec);
        return base.append(rec);
      }),
    };
    render(
      <ErrorProvider store={store as any}>
        <KnowledgeQaSurface agent={agent} sessionId="k1" mode="live" session={session} actions={actions} api={api as any} />
      </ErrorProvider>,
    );
    await screen.findByTestId('knowledge-dataset-error');
    fireEvent.change(screen.getByTestId('composer-input'), { target: { value: '高温津贴怎么发' } });
    fireEvent.keyDown(screen.getByTestId('composer-input'), { key: 'Enter' });
    await waitFor(() => expect(records.some((r) => r.message.includes('平台'))).toBe(true));
    const message = records.map((r) => r.message).join(' ');
    expect(message).toContain('知识库平台不可用');
    expect(message).not.toContain('请选择知识库');
    expect(api.promptSession).not.toHaveBeenCalled();
    expect(api.setSessionKnowledge).not.toHaveBeenCalled();
  });
});
