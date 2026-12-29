import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { PlatformSection } from '../src/shell/PlatformSection.js';
import type { PlatformStatusView } from '../electron/preload/api-types.js';

afterEach(cleanup);

const LIVE: PlatformStatusView = {
  state: 'live',
  baseUrl: 'https://rag.corp.com',
  displayName: '张三',
  source: 'platform',
  features: { tenderRadar: true },
  datasets: [
    { id: 'ds_1', name: '企业资质与案例库', docCount: 128 },
    { id: 'ds_2', name: '招标文件模板库', docCount: 46 },
  ],
  firstRun: false,
  remembered: true,
};

function makeApi(over: Record<string, unknown> = {}) {
  return {
    platformStatus: vi.fn().mockResolvedValue(LIVE),
    platformRefreshKnowledge: vi.fn().mockResolvedValue({ ok: true }),
    platformLogout: vi.fn().mockResolvedValue({ ok: true }),
    getSettings: vi.fn().mockResolvedValue({
      rag: { bindings: [{ agentId: 'knowledge-qa', defaultDatasetId: 'ds_1' }] },
    }),
    listAgents: vi.fn().mockResolvedValue([
      { id: 'knowledge-qa', knowledge: { enabled: true, backend: 'sparkiirag' } },
      { id: 'bid-writing', knowledge: { enabled: true, backend: 'sparkiirag' } },
    ]),
    saveRagSettings: vi.fn().mockResolvedValue({ ok: true }),
    on: () => () => {},
    ...over,
  } as any;
}

describe('platform dataset default', () => {
  it('masks the signed-in email by default and offers an explicit reveal', async () => {
    const api = makeApi({
      platformStatus: vi.fn().mockResolvedValue({ ...LIVE, email: 'sadmin@cyml.com' }),
    });
    render(<PlatformSection api={api} />);
    await screen.findByText('企业资质与案例库');
    expect(document.body.textContent ?? '').not.toContain('sadmin@cyml.com');
    const email = screen.getByTestId('platform-account-email');
    expect(email.textContent).toBe('sa***@cyml.com');
    expect(email.getAttribute('title')).toBe('sadmin@cyml.com');
    fireEvent.click(screen.getByTestId('platform-account-email-toggle'));
    expect(screen.getByTestId('platform-account-email').textContent).toBe('sadmin@cyml.com');
    fireEvent.click(screen.getByTestId('platform-account-email-toggle'));
    expect(screen.getByTestId('platform-account-email').textContent).toBe('sa***@cyml.com');
  });

  it('shows the platform datasets and saves only the binding choice', async () => {
    const api = makeApi();
    render(<PlatformSection api={api} />);
    await screen.findByText('招标文件模板库');
    expect((screen.getByTestId('platform-dataset-ds_1').querySelector('input') as HTMLInputElement).checked).toBe(true);

    fireEvent.click(screen.getByTestId('platform-dataset-ds_2'));
    await waitFor(() => expect(api.saveRagSettings).toHaveBeenCalled());
    const saved = api.saveRagSettings.mock.calls[0][0] as { bindings: Array<{ agentId: string; defaultDatasetId: string }> };
    expect(saved.bindings).toEqual(expect.arrayContaining([
      { agentId: 'knowledge-qa', defaultDatasetId: 'ds_2' },
      { agentId: 'bid-writing', defaultDatasetId: 'ds_2' },
    ]));
    // 只保存选择：不出现文档正文 / content 字段。
    expect(JSON.stringify(saved)).not.toContain('content');
    expect(JSON.stringify(saved)).not.toContain('128');
  });

  it('shows the access-disabled copy without a re-login button', async () => {
    const api = makeApi({
      platformStatus: vi.fn().mockResolvedValue({
        ...LIVE, state: 'degraded', notice: 'access_disabled', source: 'platform',
      }),
    });
    render(<PlatformSection api={api} />);
    expect(await screen.findByText('该部署未开放客户端接入')).toBeTruthy();
    expect(screen.getByText(/本地 Agent 与本地项目照常/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重新登录' })).toBeNull();
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
    expect(screen.getByText('未开放接入')).toBeTruthy();
  });

  it('clears a stale default when the platform sends no datasets', async () => {
    const api = makeApi({
      platformStatus: vi.fn().mockResolvedValue({ ...LIVE, datasets: [] }),
      getSettings: vi.fn().mockResolvedValue({
        rag: { bindings: [{ agentId: 'knowledge-qa', defaultDatasetId: 'ds_old' }] },
      }),
    });
    render(<PlatformSection api={api} />);
    await screen.findByText('平台没有可用的数据集。');
    await waitFor(() => expect(api.saveRagSettings).toHaveBeenCalled());
    const saved = api.saveRagSettings.mock.calls[0][0] as { bindings: Array<{ agentId: string; defaultDatasetId: string }> };
    expect(saved.bindings).toEqual([]);
  });

  it('clears a default that disappeared from the current platform list', async () => {
    const api = makeApi({
      getSettings: vi.fn().mockResolvedValue({
        rag: { bindings: [{ agentId: 'knowledge-qa', defaultDatasetId: 'ds_gone' }] },
      }),
    });
    render(<PlatformSection api={api} />);
    await screen.findByText('企业资质与案例库');
    await waitFor(() => expect(api.saveRagSettings).toHaveBeenCalled());
    const saved = api.saveRagSettings.mock.calls[0][0] as { bindings: unknown[] };
    expect(saved.bindings).toEqual([]);
    expect(screen.getByTestId('platform-dataset-ds_1').querySelector('input')).toHaveProperty('checked', false);
  });

  it('keeps valid bindings while pruning only the ghost ones', async () => {
    const api = makeApi({
      getSettings: vi.fn().mockResolvedValue({
        rag: { bindings: [
          { agentId: 'knowledge-qa', defaultDatasetId: 'ds_1' },
          { agentId: 'bid-writing', defaultDatasetId: 'ds_gone' },
        ] },
      }),
    });
    render(<PlatformSection api={api} />);
    await screen.findByText('企业资质与案例库');
    await waitFor(() => expect(api.saveRagSettings).toHaveBeenCalled());
    const saved = api.saveRagSettings.mock.calls[0][0] as { bindings: unknown[] };
    expect(saved.bindings).toEqual([{ agentId: 'knowledge-qa', defaultDatasetId: 'ds_1' }]);
    expect(screen.getByTestId('platform-dataset-ds_1').querySelector('input')).toHaveProperty('checked', true);
  });

  it('skips clearing and saving while knowledge datasets are partial, keeping the stored binding', async () => {
    let listener: ((payload: unknown) => void) | undefined;
    const api = makeApi({
      platformStatus: vi.fn().mockResolvedValue({ ...LIVE, datasets: [], knowledgePartial: true }),
      getSettings: vi.fn().mockResolvedValue({
        rag: { bindings: [{ agentId: 'knowledge-qa', defaultDatasetId: 'ds_1' }] },
      }),
      on: (channel: string, callback: (payload: unknown) => void) => {
        if (channel === 'platform-status') listener = callback;
        return () => {};
      },
    });
    render(<PlatformSection api={api} />);
    await screen.findByText('平台没有可用的数据集。');
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    expect(api.saveRagSettings).not.toHaveBeenCalled();

    // Once a complete list arrives, the untouched local binding is still selected.
    act(() => listener?.({ ...LIVE }));
    await waitFor(() => expect((screen.getByTestId('platform-dataset-ds_1').querySelector('input') as HTMLInputElement).checked).toBe(true));
    expect(api.saveRagSettings).not.toHaveBeenCalled();
  });

  it('does not write when stored bindings are empty or missing', async () => {
    for (const getSettings of [
      vi.fn().mockResolvedValue({ rag: { bindings: [] } }),
      vi.fn().mockResolvedValue({}),
    ]) {
      cleanup();
      const api = makeApi({ getSettings });
      render(<PlatformSection api={api} />);
      await screen.findByText('企业资质与案例库');
      expect(api.saveRagSettings).not.toHaveBeenCalled();
    }
  });
});
