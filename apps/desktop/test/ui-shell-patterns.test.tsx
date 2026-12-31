import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import { AgentNav, RuntimeCenter, StatusBar, Shell } from '@sparkii/ui';

afterEach(cleanup);

describe('ui shell patterns', () => {
  it('agent nav has no idle dot', () => {
    render(<AgentNav agents={[{ id: 'contract', name: '合同审核', status: 'idle' }]} active="contract" onNavigate={vi.fn()} />);
    expect(screen.queryByText('●')).toBeNull();
    expect(screen.getByText('合同审核')).toBeTruthy();
  });

  it('status bar shows running and queued counts', () => {
    render(<StatusBar statusText="就绪" runtimePool={{ active: 1, queued: 2, maxAgents: 4, sessions: [], queue: [] }} onOpenQueue={vi.fn()} />);
    expect(screen.getByText(/运行 1\/4 · 2 排队/)).toBeTruthy();
  });

  it('runtime center renders running and queued items and invokes actions', () => {
    const onStop = vi.fn();
    const { container } = render(
      <RuntimeCenter
        snapshot={{
          active: 1,
          queued: 1,
          maxAgents: 4,
          sessions: [{ sessionId: 's1', profileId: 'general', profileName: '通用智能体', label: '会话#1', status: 'running' }],
          queue: [{ queueId: 'q1', profileId: 'contract-review', profileName: '合同审核', label: '新会话', position: 1 }],
        }}
        onStop={onStop}
        onRelease={vi.fn()}
        onCancelQueue={vi.fn()}
      />,
    );
    expect(container.querySelectorAll('.ui-runtime-meter .is-run')).toHaveLength(1);
    expect(container.querySelectorAll('.ui-runtime-meter .is-wait')).toHaveLength(1);
    expect(screen.getByRole('heading', { name: '智能体' })).toBeTruthy();
    expect(screen.getByRole('img', { name: '运行 1，排队 1，空闲 3' })).toBeTruthy();
    expect(screen.queryByText('运行 1/4 · 排队 1 · 空闲 3')).toBeNull();
    expect(screen.queryByText('运行中')).toBeNull();
    expect(screen.queryByText('排队中')).toBeNull();
    expect(screen.queryByText('暂无运行中的智能体')).toBeNull();
    fireEvent.click(screen.getByText('停止'));
    fireEvent.click(screen.getByText('确认停止'));
    expect(onStop).toHaveBeenCalledWith('s1');
    expect(screen.getByRole('button', { name: '释放线程' })).toBeTruthy();
    expect(screen.getByLabelText('第 1 位')).toBeTruthy();
    expect(screen.queryByText('第 1 位')).toBeNull();
  });

  it('shell renders topbar, rail, status bar and surface', () => {
    render(
      <Shell
        active="contract"
        agents={[{ id: 'contract', name: '合同审核', status: 'running' }]}
        sessions={{ contract: [{ id: 's1', name: '会话#1', state: '比对中', time: '今天' }] }}
        pendingApprovals={0}
        statusText="正在比对 12 条"
        onNavigate={vi.fn()}
        onNewSession={vi.fn()}
      >
        <div data-testid="surface">surface</div>
      </Shell>
    );
    expect(screen.getByText('Sparkii')).toBeTruthy();
    expect(screen.getByText('正在比对 12 条')).toBeTruthy();
    expect(screen.getByTestId('surface')).toBeTruthy();
  });

  it('topbar converges to approvals, notifications and account', () => {
    const { container } = render(
      <Shell
        active="contract"
        agents={[{ id: 'contract', name: '合同审核', status: 'running' }]}
        sessions={{ contract: [] }}
        pendingApprovals={2}
        statusText=""
        onNavigate={vi.fn()}
        onNewSession={vi.fn()}
      />,
    );
    const header = container.querySelector('.ui-topbar') as HTMLElement;
    expect(within(header).getByRole('button', { name: /审批/ })).toBeTruthy();
    expect(within(header).getByRole('button', { name: /通知/ })).toBeTruthy();
    expect(within(header).getByRole('button', { name: '账号' })).toBeTruthy();
    expect(within(header).queryByRole('button', { name: '设置' })).toBeNull();
    expect(within(header).queryByRole('button', { name: /深色|浅色/ })).toBeNull();
    const labels = [...header.querySelectorAll('button')]
      .map((button) => button.getAttribute('aria-label') ?? button.textContent ?? '');
    expect(labels.indexOf('账号')).toBeLessThan(labels.indexOf('最小化'));
  });

  it('status bar drops the standing trust line and only shows runtime facts', () => {
    const { container } = render(
      <StatusBar
        statusText=""
        runtimePool={{ active: 1, queued: 2, maxAgents: 4, sessions: [], queue: [] }}
        onOpenQueue={vi.fn()}
      />,
    );
    expect(container.querySelector('.ui-statusbar-text')).toBeNull();
    expect(screen.queryByText(/数据未离开/)).toBeNull();
    expect(screen.getByText(/运行 1\/4 · 2 排队/)).toBeTruthy();
  });

  it('status bar still surfaces an abnormal diagnostic line', () => {
    render(
      <StatusBar
        statusText="文档解析模块加载失败"
        runtimePool={{ active: 0, queued: 0, maxAgents: 4, sessions: [], queue: [] }}
        onOpenQueue={vi.fn()}
      />,
    );
    expect(screen.getByText('文档解析模块加载失败')).toBeTruthy();
  });

  it('account drawer shows real identity, knowledge configuration and app settings', () => {
    const onOpenSettings = vi.fn();
    const onThemeChange = vi.fn();
    render(
      <Shell
        active="contract"
        agents={[{ id: 'contract', name: '合同审核', status: 'running' }]}
        sessions={{ contract: [] }}
        pendingApprovals={0}
        statusText=""
        userName="陈晨"
        userRole="审核员"
        platform={{
          state: 'live',
          managed: true,
          baseUrl: 'https://platform.company.example',
          displayName: '陈晨',
          email: 'chen@company.example',
          source: 'platform',
        }}
        onPlatformLogin={vi.fn()}
        onNavigate={vi.fn()}
        onNewSession={vi.fn()}
        onOpenSettings={onOpenSettings}
        themeChoice="dark"
        onThemeChange={onThemeChange}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '账号' }));
    const dialog = screen.getByRole('dialog', { name: '账号' });
    expect(dialog.className).toContain('ui-drawer--sm');
    // 1024 宽度下抽屉靠这个壳层标记从顶栏下方展开，窗口控制区不被遮住。
    expect(document.querySelector('.ui-shell')!.className).toContain('ui-shell--account-open');
    expect(screen.getByText('陈晨')).toBeTruthy();
    expect(screen.getByTestId('account-settings-row')).toBeTruthy();
    expect(screen.queryByText('平台身份')).toBeNull();
    expect(screen.queryByText('应用设置')).toBeNull();
    // 本机身份只有姓名 + 角色 + 一行身份标注；旧的「登录凭据 / 会话库未加密 / 审计归属」分项不再占位。
    expect(screen.queryByText(/系统 Keyring/)).toBeNull();
    expect(screen.queryByText('会话库')).toBeNull();
    expect(screen.queryByText(/未加密/)).toBeNull();
    expect(screen.queryByText('本机 · 已加密')).toBeNull();
    expect(screen.queryByText('修改密码')).toBeNull();

    // 平台身份：显示名/掩码邮箱/状态/平台地址；完整邮箱只放在 title，不默认明文展示。
    expect(screen.getByText('已连接')).toBeTruthy();
    expect(screen.queryByText('服务地址')).toBeNull();
    const addr = screen.getByTestId('platform-identity-address');
    expect(addr.textContent).toBe('平台 · platform.company.example');
    expect(addr.closest('.ui-account-addr')?.getAttribute('title')).toBe('https://platform.company.example');
    const maskedEmail = screen.getByTestId('platform-identity-email');
    expect(maskedEmail.textContent).toBe('ch***@company.example');
    expect(maskedEmail.getAttribute('title')).toBe('chen@company.example');
    expect(dialog.textContent ?? '').not.toContain('chen@company.example');
    expect(screen.getAllByText(/platform\.company\.example/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/API Key/)).toBeNull();
    expect(screen.queryByText(/rag\.company\.example/)).toBeNull();
    expect(screen.queryByText(/127\.0\.0\.1:9380/)).toBeNull();
    expect(screen.queryByText(/登录 SparkiiRAG/)).toBeNull();

    // 应用设置只剩一行「设置」门：旧的三行（外观与显示 / 系统设置 / 导出审计记录）全部消失。
    const settingsRow = within(dialog).getByRole('button', { name: /^设置/ });
    for (const gone of ['外观与显示', '系统设置', '导出审计记录']) {
      expect(within(dialog).queryByText(gone)).toBeNull();
    }

    // 外观是控件：三档都在，当前档高亮，点了就地生效且不导航、不关抽屉。
    const group = within(dialog).getByRole('radiogroup', { name: '外观' });
    const radios = within(group).getAllByRole('radio');
    expect(radios.map((r) => r.textContent)).toEqual(['浅色', '深色', '跟随系统']);
    expect(within(group).getByRole('radio', { name: '深色' }).getAttribute('aria-checked')).toBe('true');
    expect(within(group).getByRole('radio', { name: '浅色' }).getAttribute('aria-checked')).toBe('false');
    fireEvent.click(within(group).getByRole('radio', { name: '跟随系统' }));
    expect(onThemeChange).toHaveBeenCalledWith('system');
    expect(onOpenSettings).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '账号' })).toBeTruthy();

    fireEvent.click(settingsRow);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).toHaveBeenLastCalledWith();
    expect(screen.queryByRole('dialog', { name: '账号' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '账号' }));
    // 托管态不提供「管理知识与数据」死入口，也不再有平台管理员说明。
    const managedDialog = screen.getByRole('dialog', { name: '账号' });
    expect(within(managedDialog).queryByRole('button', { name: /管理知识与数据/ })).toBeNull();
    expect(within(managedDialog).queryByTestId('platform-managed-note')).toBeNull();
    expect(within(managedDialog).queryByText(/平台管理员/)).toBeNull();
  });

  it('account drawer keeps the settings entry reachable for non-managed installs', () => {
    const onOpenSettings = vi.fn();
    render(
      <Shell
        active="contract"
        agents={[{ id: 'contract', name: '合同审核', status: 'running' }]}
        sessions={{ contract: [] }}
        pendingApprovals={0}
        statusText=""
        userName="陈晨"
        userRole="审核员"
        platform={{
          state: 'loggedOut',
          managed: false,
          baseUrl: 'https://platform.company.example',
          source: 'local',
        }}
        onPlatformLogin={vi.fn()}
        onNavigate={vi.fn()}
        onNewSession={vi.fn()}
        onOpenSettings={onOpenSettings}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '账号' }));
    const dialog = screen.getByRole('dialog', { name: '账号' });
    expect(within(dialog).queryByTestId('platform-managed-note')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /管理知识与数据/ })).toBeNull();
    fireEvent.click(within(dialog).getByTestId('account-settings-row'));
    expect(onOpenSettings).toHaveBeenCalledWith();
  });

  it('drawer appearance keeps light as the default checked choice when no theme is wired', () => {
    render(
      <Shell
        active="contract"
        agents={[{ id: 'contract', name: '合同审核', status: 'running' }]}
        sessions={{ contract: [] }}
        pendingApprovals={0}
        onNavigate={vi.fn()}
        onNewSession={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '账号' }));
    const group = screen.getByRole('radiogroup', { name: '外观' });
    expect(within(group).getByRole('radio', { name: '浅色' }).getAttribute('aria-checked')).toBe('true');
    // 没接 onThemeChange 也不能炸：三档仍然是可聚焦的按钮。
    fireEvent.click(within(group).getByRole('radio', { name: '深色' }));
    expect(screen.getByRole('dialog', { name: '账号' })).toBeTruthy();
  });

  it('account drawer reports an unlogged-in platform connection without inventing one', () => {
    const onPlatformLogin = vi.fn();
    render(
      <Shell
        active="contract"
        agents={[{ id: 'contract', name: '合同审核', status: 'running' }]}
        sessions={{ contract: [] }}
        pendingApprovals={0}
        statusText=""
        userName="admin"
        userRole="管理员"
        platform={{ state: 'loggedOut', managed: false, baseUrl: 'https://platform.company.example', source: 'local' }}
        onPlatformLogin={onPlatformLogin}
        onNavigate={vi.fn()}
        onNewSession={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '账号' }));
    expect(screen.getByText('本机账号')).toBeTruthy();
    expect(screen.getByText('未登录到平台')).toBeTruthy();
    expect(screen.getByText('未登录')).toBeTruthy();
    expect(screen.queryByText('API Key 未配置')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    expect(onPlatformLogin).toHaveBeenCalledTimes(1);
  });

  it('keeps agent slot counts when document parse is busy', () => {
    render(
      <StatusBar
        statusText="就绪"
        runtimePool={{ active: 1, queued: 0, maxAgents: 4, sessions: [], queue: [] }}
        documentParse={{ status: 'parsing', fileName: 'scan.pdf', agentDisplayName: '合同审核智能体', page: 3, total: 12, waiting: [] }}
        onOpenQueue={vi.fn()}
      />,
    );
    expect(screen.getByText(/运行 1\/4/)).toBeTruthy();
    expect(screen.getByText(/文档解析进行中/)).toBeTruthy();
    expect(screen.queryByText(/运行 2\/4/)).toBeNull();
    expect(screen.queryByText(/worker/i)).toBeNull();
  });

  it('keeps agent 释放线程 distinct from parse 释放', () => {
    const idleSnap = { status: 'idle' as const, idleRemainingSec: 120, waiting: [] };
    const { rerender } = render(
      <RuntimeCenter
        snapshot={{ active: 0, queued: 0, maxAgents: 4, sessions: [], queue: [] }}
        documentParse={idleSnap}
        onStop={vi.fn()}
        onRelease={vi.fn()}
        onCancelQueue={vi.fn()}
        onStopParse={vi.fn()}
        onReleaseParse={vi.fn()}
        onCancelLoad={vi.fn()}
      />,
    );
    expect(screen.getByRole('heading', { name: '智能体' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '文档解析' })).toBeTruthy();
    expect(screen.getByText('暂无智能体占用')).toBeTruthy();
    expect(screen.getByText('空闲')).toBeTruthy();
    expect(screen.getByText('2分钟后释放')).toBeTruthy();
    expect(screen.getByRole('button', { name: '释放' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '释放线程' })).toBeNull();

    rerender(
      <RuntimeCenter
        snapshot={{
          active: 1, queued: 0, maxAgents: 4,
          sessions: [{ sessionId: 's1', profileId: 'general', profileName: '通用智能体', label: '会话#1', status: 'running' }],
          queue: [],
        }}
        documentParse={{ status: 'starting', waiting: [] }}
        onStop={vi.fn()}
        onRelease={vi.fn()}
        onCancelQueue={vi.fn()}
        onStopParse={vi.fn()}
        onReleaseParse={vi.fn()}
        onCancelLoad={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: '释放线程' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '取消加载' })).toBeTruthy();
    expect(screen.getByText('正在加载')).toBeTruthy();
  });

  it('does not show parse-in-progress on the status bar when idle', () => {
    render(
      <StatusBar
        statusText="就绪"
        runtimePool={{ active: 1, queued: 0, maxAgents: 4, sessions: [], queue: [] }}
        documentParse={{ status: 'idle', idleRemainingSec: 120, waiting: [] }}
        onOpenQueue={vi.fn()}
      />,
    );
    expect(screen.getByText(/运行 1\/4 · 0 排队/)).toBeTruthy();
    expect(screen.queryByText(/文档解析进行中/)).toBeNull();
  });

  it('shows parsing progress and waiting files without internal names', () => {
    const parse = {
      status: 'parsing' as const,
      fileName: 'scan.pdf',
      agentDisplayName: '合同审核智能体',
      page: 3,
      total: 12,
      waiting: [{ sessionId: 's2', agentDisplayName: '通用智能体', fileName: 'invoice.jpg' }],
    };
    const { container } = render(
      <RuntimeCenter
        snapshot={{ active: 1, queued: 0, maxAgents: 4, sessions: [], queue: [] }}
        documentParse={parse}
        onStop={vi.fn()}
        onRelease={vi.fn()}
        onCancelQueue={vi.fn()}
        onStopParse={vi.fn()}
        onReleaseParse={vi.fn()}
        onCancelLoad={vi.fn()}
      />,
    );
    expect(screen.getByText('scan.pdf')).toBeTruthy();
    expect(screen.getByText('正在解析')).toBeTruthy();
    expect(screen.getByText('第 3/12 页')).toBeTruthy();
    expect(screen.getByRole('progressbar', { name: '解析进度' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '停止解析' })).toBeTruthy();
    expect(screen.queryByText('等待中的文件')).toBeNull();
    expect(screen.getByText('invoice.jpg')).toBeTruthy();
    expect(screen.getByText('通用智能体')).toBeTruthy();
    expect(container.textContent).not.toMatch(/worker|sidecar|OCR|Paddle|JSON-RPC|两套占用|单独一路/i);
  });

  it('covers stopped, resident, and overflow queue on the meter', () => {
    const { rerender } = render(
      <RuntimeCenter
        snapshot={{ active: 0, queued: 0, maxAgents: 4, sessions: [], queue: [] }}
        documentParse={{ status: 'stopped', waiting: [] }}
        onStop={vi.fn()}
        onRelease={vi.fn()}
        onCancelQueue={vi.fn()}
      />,
    );
    expect(screen.getByText('未启动')).toBeTruthy();

    rerender(
      <RuntimeCenter
        snapshot={{
          active: 4,
          queued: 2,
          maxAgents: 4,
          sessions: [
            { sessionId: 's1', profileId: 'a', profileName: 'A', label: '1', status: 'running' },
            { sessionId: 's2', profileId: 'b', profileName: 'B', label: '2', status: 'running' },
            { sessionId: 's3', profileId: 'c', profileName: 'C', label: '3', status: 'running' },
            { sessionId: 's4', profileId: 'd', profileName: 'D', label: '4', status: 'running' },
          ],
          queue: [
            { queueId: 'q1', profileId: 'e', profileName: 'E', label: '5', position: 1 },
            { queueId: 'q2', profileId: 'f', profileName: 'F', label: '6', position: 2 },
          ],
        }}
        documentParse={{ status: 'resident', waiting: [] }}
        onStop={vi.fn()}
        onRelease={vi.fn()}
        onCancelQueue={vi.fn()}
      />,
    );
    expect(screen.getByText('常驻')).toBeTruthy();
    expect(screen.getByRole('img', { name: '运行 4，排队 2，空闲 0' })).toBeTruthy();
    expect(document.querySelectorAll('.ui-runtime-meter span')).toHaveLength(4);
  });

  it('shell owns the command palette so Ctrl+K and Escape work on every surface', () => {
    render(
      <Shell
        active="contract"
        agents={[{ id: 'contract', name: '合同审核', status: 'running' }]}
        sessions={{ contract: [{ id: 's1', name: '会话#1', state: '比对中', time: '今天' }] }}
        pendingApprovals={0}
        onNavigate={vi.fn()}
        onNewSession={vi.fn()}
      >
        <div>surface</div>
      </Shell>,
    );
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const palette = screen.getByRole('dialog', { name: '命令面板' });
    expect(within(palette).getByText('打开设置')).toBeTruthy();
    expect(within(palette).getByText('会话#1')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '命令面板' })).toBeNull();
  });

  it('palette 「打开审计记录」opens settings on the audit pane instead of a top-level screen', () => {
    const onOpenSettings = vi.fn();
    const onNavigate = vi.fn();
    render(
      <Shell
        active="contract"
        agents={[{ id: 'contract', name: '合同审核', status: 'running' }]}
        sessions={{ contract: [] }}
        pendingApprovals={0}
        onNavigate={onNavigate}
        onNewSession={vi.fn()}
        onOpenSettings={onOpenSettings}
      />,
    );
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    fireEvent.click(within(screen.getByRole('dialog', { name: '命令面板' })).getByText('打开审计记录'));
    expect(onOpenSettings).toHaveBeenCalledWith('audit');
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('palette falls back to the settings screen when the host does not wire onOpenSettings', () => {
    const onNavigate = vi.fn();
    render(
      <Shell
        active="contract"
        agents={[{ id: 'contract', name: '合同审核', status: 'running' }]}
        sessions={{ contract: [] }}
        pendingApprovals={0}
        onNavigate={onNavigate}
        onNewSession={vi.fn()}
      />,
    );
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    fireEvent.click(within(screen.getByRole('dialog', { name: '命令面板' })).getByText('打开审计记录'));
    expect(onNavigate).toHaveBeenCalledWith('settings');
  });

  it('narrows the rail to 184px at 1024 so the work surface keeps its width', () => {
    const css = readFileSync(join(__dirname, '..', '..', '..', 'packages', 'ui', 'src', 'styles.css'), 'utf8');
    const shellMain = css.slice(css.indexOf('.ui-shell-main {'), css.indexOf('}', css.indexOf('.ui-shell-main {')));
    expect(shellMain).toMatch(/grid-template-columns:\s*240px 1fr/);
    // 窄窗（≤1100，含 1024）左栏 184px：规则就紧跟在 .ui-shell-main 后面。
    const after = css.slice(css.indexOf('.ui-shell-main {'));
    const narrow = after.slice(after.indexOf('@media (max-width: 1100px)'), after.indexOf('}', after.indexOf('@media (max-width: 1100px)')));
    expect(narrow).toMatch(/\.ui-shell-main \{[^}]*grid-template-columns:\s*184px 1fr/);
  });

  it('palette width and height stay inside a 1024px window', () => {
    const css = readFileSync(join(__dirname, '..', '..', '..', 'packages', 'ui', 'src', 'styles.css'), 'utf8');
    const start = css.indexOf('.ui-palette {');
    const rule = css.slice(start, css.indexOf('}', start));
    expect(rule).toMatch(/width: min\(560px, 100%\)/);
    expect(rule).toMatch(/max-height: 100%/);
    const maskStart = css.indexOf('.ui-palette-mask {');
    const mask = css.slice(maskStart, css.indexOf('}', maskStart));
    expect(mask).toMatch(/padding: 12vh var\(--spacing-md\) var\(--spacing-md\)/);
  });
});
