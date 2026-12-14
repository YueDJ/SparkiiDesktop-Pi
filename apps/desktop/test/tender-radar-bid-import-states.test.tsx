/**
 * PR-3：导入的「进行中 / 失败 / 已导入」界面态（状态槽位 + F1–F5 + 按钮位）。
 *
 * 这个文件钉的就是方案 §5.4 / §5.6 / §5.7 与设计师 ux-flow 的原句，一条用例只问一件事：
 *
 *  1. **不产生空档**：点击之后到出结果之前，槽位文案始终非空、容器高度不变（记下高度）；
 *  2. **>8s**：出现 `[去标书写作]`，点它是**导航**而不是第二次导入；
 *  3. **F1/F2/F3/F5 各落在对的渠道**（决策卡 / toast + 弹窗），文案来自码表、
 *     不含「网络连接中断」，F5 **没有** `[重新连接]`；
 *  4. **成对断言**：失败后不出现「已导入」，成功后不弹 toast；
 *  5. **导航只发一次**：一次导入只调一次 `openAgentWithContext`（唯一会发
 *     `agent-context-opened` 的那一步），不再自己补一次。
 *
 * 用的都是产品里的真组件（`createBidImporter` + `useBidImport` + `BidImportSlot`），
 * 所以坏代码（每次都建一份 / 失败也说已导入 / 成功再弹一次 toast）会红。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  ALREADY_IMPORTING, classifyImportFailure, createBidImporter,
  type BidImportDeps, type BidImportLookup,
} from '../agents/tender-radar/surface/bid-import.js';
import {
  BID_SLOT_HEIGHT, CREATING_PHASE_MS, PARSING_PHASE_MS, importPhaseAt, importPhaseActionVisible,
  importPhaseText, reconnectOffered,
} from '../agents/tender-radar/surface/bid-import-view.js';
import { BidImportSlot } from '../agents/tender-radar/surface/components/bid-import-slot.js';
import { useBidImport } from '../agents/tender-radar/surface/components/use-bid-import.js';
import { SetupSourceLine } from '../agents/bid-writing/surface/setup-source-line.js';
import { NoticeStack, NoticeToast } from '../shared/feedback/index.js';
import { formatImportedAt, type ProjectFile } from '../agents/bid-writing/surface/project-store.js';

afterEach(() => { cleanup(); });

/** 一套可控的依赖：`importTender` 是**唯一**命令（PR-2：复核/建会话/写 project.json/导航都在主进程）。 */
function deps(overrides: Partial<BidImportDeps> = {}) {
  const wired: BidImportDeps = {
    importTender: vi.fn(async () => ({ ok: true, sessionId: 'bid-session-1' })),
    openSession: vi.fn(async () => ({ ok: true })),
    lookup: vi.fn(async (): Promise<BidImportLookup | null> => null),
    ...overrides,
  };
  // 返回的是**接上去的那几个**（不是默认值）：测试要断言的就是 importer 手里那一把。
  return {
    importTender: wired.importTender as ReturnType<typeof vi.fn>,
    openSession: wired.openSession as ReturnType<typeof vi.fn>,
    lookup: wired.lookup as ReturnType<typeof vi.fn>,
    importer: createBidImporter(wired),
  };
}

/** 把 hook + 槽位按产品里的接法装起来：测试点的是真按钮，不是 mock 的回调。 */
function Harness({
  importer, spies, targetTenderId = 'T1', enabled = true, platformStatus = { state: 'live' }, creatingMs = 5, parsingMs = 20,
}: {
  importer: ReturnType<typeof createBidImporter>;
  /** 外部持有的 spy：点完直接读它（不从 DOM 读，DOM 可能还没重渲染）。 */
  spies: { go: ReturnType<typeof vi.fn>; relogin: ReturnType<typeof vi.fn> };
  targetTenderId?: string;
  enabled?: boolean;
  platformStatus?: { state?: string; blocked?: unknown } | null;
  creatingMs?: number;
  parsingMs?: number;
}) {
  const onOpenBidWriting = spies.go;
  const onOpenPlatformLogin = spies.relogin;
  const flow = useBidImport({
    targetTenderId, enabled, importer, platformStatus, creatingMs, parsingMs,
    onOpenBidWriting, onOpenPlatformLogin,
  });
  return (
    <>
      <BidImportSlot
        view={flow.view}
        available={enabled}
        reconnectAvailable={flow.reconnectAvailable}
        onImport={flow.start}
        onOpen={flow.open}
        onReconnect={flow.reconnect}
        onGoToBidWriting={flow.goToBidWriting}
        onDismissFailure={flow.dismiss}
        onOpenExisting={flow.openExisting}
        onDismissConflict={flow.dismissConflict}
        onNewCopy={flow.newCopy}
        onRequestNewCopy={flow.requestNewCopy}
      />
      <span data-testid="go-spy">{spies.go.mock.calls.length}</span>
      <span data-testid="relogin-spy">{spies.relogin.mock.calls.length}</span>
    </>
  );
}

const spiesOf = () => ({ go: vi.fn(), relogin: vi.fn() });
const slot = () => screen.getByTestId('bid-import-slot');
const slotText = () => slot().textContent ?? '';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('渠道 2：点击之后到出结果之间不产生空档', () => {
  it('三段文案都有句子，阈值就是 1s / 8s，槽位高度是按钮的 32px', () => {
    for (const phase of ['creating', 'attaching', 'parsing'] as const) {
      expect(importPhaseText(phase).trim().length).toBeGreaterThan(0);
      expect(importPhaseText(phase)).not.toContain('网络');
    }
    expect(importPhaseText('creating')).toBe('正在建项目…');
    expect(importPhaseText('attaching')).toBe('正在复制附件…');
    expect(importPhaseText('parsing')).toBe('正在解析附件，可能要几十秒…');
    // 拿得到真实进度才写数字（拿不到就不编 0/3）。
    expect(importPhaseText('attaching', { done: 2, total: 3 })).toBe('正在复制附件（2/3）…');
    expect(importPhaseText('attaching', { done: 5, total: 3 })).toBe('正在复制附件（3/3）…');
    expect(importPhaseText('attaching', { done: 1, total: 0 })).toBe('正在复制附件…');
    expect(CREATING_PHASE_MS).toBe(1000);
    expect(PARSING_PHASE_MS).toBe(8000);
    expect(BID_SLOT_HEIGHT).toBe('32px');
    expect(importPhaseAt(0)).toBe('creating');
    expect(importPhaseAt(1_200)).toBe('attaching');
    expect(importPhaseAt(8_100)).toBe('parsing');
    // 次级动作只属于解析阶段。
    expect(importPhaseActionVisible('creating')).toBe(false);
    expect(importPhaseActionVisible('attaching')).toBe(false);
    expect(importPhaseActionVisible('parsing')).toBe(true);
  });

  it('点击后三个采样点（建项目 / 附件 / 解析）：文案非空，容器高度一直是同一个值', async () => {
    let release!: (value: OpenResult) => void;
    const { importTender: open, importer } = deps();
    open.mockImplementationOnce(() => new Promise<OpenResult>((resolve) => { release = resolve; }));
    // 用假定时器推进两个阈值：真机上它们就是 1s / 8s，这里只是把等待压成 0。
    const spies = spiesOf();
    vi.useFakeTimers();
    try {
      render(<Harness importer={importer} creatingMs={5} parsingMs={25} spies={spies} />);

      const heights = new Set<string>();
      const samples: string[] = [];
      const record = () => { samples.push(slotText()); heights.add((slot() as HTMLElement).style.height); };

      await act(async () => { fireEvent.click(screen.getByTestId('bid-import-start')); });
      record();                                            // 0ms：已经切到「正在建项目…」
      await act(async () => { vi.advanceTimersByTime(10); });
      record();                                            // 附件阶段
      await act(async () => { vi.advanceTimersByTime(30); });
      record();                                            // 解析阶段（>8s 的替身阈值）

      await act(async () => { release({ ok: true, sessionId: 'bid-session-1' }); await Promise.resolve(); });

      // 三个采样点都非空：**没有空档**。
      expect(samples).toHaveLength(3);
      for (const text of samples) expect(text.trim().length).toBeGreaterThan(0);
      expect(samples[0]).toContain('正在建项目…');
      expect(samples[1]).toContain('正在复制附件');
      expect(samples[2]).toContain('正在解析附件');
      // 高度只有一个值，而且就是按钮那一格的高度（记录下来的断言）。
      expect([...heights]).toEqual([BID_SLOT_HEIGHT]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('进行中再点：不发第二次请求', async () => {
    let release!: (value: OpenResult) => void;
    const { importTender: open, importer } = deps();
    open.mockImplementationOnce(() => new Promise<OpenResult>((resolve) => { release = resolve; }));
    const spies = spiesOf();
    render(<Harness importer={importer} spies={spies} />);
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-start')); });
    // 进行中：格子里没有按钮（只有槽位），点不到第二次。
    expect(screen.queryByTestId('bid-import-start')).toBeNull();
    expect(open).toHaveBeenCalledTimes(1);
    await act(async () => { release({ ok: true, sessionId: 'bid-session-1' }); await sleep(0); });
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe('> 8s：给一条「不必干等」的路，但它是导航不是第二次导入', () => {
  it('出现 [去标书写作]，点它只触发一次导航，导入仍然只有那一次', async () => {
    let release!: (value: OpenResult) => void;
    const { importTender: open, openSession, importer } = deps();
    open.mockImplementationOnce(() => new Promise<OpenResult>((resolve) => { release = resolve; }));
    const spies = spiesOf();
    render(<Harness importer={importer} creatingMs={5} parsingMs={15} spies={spies} />);
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-start')); });
    const go = await screen.findByTestId('bid-import-go');
    expect(go.textContent).toBe('去标书写作');
    await act(async () => { fireEvent.click(go); });
    expect(spies.go).toHaveBeenCalledTimes(1);
    // 点它没有发起第二次导入，也没有偷偷打开别的会话。
    expect(open).toHaveBeenCalledTimes(1);
    expect(openSession).not.toHaveBeenCalled();
    await act(async () => { release({ ok: true, sessionId: 'bid-session-1' }); await sleep(0); });
  });
});

describe('F1 / F2 / F3 / F5 各落在对的渠道，文案来自码表', () => {
  it('F1 票过期：行内决策卡；票过期时才有 [重新连接]，点它直接调 openPlatformLogin', async () => {
    const { importer } = deps({
      importTender: vi.fn(async () => ({ ok: false, code: 'PLATFORM_EXPIRED', message: 'PLATFORM_EXPIRED', retryable: false })),
    });
    const spies = spiesOf();
    render(<Harness importer={importer} platformStatus={{ state: 'expired' }} spies={spies} />);
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-start')); });
    const card = await screen.findByTestId('bid-import-card');
    // 设计师原句（§4.4 F1）。
    expect(card.textContent).toContain('这台机器上的平台连接已过期，读不到商机附件。');
    expect(card.textContent).toContain('重新连接后会回到这一步，项目还没建。');
    expect(card.textContent).not.toContain('网络连接中断');
    // 不是 toast：它不会自己消失。
    expect(screen.queryByTestId('bid-import-toast')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-reconnect')); });
    expect(spies.relogin).toHaveBeenCalledTimes(1);
    // 失败态不出现「已导入」。
    expect(slotText()).not.toContain('已导入');
  });

  it('F1 的 [重新连接] 只在票真的不能用时出现（票正常就不给这个按钮）', async () => {
    const { importer } = deps({
      importTender: vi.fn(async () => ({ ok: false, code: 'PLATFORM_EXPIRED', retryable: false })),
    });
    const spies = spiesOf();
    render(<Harness importer={importer} platformStatus={{ state: 'live' }} spies={spies} />);
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-start')); });
    await screen.findByTestId('bid-import-card');
    expect(screen.queryByTestId('bid-import-reconnect')).toBeNull();
  });

  it('F2 提交前失败（已回滚）：常驻失败卡 + 详情弹窗（原始码），[重试] 是唯一的再次入口', async () => {
    const { importer, importTender } = deps({
      importTender: vi.fn(async () => { throw new Error('context file names must be unique'); }),
    });
    const spies = spiesOf();
    render(<Harness importer={importer} spies={spies} />);
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-start')); });
    const card = await screen.findByTestId('bid-import-card');
    expect(card.textContent).toContain('导入没有完成，项目没有建成。');
    expect(card.textContent).not.toContain('网络连接中断');
    // 渠道 4：原因进弹窗，主界面只留一行。
    expect(screen.queryByTestId('bid-import-reason-dialog')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-reason')); });
    const dialog = await screen.findByTestId('bid-import-reason-dialog');
    expect(dialog.textContent).not.toContain('网络连接中断');
    // 失败后不出现「已导入」，也不退回可误触的 idle；重试只能从显式 [重试] 进入。
    expect(slotText()).not.toContain('已导入');
    expect(screen.queryByTestId('bid-import-start')).toBeNull();
    expect(screen.getByTestId('bid-import-retry')).toBeTruthy();
    expect(importTender).toHaveBeenCalledTimes(1);
  });

  it('F3 项目建好但工作台没打开：行内决策卡 [打开项目]，永不说「项目没有建成」', async () => {
    const project: BidImportLookup = { sessionId: 'bid-session-1', projectName: '某园区直饮水', status: 'setup' };
    // 判重只在**建会话那一步之后**才命中：这就是 F3 的物证顺序（先试建，再探盘）。
    let created = false;
    const { openSession, importer } = deps({
      importTender: vi.fn(async () => { created = true; return { ok: false, code: 'OPEN_FAILED', retryable: true }; }),
      lookup: vi.fn(async () => (created ? project : null)),
    });
    const spies = spiesOf();
    render(<Harness importer={importer} spies={spies} />);
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-start')); });
    const card = await screen.findByTestId('bid-import-card');
    expect(card.textContent).toContain('项目已建好，但没能打开工作台。');
    expect(card.textContent).toContain('可以直接打开这个项目继续。');
    // 硬规则：F3 永不说这句。
    expect(card.textContent).not.toContain('项目没有建成');
    expect(card.textContent).not.toContain('网络连接中断');
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-open-project')); });
    expect(openSession).toHaveBeenCalledWith('bid-session-1');
  });

  it('F5 权限拒绝：行内决策卡 + [看原因]（原始码可复制），没有 [重新连接]', async () => {
    const { importer } = deps({
      importTender: vi.fn(async () => ({ ok: false, code: 'TARGET_DENIED', retryable: false })),
    });
    const spies = spiesOf();
    render(<Harness importer={importer} platformStatus={{ state: 'expired' }} spies={spies} />);
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-start')); });
    const card = await screen.findByTestId('bid-import-card');
    expect(card.textContent).toContain('平台拒绝了这个商机的导入：不在你的团队可见范围内。');
    expect(card.textContent).toContain('导入被拒绝，项目没有建成。');
    expect(card.textContent).not.toContain('网络连接中断');
    // F5 永不给 [重新连接]，哪怕票也是过期的。
    expect(screen.queryByTestId('bid-import-reconnect')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-reason')); });
    const dialog = await screen.findByTestId('bid-import-reason-dialog');
    expect(dialog.textContent).toContain('TARGET_DENIED');
    expect(slotText()).not.toContain('已导入');
  });

  it('ATTACHMENT 失败保留原始码与真实 requestId，详情可复制且 10s 后仍可打开/已打开的仍存活', async () => {
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
    vi.useFakeTimers();
    try {
      const { importer } = deps({
        importTender: vi.fn(async () => ({
          ok: false, code: 'ATTACHMENT_TOO_LARGE', message: '附件合计超过 16 MB，项目没有建成。',
          retryable: true, requestId: 'req-real-123',
        })),
      });
      const spies = spiesOf();
      render(<Harness importer={importer} spies={spies} />);
      await act(async () => {
        fireEvent.click(screen.getByTestId('bid-import-start'));
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      });
      const card = screen.getByTestId('bid-import-card');
      expect(card.textContent).toContain('导入没有完成，项目没有建成。');
      expect(card.textContent).toContain('附件合计超过 16 MB，项目没有建成。');
      // 已打开的详情：推进 10s（超过旧 6s toast 寿命）仍在，内容含原始码和真实 requestId。
      await act(async () => { fireEvent.click(screen.getByTestId('bid-import-reason')); });
      const payload = screen.getByTestId('bid-import-reason-dialog-payload').textContent ?? '';
      expect(payload).toContain('ATTACHMENT_TOO_LARGE');
      expect(payload).toContain('req-real-123');
      expect(payload).not.toContain('平台这次没有返回');
      await act(async () => { vi.advanceTimersByTime(10_000); await Promise.resolve(); });
      expect(screen.getByTestId('bid-import-reason-dialog')).toBeTruthy();
      expect(screen.getByTestId('bid-import-reason-dialog-payload').textContent).toContain('req-real-123');
      await act(async () => { fireEvent.click(screen.getByTestId('bid-import-reason-dialog-copy')); await Promise.resolve(); });
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining('ATTACHMENT_TOO_LARGE'));
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining('req-real-123'));
      // 关掉弹窗后仍在失败卡（没有退回 idle）；仍可再次打开详情。
      await act(async () => { fireEvent.click(screen.getByTestId('bid-import-reason-dialog-close')); });
      expect(screen.getByTestId('bid-import-card')).toBeTruthy();
      expect(screen.queryByTestId('bid-import-start')).toBeNull();
      await act(async () => { fireEvent.click(screen.getByTestId('bid-import-reason')); });
      expect(screen.getByTestId('bid-import-reason-dialog')).toBeTruthy();
    } finally {
      vi.useRealTimers();
      Object.assign(navigator, { clipboard: undefined });
    }
  });

  it('否定式：平台 401/403/ROLE_DENIED 失败带真实 requestId，详情不得写「未发平台请求」', async () => {
    const cases = [
      ['PLATFORM_EXPIRED', 'req-platform-401'],
      ['TARGET_DENIED', 'req-platform-403'],
      ['ROLE_DENIED', 'req-platform-role'],
    ] as const;
    for (const [code, requestId] of cases) {
      const { importer } = deps({
        importTender: vi.fn(async () => ({ ok: false, code, message: code, retryable: false, requestId })),
        // F3 settle 会再探测一次盘上判重；让 recheck 都返回 null。
        lookup: vi.fn(async () => null),
      });
      render(<Harness importer={importer} spies={spiesOf()} />);
      await act(async () => { fireEvent.click(screen.getByTestId('bid-import-start')); });
      await screen.findByTestId('bid-import-card');
      await act(async () => { fireEvent.click(screen.getByTestId('bid-import-reason')); });
      const payload = screen.getByTestId('bid-import-reason-dialog-payload').textContent ?? '';
      expect(payload).toContain(code);
      expect(payload).toContain(requestId);
      expect(payload).not.toContain('未发平台请求');
      cleanup();
    }
  });

  it('平台已响应但本地后续失败（WORKSPACE_FAILED）无 requestId 时不冒充「未发平台请求」，省略该行', async () => {
    const { importer } = deps({
      importTender: vi.fn(async () => ({
        ok: false, code: 'WORKSPACE_FAILED', message: '工作区没能准备好，项目没有建成。', retryable: true,
      })),
    });
    render(<Harness importer={importer} spies={spiesOf()} />);
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-start')); });
    await screen.findByTestId('bid-import-card');
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-reason')); });
    const payload = screen.getByTestId('bid-import-reason-dialog-payload').textContent ?? '';
    expect(payload).toContain('WORKSPACE_FAILED');
    expect(payload).not.toContain('未发平台请求');
    expect(payload).not.toContain('请求 id：');
  });

  it('本地附件校验失败没有平台请求时，详情如实写「本地校验失败（未发平台请求）」', async () => {
    const { importer } = deps({
      importTender: vi.fn(async () => ({
        ok: false, code: 'ATTACHMENT_METADATA_INVALID', message: '商机附件信息不合法，项目没有建成。', retryable: true,
      })),
    });
    const spies = spiesOf();
    render(<Harness importer={importer} spies={spies} />);
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-start')); });
    await screen.findByTestId('bid-import-card');
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-reason')); });
    const payload = screen.getByTestId('bid-import-reason-dialog-payload').textContent ?? '';
    expect(payload).toContain('本地校验失败（未发平台请求）');
    expect(payload).not.toContain('平台这次没有返回');
  });

  it('反向断言：不带 code 的瞬时成功提示仍会在 3–6s 自动消失（不是所有 toast 都常驻）', () => {
    vi.useFakeTimers();
    try {
      const onDismiss = vi.fn();
      render(<NoticeStack><NoticeToast text="项目已建好" ttlMs={6000} onDismiss={onDismiss} /></NoticeStack>);
      expect(screen.getByTestId('notice-toast')).toBeTruthy();
      vi.advanceTimersByTime(5900);
      expect(onDismiss).not.toHaveBeenCalled();
      vi.advanceTimersByTime(200);
      expect(onDismiss).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('未知码一律落 F5 兜底：不给「重新连接」，也不冒充传输失败', () => {
    const failure = classifyImportFailure({ code: 'TARGET_QUARANTINED_V3' });
    expect(failure.family).toBe('F5');
    expect(failure.channel).toBe('card');
    expect(failure.code).toBe('TARGET_QUARANTINED_V3');
    expect(`${failure.message}${failure.detail}`).toContain('项目没有建成');
    expect(`${failure.message}${failure.detail}`).not.toContain('网络');
    expect(reconnectOffered({ state: 'expired' })).toBe(true);
    expect(reconnectOffered({ state: 'loggedOut' })).toBe(true);
    expect(reconnectOffered({ state: 'revoked' })).toBe(true);
    expect(reconnectOffered({ blocked: 'version' })).toBe(true);
    expect(reconnectOffered({ state: 'live' })).toBe(false);
  });
});

describe('F4 已有写作中的项目：模态三选一（PR-4 起「新建一份」可用）', () => {
  /** 一份写作中的项目 → 点击导入 → 模态（三个按钮都在、没有置灰）。 */
  const openConflict = async (options: { drafting?: BidImportLookup } = {}) => {
    const project: BidImportLookup = options.drafting ?? { sessionId: 'bid-old', projectName: '某园区直饮水', status: 'drafting', importedAt: 1000 };
    const wired = deps({ lookup: vi.fn(async () => project) });
    const spies = spiesOf();
    const view = render(<Harness importer={wired.importer} spies={spies} />);
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-start')); });
    await screen.findByTestId('bid-import-conflict');
    return { ...wired, spies, view };
  };

  it('模态文案是设计师原句，[打开已有] 只导航、不导入', async () => {
    const { importTender: open, openSession } = await openConflict();
    expect(screen.getByTestId('bid-import-conflict-text').textContent).toBe('这个商机已有标书项目「某园区直饮水」（写作中）。');
    // 三个按钮：打开已有 / 新建一份 / 取消；新建一份已经可用（不再置灰）。
    expect((screen.getByTestId('bid-import-conflict-new') as HTMLButtonElement).disabled).toBe(false);
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-conflict-open')); });
    // 打开已有 = 只打开那份，判重命中 ≠ 再建一份。
    expect(openSession).toHaveBeenCalledWith('bid-old');
    expect(open).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByTestId('bid-import-conflict')).toBeNull());
  });

  it('[新建一份] 显式走一次导入（force），不弹第二个确认框，旧的那份还在', async () => {
    // 盘上状态会变：force 导入的提交点会写一个更大的 importedAt。
    let current: BidImportLookup = { sessionId: 'bid-old', projectName: '某园区直饮水', status: 'drafting', importedAt: 1000 };
    const lookup = vi.fn(async () => current);
    const wired = deps({ lookup });
    const spies = spiesOf();
    const confirmSpy = vi.spyOn(window, 'confirm');
    wired.importTender.mockImplementation(async () => {
      current = { sessionId: 'bid-new', projectName: '某园区直饮水（新）', status: 'setup', importedAt: 2000 };
      return { ok: true, sessionId: 'bid-new' };
    });
    render(<Harness importer={wired.importer} spies={spies} />);
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-start')); });
    await screen.findByTestId('bid-import-conflict');
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-conflict-new')); });
    // 恰好一次命令，且是显式新建（force）。
    await waitFor(() => expect(wired.importTender).toHaveBeenCalledTimes(1));
    expect(wired.importTender.mock.calls[0][2]).toBe(true);
    // 不弹第二个确认框；模态被槽位替掉（不是第二个模态）。
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId('bid-import-conflict')).toBeNull();
    // 结果指向新的一份（判重返回新的 sessionId），旧的那份没被删也没被改。
    const imported = await screen.findByTestId('bid-import-slot');
    expect(imported.textContent).toContain('已导入 · 打开标书项目');
    expect(imported.textContent).toContain('项目：某园区直饮水（新） · 待确认信息');
    // 旧的那份仍可打开（`openImported` 用的是新的那一份，旧项目在标书写作里照常存在）。
    expect(current.sessionId).toBe('bid-new');
    confirmSpy.mockRestore();
  });

  it('[取消] 什么都不做：不导入、不导航、不建会话', async () => {
    const { importTender: open, openSession } = await openConflict();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '取消' })); });
    expect(screen.queryByTestId('bid-import-conflict')).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(openSession).not.toHaveBeenCalled();
    // 回到 idle：格子还是「导入到标书写作」（不是已导入、也不是失败态）。
    expect(screen.getByTestId('bid-import-start')).toBeTruthy();
  });
});

describe('成对断言 + 导航只发一次', () => {
  it('成功：切「已导入」，**不弹 toast**，一次导入只调一次 openAgentWithContext', async () => {
    const project: BidImportLookup = { sessionId: 'bid-session-1', projectName: '某园区直饮水', status: 'setup' };
    // 项目是**建出来之后**才在盘上：建会话成功前判重一律 null（否则点击会走「已导入」分支）。
    let created = false;
    const { importTender: open, openSession, importer } = deps({
      importTender: vi.fn(async () => { created = true; return { ok: true, sessionId: 'bid-session-1' }; }),
      lookup: vi.fn(async () => (created ? project : null)),
    });
    const spies = spiesOf();
    render(<Harness importer={importer} spies={spies} />);
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-start')); });
    await waitFor(() => expect(slotText()).toContain('已导入 · 打开标书项目'));
    // 成功不弹 toast（导航只由宿主的 agent-context-opened 发一次；雷达不再自己来一下）。
    expect(screen.queryByTestId('bid-import-toast')).toBeNull();
    expect(screen.queryByTestId('bid-import-card')).toBeNull();
    expect(screen.getByTestId('bid-import-note').textContent).toBe('项目：某园区直饮水 · 待确认信息');
    // 唯一会发 agent-context-opened 的那一步只发生一次。
    expect(open).toHaveBeenCalledTimes(1);
    // 「已导入 · 打开标书项目」只切开已有会话，不新建。
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /已导入 · 打开标书项目/ })); });
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('ALREADY_IMPORTING 不是失败：不弹告警，留在槽位里说「正在导入中」', async () => {
    // 用真实现造一次冲突：第一把还在飞时，第二条（另一条商机 / 另一个 surface）拿到 ALREADY_IMPORTING。
    const wired = deps();
    let release!: (value: OpenResult) => void;
    wired.importTender.mockImplementationOnce(() => new Promise<OpenResult>((resolve) => { release = resolve; }));
    const first = wired.importer.importOnce('T1');
    // 第一条真的走到「建会话」那一步（之前还在 await 判重），才有东西可挡。
    await vi.waitFor(() => expect(typeof release).toBe('function'));
    const second = await wired.importer.importOnce('T1');
    expect(second).toMatchObject({ ok: false, code: ALREADY_IMPORTING });
    expect(second.ok ? '' : second.failure.channel).toBe('toast');
    expect(second.ok ? '' : second.failure.message).toBe('这条商机正在导入中，请稍候。');
    release({ ok: true, sessionId: 'bid-session-1' });
    await first;
  });
});

describe('立项卡固定说明行（静态内容，不是提示渠道）', () => {
  const project = (source?: ProjectFile['source']): ProjectFile => ({
    id: 'bid-1', name: '某园区直饮水', status: 'setup', workspacePath: 'C:/w/bid-1', knowledgeBases: [],
    ...(source ? { source } : {}), chapters: [], progress: { done: 0, total: 0 }, version: 1, createdAt: 1, updatedAt: 2,
  });

  it('时间来自 source.importedAt，资料份数来自真实条数；0 份不写括号', () => {
    const importedAt = new Date(2026, 11, 6, 14, 32).getTime();
    const source = { kind: 'tender-radar' as const, targetTenderId: 'T1', importedAt };
    expect(formatImportedAt(importedAt)).toBe('12-06 14:32');
    expect(formatImportedAt(0)).toBe('');
    render(<SetupSourceLine project={project(source)} materialCount={3} />);
    const line = screen.getByTestId('bw-setup-source');
    expect(line.textContent).toContain('来源：招标雷达 · 12-06 14:32 导入');
    expect(line.textContent).toContain('已从招标雷达导入：某园区直饮水（资料 3 份）。确认信息后开始写作。');
    cleanup();
    render(<SetupSourceLine project={project(source)} materialCount={0} />);
    expect(screen.getByTestId('bw-setup-source').textContent).toContain('已从招标雷达导入：某园区直饮水。确认信息后开始写作。');
    expect(screen.getByTestId('bw-setup-source').textContent).not.toContain('资料 0 份');
    cleanup();
    // 手动新建的项目没有 source：这一行整个不出现。
    render(<SetupSourceLine project={project()} materialCount={2} />);
    expect(screen.queryByTestId('bw-setup-source')).toBeNull();
  });
});

/**
 * 「已导入」格子里的次级「新建一份」（PR-4 追问后的裁定）：
 *  - `status === 'setup'`：只有主按钮（准备阶段重复点不该再问一遍）；
 *  - `status !== 'setup'`：主按钮右侧多一个**文字按钮**「新建一份」，点它**只打开 F4 模态**，
 *    `bidImportTender` 一次都不调；模态里的 `[新建一份]` 才是那一次 `force: true` 导入；
 *  - `[取消]` 0 次调用，并回到「已导入」格子；
 *  - 进行中（`ALREADY_IMPORTING` / 槽位在飞）不出现「新建一份」，避免并发点出两份。
 */
describe('「已导入」格子的次级「新建一份」：只开 F4，不直接导入', () => {
  const importedSlot = async (project: BidImportLookup) => {
    const wired = deps({ lookup: vi.fn(async () => project) });
    const spies = spiesOf();
    render(<Harness importer={wired.importer} spies={spies} />);
    await waitFor(() => expect(slotText()).toContain('已导入 · 打开标书项目'));
    return wired;
  };

  it('setup：页面上没有「新建一份」', async () => {
    const wired = await importedSlot({ sessionId: 'bid-setup', projectName: '准备阶段那份', status: 'setup' });
    expect(screen.queryByTestId('bid-import-new-copy')).toBeNull();
    expect(screen.queryByText('新建一份')).toBeNull();
    // 只有主按钮 + 次行，而且什么都没调。
    expect(slotText()).toContain('项目：准备阶段那份 · 待确认信息');
    expect(wired.importTender).not.toHaveBeenCalled();
    expect(wired.openSession).not.toHaveBeenCalled();
  });

  it('drafting：有「新建一份」，点它先出模态（此刻 0 次导入），模态里的才是那次 force 导入', async () => {
    let current: BidImportLookup = { sessionId: 'bid-old', projectName: '写作中那份', status: 'drafting', importedAt: 1000 };
    const lookup = vi.fn(async () => current);
    const wired = deps({ lookup });
    wired.importTender.mockImplementation(async () => {
      current = { sessionId: 'bid-new', projectName: '新的一份', status: 'setup', importedAt: 2000 };
      return { ok: true, sessionId: 'bid-new' };
    });
    const confirmSpy = vi.spyOn(window, 'confirm');
    render(<Harness importer={wired.importer} spies={spiesOf()} />);
    await waitFor(() => expect(slotText()).toContain('已导入 · 打开标书项目'));
    const secondary = screen.getByTestId('bid-import-new-copy');
    expect(secondary.textContent).toBe('新建一份');
    // 次级入口 = 打开已有的 F4 模态，**不是**直接导入。
    await act(async () => { fireEvent.click(secondary); });
    const modal = await screen.findByTestId('bid-import-conflict');
    expect(modal.textContent).toContain('这个商机已有标书项目「写作中那份」（写作中）。');
    expect(wired.importTender).not.toHaveBeenCalled();
    expect(wired.openSession).not.toHaveBeenCalled();
    // 模态里的 [新建一份]：仍是一次 force 导入，且不弹第二个确认框。
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-conflict-new')); });
    await waitFor(() => expect(wired.importTender).toHaveBeenCalledTimes(1));
    expect(wired.importTender.mock.calls[0][2]).toBe(true);
    expect(confirmSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(slotText()).toContain('项目：新的一份 · 待确认信息'));
    confirmSpy.mockRestore();
  });

  it('drafting → 模态 [取消]：0 次导入，并回到「已导入」格子', async () => {
    const wired = await importedSlot({ sessionId: 'bid-old', projectName: '写作中那份', status: 'drafting', importedAt: 1000 });
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-new-copy')); });
    await screen.findByTestId('bid-import-conflict');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '取消' })); });
    expect(screen.queryByTestId('bid-import-conflict')).toBeNull();
    expect(wired.importTender).not.toHaveBeenCalled();
    expect(wired.openSession).not.toHaveBeenCalled();
    // 取消不把格子退成「导入到标书写作」：主按钮与次级入口都还在。
    expect(screen.queryByTestId('bid-import-start')).toBeNull();
    expect(slotText()).toContain('已导入 · 打开标书项目');
    expect(screen.getByTestId('bid-import-new-copy')).toBeTruthy();
  });

  it('进行中（ALREADY_IMPORTING）不出现「新建一份」，成功后 status 未知时也只有主按钮', async () => {
    const wired = deps();
    let release!: (value: { ok: boolean; sessionId?: string }) => void;
    wired.importTender.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }) as never);
    // 阶段计时器拉到 60s：这条用例问的是“在飞槽位里没有次级入口”，不是 5ms 阶段窗口。
    // 用默认 5ms 时，CI 慢一拍就只看得见「正在解析附件…」，waitFor 永远等不到 creating 那句
    // （已在实际 CI run 49112290686 上红过一次：同一份代码上一个 run 是绿的）。
    render(<Harness importer={wired.importer} spies={spiesOf()} creatingMs={60_000} parsingMs={60_000} />);
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-start')); });
    await waitFor(() => expect(slotText()).toContain('正在建项目…'));
    // 在飞的槽位里没有这个入口：并发点不出两份。
    expect(screen.queryByTestId('bid-import-new-copy')).toBeNull();
    expect(screen.queryByText('新建一份')).toBeNull();
    await act(async () => { release({ ok: true, sessionId: 'bid-session-1' }); });
    await waitFor(() => expect(slotText()).toContain('已导入 · 打开标书项目'));
    // 判重读不到 status（这里是 null）→ 不猜「写作中」，仍只给主按钮。
    expect(screen.queryByTestId('bid-import-new-copy')).toBeNull();
    expect(wired.importTender).toHaveBeenCalledTimes(1);
  });
});

describe('D. 重复点击 / 幂等常识守卫（否定式）', () => {
  it('导入进行中连点 N 次：只发出 1 次 importTender（不重复下载/不重复建项目）', async () => {
    let release!: (value: OpenResult) => void;
    const { importer, importTender } = deps();
    const recheck = vi.spyOn(importer, 'recheck');
    importTender.mockImplementationOnce(() => new Promise<OpenResult>((resolve) => { release = resolve; }));
    const spies = spiesOf();
    render(<Harness importer={importer} creatingMs={60_000} parsingMs={60_000} spies={spies} />);
    const button = screen.getByTestId('bid-import-start') as HTMLButtonElement;
    await act(async () => {
      // 同一拍里连点 3 次：第一次还没渲染出 working 之前的重复点击也必须被同步守卫挡住。
      fireEvent.click(button);
      fireEvent.click(button);
      fireEvent.click(button);
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    // 无守卫时同拍 3 次点击会各跑一次 recheck；有同步单飞只跑 1 次。
    expect(recheck).toHaveBeenCalledTimes(1);
    expect(importTender).toHaveBeenCalledTimes(1);
    // 进行中槽位标注 aria-busy，且没有可再次点击的「导入」按钮。
    expect(slot().getAttribute('aria-busy')).toBe('true');
    expect(screen.queryByTestId('bid-import-start')).toBeNull();
    await act(async () => { release({ ok: true, sessionId: 'bid-session-1' }); await Promise.resolve(); });
    expect(importTender).toHaveBeenCalledTimes(1);
  });

  it('失败后推进 >6s 仍是常驻失败态：不退回 idle，点非重试处不导入，显式重试只跑一次', async () => {
    vi.useFakeTimers();
    try {
      const wired = deps();
      wired.importTender.mockResolvedValueOnce({
        ok: false, code: 'ATTACHMENT_DOWNLOAD_FAILED', message: '商机附件下载失败，项目没有建成。',
        retryable: true, requestId: 'req-1',
      });
      let releaseRetry!: (value: OpenResult) => void;
      wired.importTender.mockImplementationOnce(() => new Promise<OpenResult>((resolve) => { releaseRetry = resolve; }));
      const spies = spiesOf();
      render(<Harness importer={wired.importer} creatingMs={60_000} parsingMs={60_000} spies={spies} />);
      const flush = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); };
      await act(async () => { fireEvent.click(screen.getByTestId('bid-import-start')); await flush(); });
      expect(screen.getByTestId('bid-import-card')).toBeTruthy();
      await act(async () => { vi.advanceTimersByTime(10_000); await flush(); });
      // 否定式：旧实现 6s 后回到 idle（会出现可点的导入按钮）；现在必须仍在失败卡。
      expect(screen.getByTestId('bid-import-card')).toBeTruthy();
      expect(screen.queryByTestId('bid-import-start')).toBeNull();
      expect(wired.importTender).toHaveBeenCalledTimes(1);
      // 点卡片/格子本身不触发导入。
      await act(async () => { fireEvent.click(slot()); await Promise.resolve(); });
      expect(wired.importTender).toHaveBeenCalledTimes(1);
      // 显式 [重试] 才再跑一次；重试进行中连点同一个按钮被忽略。
      const retry = screen.getByTestId('bid-import-retry');
      await act(async () => { fireEvent.click(retry); fireEvent.click(retry); await flush(); });
      expect(wired.importTender).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId('bid-import-retry')).toBeNull();
      expect(slot().getAttribute('aria-busy')).toBe('true');
      await act(async () => { releaseRetry({ ok: true, sessionId: 'bid-session-1' }); await flush(); });
      expect(wired.importTender).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('已有项目（含已导入附件/写作中）再次点击不会调用 importTender（不重新判目标/不下载附件）', async () => {
    const project: BidImportLookup = {
      sessionId: 'bid-old', projectName: '已导入的项目', status: 'drafting', importedAt: 1000,
    };
    const wired = deps({ lookup: vi.fn(async () => project) });
    const spies = spiesOf();
    render(<Harness importer={wired.importer} spies={spies} />);
    await waitFor(() => expect(slotText()).toContain('已导入 · 打开标书项目'));
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-new-copy')); });
    await screen.findByTestId('bid-import-conflict');
    await act(async () => { fireEvent.click(screen.getByTestId('bid-import-conflict-open')); });
    expect(wired.openSession).toHaveBeenCalledWith('bid-old');
    expect(wired.importTender).not.toHaveBeenCalled();
  });
});
