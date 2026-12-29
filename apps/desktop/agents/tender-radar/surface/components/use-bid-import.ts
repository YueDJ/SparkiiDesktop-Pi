import { useCallback, useEffect, useRef, useState } from 'react';
import { ALREADY_IMPORTING, type BidImportOptions, type BidImporter } from '../bid-import.js';
import { CREATING_PHASE_MS, PARSING_PHASE_MS, reconnectOffered } from '../bid-import-view.js';
import type { BidImportView } from './bid-import-slot.js';

/**
 * 导入的 UI 状态机（PR-3）。**唯一持有导入态的地方**。
 *
 * 它只做三件事，别的一概不碰：
 *  1. 把点击 → 结果之间的过程变成**可见且连续**的槽位（0–1s 建项目 → 附件 → >8s 解析）；
 *  2. 决定失败落在哪个**渠道**（F1/F3/F5 行内决策卡、F2 toast + 详情）——文案从码表取，
 *     这个文件不写任何给用户看的中文；
 *  3. **只导航一次**：成功后自己不弹 toast、也不再导航；导航是宿主的
 *     `agent-context-opened` 事件（主进程提交点之后发一次）干的活。
 *
 * 幂等 / 单飞 / 盘上判重都在 `createBidImporter`（`bid-import.ts`）；这里不重复实现。
 */
export interface UseBidImportOptions {
  /** 当前选中的商机 id（私有商机传 null：它们没有导入入口）。 */
  targetTenderId: string | null;
  /** 平台能力在不在（拿不到 `connectorValidateTarget` / `openAgentWithContext` 就是 false）。 */
  enabled: boolean;
  importer: BidImporter;
  /** P2 additive: opportunity id attached to project.json.source.opportunityId. */
  opportunityId?: string | null;
  /** `platform:status` 的派生视图；F1 的 `[重新连接]` 门槛用它。 */
  platformStatus?: { state?: string; blocked?: unknown } | null;
  /** F1 的 `[重新连接]`：**直接调**壳层现成的 `openPlatformLogin`（不新 IPC、不跳设置页）。 */
  onOpenPlatformLogin?(): void;
  /** `[去标书写作]`：只是导航，绝不触发第二次导入。 */
  onOpenBidWriting?(): void;
  /** 打开已导入的会话失败时的一句兜底说明（由 surface 现成的 toast 承接）。 */
  onNotice?(text: string): void;
  /** 测试不用睡 1s / 8s：两段阈值可注入，默认值来自 `bid-import-view.ts`。 */
  creatingMs?: number;
  parsingMs?: number;
}

export interface BidImportController {
  view: BidImportView;
  /** F1 的 `[重新连接]` 是否出现（票过期/未登录/已撤销/整页阻断；F5 永不给）。 */
  reconnectAvailable: boolean;
  /** 点「导入到标书写作」。进行中再点：直接返回（不发第二次请求）。 */
  start(): void;
  /** F4 的 `[新建一份]`：**显式**再导入一次（不复用、不弹第二个确认框）；旧的那份不删。 */
  newCopy(): void;
  /**
   * 「已导入」格子里的次级入口（仅 `status !== 'setup'` 时出现）：**只打开 F4 模态**，
   * 不直接导入——用户还得在 `[打开已有] [新建一份] [取消]` 里选一次。
   */
  requestNewCopy(): void;
  /** 打开已导入的那一份（不新建）。 */
  open(): void;
  reconnect(): void;
  goToBidWriting(): void;
  /** F2 的 `[重试]`：与 `start` 同一条路，失败不缓存。 */
  retry(): void;
  /** 失败态回到 idle（关掉 toast / 换商机）。 */
  dismiss(): void;
  /** F3 `[打开项目]` / F4 `[打开已有]`：打开那份已有的项目。 */
  openExisting(): void;
  dismissConflict(): void;
}

export function useBidImport(options: UseBidImportOptions): BidImportController {
  const {
    targetTenderId, enabled, importer, opportunityId, platformStatus,
    onOpenPlatformLogin, onOpenBidWriting, onNotice,
    creatingMs = CREATING_PHASE_MS, parsingMs = PARSING_PHASE_MS,
  } = options;
  const [view, setView] = useState<BidImportView>({ kind: 'idle' });
  const timers = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const viewRef = useRef<BidImportView>(view);
  /** 同步单飞：同一拍里连点 start/retry 时 viewRef 还没重渲染，也必须只发一次命令。 */
  const requestInFlight = useRef(false);
  /** 从「已导入」格子邀请出来的 F4 模态：取消时回到哪个态（没这个标记 = 取消回 idle）。 */
  const conflictReturn = useRef<BidImportView | null>(null);
  useEffect(() => { viewRef.current = view; }, [view]);
  const clearTimers = useCallback(() => {
    for (const timer of timers.current) clearTimeout(timer);
    timers.current = [];
  }, []);
  useEffect(() => clearTimers, [clearTimers]);

  // 换商机 = 换一整套状态：先把槽位清空，再只读探一次「这条商机导入过没有」。
  // 探到就显示「已导入 · 打开标书项目」（不建任何东西）。
  useEffect(() => {
    clearTimers();
    setView({ kind: 'idle' });
    if (!enabled || !targetTenderId) return;
    let alive = true;
    void importer.probe(targetTenderId).then((found) => {
      if (!alive || !found) return;
      setView((current) => (current.kind === 'idle' ? { kind: 'imported', project: found, sessionId: found.sessionId } : current));
    });
    return () => { alive = false; clearTimers(); };
  }, [clearTimers, enabled, importer, targetTenderId]);

  const openKnown = useCallback((id: string | null) => {
    if (!id) return;
    void Promise.resolve(importer.openImported(id)).then((ok) => {
      if (!ok) onNotice?.('标书项目已经建好，请在标书写作里打开它');
    });
  }, [importer, onNotice]);

  /**
   * 真的发一次导入（`start` 与 F4 的 `[新建一份]` 共用）：只差 `force`。
   * 成功后**不弹 toast、不自己导航**（导航只由宿主的 `agent-context-opened` 发一次）。
   */
  const importInto = useCallback(async (id: string, force: boolean) => {
    clearTimers();
    setView({ kind: 'working', phase: 'creating' });
    // 两段兜底：到点只换槽位文本，不动任何别的东西（高度由槽位自己保证）。
    timers.current.push(setTimeout(() => {
      setView((v) => (v.kind === 'working' && !v.note ? { ...v, phase: 'attaching' } : v));
    }, creatingMs));
    timers.current.push(setTimeout(() => {
      setView((v) => (v.kind === 'working' && !v.note ? { ...v, phase: 'parsing' } : v));
    }, parsingMs));
    const importOptions: BidImportOptions = {
      ...(force ? { force: true } : {}),
      ...(opportunityId ? { opportunityId } : {}),
    };
    const result = await importer.importOnce(id, Object.keys(importOptions).length ? importOptions : undefined);
    clearTimers();
    if (result.ok) {
      // 再读一次盘上判重（`force` 之后它必须指向**新**的那份：更大的 importedAt）。
      const project = await importer.recheck(id);
      setView({ kind: 'imported', project, sessionId: result.sessionId });
      return;
    }
    if (result.code === ALREADY_IMPORTING) {
      // 「等一下」不是失败：留在槽位里说明情况，不弹告警、不写失败态。
      setView({ kind: 'working', phase: 'creating', note: result.failure.message });
      return;
    }
    // F1/F3/F5 行内决策卡、F2 toast + 详情：渠道由码表给，这里只切态。
    setView({ kind: 'failed', failure: result.failure });
  }, [clearTimers, creatingMs, importer, opportunityId, parsingMs]);

  const start = useCallback(() => {
    const id = targetTenderId;
    if (!enabled || !id) return;
    const current = viewRef.current;
    // 进行中再点：不产生第二次请求（按钮也已经 disabled）。
    if (current.kind === 'working' && !current.note) return;
    if (requestInFlight.current) return;
    requestInFlight.current = true;
    clearTimers();
    // 先进入 pending（aria-busy/无按钮），别让 recheck 这段 IPC 期间看起来像没响应。
    setView({ kind: 'working', phase: 'creating' });
    void (async () => {
      try {
        // 点击时先**不吃缓存**地探一次：已有项目且已开始写作 → F4（唯一需要确认的情形）；
        // 已有但还停在 setup → 直接打开那一份（不新建）。
        const existing = await importer.recheck(id);
        if (existing) {
          if (existing.status && existing.status !== 'setup') {
            setView({ kind: 'conflict', project: existing });
            return;
          }
          setView({ kind: 'imported', project: existing, sessionId: existing.sessionId });
          openKnown(id);
          return;
        }
        await importInto(id, false);
      } finally {
        requestInFlight.current = false;
      }
    })();
  }, [clearTimers, importInto, importer, openKnown, targetTenderId, enabled]);

  /**
   * F4 的 `[新建一份]`（PR-4 的 supersede）：
   *  - **不跳过**导入本身：显式再走一次唯一命令（不是复用、不是打开旧的）；
   *  - 写入新的 `source.importedAt` 后，判重（列表行与详情页同一个 `probe`）指向新的一份；
   *  - **不弹第二个确认框**：模态就在这一下被槽位替换掉（导入全程 0 确认不变）；
   *  - 旧的那份不删、不改，在标书写作里照常存在。
   */
  const newCopy = useCallback(() => {
    const id = targetTenderId;
    if (!enabled || !id) return;
    const current = viewRef.current;
    if (current.kind === 'working' && !current.note) return;
    if (requestInFlight.current) return;
    requestInFlight.current = true;
    conflictReturn.current = null;
    void importInto(id, true).finally(() => { requestInFlight.current = false; });
  }, [enabled, importInto, targetTenderId]);

  const dismiss = useCallback(() => {
    clearTimers();
    setView({ kind: 'idle' });
  }, [clearTimers]);

  const openExisting = useCallback(() => {
    setView({ kind: 'idle' });
    openKnown(targetTenderId);
  }, [openKnown, targetTenderId]);

  /**
   * 「已导入」格子里的「新建一份」（PR-4 追问后的裁定）：**只打开 F4 模态**，
   * 不直接导入（不能拿一个次级入口当确认框用）。模态里的 `[新建一份]` 才走 `newCopy`。
   */
  const requestNewCopy = useCallback(() => {
    const current = viewRef.current;
    const id = targetTenderId;
    if (!enabled || !id) return;
    conflictReturn.current = current.kind === 'imported' ? current : null;
    if (current.kind === 'imported' && current.project) {
      setView({ kind: 'conflict', project: current.project });
      return;
    }
    // 槽位里没有项目详情（只有 sessionId）：再读一次盘上判重，读不到就不弹。
    void importer.recheck(id).then((found) => {
      if (found) setView({ kind: 'conflict', project: found });
    }).catch(() => undefined);
  }, [enabled, importer, targetTenderId]);

  const dismissConflict = useCallback(() => {
    // 从「已导入」格子里邀请出来的模态：取消就回到那个格子（不要把它退成可导入）。
    const back = conflictReturn.current;
    conflictReturn.current = null;
    setView(back && back.kind === 'imported' ? back : { kind: 'idle' });
  }, []);

  return {
    view,
    reconnectAvailable: reconnectOffered(platformStatus),
    start,
    newCopy,
    requestNewCopy,
    open: () => openKnown(targetTenderId),
    reconnect: () => onOpenPlatformLogin?.(),
    goToBidWriting: () => onOpenBidWriting?.(),
    retry: start,
    dismiss,
    openExisting,
    dismissConflict,
  };
}
