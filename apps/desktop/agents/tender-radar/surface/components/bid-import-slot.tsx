import { Icon } from './icons.js';

/**
 * 「导入到标书写作」那一格的最小按钮态（PR-1 的三个形态 + PR-4a 的持久判重）：
 *
 * - `导入到标书写作`（可用 / 平台能力缺失时 disabled）
 * - `正在准备…`（disabled：全局单飞锁在飞）
 * - `已导入 · 打开标书项目`（打开已有的那份，不新建）
 *
 * PR-4a 加的只是**判重的来源**：`imported` 不再只来自 surface 进程内的 Map，也来自
 * 主进程扫 `project.json.source.targetTenderId` 的结果；命中时次行显示
 * `项目：<项目名> · <状态>`，让用户知道点下去会打开哪一份。
 *
 * 失败不走这个组件：**F1–F5 的决策卡、toast 动作槽、`[看原因]`、`>8s` 的次级按钮、
 * 「已有一份（写作中）→ [打开已有][新建一份][取消]」的 F4 模态都是 PR-3**。
 * 失败只有一句诚实的文案（`classifyImportFailure().message`），走 surface 现有的 toast。
 */
export interface BidImportSlotProps {
  /** 平台能力在不在（`connectorValidateTarget` + `openAgentWithContext` 都在才可用）。 */
  available: boolean;
  /** 有导入在飞（全局 1 把）—— 这一格置灰。 */
  busy: boolean;
  /** 已经导入过：这一格变成「打开」，不再新建。 */
  imported: boolean;
  /** 已导入那一份的项目名（来自 `project.json.name`；拿不到就不显示次行）。 */
  projectName?: string;
  /** `project.json.status`：只用来把次行写成「待确认信息 / 写作中 / 已导出」。 */
  status?: string;
  onImport(): void;
  onOpen(): void;
}

/** 次行的状态词：`setup` 是立项卡还没确认，`drafting` 已经开始写，`exported` 导出过。 */
function statusText(status: string | undefined): string {
  if (status === 'drafting') return '写作中';
  if (status === 'exported') return '已导出';
  return '待确认信息';
}

export function BidImportSlot({ available, busy, imported, projectName, status, onImport, onOpen }: BidImportSlotProps) {
  if (imported) {
    return (
      <span className="bid-import-slot" data-state="imported">
        <button className="btn" data-testid="bid-import-slot" data-state="imported" title="打开已有的标书项目（不会新建）" onClick={onOpen}>
          <Icon name="doc" />已导入 · 打开标书项目
        </button>
        {projectName
          ? <small className="bid-import-note" data-testid="bid-import-note">项目：{projectName} · {statusText(status)}</small>
          : null}
      </span>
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
