import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import { SettingsView } from '../src/shell/SettingsView.js';

afterEach(cleanup);

function makeApi(over: Record<string, unknown> = {}) {
  return {
    getSettings: vi.fn().mockResolvedValue({ activeProviderId: 'deepseek' }),
    saveSettings: vi.fn().mockResolvedValue({}),
    getApiKey: vi.fn().mockResolvedValue(''),
    listProviders: vi.fn().mockResolvedValue([
      { id: 'deepseek', name: 'DeepSeek', kind: 'builtin', baseUrl: 'https://api.deepseek.com', apiKeyAuth: true, oauthAuth: false },
      { id: 'ollama', name: '本地 Ollama', kind: 'custom', baseUrl: 'http://127.0.0.1:11434/v1', apiKeyAuth: false, oauthAuth: false, api: 'openai-completions' },
    ]),
    listModels: vi.fn().mockResolvedValue({ ok: true, models: ['qwen2.5', 'llama3.1'] }),
    testConnection: vi.fn().mockResolvedValue({ ok: true, latencyMs: 86 }),
    saveDocumentParseSettings: vi.fn().mockResolvedValue({ ok: true }),
    listDocumentParseModules: vi.fn().mockResolvedValue([
      { id: 'baseline', label: '基础解析', bundled: true, installed: true, canDownload: false },
      { id: 'seal', label: '印章', bundled: false, installed: false, canDownload: false },
    ]),
    retryDocumentParse: vi.fn().mockResolvedValue({ ok: true }),
    importDocumentParseModule: vi.fn().mockResolvedValue({ ok: true }),
    downloadDocumentParseModule: vi.fn().mockResolvedValue({ ok: true }),
    getDocumentParse: vi.fn().mockResolvedValue({ status: 'stopped', waiting: [] }),
    ...over,
  } as any;
}

describe('SettingsView provider rendering', () => {
  it('renders the provider dropdown from listProviders without non-whitelisted builtins', async () => {
    render(<SettingsView api={makeApi()} />);
    await screen.findByText('已加载本机配置');

    fireEvent.click(screen.getByTestId('provider-select'));
    const optionTexts = screen.getAllByRole('menuitem').map((o) => o.textContent);
    expect(optionTexts.some((text) => text?.includes('DeepSeek'))).toBe(true);
    expect(optionTexts.some((text) => text?.includes('本地 Ollama'))).toBe(true);
    expect(optionTexts.some((text) => text?.includes('Google'))).toBe(false);
    expect(document.querySelector('.dot')).toBeNull();
    expect(screen.queryByText('●')).toBeNull();
  });

  it('hides the base URL field for builtin providers and shows it for custom providers', async () => {
    render(<SettingsView api={makeApi()} />);
    await screen.findByText('已加载本机配置');

    expect(screen.queryByText('接口地址(Base URL)')).toBeNull();

    fireEvent.click(screen.getByTestId('provider-select'));
    fireEvent.click(screen.getByRole('menuitem', { name: /本地 Ollama/ }));
    expect(await screen.findByDisplayValue('http://127.0.0.1:11434/v1')).toBeTruthy();
    expect(screen.getByText('接口地址(Base URL)')).toBeTruthy();
  });

  it('reloads the api key when switching providers', async () => {
    const getApiKey = vi.fn((provider: string) => Promise.resolve(provider === 'ollama' ? 'sk-ollama' : ''));
    render(<SettingsView api={makeApi({ getApiKey })} />);
    await screen.findByText('已加载本机配置');

    fireEvent.click(screen.getByTestId('provider-select'));
    fireEvent.click(screen.getByRole('menuitem', { name: /本地 Ollama/ }));

    expect(await screen.findByDisplayValue('sk-ollama')).toBeTruthy();
    expect(getApiKey).toHaveBeenCalledWith('ollama');
  });

  it('saves the default thinking level', async () => {
    const saveSettings = vi.fn().mockResolvedValue({});
    render(<SettingsView api={makeApi({ saveSettings })} />);
    await screen.findByText('已加载本机配置');
    fireEvent.click(screen.getByTestId('default-thinking-select'));
    fireEvent.click(screen.getByRole('menuitem', { name: '高' }));
    fireEvent.click(screen.getByText('保存'));
    await waitFor(() => expect(saveSettings).toHaveBeenCalled());
    const arg = saveSettings.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.defaultThinkingLevel).toBe('high');
  });

  it('saves the chat detail level from the runtime pane', async () => {
    const saveSettings = vi.fn().mockResolvedValue({});
    render(<SettingsView api={makeApi({ saveSettings })} />);
    await screen.findByText('已加载本机配置');

    fireEvent.click(screen.getByText('智能体与运行'));
    fireEvent.click(screen.getByTestId('chat-detail-level-select'));
    fireEvent.click(screen.getByRole('menuitem', { name: '调试' }));
    fireEvent.click(screen.getByText('保存'));

    await waitFor(() => expect(saveSettings).toHaveBeenCalled());
    const arg = saveSettings.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.chatDetailLevel).toBe('debug');
  });

  it('runtime pane notes that max agents does not constrain document parse', async () => {
    render(<SettingsView api={makeApi()} />);
    await screen.findByText('已加载本机配置');
    fireEvent.click(screen.getByText('智能体与运行'));
    expect(screen.getByText('只约束智能体，不约束文档解析。')).toBeTruthy();
  });
});

describe('SettingsView skills pane', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function skillsApi(over: Record<string, unknown> = {}) {
    return makeApi({
      listUserSkills: vi.fn().mockResolvedValue({
        agent: { id: 'writer', name: '写作助手' },
        skills: [],
      }),
      previewUserSkill: vi.fn().mockResolvedValue({
        ok: true,
        skill: { name: 'summarize', description: 'Summarize text.', hasScripts: false, warnings: [] },
        destName: 'summarize',
      }),
      chooseSkillFolder: vi.fn().mockResolvedValue({ path: '/tmp/summarize' }),
      importUserSkill: vi.fn().mockResolvedValue({ ok: true, name: 'summarize' }),
      uninstallUserSkill: vi.fn().mockResolvedValue({ ok: true }),
      openUserSkillsDir: vi.fn().mockResolvedValue({ ok: true, path: '/tmp/skills' }),
      ...over,
    });
  }

  it('shows the user-library hint and empty copy', async () => {
    render(<SettingsView api={skillsApi()} />);
    await screen.findByText('已加载本机配置');
    fireEvent.click(screen.getByText('技能'));
    expect(await screen.findByText(/仅用于「写作助手」/)).toBeTruthy();
    expect(screen.getByText('还没有安装技能。')).toBeTruthy();
  });

  it('lists installed skill names', async () => {
    render(<SettingsView api={skillsApi({
      listUserSkills: vi.fn().mockResolvedValue({
        agent: { id: 'writer', name: '写作助手' },
        skills: [
          { name: 'summarize', description: 'Summarize text.', hasScripts: false, warnings: [] },
          { name: 'outline', description: 'Make an outline.', hasScripts: true, warnings: [] },
        ],
      }),
    })} />);
    await screen.findByText('已加载本机配置');
    fireEvent.click(screen.getByText('技能'));
    expect(await screen.findByText('summarize')).toBeTruthy();
    expect(screen.getByText('outline')).toBeTruthy();
    expect(screen.getByText('其中的命令仍要审批。')).toBeTruthy();
  });

  it('imports a chosen folder only after the in-app confirm modal is accepted', async () => {
    const nativeConfirm = vi.spyOn(window, 'confirm');
    const api = skillsApi({
      previewUserSkill: vi.fn().mockResolvedValue({
        ok: true,
        skill: { name: 'summarize', description: 'Summarize text.', hasScripts: true, warnings: [] },
        destName: 'summarize',
      }),
    });
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    fireEvent.click(screen.getByText('技能'));
    await screen.findByText(/仅用于/);
    fireEvent.click(screen.getByText('导入文件夹'));
    await waitFor(() => expect(api.chooseSkillFolder).toHaveBeenCalled());
    await waitFor(() => expect(api.previewUserSkill).toHaveBeenCalledWith('/tmp/summarize'));
    const dialog = await screen.findByRole('dialog', { name: '导入技能' });
    expect(dialog.textContent).toContain('summarize');
    expect(dialog.textContent).toContain('其中的命令仍要审批。');
    expect(api.importUserSkill).not.toHaveBeenCalled();
    expect(nativeConfirm).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByTestId('confirm-modal-confirm'));
    await waitFor(() => expect(api.importUserSkill).toHaveBeenCalledWith({ sourceDir: '/tmp/summarize' }));
    expect(api.importUserSkill).toHaveBeenCalledTimes(1);
  });

  it('confirms a skill pack import with pack wording', async () => {
    const api = skillsApi({
      chooseSkillFolder: vi.fn().mockResolvedValue({ path: '/tmp/superpowers' }),
      previewUserSkill: vi.fn().mockResolvedValue({
        ok: true,
        destName: 'superpowers',
        skill: {
          name: 'superpowers',
          description: 'Superpowers skills',
          hasScripts: false,
          warnings: [],
          kind: 'pack',
          skillCount: 2,
        },
      }),
      importUserSkill: vi.fn().mockResolvedValue({ ok: true, name: 'superpowers' }),
    });
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    fireEvent.click(screen.getByText('技能'));
    await screen.findByText(/仅用于/);
    fireEvent.click(screen.getByText('导入文件夹'));
    const dialog = await screen.findByRole('dialog', { name: '导入技能包' });
    expect(dialog.textContent).toContain('技能包');
    expect(dialog.textContent).toContain('superpowers');
    expect(dialog.textContent).toContain('2 个技能');
    fireEvent.click(within(dialog).getByTestId('confirm-modal-confirm'));
    await waitFor(() => expect(api.importUserSkill).toHaveBeenCalledWith({ sourceDir: '/tmp/superpowers' }));
  });

  it('does not import when preview fails on pack destNames', async () => {
    const api = skillsApi({
      previewUserSkill: vi.fn().mockResolvedValue({
        ok: false,
        reason: 'bad-name',
        diagnostics: ['子技能安装名冲突：my-skill'],
      }),
    });
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    fireEvent.click(screen.getByText('技能'));
    await screen.findByText(/仅用于/);
    fireEvent.click(screen.getByText('导入文件夹'));
    await waitFor(() => expect(api.previewUserSkill).toHaveBeenCalledWith('/tmp/summarize'));
    expect(api.importUserSkill).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('asks for overwrite in-app when import returns exists', async () => {
    const nativeConfirm = vi.spyOn(window, 'confirm');
    const importUserSkill = vi.fn()
      .mockResolvedValueOnce({ ok: false, reason: 'exists', name: 'summarize' })
      .mockResolvedValueOnce({ ok: true, name: 'summarize' });
    const api = skillsApi({ importUserSkill });
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    fireEvent.click(screen.getByText('技能'));
    await screen.findByText(/仅用于/);
    fireEvent.click(screen.getByText('导入文件夹'));
    const importDialog = await screen.findByRole('dialog', { name: '导入技能' });
    fireEvent.click(within(importDialog).getByTestId('confirm-modal-confirm'));
    const overwriteDialog = await screen.findByRole('dialog', { name: '覆盖同名技能' });
    expect(overwriteDialog.textContent).toContain('已存在');
    expect(overwriteDialog.textContent).toContain('要覆盖吗');
    fireEvent.click(within(overwriteDialog).getByTestId('confirm-modal-confirm'));
    await waitFor(() => expect(importUserSkill).toHaveBeenCalledTimes(2));
    expect(importUserSkill).toHaveBeenNthCalledWith(1, { sourceDir: '/tmp/summarize' });
    expect(importUserSkill).toHaveBeenNthCalledWith(2, { sourceDir: '/tmp/summarize', overwrite: true });
    expect(nativeConfirm).not.toHaveBeenCalled();
  });

  it('uninstalls a destName after in-app confirm', async () => {
    const uninstallUserSkill = vi.fn().mockResolvedValue({ ok: true });
    const api = skillsApi({
      listUserSkills: vi.fn().mockResolvedValue({
        agent: { id: 'writer', name: '写作助手' },
        skills: [{ name: 'summarize', description: 'Summarize text.', hasScripts: false, warnings: [] }],
      }),
      uninstallUserSkill,
    });
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    fireEvent.click(screen.getByText('技能'));
    await screen.findByText('summarize');
    fireEvent.click(screen.getByText('卸载'));
    const dialog = await screen.findByRole('dialog', { name: '卸载技能' });
    expect(dialog.textContent).toContain('卸载技能「summarize」？');
    expect(uninstallUserSkill).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByTestId('confirm-modal-confirm'));
    await waitFor(() => expect(uninstallUserSkill).toHaveBeenCalledWith({ name: 'summarize' }));
  });

  it('cancels import and uninstall without side effects (cancel / Esc)', async () => {
    const api = skillsApi({
      listUserSkills: vi.fn().mockResolvedValue({
        agent: { id: 'writer', name: '写作助手' },
        skills: [{ name: 'summarize', description: 'Summarize text.', hasScripts: false, warnings: [] }],
      }),
    });
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    fireEvent.click(screen.getByText('技能'));
    await screen.findByText('summarize');

    fireEvent.click(screen.getByText('导入文件夹'));
    await screen.findByRole('dialog', { name: '导入技能' });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.importUserSkill).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('卸载'));
    const dialog = await screen.findByRole('dialog', { name: '卸载技能' });
    fireEvent.click(within(dialog).getByTestId('confirm-modal-cancel'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.uninstallUserSkill).not.toHaveBeenCalled();
  });

  it('opens the skills folder', async () => {
    const api = skillsApi();
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    fireEvent.click(screen.getByText('技能'));
    await screen.findByText(/仅用于/);
    fireEvent.click(screen.getByText('打开技能文件夹'));
    await waitFor(() => expect(api.openUserSkillsDir).toHaveBeenCalled());
  });

  it('shows the no-user-library empty state and disables actions', async () => {
    const api = skillsApi({
      listUserSkills: vi.fn().mockResolvedValue({ agent: null, skills: [] }),
    });
    render(<SettingsView api={api} />);
    await screen.findByText('已加载本机配置');
    fireEvent.click(screen.getByText('技能'));
    expect(await screen.findByText('未配置用户技能库')).toBeTruthy();
    expect((screen.getByText('导入文件夹') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByText('打开技能文件夹') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('SettingsView about pane', () => {
  it('shows company / channel without build-time signing notes', async () => {
    render(<SettingsView api={makeApi()} />);
    await screen.findByText('已加载本机配置');
    fireEvent.click(screen.getByText('关于'));

    expect(screen.getByText('深圳宇岳向上科技有限公司')).toBeTruthy();
    expect(screen.getByText('内部试用版')).toBeTruthy();
    // 构建说明与签名机制不进入常规 UI（本任务表 B · a/e）。
    expect(screen.queryByText(/SmartScreen/)).toBeNull();
    expect(screen.queryByText(/未签名/)).toBeNull();
  });
});

describe('SettingsView connection probes', () => {
  it('re-enables fetch models after the IPC rejects and shows the concrete error', async () => {
    const listModels = vi.fn().mockRejectedValue(new Error('Error invoking remote method: ECONNREFUSED'));
    render(<SettingsView api={makeApi({ listModels })} />);
    await screen.findByText('已加载本机配置');

    fireEvent.click(screen.getByText('拉取模型列表（联网）'));

    const alert = await screen.findByTestId('probe-error');
    expect(alert.textContent).toContain('ECONNREFUSED');
    const again = screen.getByText('拉取模型列表（联网）') as HTMLButtonElement;
    expect(again.disabled).toBe(false);

    fireEvent.click(again);
    await waitFor(() => expect(listModels).toHaveBeenCalledTimes(2));
  });

  it('re-enables test connection after the IPC rejects', async () => {
    const testConnection = vi.fn().mockRejectedValue(new Error('Error invoking remote method: boom'));
    render(<SettingsView api={makeApi({ testConnection })} />);
    await screen.findByText('已加载本机配置');

    fireEvent.click(screen.getByText('测试连接'));

    expect((await screen.findByTestId('probe-error')).textContent).toContain('boom');
    const again = screen.getByText('测试连接') as HTMLButtonElement;
    expect(again.disabled).toBe(false);
    fireEvent.click(again);
    await waitFor(() => expect(testConnection).toHaveBeenCalledTimes(2));
  });

  it('probes the current form values instead of the saved provider config', async () => {
    const testConnection = vi.fn().mockResolvedValue({ ok: true, latencyMs: 12 });
    render(<SettingsView api={makeApi({ testConnection })} />);
    await screen.findByText('已加载本机配置');

    fireEvent.click(screen.getByTestId('provider-select'));
    fireEvent.click(screen.getByRole('menuitem', { name: /本地 Ollama/ }));

    const baseUrl = screen.getByTestId('base-url-input') as HTMLTextAreaElement;
    expect(baseUrl.value).toBe('http://127.0.0.1:11434/v1');
    // 改完地址不保存就直接测：这是之前必然 fetch failed 的那条路。
    fireEvent.change(baseUrl, { target: { value: 'http://10.0.0.9:8000/v1' } });
    fireEvent.click(screen.getByText('测试连接'));

    await waitFor(() => expect(testConnection).toHaveBeenCalledWith('ollama', null, {
      baseUrl: 'http://10.0.0.9:8000/v1',
      api: 'openai-completions',
    }));
    // Key 留空时由主进程回退到已保存的 Key，UI 必须说明这一点。
    expect(screen.getByTestId('probe-target-note').textContent).toContain('Key 留空时使用已保存的 Key');
  });

  it('drops a stale probe response when the provider changes mid-flight', async () => {
    let resolveFirst: (value: unknown) => void = () => {};
    const listModels = vi.fn(() => new Promise((resolve) => { resolveFirst = resolve; }));
    render(<SettingsView api={makeApi({ listModels })} />);
    await screen.findByText('已加载本机配置');

    fireEvent.click(screen.getByText('拉取模型列表（联网）'));
    fireEvent.click(screen.getByTestId('provider-select'));
    fireEvent.click(screen.getByRole('menuitem', { name: /本地 Ollama/ }));

    resolveFirst({ ok: true, models: ['stale-model'] });
    await waitFor(() => expect(screen.queryByText('stale-model')).toBeNull());
    // 切服务商顺手清掉旧请求的忙态，按钮不会卡在「拉取中…」。
    expect((screen.getByText('拉取模型列表（联网）') as HTMLButtonElement).disabled).toBe(false);
  });
});
