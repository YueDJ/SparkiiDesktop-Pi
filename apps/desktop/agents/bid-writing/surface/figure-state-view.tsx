/**
 * P1b：图位在 7×2 状态矩阵下的**唯一**界面表现（设计 §6 / I5 / I10）。
 *
 * 硬约束（每条都有对应用例）：
 *  - 每个图节点必带 `data-figure-state` + `data-figure-ref`（CSS 不得单独表达状态）；
 *  - `bw-fig-ph` 退化成灰虚线框时也必须带这两个属性 —— 无状态即缺陷；
 *  - `rendering` 只显示定高进度槽位，**不显示假图/旧图**；
 *  - `failed` 红卡 + 人话原因 + 三个出口：重试 / 编辑图源 / 删除引用；
 *  - `manual` 正常显示 + 「人工图」角标；`specDrift` 时给二选一（不自动重绘）；
 *  - `stale` 只写「源已更新，重绘中」，旧字节不许冒充新图；
 *  - `placeholder` 保持既有虚线块语义（正常态，不是错误）。
 *
 * 文案只写使用者的话：不铺 JSON、不写字段名；明细由 `index.tsx` 的失败清单弹窗负责。
 */
import type { PipelineFigureSnapshot } from '../../../shared/artifacts/pipeline-events.js';
import type { FigureBytesStatus } from './use-figure-bytes.js';

export interface FigureViewBytes {
  status: FigureBytesStatus;
  url?: string | null;
  reason?: string | null;
}

export interface FigureViewProps {
  src: string;
  alt: string;
  name: string;
  version: string | null;
  task: PipelineFigureSnapshot | null;
  /** 项目里图任务总数（「正在补齐图表 3/7」里的 7）。 */
  total: number;
  bytes: FigureViewBytes;
  onEdit(src: string): void;
  onRetry?(name: string): void;
  onRemove?(src: string): void;
  onKeepManual?(name: string): void;
  onRedrawManual?(name: string): void;
}

const FAILURE_COPY: Record<string, string> = {
  RENDER_FAILED: '渲染器返回空图',
  IO_FAILED: '写盘失败（磁盘不可写或被占用）',
  BAD_SOURCE: '图源结构不合法，无法出图',
  MANUAL_CONFLICT: '这张图是人工图，管线不会覆盖它',
  NO_SESSION: '工作区没有可用的写入身份',
  TIMEOUT: '渲染超时，已停止重试',
};

/** 人话原因：优先用管线给的 reason（P1a 的 message 已是中文），否则按失败码兜底。 */
export function figureFailureReason(
  task: PipelineFigureSnapshot | null,
  bytes?: FigureViewBytes,
): string {
  const fromTask = String(task?.reason ?? '').trim();
  if (fromTask) return fromTask;
  const code = task?.code;
  if (code && FAILURE_COPY[code]) return FAILURE_COPY[code];
  // 读字节失败的原因也要上卡（否则 failed × resolved 这种合成矩阵格子只剩“原因不明”）。
  if (bytes?.reason) return String(bytes.reason);
  return '原因不明';
}

export function figureProgressText(task: PipelineFigureSnapshot | null, total: number): string {
  const position = task?.queuePosition ?? 1;
  return `正在补齐图表 ${position}/${Math.max(1, total)}`;
}

function attrs(props: FigureViewProps, asset: string, reference: string) {
  return {
    'data-figure-state': asset,
    'data-figure-ref': reference,
    'data-figure-name': props.name,
    'data-figure-version': props.version ?? '',
    'data-figure-bytes': props.bytes.status,
  } as Record<string, string>;
}

function fallbackText(bytes: FigureViewBytes): string {
  if (bytes.status === 'failed') return `图还没准备好${bytes.reason ? `：${bytes.reason}` : ''}`;
  return '正在读取图表…';
}

function imageOf(props: FigureViewProps) {
  if (props.bytes.status !== 'ready' || !props.bytes.url) return null;
  return (
    <img
      className="bw-fig-img"
      src={props.bytes.url}
      alt={props.alt}
      onClick={(event) => { event.stopPropagation(); props.onEdit(props.src); }}
      title="点击编辑图表源"
    />
  );
}

/** 没有可用字节时：根节点自己退化成 `bw-fig-ph`（属性仍在它身上，不藏到子节点）。 */
function phClass(props: FigureViewProps): string {
  return props.bytes.status === 'ready' && props.bytes.url ? '' : ' bw-fig-ph bw-fig-read-failed';
}

export function FigureView(props: FigureViewProps) {
  const { task, src, name, bytes, onRetry, onRemove, onKeepManual, onRedrawManual } = props;
  const asset = task?.asset ?? 'unmanaged';
  const reference = task?.reference ?? (bytes.status === 'ready' ? 'resolved' : 'unresolved');
  const common = attrs(props, asset, reference);

  const editButton = (
    <button type="button" className="bw-fig-edit" onClick={(event) => { event.stopPropagation(); props.onEdit(src); }}>
      编辑图源
    </button>
  );

  // 1) 素材占位：正常态，不是错误。
  if (asset === 'placeholder') {
    return (
      <span
        className="bw-fig bw-fig-pending"
        role="figure"
        aria-label={`素材待插入：${props.alt || name}`}
        data-pending-figure={props.alt || name}
        title="素材待插入（导出后可替换成实际素材）"
        {...common}
      >
        <span className="bw-fig-pending-badge">待插入</span>
        <span className="bw-fig-pending-name">{props.alt || name}</span>
        <span className="bw-fig-pending-tag">素材待插入</span>
        <span className="bw-fig-pending-note">导出后可在 Word 里双击替换</span>
      </span>
    );
  }

  // 2) 渲染中：固定定高槽位，不显示假图（旧字节也不许冒充新图）。
  if (asset === 'rendering') {
    return (
      <div className="bw-fig bw-fig-progress" role="status" aria-live="polite" data-fixed-height="true" {...common}>
        <span className="bw-fig-progress-text">{figureProgressText(task, props.total)}</span>
        <span className="bw-fig-progress-hint">不用等它，先继续写其它章节</span>
      </div>
    );
  }

  // 3) 失败红卡：人话原因 + 三个出口（明细在失败清单弹窗里）。
  if (asset === 'failed') {
    const reason = figureFailureReason(task, bytes);
    const attempts = task?.attempts ?? task?.attempt ?? 1;
    return (
      <div className="bw-fig bw-fig-failed" role="alert" {...common}>
        <div className="bw-fig-failed-head">
          <span className="bw-fig-failed-title">图表渲染失败</span>
          <span className="bw-fig-failed-attempt">已试 {attempts} 次</span>
        </div>
        <div className="bw-fig-failed-reason">{reason}</div>
        <div className="bw-fig-actions">
          <button type="button" className="bw-btn bw-btn-small" data-figure-action="retry" onClick={(event) => { event.stopPropagation(); onRetry?.(name); }}>
            重试
          </button>
          <button type="button" className="bw-btn bw-btn-small" data-figure-action="edit" onClick={(event) => { event.stopPropagation(); props.onEdit(src); }}>
            编辑图源
          </button>
          <button type="button" className="bw-btn bw-btn-small" data-figure-action="remove" onClick={(event) => { event.stopPropagation(); onRemove?.(src); }}>
            删除引用
          </button>
        </div>
      </div>
    );
  }

  // 4) stale：源已更新、正在自动重绘。旧图不显示（reference = unresolved）。
  if (asset === 'stale') {
    return (
      <div className="bw-fig bw-fig-stale" role="status" {...common}>
        <span className="bw-fig-stale-title">源已更新，重绘中</span>
        <span className="bw-fig-stale-reason">{task?.reason ?? '这次编译完成后会自动替换，不用手动操作'}</span>
      </div>
    );
  }

  // 5) manual：正常显示 + 人工图角标；spec 漂移时唯一需要人选的二选一。
  if (asset === 'manual') {
    const drift = Boolean(task?.specDrift);
    const image = imageOf(props);
    return (
      <span className={`bw-fig bw-fig-manual${image ? '' : phClass(props)}`} {...common}>
        {image ?? <span className="bw-fig-read-state">{fallbackText(bytes)}</span>}
        <span className={`bw-fig-badge${drift ? ' is-drift' : ''}`}>{drift ? '人工图 · 源已变' : '人工图'}</span>
        <span className="bw-fig-actions">
          {drift ? (
            <>
              <button type="button" className="bw-btn bw-btn-small" data-figure-action="keep-manual" onClick={(event) => { event.stopPropagation(); onKeepManual?.(name); }}>
                保留人工图
              </button>
              <button type="button" className="bw-btn bw-btn-small bw-btn-primary" data-figure-action="redraw-manual" onClick={(event) => { event.stopPropagation(); onRedrawManual?.(name); }}>
                用新源重绘
              </button>
            </>
          ) : editButton}
        </span>
      </span>
    );
  }

  // 6) unmanaged：没有结构化源。有位图就正常显示并说明“不能自动重绘”。
  if (asset === 'unmanaged') {
    const image = reference === 'resolved' ? imageOf(props) : null;
    return (
      <span className={`bw-fig bw-fig-unmanaged${image ? '' : phClass(props)}`} {...common}>
        {image ?? <span className="bw-fig-read-state">{fallbackText(bytes)}</span>}
        <span className="bw-fig-note">无结构化源，无法自动重绘</span>
        <span className="bw-fig-actions">
          {editButton}
          {onRemove ? (
            <button type="button" className="bw-btn bw-btn-small" data-figure-action="remove" onClick={(event) => { event.stopPropagation(); onRemove(src); }}>
              删除引用
            </button>
          ) : null}
        </span>
      </span>
    );
  }

  // 7) current：正常图。
  {
    const image = imageOf(props);
    return (
      <span className={`bw-fig bw-fig-current${image ? '' : phClass(props)}`} {...common}>
        {image ?? <span className="bw-fig-read-state">{fallbackText(bytes)}</span>}
        <span className="bw-fig-actions">{editButton}</span>
      </span>
    );
  }
}
