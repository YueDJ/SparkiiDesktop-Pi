import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import { ContractAgentSurface } from '../agents/contract-review/surface/index.js';
import {
  builtinConfig,
  clearSparkii,
  enterpriseConfig,
  installSparkii,
  makeActions,
  makeSession,
} from './contract-review-ui-helpers.js';

const AGENT = { id: 'contract-review', name: '合同审核智能体', surfaceType: 'workflow' as const };

afterEach(() => {
  cleanup();
  clearSparkii();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function openSettings(apiOver: Record<string, unknown> = {}) {
  const mock = installSparkii(apiOver);
  const actions = makeActions();
  const utils = render(
    <ContractAgentSurface
      agent={AGENT}
      sessionId="s-1"
      mode="live"
      session={makeSession()}
      actions={actions}
    />,
  );
  await waitFor(() => expect(mock.api.contractConfigState).toHaveBeenCalled());
  await waitFor(() => expect(mock.api.contractListReviews).toHaveBeenCalled());
  fireEvent.click(screen.getByTestId('open-settings'));
  await screen.findByTestId('contract-settings');
  return { ...utils, api: mock.api, emit: mock.emit, actions };
}

describe('W6 只读设置（11）', () => {
  it('展示企业配置版本/发布人/来源/同步/公司/知识库/清单模板/法规库，且无配置写控件', async () => {
    const { container } = await openSettings();
    const page = screen.getByTestId('contract-settings');
    await waitFor(() => expect(page.textContent).toContain('企业配置 v3'));
    expect(page.textContent).toContain('李静（法务管理员）');
    // 发布时间是 UTC Z：按本机时区显示（UTC+8 下为 16:40），不得显示 UTC 08:40。
    const published = new Date('2026-12-22T08:40:00Z');
    const pad = (n: number) => String(n).padStart(2, '0');
    const publishedLocal = `${published.getFullYear()}-${pad(published.getMonth() + 1)}-${pad(published.getDate())} ${pad(published.getHours())}:${pad(published.getMinutes())}`;
    expect(page.textContent).toContain(publishedLocal);
    if (new Date().getTimezoneOffset() === -480) expect(page.textContent).not.toContain('2026-12-22 08:40');
    expect(page.textContent).toContain('SparkiiRAG 平台 · 合同审核设置');
    expect(page.textContent).toContain('ETag 匹配');
    expect(page.textContent).toContain('辰普森（上海）数字科技有限公司');
    expect(page.textContent).toContain('乙方');
    expect(page.textContent).toContain('平衡');
    expect(page.textContent).toContain('软件 / BIM');
    // 知识库名称来自 datasets，missing 用数量提示
    const knowledge = screen.getByTestId('settings-knowledge');
    expect(knowledge.textContent).toContain('合同商务');
    expect(knowledge.textContent).toContain('608 文档');
    expect(knowledge.textContent).toContain('软研');
    expect(screen.getByTestId('knowledge-missing-notice').textContent).toContain('部分知识库你无权访问（1 个）');
    // 清单与模板可用性
    expect(screen.getByTestId('settings-rules-template').textContent).toContain('辰普森标准清单 v3');
    expect(screen.getByTestId('settings-template-name').textContent).toContain('2026 版模板 · 2026');
    expect(screen.getByTestId('settings-template').textContent).toContain('锁定条款 12 条 · 可填字段 18 项');
    // 法规库与 checksum 摘要（不展示完整 checksum）
    const law = screen.getByTestId('settings-law');
    expect(law.textContent).toContain('v2026.12');
    expect(law.textContent).toContain('平台快照');
    expect(screen.getByTestId('law-checksum').textContent).toBe('bbbbbbbbbbbb…');
    expect(container.textContent).not.toContain('b'.repeat(64));
    // 无配置写入控件 / 不伪造发布说明
    const buttons = Array.from(page.querySelectorAll('button')).map((b) => b.textContent ?? '');
    expect(buttons.some((t) => /编辑|保存|发布|删除/.test(t))).toBe(false);
    expect(page.textContent).not.toContain('changelog');
    expect(page.textContent).not.toContain('发布说明');
  });

  it('管理员入口仅 admin/super_admin 可见；打开失败可读常驻、可关闭，不展示服务端原样 JSON', async () => {
    // 非管理员（即使本地 subject 带 admin，平台会话 roles 为准不显示入口）
    const first = await openSettings({
      getLocalSubject: vi.fn().mockResolvedValue({ userId: 'u1', roles: ['admin'] }),
      platformStatus: vi.fn().mockResolvedValue({ state: 'live', roles: ['sales'] }),
    });
    await waitFor(() => expect(screen.queryByTestId('contract-settings')).toBeTruthy());
    expect(screen.queryByText('在浏览器打开平台设置')).toBeNull();
    expect(screen.queryByTestId('admin-settings-card')).toBeNull();
    first.unmount();
    cleanup();
    clearSparkii();

    // 管理员 + 失败提示
    const open = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: '平台地址无效或不受支持' })
      .mockResolvedValueOnce({ ok: false, error: '{"secret":"stack"}' });
    await openSettings({
      // W6 只信平台会话 roles（与 Main openPlatformContractSettings 同口径）
      getLocalSubject: vi.fn().mockResolvedValue({ userId: 'u-admin', roles: ['sales'] }),
      platformStatus: vi.fn().mockResolvedValue({ state: 'live', roles: ['admin'] }),
      openPlatformContractSettings: open,
    });
    const adminBtn = await screen.findByTestId('open-platform-settings');
    expect(adminBtn.textContent).toBe('在浏览器打开平台设置');
    expect(screen.getByTestId('admin-settings-card').textContent).toContain('仅管理员可见');
    fireEvent.click(adminBtn);
    const err = await screen.findByTestId('platform-settings-error');
    expect(err.getAttribute('role')).toBe('alert');
    expect(err.textContent).toContain('平台地址无效或不受支持');
    vi.useFakeTimers();
    vi.advanceTimersByTime(60_000);
    expect(screen.getByTestId('platform-settings-error')).toBeTruthy();
    vi.useRealTimers();
    // 关闭后再次打开：原始 JSON 错误不直出
    fireEvent.click(screen.getByLabelText('关闭错误提示'));
    expect(screen.queryByTestId('platform-settings-error')).toBeNull();
    fireEvent.click(screen.getByTestId('open-platform-settings'));
    await screen.findByTestId('platform-settings-error');
    expect(screen.getByTestId('platform-settings-error').textContent).not.toContain('secret');
    expect(screen.getByTestId('platform-settings-error').textContent).not.toContain('{');
    expect(open).toHaveBeenCalledTimes(2);
    cleanup();
    clearSparkii();

    // 旧宿主没有 platformStatus roles 时才回退 getLocalSubject roles
    await openSettings({
      platformStatus: undefined,
      getLocalSubject: vi.fn().mockResolvedValue({ userId: 'u-admin', roles: ['super_admin'] }),
    });
    expect(await screen.findByTestId('open-platform-settings')).toBeTruthy();
  });

  it('有新版本显示「新版本 vN · 立即更新」不弹模态；点击只调用一次且清除提示；刷新走 configRefresh', async () => {
    let resolveUpdate: ((v: any) => void) | null = null;
    const updateNow = vi.fn().mockImplementation(() => new Promise((resolve) => { resolveUpdate = resolve; }));
    const refresh = vi.fn().mockResolvedValue(enterpriseConfig());
    const initial = enterpriseConfig({
      newVersion: { configVersion: 4, discoveredFrom: 'bootstrap', updatedAt: '2026-12-24T09:00:00Z' },
    });
    await openSettings({
      contractConfigState: vi.fn().mockResolvedValue(initial),
      contractConfigUpdateNow: updateNow,
      contractConfigRefresh: refresh,
    });
    const updateBtn = await screen.findByTestId('settings-update-now');
    expect(updateBtn.textContent).toBe('新版本 v4 · 立即更新');
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(updateBtn);
    fireEvent.click(updateBtn);
    expect(updateNow).toHaveBeenCalledTimes(1);
    expect((screen.getByTestId('settings-update-now') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      resolveUpdate!(enterpriseConfig());
    });
    await waitFor(() => expect(screen.queryByTestId('settings-update-now')).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
    // 刷新
    fireEvent.click(screen.getByTestId('settings-refresh'));
    await waitFor(() => expect(refresh).toHaveBeenCalledWith({ forceAcl: true }));
  });

  it('知识库空绑定 / 全无权限提示', async () => {
    const empty = await openSettings({
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({
        knowledge: { datasetIds: [], datasets: [], missingDatasetCount: 0, datasetIdsEmptySemantics: 'none', topK: 5, similarityThreshold: 0.7 },
      })),
    });
    await waitFor(() => expect(screen.getByTestId('knowledge-empty-notice').textContent).toContain('企业未绑定知识库'));
    expect(empty.api.contractConfigState).toHaveBeenCalled();
    cleanup();
    clearSparkii();

    await openSettings({
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({
        knowledge: { datasetIds: [], datasets: [], missingDatasetCount: 2, datasetIdsEmptySemantics: 'none', topK: 5, similarityThreshold: 0.7 },
      })),
    });
    const notice = await screen.findByTestId('knowledge-missing-notice');
    expect(notice.textContent).toContain('绑定库均无权访问');
    expect(notice.textContent).not.toContain('财务');
  });

  it('法规库：快照版本 ≠ 平台版本 / D4 有新版本快照可更新 / 无有效快照无法条可用', async () => {
    await openSettings({
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({
        lawLibrary: {
          configuredId: 'prc-contract-law',
          configuredVersion: '2026.12',
          configuredChecksum: 'a'.repeat(64),
          snapshotId: 'prc-contract-law',
          snapshotVersion: '2026.11',
          snapshotChecksum: 'c'.repeat(64),
          snapshotSource: 'cache',
          versionAligned: false,
          snapshotValid: true,
        },
      })),
    });
    const mismatch = await screen.findByTestId('law-mismatch');
    expect(mismatch.textContent).toContain('快照版本 ≠ 平台版本');
    expect(screen.getByTestId('law-update-hint').textContent).toContain('法规库有新版本快照可更新');
    expect(screen.getByTestId('settings-law').textContent).toContain('v2026.11');
    expect(screen.getByTestId('settings-law').textContent).toContain('本机缓存');
    cleanup();
    clearSparkii();

    await openSettings({
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({
        lawLibrary: {
          configuredId: 'prc-contract-law',
          configuredVersion: '2026.12',
          configuredChecksum: 'a'.repeat(64),
          snapshotId: null,
          snapshotVersion: null,
          snapshotChecksum: null,
          snapshotSource: 'none',
          versionAligned: false,
          snapshotValid: false,
        },
      })),
    });
    expect((await screen.findByTestId('law-unavailable')).textContent).toContain('无法条可用');
    expect(screen.getByTestId('settings-law').textContent).toContain('无有效快照');
  });

  it('模板可用性：forbidden/missing 只显示不可用+counts，不泄名称/版本/通过；comparison_disabled 显示未启用且无通过；无模板显示跳过', async () => {
    const forbidden = await openSettings({
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({
        configSummary: {
          ...enterpriseConfig().configSummary,
          template: {
            templateId: 'tpl-x',
            templateAccess: 'forbidden',
            version: 'Ver-9.9',
            documentName: '机密模板名称X',
            lockedCount: 4,
            fillableCount: 2,
          },
        },
      })),
    });
    const tpl = await screen.findByTestId('settings-template');
    await waitFor(() => expect(tpl.getAttribute('data-template-access')).toBe('forbidden'));
    expect(tpl.textContent).toContain('模板不可用');
    expect(tpl.textContent).toContain('锁定条款 4 条');
    expect(tpl.textContent).toContain('可填字段 2 项');
    expect(forbidden.container.textContent).not.toContain('机密模板名称X');
    expect(forbidden.container.textContent).not.toContain('Ver-9.9');
    expect(forbidden.container.textContent).not.toContain('通过');
    expect(forbidden.container.textContent).not.toContain('已用最新模板');
    cleanup();
    clearSparkii();

    const disabled = await openSettings({
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({
        configSummary: {
          ...enterpriseConfig().configSummary,
          template: {
            templateId: 'tpl-x',
            templateAccess: 'ok',
            comparisonEnabled: false,
            lockedCount: 4,
            fillableCount: 2,
          } as any,
        },
      })),
    });
    const tplDisabled = await screen.findByTestId('settings-template');
    await waitFor(() => expect(tplDisabled.textContent).toContain('模板检查未启用'));
    expect(disabled.container.textContent).not.toContain('通过');
    expect(disabled.container.textContent).not.toContain('模板已一致');
    cleanup();
    clearSparkii();

    await openSettings({
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({
        configSummary: { ...enterpriseConfig().configSummary, template: null },
      })),
    });
    expect((await screen.findByTestId('settings-template-status')).textContent).toContain('未配置模板');
  });

  it('12/5xx 与 bootstrap partial：错误条常驻可关闭/重试，缓存 v3 保留，不标未配置或通用内置清单', async () => {
    const refresh = vi.fn().mockResolvedValue(enterpriseConfig({ phase: 'ready' }));
    await openSettings({
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({
        phase: 'stale',
        source: 'cache',
        lastError: { kind: 'server', message: '{"raw":"server"}', retryable: true, at: '2026-12-23T02:30:00Z' },
      })),
      contractConfigRefresh: refresh,
    });
    const banner = await screen.findByTestId('contract-config-error');
    expect(banner.textContent).toContain('配置同步失败：平台暂时不可用');
    expect(banner.textContent).toContain('企业配置 v3');
    expect(screen.getByTestId('settings-config-card').textContent).toContain('企业配置 v3');
    expect(screen.getByTestId('settings-config-card').textContent).toContain('使用缓存 v3');
    expect(screen.getByTestId('contract-settings').textContent).not.toContain('未配置');
    expect(screen.getByTestId('contract-settings').textContent).not.toContain('通用内置清单');
    expect(document.body.textContent).not.toContain('raw');
    vi.useFakeTimers();
    vi.advanceTimersByTime(60_000);
    expect(screen.getByTestId('contract-config-error')).toBeTruthy();
    vi.useRealTimers();
    fireEvent.click(screen.getByText('重试'));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId('contract-config-error')).toBeNull());
    cleanup();
    clearSparkii();

    await openSettings({
      contractConfigState: vi.fn().mockResolvedValue(enterpriseConfig({
        phase: 'stale',
        source: 'cache',
        lastError: { kind: 'bootstrap-partial', message: 'partial', retryable: true, at: '2026-12-23T02:30:00Z' },
      })),
    });
    const partialBanner = await screen.findByTestId('contract-config-error');
    expect(partialBanner.textContent).toContain('配置同步异常：平台返回配置不完整');
    expect(screen.getByTestId('contract-settings').textContent).not.toContain('未配置');
    expect(screen.getByTestId('contract-settings').textContent).not.toContain('通用内置清单');
  });

  it('未登录/离线回退：只读设置明确标注通用内置清单与说明，不显示企业信息/管理员按钮', async () => {
    const { container } = await openSettings({
      contractConfigState: vi.fn().mockResolvedValue(builtinConfig({ phase: 'auth-required' })),
    });
    await waitFor(() => expect(screen.getByTestId('settings-builtin-note').textContent).toContain('通用内置清单'));
    expect(screen.getByTestId('settings-sync-chip').textContent).toContain('通用内置清单 · 未登录');
    expect(screen.getByTestId('settings-offline-note').textContent).toContain('自动回退');
    expect(screen.getByTestId('settings-knowledge').textContent).toContain('通用内置清单不含企业知识库');
    expect(container.textContent).not.toContain('辰普森');
    expect(container.textContent).not.toContain('2026 版模板');
    expect(screen.queryByTestId('open-platform-settings')).toBeNull();
  });
});
