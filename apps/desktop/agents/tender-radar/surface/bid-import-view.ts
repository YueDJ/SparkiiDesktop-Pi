/**
 * 导入状态槽位的**纯**视图策略（PR-3）：阶段时长、阶段文案、槽位高度。
 *
 * 为什么单独一个文件：这些是「界面承诺」，要能在没有 React/定时器的地方断言：
 *  - 点击之后到出结果之前，槽位文案**始终非空**（不能出现空档：空档就是「卡住了」）；
 *  - 槽位容器**高度恒定**（换文本不换高度，主内容零位移——DESIGN 渠道 2）；
 *  - `[去标书写作]` 只在超过 8s 的解析阶段出现，且它是**导航**，不是第二次导入。
 *
 * 时长的真相：导入是一条 IPC（`openAgentWithContext`），今天**没有**逐附件的进度回传
 * （PR-2 才收成单一命令）。所以这里的时间点只是「已经到了哪一段」的诚实估计，
 * 数量（`n/m`）只在**真的拿到**进度时才显示——拿不到就只说「正在复制附件…」，
 * 不编一个 0/3 出来。
 */

/** 0–1s：还在建项目/校验，没有可说的细节。 */
export const CREATING_PHASE_MS = 1000;
/** 超过 8s：附件可能正在解析，给一条「不必干等」的路。 */
export const PARSING_PHASE_MS = 8000;
/**
 * 按钮那一格的高度。与 `radar.css` 的 `.tender-radar .btn { height: 32px }` 对齐：
 * 换态时格子高度不变，整行按钮不跳。
 */
export const BID_SLOT_HEIGHT = '32px';

export type BidImportPhase = 'creating' | 'attaching' | 'parsing';

/** 附件复制的真实进度（主进程什么时候给，就什么时候显示数字）。 */
export interface BidImportAttachmentProgress {
  done: number;
  total: number;
}

function usableProgress(progress?: BidImportAttachmentProgress | null): BidImportAttachmentProgress | null {
  if (!progress) return null;
  const { done, total } = progress;
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0 || done < 0) return null;
  return { done: Math.min(done, total), total };
}

/**
 * 阶段文案。**永不为空**（`importPhaseText('creating')` 等三支都有句子）：
 * 变空就是「点击以后什么都没有」，正是这次要修的那个「看不见过程」。
 */
export function importPhaseText(phase: BidImportPhase, progress?: BidImportAttachmentProgress | null): string {
  if (phase === 'creating') return '正在建项目…';
  if (phase === 'attaching') {
    const shown = usableProgress(progress);
    return shown ? `正在复制附件（${shown.done}/${shown.total}）…` : '正在复制附件…';
  }
  return '正在解析附件，可能要几十秒…';
}

/** 次级动作 `[去标书写作]` 只属于解析阶段（> 8s）。 */
export function importPhaseActionVisible(phase: BidImportPhase): boolean {
  return phase === 'parsing';
}

/** 已经过了多久 → 现在算哪一段。两段阈值可注入（测试不睡 8 秒）。 */
export function importPhaseAt(elapsedMs: number, thresholds?: { creatingMs?: number; parsingMs?: number }): BidImportPhase {
  const creatingMs = thresholds?.creatingMs ?? CREATING_PHASE_MS;
  const parsingMs = thresholds?.parsingMs ?? PARSING_PHASE_MS;
  if (elapsedMs >= parsingMs) return 'parsing';
  if (elapsedMs >= creatingMs) return 'attaching';
  return 'creating';
}

/**
 * F1 的 `[重新连接]` 门槛：只有「票真的不能用了」才给这个按钮——
 * `expired` / `loggedOut` / `revoked`，或整页阻断（`blocked`）。
 * F5（权限拒绝）**永不给**：重连只会多带出一条错路。
 */
export function reconnectOffered(status?: { state?: string; blocked?: unknown } | null): boolean {
  if (!status) return false;
  if (status.blocked) return true;
  return status.state === 'expired' || status.state === 'loggedOut' || status.state === 'revoked';
}
