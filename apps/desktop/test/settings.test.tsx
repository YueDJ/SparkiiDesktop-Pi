import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { SettingsView } from '../src/shell/SettingsView.js';

afterEach(cleanup);

function makeApi(over: Record<string, unknown> = {}) {
  return {
    getSettings: vi.fn().mockResolvedValue({ activeProviderId: 'deepseek' }),
    saveSettings: vi.fn().mockResolvedValue({}),
    listProviders: vi.fn().mockResolvedValue([
      { id: 'deepseek', name: 'DeepSeek', kind: 'builtin', baseUrl: 'https://api.deepseek.com', apiKeyAuth: true, oauthAuth: false },
      { id: 'ollama', name: '本地 Ollama', kind: 'custom', baseUrl: 'http://127.0.0.1:11434/v1', apiKeyAuth: false, oauthAuth: false, api: 'openai-completions' },
    ]),
    listModels: vi.fn().mockResolvedValue({ ok: true, models: ['qwen2.5', 'llama3.1'] }),
    testConnection: vi.fn().mockResolvedValue({ ok: true, latencyMs: 86 }),
    recentLogs: vi.fn().mockResolvedValue({ ok: true, rows: [], truncated: false }),
    listDiagnosticsExports: vi.fn().mockResolvedValue([]),
    diagnosticsPreview: vi.fn(),
    diagnosticsExport: vi.fn(),
    diagnosticsListSessions: vi.fn(),
    showDiagnosticsInFolder: vi.fn(),
    saveDocumentParseSettings: vi.fn().mockResolvedValue({ ok: true }),
    listDocumentParseModules: vi.fn().mockResolvedValue([]),
    retryDocumentParse: vi.fn().mockResolvedValue({ ok: true }),
    importDocumentParseModule: vi.fn().mockResolvedValue({ ok: true }),
    downloadDocumentParseModule: vi.fn().mockResolvedValue({ ok: true }),
    getDocumentParse: vi.fn().mockResolvedValue({ status: 'stopped', waiting: [] }),
    ...over,
  } as any;
}

describe('SettingsView', () => {
  it('renders the LLM pane with model list and connection status sections', () => {
    render(<SettingsView api={makeApi()} />);
    expect(screen.getAllByText('大模型连接').length).toBeGreaterThan(0);
    expect(screen.getByText('连接状态')).toBeTruthy();
    expect(screen.getByText('模型列表')).toBeTruthy();
  });

  it('uses the grouped navigation and no longer exposes the fake privacy / approval panes', () => {
    render(<SettingsView api={makeApi()} />);
    expect(screen.queryByRole('button', { name: '数据与隐私' })).toBeNull();
    expect(screen.queryByRole('button', { name: '审批与安全' })).toBeNull();
    expect(screen.getByRole('button', { name: '软件更新' })).toBeTruthy();
    const groups = Array.from(document.querySelectorAll('.ui-settings-nav-label')).map((el) => el.textContent);
    expect(groups).toEqual(['账号与平台', '模型与知识', '运行', '记录与更新', '外观与关于']);
  });

  it('shows the skills pane in the settings nav', async () => {
    render(<SettingsView api={makeApi()} />);
    fireEvent.click(screen.getByText('技能'));
    expect(await screen.findByText('未配置用户技能库')).toBeTruthy();
  });

  it('fetches models over the network and populates the default-model dropdown', async () => {
    const api = makeApi();
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    fireEvent.click(screen.getByText('拉取模型列表（联网）'));
    await screen.findByText(/已联网拉取 2 个模型/);

    expect(screen.getAllByText('qwen2.5').length).toBeGreaterThan(0);
    expect(screen.getAllByText('llama3.1').length).toBeGreaterThan(0);
    // Key 留空时传 null（而不是空串），主进程才能回退到已保存的 Key。
    expect(api.listModels).toHaveBeenCalledWith('deepseek', null, undefined);

    fireEvent.click(screen.getByTestId('default-model-select'));
    expect(screen.getByRole('menuitem', { name: 'qwen2.5' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'llama3.1' })).toBeTruthy();
  });

  it('tests the connection and reports reachability', async () => {
    const api = makeApi();
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    fireEvent.click(screen.getByText('测试连接'));
    await screen.findByText('已连接 · 86ms');
    expect(api.testConnection).toHaveBeenCalledWith('deepseek', null, undefined);
  });

  it('saves settings including canonical route keys via IPC', async () => {
    const api = makeApi();
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');

    fireEvent.click(screen.getByText('拉取模型列表（联网）'));
    await screen.findByText(/已联网拉取 2 个模型/);
    fireEvent.click(screen.getByTestId('default-model-select'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'qwen2.5' }));
    fireEvent.click(screen.getByText('保存'));
    await screen.findByText('设置已保存');

    expect(api.saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({ activeProviderId: 'deepseek', defaultModel: 'qwen2.5', routes: {} }),
    );
  });

  it('changes the log level and saves it', async () => {
    const api = makeApi();
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    fireEvent.click(screen.getByText('智能体与运行'));
    fireEvent.click(screen.getByTestId('log-level-select'));
    fireEvent.click(screen.getByRole('menuitem', { name: '调试' }));
    fireEvent.click(screen.getByText('保存'));
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalled());
    expect(api.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ logLevel: 'debug' }));
  });

  it('has no native select on converted settings panes', async () => {
    const api = makeApi({
      queryAudit: vi.fn().mockResolvedValue([]),
      listRagDatasets: vi.fn().mockResolvedValue({ ok: true, datasets: [] }),
      listAgents: vi.fn().mockResolvedValue([
        { id: 'knowledge-qa', name: '企业知识问答', knowledge: { enabled: true } },
      ]),
    });
    const { container } = render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    for (const name of ['大模型连接', '知识与数据', '智能体与运行', '外观', '审计']) {
      fireEvent.click(screen.getByRole('button', { name }));
      expect(container.querySelector('select'), name).toBeNull();
    }
  });
});

describe('审计的唯一家', () => {
  it('initialPane="audit" 仍然落在 设置 → 记录与更新 → 审计', async () => {
    const queryAudit = vi.fn().mockResolvedValue([]);
    render(<SettingsView api={makeApi({ queryAudit })} initialPane="audit" />);
    // 页头还是「审计」，读数由审计 pane 自己拉。
    expect(await screen.findByRole('heading', { name: '审计' })).toBeTruthy();
    await waitFor(() => expect(queryAudit).toHaveBeenCalled());
    expect(await screen.findByText('暂无审计记录')).toBeTruthy();
    // 顶层审计屏已退场：设置页是唯一能到审计的地方。
    expect(screen.getByText('记录与更新')).toBeTruthy();
  });
});
