import { useEffect, useState } from 'react';
import { DecisionCard, NoticeStack, NoticeToast, PayloadDialog, StatusSlot } from '../../../../shared/feedback/index.js';
import type { BidImportLookup, BidImportFailure } from '../bid-import.js';
import {
  BID_SLOT_HEIGHT, importPhaseActionVisible, importPhaseText,
  type BidImportAttachmentProgress, type BidImportPhase,
} from '../bid-import-view.js';
import { Icon } from './icons.js';

/**
 * 「导入到标书写作」那一格（PR-3 的定案：方案 §5.7 选 b —— 独立 `bidSlot` prop）。
 *
 * **状态只有一个主人**：`use-bid-import.ts` 的 hook 决定现在是什么态；这个组件只按
 * `view` 渲染、把动作回调出去。雷达详情页（`radar-detail.tsx`）与将来的列表行
 * （PR-4）都只接收渲染好的节点，不持有导入态——所以不存在两份 state→按钮的映射。
 *
 * 四态 → DESIGN 渠道（四选一，不新造第五种）：
 *
 * | 态 | 格子 | 渠道 |
 * |---|---|---|
 * | idle / working | 定高槽位（32px = `.btn` 高度），文案原地换、高度不变 | 2 |
 * | imported | `已导入 · 打开标书项目` + 次行 `项目：<名字> · <状态>`；**只有 `status !== 'setup'`** 时右边多一个次级文字按钮 `新建一份`（点它只打开 F4 模态，不直接导入） | — |
 * | F1/F3/F5 | 行内决策卡（自带按钮，不自动消失） | 1 |
 * | F2 | 格子回到 `导入到标书写作` + toast 一句（原因进渠道 4 弹窗） | 3 + 4 |
 * | F4 | 模态：已有写作中的项目（`[打开已有]` `[新建一份]` `[取消]`） | 1（模态） |
 *
 * 硬规则：失败时**不出现**「已导入 · 打开标书项目」；F3 永不说「项目没有建成」。
 */
export type BidImportView =
  | { kind: 'idle' }
  | {
    kind: 'working';
    phase: BidImportPhase;
    /** 真的拿到进度才显示 `（n/m）`；拿不到就只说「正在复制附件…」。 */
    progress?: BidImportAttachmentProgress | null;
    /** 「等一下」类提示（`ALREADY_IMPORTING`）：不换态，只换槽位文本。 */
    note?: string;
  }
  | { kind: 'imported'; project?: BidImportLookup | null; sessionId?: string }
  | { kind: 'failed'; failure: BidImportFailure }
  | { kind: 'conflict'; project: BidImportLookup };

export interface BidImportSlotProps {
  view: BidImportView;
  /** 平台能力在不在（`connectorValidateTarget` + `openAgentWithContext` 都在才可用）。 */
  available: boolean;
  /** F1 的 `[重新连接]` 门槛：票过期 / 未登录 / 已撤销 / 整页阻断。F5 永不给。 */
  reconnectAvailable: boolean;
  onImport(): void;
  onOpen(): void;
  onReconnect(): void;
  /** 解析阶段（> 8s）的次级动作：**导航**，不是第二次导入。 */
  onGoToBidWriting(): void;
  /** 失败态回到 idle（toast 关闭 / 换商机）。 */
  onDismissFailure(): void;
  /** F4：打开已有的那份（不新建）。 */
  onOpenExisting(): void;
  onDismissConflict(): void;
  /**
   * F4 的 `[新建一份]`（PR-4 的 supersede）：**显式**再导入一次（新的 `importedAt`），
   * 旧的那份不删；不弹第二个确认框。只由 F4 模态调用。
   */
  onNewCopy(): void;
  /**
   * 「已导入」格子（`status !== 'setup'`）里的次级入口：**只打开 F4 模态**，不直接导入。
   * 准备阶段（setup）不出现（重复点不该再问一遍）。
   */
  onRequestNewCopy(): void;
}

/** 次行的状态词：`setup` 是立项卡还没确认，`drafting` 已经开始写，`exported` 导出过。 */
function statusText(status: string | undefined): string {
  if (status === 'drafting') return '写作中';
  if (status === 'exported') return '已导出';
  return '待确认信息';
}

/** `[看原因]` 的原文：原始码 + 请求 id + 残留路径。码表之外不再加一句解释。 */
function reasonPayload(failure: BidImportFailure): string {
  const lines = [
    `原始码：${failure.code || '（平台没有给出码）'}`,
    failure.requestId ? `请求 id：${failure.requestId}` : '请求 id：本地校验失败（未发平台请求）',
    failure.residue ? `残留：${failure.residue}` : '',
    failure.detail ? `说明：${failure.detail}` : '',
  ].filter(Boolean);
  return lines.join('\n');
}

/**
 * F4 的模态：`这个商机已有标书项目「X」（写作中）。`
 *
 * 为什么这里是模态而 F1/F3/F5 是行内卡：这是**唯一**需要用户做选择的情形
 * （打开已有 / 新建一份 / 取消），其余三个只要知道「下一步点哪个按钮」。
 */
function ConflictModal({ project, onOpenExisting, onDismiss, onNewCopy }: {
  project: BidImportLookup;
  onOpenExisting(): void;
  onDismiss(): void;
  onNewCopy(): void;
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') onDismiss(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onDismiss]);
  const name = project.projectName?.trim() || '这一条商机';
  return (
    <div className="modal-overlay" data-testid="bid-import-conflict" onMouseDown={(event) => { if (event.target === event.currentTarget) onDismiss(); }}>
      <section className="modal" role="dialog" aria-modal="true" aria-label="已有标书项目">
        <div className="modal-head"><h3>已有标书项目</h3><button className="icon-btn" aria-label="关闭" onClick={onDismiss}><Icon name="close" /></button></div>
        <div className="modal-body">
          <p data-testid="bid-import-conflict-text">{`这个商机已有标书项目「${name}」（${statusText(project.status)}）。`}</p>
          <p className="hint">打开已有的那一份会回到原来的写作进度；新建一份会另起一个项目（原来那份不会被删）。</p>
        </div>
        <div className="modal-foot">
          <button className="btn" onClick={onDismiss}>取消</button>
          <button
            className="btn"
            data-testid="bid-import-conflict-new"
            title="另起一份新项目（原来那份不会被删）"
            onClick={onNewCopy}
          >新建一份</button>
          <button className="btn primary" data-autofocus data-testid="bid-import-conflict-open" onClick={onOpenExisting}>打开已有</button>
        </div>
      </section>
    </div>
  );
}

export function BidImportSlot({
  view, available, reconnectAvailable,
  onImport, onOpen, onReconnect, onGoToBidWriting,
  onDismissFailure, onOpenExisting, onDismissConflict, onNewCopy, onRequestNewCopy,
}: BidImportSlotProps) {
  // 渠道 4 的弹窗状态属于「这条提示有没有被展开」，不是导入态：留在渲染层，hook 不管。
  const [reasonOpen, setReasonOpen] = useState(false);
  const failure = view.kind === 'failed' ? view.failure : null;
  // 换态 / 换商机就收起弹窗：弹窗盖着一个已经不成立的失败态是另一种错。
  useEffect(() => { if (!failure) setReasonOpen(false); }, [failure, view.kind]);

  if (view.kind === 'imported') {
    const name = view.project?.projectName;
    const status = view.project?.status;
    /**
     * 只有**已经离开准备阶段**（`drafting` / `exported`）才给「新建一份」：
     * 准备阶段重复点不该再问一遍；进行中（`ALREADY_IMPORTING`）也不会停在这个态，
     * 所以这里天然不会让它并发点出两份。
     */
    const another = Boolean(status && status !== 'setup');
    return (
      <span className="bid-import-slot" data-testid="bid-import-slot" data-state="imported">
        <span className="bid-import-actions">
          <button className="btn" data-state="imported" title="打开已有的标书项目（不会新建）" onClick={onOpen}>
            <Icon name="doc" />已导入 · 打开标书项目
          </button>
          {another ? (
            <button
              type="button"
              className="bid-import-secondary"
              data-testid="bid-import-new-copy"
              title="另起一份新项目（会先问一次）"
              onClick={onRequestNewCopy}
            >新建一份</button>
          ) : null}
        </span>
        {name ? <small className="bid-import-note" data-testid="bid-import-note">{`项目：${name} · ${statusText(view.project?.status)}`}</small> : null}
      </span>
    );
  }

  if (view.kind === 'failed' && failure) {
    if (failure.channel === 'card') {
      const reconnect = failure.family === 'F1' && reconnectAvailable;
      const showReason = failure.family === 'F5' || failure.family === 'F2';
      return (
        <span className="bid-import-cell" data-testid="bid-import-slot" data-state={`failed-${failure.family}`}>
          <DecisionCard
            title={failure.message}
            detail={failure.detail}
            testId="bid-import-card"
            actions={<>
              {showReason
                ? <button type="button" data-testid="bid-import-reason" onClick={() => setReasonOpen(true)}>{failure.family === 'F5' ? '看原因' : '详情'}</button>
                : null}
              {failure.family === 'F2' && failure.retryable
                ? <button type="button" className="primary" data-testid="bid-import-retry" onClick={onImport}>重试</button>
                : null}
              {failure.family === 'F3'
                ? <button type="button" className="primary" data-testid="bid-import-open-project" onClick={onOpenExisting}>打开项目</button>
                : null}
              {reconnect ? <button type="button" data-testid="bid-import-reconnect" onClick={onReconnect}>重新连接</button> : null}
              {failure.family === 'F1'
                ? <button type="button" data-testid="bid-import-later" onClick={onDismissFailure}>稍后再说</button>
                : null}
              {failure.family === 'F3'
                ? <button type="button" data-testid="bid-import-see-bid" onClick={onGoToBidWriting}>在标书写作里查看</button>
                : null}
            </>}
          />
          {/* [看原因]/[详情]：原始码 + 请求 id（可复制），英文内部句不上屏。 */}
          <PayloadDialog
            open={reasonOpen}
            title={failure.family === 'F5' ? '导入被拒绝的原因' : '导入没有完成'}
            summary={failure.message}
            meta={failure.code ? `原始码 ${failure.code}` : undefined}
            payload={reasonPayload(failure)}
            onClose={() => setReasonOpen(false)}
            testId="bid-import-reason-dialog"
          />
        </span>
      );
    }
    return (
      <span className="bid-import-cell" data-testid="bid-import-slot" data-state={`failed-${failure.family}`}>
        <button
          className="btn"
          data-state="idle"
          data-testid="bid-import-start"
          disabled={!available}
          title={available ? '重新导入这条商机' : '平台能力暂不可用'}
          onClick={onImport}
        >
          <Icon name="doc" />导入到标书写作
        </button>
        <NoticeStack testId="bid-import-notices">
          <NoticeToast
            text={failure.message}
            tone="error"
            ttlMs={6000}
            paused={reasonOpen}
            onDismiss={onDismissFailure}
            testId="bid-import-toast"
          >
            <div className="bid-import-toast-actions">
              <button type="button" data-testid="bid-import-reason" onClick={() => setReasonOpen(true)}>详情</button>
            </div>
          </NoticeToast>
        </NoticeStack>
        <PayloadDialog
          open={reasonOpen}
          title="导入没有完成"
          summary={failure.message}
          meta={failure.code ? `原始码 ${failure.code}` : undefined}
          payload={reasonPayload(failure)}
          onClose={() => setReasonOpen(false)}
          testId="bid-import-reason-dialog"
        />
      </span>
    );
  }

  if (view.kind === 'conflict') {
    return (
      <span className="bid-import-cell" data-testid="bid-import-slot" data-state="conflict">
        <button className="btn" title="这个商机已有标书项目" onClick={onOpenExisting}>
          <Icon name="doc" />已导入 · 打开标书项目
        </button>
        <ConflictModal
          project={view.project}
          onOpenExisting={onOpenExisting}
          onDismiss={onDismissConflict}
          onNewCopy={onNewCopy}
        />
      </span>
    );
  }

  const working = view.kind === 'working' ? view : null;
  const text = working ? (working.note || importPhaseText(working.phase, working.progress)) : '';
  return (
    <span
      className="bid-import-cell"
      data-testid="bid-import-slot"
      data-state={working ? 'working' : 'idle'}
      data-phase={working?.phase}
      aria-busy={working ? 'true' : undefined}
      // 定高：换文本不换高度（DESIGN 渠道 2）；也是测试里那条「容器高度不变」的锚。
      style={{ height: BID_SLOT_HEIGHT }}
    >
      {working
        ? <StatusSlot
          text={text}
          testId="bid-import-status"
          action={importPhaseActionVisible(working.phase)
            ? <button type="button" data-testid="bid-import-go" onClick={onGoToBidWriting}>去标书写作</button>
            : null}
        />
        : <button
          className="btn"
          data-state="idle"
          data-testid="bid-import-start"
          disabled={!available}
          aria-busy={view.kind === 'working' ? 'true' : undefined}
          title={available ? '导入到标书写作' : '平台能力暂不可用'}
          onClick={onImport}
        >
          <Icon name="doc" />导入到标书写作
        </button>}
    </span>
  );
}
