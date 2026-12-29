import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import { SettingsView } from '../src/shell/SettingsView.js';

afterEach(cleanup);

const ONTO_INFO = {
  product: 'sparkiionto',
  version: '0.6.8',
  api_version: 'v1',
  deployment_profile: 'on-prem',
  retrieval: { backend: 'sql-lexical', semantic_embeddings: false },
  capabilities: { document_fetch: true },
};

function makeApi(over: Record<string, unknown> = {}) {
  return {
    getSettings: vi.fn().mockResolvedValue({
      activeProviderId: 'deepseek',
      rag: {
        baseUrl: 'http://127.0.0.1:9380',
        hasApiKey: true,
        bindings: [],
        similarityThreshold: 0.2,
        vectorSimilarityWeight: 0.3,
      },
      sparkiionto: {
        baseUrl: 'http://127.0.0.1:9380',
        hasToken: false,
        bindings: [],
        similarityThreshold: 0.2,
        vectorSimilarityWeight: 0.3,
      },
    }),
    saveSettings: vi.fn().mockResolvedValue({}),
    saveRagSettings: vi.fn().mockResolvedValue({ ok: true }),
    testRagConnection: vi.fn().mockResolvedValue({ ok: true, datasets: [{ id: 'law', name: '法规' }] }),
    listRagDatasets: vi.fn().mockResolvedValue({ ok: true, datasets: [{ id: 'law', name: '法规' }] }),
    saveKnowledgeSettings: vi.fn().mockResolvedValue({ ok: true }),
    testKnowledgeConnection: vi.fn().mockResolvedValue({
      ok: true,
      backend: 'sparkiionto',
      baseUrl: 'http://127.0.0.1:9380',
      info: ONTO_INFO,
      datasets: [{ id: 'tech', name: '工艺要求' }],
    }),
    listKnowledgeDatasets: vi.fn().mockResolvedValue({
      ok: true,
      backend: 'sparkiionto',
      baseUrl: 'http://127.0.0.1:9380',
      info: ONTO_INFO,
      datasets: [{ id: 'tech', name: '工艺要求' }],
    }),
    listProviders: vi.fn().mockResolvedValue([
      { id: 'deepseek', name: 'DeepSeek', kind: 'builtin', baseUrl: 'https://api.deepseek.com', apiKeyAuth: true, oauthAuth: false },
    ]),
    listAgents: vi.fn().mockResolvedValue([
      { id: 'knowledge-qa', name: '企业知识问答', knowledge: { enabled: true, backend: 'sparkiirag' } },
      { id: 'contract-review', name: '合同审核智能体', knowledge: { enabled: true, picker: 'hidden' } },
      { id: 'onto-qa', name: '工艺本体问答', knowledge: { enabled: true }, declaresOntologyTools: true },
      { id: 'general', name: '通用智能体', knowledge: { enabled: false } },
    ]),
    getApiKey: vi.fn().mockResolvedValue('sk-should-not-be-used'),
    saveDocumentParseSettings: vi.fn().mockResolvedValue({ ok: true }),
    listDocumentParseModules: vi.fn().mockResolvedValue([]),
    retryDocumentParse: vi.fn().mockResolvedValue({ ok: true }),
    importDocumentParseModule: vi.fn().mockResolvedValue({ ok: true }),
    downloadDocumentParseModule: vi.fn().mockResolvedValue({ ok: true }),
    getDocumentParse: vi.fn().mockResolvedValue({ status: 'stopped', waiting: [] }),
    ...over,
  } as any;
}

describe('Settings knowledge pane', () => {
  it('shows configured state without putting the stored key in the input', async () => {
    const api = makeApi();
    render(<SettingsView api={api} />);
    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    const input = await screen.findByTestId('rag-api-key-input') as HTMLInputElement;
    expect(input.value).toBe('');
    // 已配置状态由 placeholder 表达，不再单独占一行小字（表 B）。
    expect(input.placeholder).toContain('已配置');
    expect(screen.queryByRole('button', { name: /显示/ })).toBeNull();
    await waitFor(() => expect(api.listRagDatasets).toHaveBeenCalled());
  });

  it('save with empty key calls saveRagSettings with apiKey empty string or omitted', async () => {
    const saveRagSettings = vi.fn().mockResolvedValue({ ok: true });
    render(<SettingsView api={makeApi({ saveRagSettings })} />);
    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    await screen.findByTestId('rag-api-key-input');
    // 统一底部保存栏：先把页面变成未保存态，再点唯一的「保存」。
    fireEvent.change(screen.getByTestId('rag-base-url-input'), { target: { value: 'http://127.0.0.1:9381' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(saveRagSettings).toHaveBeenCalled());
    const arg = saveRagSettings.mock.calls[0][0];
    expect(arg.apiKey === '' || arg.apiKey == null).toBe(true);
    expect(arg.baseUrl).toBe('http://127.0.0.1:9381');
  });

  it('does not load the RAG key through getApiKey', async () => {
    const getApiKey = vi.fn().mockResolvedValue('rag-secret-please-hide');
    render(<SettingsView api={makeApi({ getApiKey })} />);
    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    await screen.findByTestId('rag-api-key-input');
    expect(getApiKey).not.toHaveBeenCalledWith('sparkiirag');
  });

  it('uses an in-page menu for default-dataset rows including hidden pickers', async () => {
    const api = makeApi();
    render(<SettingsView api={api} />);
    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    const qa = await screen.findByTestId('rag-default-dataset-knowledge-qa') as HTMLButtonElement;
    const contract = await screen.findByTestId('rag-default-dataset-contract-review') as HTMLButtonElement;
    await waitFor(() => expect(api.listRagDatasets).toHaveBeenCalled());
    expect(qa.tagName).toBe('BUTTON');
    expect(contract.tagName).toBe('BUTTON');
    expect(document.querySelector('select')).toBeNull();
    expect(screen.queryByTestId('rag-default-dataset-general')).toBeNull();
    fireEvent.click(qa);
    expect(document.body.querySelector('.ui-menu--fixed')).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: '法规' }));
    expect(qa.value).toBe('law');
  });

  it('renders both knowledge groups and keeps the existing RAG testids', async () => {
    render(<SettingsView api={makeApi()} />);
    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    await screen.findByTestId('rag-base-url-input');
    // 智能体行是异步加载的：先等 Onto 组那一行出现，再逐字核对既有 testid。
    await screen.findByTestId('sparkiionto-default-domain-onto-qa');
    for (const id of [
      'knowledge-rag-group',
      'knowledge-onto-group',
      'rag-base-url-input',
      'rag-api-key-input',
      'rag-similarity-threshold-input',
      'rag-vector-similarity-weight-input',
      'sparkiionto-base-url-input',
      'sparkiionto-api-token-input',
      'sparkiionto-similarity-threshold-input',
      'rag-default-dataset-knowledge-qa',
      'sparkiionto-default-domain-onto-qa',
    ]) {
      expect(screen.getByTestId(id)).toBeTruthy();
    }
    // Onto 组只列本体后端的智能体（RAG-only 的 knowledge-qa 不再出现在这里）；
    // RAG 组行为不变——仍列全部启用知识的智能体，包括本体那一个。
    expect(screen.queryByTestId('sparkiionto-default-domain-knowledge-qa')).toBeNull();
    expect(screen.getByTestId('rag-default-dataset-onto-qa')).toBeTruthy();
    // Onto 组不暴露向量权重（服务端忽略该字段）。
    expect(screen.queryByTestId('sparkiionto-vector-similarity-weight-input')).toBeNull();
  });

  it('hides the whole Onto default-domain block when no agent uses the Onto backend', async () => {
    const listAgents = vi.fn().mockResolvedValue([
      { id: 'knowledge-qa', name: '企业知识问答', knowledge: { enabled: true } },
      { id: 'contract-review', name: '合同审核智能体', knowledge: { enabled: true, picker: 'hidden' } },
      { id: 'general', name: '通用智能体', knowledge: { enabled: false } },
    ]);
    render(<SettingsView api={makeApi({ listAgents })} />);
    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    const ontoGroup = await screen.findByTestId('knowledge-onto-group');
    // 先确认智能体确实已加载（RAG 组已出行为准），再看 Onto 组那一块确实整块不在。
    await screen.findByTestId('rag-default-dataset-knowledge-qa');
    expect(within(ontoGroup).queryByText('智能体默认域')).toBeNull();
    expect(screen.queryByTestId('sparkiionto-default-domain-knowledge-qa')).toBeNull();
    // RAG 组的既有行为不变。
    expect(within(screen.getByTestId('knowledge-rag-group')).getByText('智能体默认库')).toBeTruthy();
    expect(screen.getByTestId('rag-default-dataset-contract-review')).toBeTruthy();
  });

  it('saves the RAG thresholds from the RAG group', async () => {
    const saveRagSettings = vi.fn().mockResolvedValue({ ok: true });
    render(<SettingsView api={makeApi({ saveRagSettings })} />);
    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    fireEvent.change(await screen.findByTestId('rag-similarity-threshold-input'), { target: { value: '0.35' } });
    fireEvent.change(screen.getByTestId('rag-vector-similarity-weight-input'), { target: { value: '0.5' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(saveRagSettings).toHaveBeenCalled());
    const arg = saveRagSettings.mock.calls[0][0];
    expect(arg.similarityThreshold).toBe(0.35);
    expect(arg.vectorSimilarityWeight).toBe(0.5);
  });

  it('saves the Onto threshold and never overwrites the token with an empty input', async () => {
    const saveKnowledgeSettings = vi.fn().mockResolvedValue({ ok: true });
    render(<SettingsView api={makeApi({ saveKnowledgeSettings })} />);
    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    const token = await screen.findByTestId('sparkiionto-api-token-input') as HTMLInputElement;
    expect(token.type).toBe('password');
    expect(token.value).toBe('');
    fireEvent.change(screen.getByTestId('sparkiionto-similarity-threshold-input'), { target: { value: '0.4' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(saveKnowledgeSettings).toHaveBeenCalled());
    const [backend, arg] = saveKnowledgeSettings.mock.calls[0];
    expect(backend).toBe('sparkiionto');
    expect(arg.similarityThreshold).toBe(0.4);
    expect(arg.apiKey === '' || arg.apiKey == null).toBe(true);
  });

  it('flags out-of-range thresholds in place without clamping the input', async () => {
    render(<SettingsView api={makeApi()} />);
    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    const input = await screen.findByTestId('sparkiionto-similarity-threshold-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '1.5' } });
    expect(input.value).toBe('1.5');
    expect(await screen.findByText(/阈值必须落在/)).toBeTruthy();
  });

  it('notes thresholds below 0.05', async () => {
    render(<SettingsView api={makeApi()} />);
    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    fireEvent.change(await screen.findByTestId('rag-similarity-threshold-input'), { target: { value: '0.01' } });
    expect(await screen.findByText(/几乎不过滤，会把无关片段当命中/)).toBeTruthy();
  });

  it('warns about plaintext non-loopback HTTP addresses without blocking save', async () => {
    const saveRagSettings = vi.fn().mockResolvedValue({ ok: true });
    render(<SettingsView api={makeApi({ saveRagSettings })} />);
    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    const baseUrl = await screen.findByTestId('rag-base-url-input');
    expect(screen.queryByText(/被同网段嗅探/)).toBeNull();
    fireEvent.change(baseUrl, { target: { value: 'http://10.0.0.8:9380' } });
    expect(await screen.findByText(/被同网段嗅探/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(saveRagSettings).toHaveBeenCalled());
  });

  it('shows the Onto copy and the /info capability negotiation after a test', async () => {
    render(<SettingsView api={makeApi()} />);
    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    const group = await screen.findByTestId('knowledge-onto-group');
    expect(within(group).getByText(/词法检索：适合短查询\/引用式提问/)).toBeTruthy();
    expect(within(group).getByText(/默认 24 小时过期/)).toBeTruthy();
    expect(within(group).getByText(/仅适用于本机联调/)).toBeTruthy();
    fireEvent.click(within(group).getByText('测试连接'));
    expect(await screen.findByText(/检索后端 sql-lexical/)).toBeTruthy();
    expect(screen.getByText(/无语义嵌入/)).toBeTruthy();
    expect(screen.getByText(/可打开原文/)).toBeTruthy();
  });

  it('无本体智能体时默认域行不渲染', async () => {
    const listAgents = vi.fn().mockResolvedValue([
      { id: 'contract-review', name: '合同审核智能体', knowledge: { enabled: true, picker: 'hidden' }, declaresOntologyTools: false },
      { id: 'procurement-review', name: '采购审核智能体', knowledge: { enabled: true, picker: 'hidden' }, declaresOntologyTools: false },
      { id: 'knowledge-qa', name: '企业知识问答', knowledge: { enabled: true }, declaresOntologyTools: false },
      { id: 'general', name: '通用智能体', knowledge: { enabled: false }, declaresOntologyTools: false },
    ]);
    render(<SettingsView api={makeApi({ listAgents })} />);
    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    const ontoGroup = await screen.findByTestId('knowledge-onto-group');
    await screen.findByTestId('rag-default-dataset-knowledge-qa');
    expect(within(ontoGroup).queryByText('智能体默认域')).toBeNull();
    expect(screen.queryByTestId('sparkiionto-default-domain-onto-qa')).toBeNull();
    expect(screen.queryByTestId('sparkiionto-default-domain-contract-review')).toBeNull();
  });

  it('声明 ontology.search_documents 的智能体出现并写入 sparkiionto.bindings', async () => {
    const listAgents = vi.fn().mockResolvedValue([
      { id: 'onto-qa', name: '工艺本体问答', knowledge: { enabled: true }, declaresOntologyTools: true },
      { id: 'knowledge-qa', name: '企业知识问答', knowledge: { enabled: true }, declaresOntologyTools: false },
    ]);
    const saveKnowledgeSettings = vi.fn().mockResolvedValue({ ok: true });
    const getSettings = vi.fn().mockResolvedValue({
      activeProviderId: 'deepseek',
      rag: { baseUrl: 'http://127.0.0.1:9380', hasApiKey: true, bindings: [], similarityThreshold: 0.2, vectorSimilarityWeight: 0.3 },
      sparkiionto: { baseUrl: 'http://127.0.0.1:9380', hasToken: true, bindings: [], similarityThreshold: 0.2 },
    });
    render(<SettingsView api={makeApi({ listAgents, saveKnowledgeSettings, getSettings })} />);
    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    const select = await screen.findByTestId('sparkiionto-default-domain-onto-qa');
    fireEvent.click(select);
    fireEvent.click(await screen.findByRole('menuitem', { name: '工艺要求' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(saveKnowledgeSettings).toHaveBeenCalled());
    const [backend, arg] = saveKnowledgeSettings.mock.calls[0];
    expect(backend).toBe('sparkiionto');
    expect(arg.bindings).toContainEqual({ agentId: 'onto-qa', defaultDatasetId: 'tech' });
  });

  it('图谱自检行展示节点与边数量', async () => {
    const probeOntologyGraph = vi.fn().mockResolvedValue({
      ok: true,
      nodeCount: 6,
      edgeCount: 5,
      nodeTypes: { document: 1, document_chunk: 5 },
    });
    render(<SettingsView api={makeApi({ probeOntologyGraph })} />);
    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    const group = await screen.findByTestId('knowledge-onto-group');
    expect(await within(group).findByText(/6 个节点/)).toBeTruthy();
    expect(within(group).getByText(/5 条边/)).toBeTruthy();
  });

  it('图里没有数据时给出"图谱暂无数据"', async () => {
    const probeOntologyGraph = vi.fn().mockResolvedValue({ ok: true, nodeCount: 0, edgeCount: 0 });
    render(<SettingsView api={makeApi({ probeOntologyGraph })} />);
    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    const group = await screen.findByTestId('knowledge-onto-group');
    expect(await within(group).findByText('图谱暂无数据')).toBeTruthy();
  });
});

describe('Settings knowledge pane platform management', () => {
  const status = (state: string) => ({
    state,
    managed: true,
    baseUrl: 'https://platform.example',
    email: 'sadmin@example.com',
    source: 'platform',
    features: { tenderRadar: true },
    datasets: [],
    firstRun: false,
    remembered: true,
  });
  const LEGACY_COPY = /迁移于|检测到登录前的旧配置|已启用平台下发|旧连接设置不再参与连接/;

  it.each(['live', 'degraded', 'expired', 'revoked', 'loggedOut'])(
    'removes the knowledge nav item and pane while managed (%s)',
    async (state) => {
      render(<SettingsView api={makeApi({ platformStatus: vi.fn().mockResolvedValue(status(state)) })} />);
      await waitFor(() => expect(screen.queryByRole('button', { name: '知识与数据' })).toBeNull());
      expect(screen.getByRole('button', { name: '大模型连接' })).toBeTruthy();
      expect(screen.getByRole('heading', { name: '大模型连接' })).toBeTruthy();
      expect(screen.queryByTestId('knowledge-rag-group')).toBeNull();
      expect(screen.queryByTestId('knowledge-onto-group')).toBeNull();
      expect(screen.queryByTestId('rag-base-url-input')).toBeNull();
      expect(screen.queryByTestId('rag-api-key-input')).toBeNull();
      expect(screen.queryByTestId('sparkiionto-base-url-input')).toBeNull();
      expect(screen.queryByTestId('sparkiionto-api-token-input')).toBeNull();
      expect(screen.queryByTestId('legacy-connection-superseded')).toBeNull();
      expect(document.body.textContent ?? '').not.toMatch(LEGACY_COPY);
      cleanup();
    },
  );

  it('lands on account with a readable explanation when initialPane targets knowledge while managed', async () => {
    const getSettings = vi.fn().mockResolvedValue({
      activeProviderId: 'deepseek',
      legacy: { supersededAt: '2026-12-12T08:00:00.000Z' },
    });
    render(<SettingsView
      api={makeApi({
        getSettings,
        platformStatus: vi.fn().mockResolvedValue(status('live')),
      })}
      initialPane="knowledge"
    />);
    await waitFor(() => expect(screen.queryByRole('button', { name: '知识与数据' })).toBeNull());
    expect(await screen.findByRole('heading', { name: '账号与平台' })).toBeTruthy();
    const notice = screen.getByTestId('managed-knowledge-notice');
    expect(notice.textContent).toContain('平台管理员');
    expect(notice.textContent).toContain('知识与数据');
    expect(screen.queryByTestId('rag-base-url-input')).toBeNull();
    expect(screen.queryByTestId('sparkiionto-base-url-input')).toBeNull();
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('2026-12-12');
    expect(text).not.toMatch(LEGACY_COPY);
    expect(text).not.toContain('legacy');
  });

  it('lands on account with an explanation when paneRequest targets knowledge while managed (including expired login)', async () => {
    const api = makeApi({ platformStatus: vi.fn().mockResolvedValue(status('expired')) });
    const { rerender } = render(<SettingsView api={api} />);
    await waitFor(() => expect(screen.queryByRole('button', { name: '知识与数据' })).toBeNull());
    rerender(<SettingsView api={api} paneRequest={{ pane: 'knowledge', nonce: 1 }} />);
    expect(await screen.findByRole('heading', { name: '账号与平台' })).toBeTruthy();
    expect(screen.getByTestId('managed-knowledge-notice').textContent).toContain('平台管理员');
    expect(screen.queryByTestId('rag-base-url-input')).toBeNull();
    expect(screen.queryByTestId('legacy-connection-superseded')).toBeNull();
    expect(document.body.textContent ?? '').not.toMatch(LEGACY_COPY);
  });

  it('moves an open knowledge pane to account with an explanation when it becomes managed at runtime', async () => {
    let listener: ((payload: unknown) => void) | undefined;
    const api = makeApi({
      platformStatus: vi.fn().mockResolvedValue({ ...status('loggedOut'), managed: false }),
      on: (channel: string, cb: (payload: unknown) => void) => {
        if (channel === 'platform-status') listener = cb;
        return () => {};
      },
    });
    render(<SettingsView api={api} initialPane="knowledge" />);
    await screen.findByTestId('rag-base-url-input');
    expect(screen.getByRole('button', { name: '知识与数据' })).toBeTruthy();
    act(() => listener?.(status('live')));
    await waitFor(() => expect(screen.queryByRole('button', { name: '知识与数据' })).toBeNull());
    expect(await screen.findByRole('heading', { name: '账号与平台' })).toBeTruthy();
    expect(screen.getByTestId('managed-knowledge-notice').textContent).toContain('平台管理员');
    expect(screen.queryByTestId('rag-base-url-input')).toBeNull();
    expect(document.body.textContent ?? '').not.toMatch(LEGACY_COPY);
  });

  it('clears the managed knowledge notice after the platform stops managing this install', async () => {
    const listeners: Array<(payload: unknown) => void> = [];
    const api = makeApi({
      platformStatus: vi.fn().mockResolvedValue(status('live')),
      on: (channel: string, cb: (payload: unknown) => void) => {
        if (channel === 'platform-status') listeners.push(cb);
        return () => {};
      },
    });
    render(<SettingsView api={api} initialPane="knowledge" />);
    expect(await screen.findByTestId('managed-knowledge-notice')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '账号与平台' })).toBeTruthy();
    expect(listeners.length).toBeGreaterThan(0);
    act(() => listeners.forEach((cb) => cb({ ...status('loggedOut'), managed: false })));
    await waitFor(() => expect(screen.queryByTestId('managed-knowledge-notice')).toBeNull());
    expect(screen.getByRole('heading', { name: '账号与平台' })).toBeTruthy();
  });

  it('keeps the knowledge nav and manual form when the status is not managed', async () => {
    const saveRagSettings = vi.fn().mockResolvedValue({ ok: true });
    render(<SettingsView api={makeApi({
      saveRagSettings,
      platformStatus: vi.fn().mockResolvedValue({ ...status('loggedOut'), managed: false }),
    })} />);
    expect(screen.getByRole('button', { name: '知识与数据' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '知识与数据' }));
    const baseUrl = await screen.findByTestId('rag-base-url-input');
    expect(screen.getByTestId('sparkiionto-base-url-input')).toBeTruthy();
    expect(screen.queryByTestId('legacy-connection-superseded')).toBeNull();
    expect(document.body.textContent ?? '').not.toMatch(LEGACY_COPY);
    fireEvent.change(baseUrl, { target: { value: 'http://127.0.0.1:9382' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(saveRagSettings).toHaveBeenCalled());
  });
});
