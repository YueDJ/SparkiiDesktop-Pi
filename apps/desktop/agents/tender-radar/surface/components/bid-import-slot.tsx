import { Icon } from './icons.js';

/**
 * 「导入到标书写作」那一格的最小按钮态（PR-1 只做这三个形态 + 进行中置灰）：
 *
 * - `导入到标书写作`（可用 / 平台能力缺失时 disabled）
 * - `正在准备…`（disabled：全局单飞锁在飞）
 * - `已导入 · 打开标书项目`（打开刚建的那个会话，不新建）
 *
 * 失败不走这个组件：**F1–F5 的决策卡、toast 动作槽、`[看原因]` 与 `>8s` 的次级按钮都是 PR-3**。
 * PR-1 的失败只有一句诚实的文案（`classifyImportFailure().message`），走 surface 现有的 toast。
 */
export interface BidImportSlotProps {
  /** 平台能力在不在（`connectorValidateTarget` + `openAgentWithContext` 都在才可用）。 */
  available: boolean;
  /** 有导入在飞（全局 1 把）—— 这一格置灰。 */
  busy: boolean;
  /** 已经导入过：这一格变成「打开」，不再新建。 */
  imported: boolean;
  onImport(): void;
  onOpen(): void;
}

export function BidImportSlot({ available, busy, imported, onImport, onOpen }: BidImportSlotProps) {
  if (imported) {
    return (
      <button className="btn" data-testid="bid-import-slot" data-state="imported" title="打开刚建好的标书项目" onClick={onOpen}>
        <Icon name="doc" />已导入 · 打开标书项目
      </button>
    );
  }
  return (
    <button
      className="btn"
      data-testid="bid-import-slot"
      data-state={busy ? 'working' : 'idle'}
      disabled={!available || busy}
      title={!available ? '平台能力暂不可用' : busy ? '正在准备…' : '导入到标书写作'}
      onClick={onImport}
    >
      <Icon name="doc" />{busy ? '正在准备…' : '导入到标书写作'}
    </button>
  );
}
