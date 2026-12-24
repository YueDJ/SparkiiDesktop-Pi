/**
 * 标书项目工作列表（设计说明 §4）—— 每一行同时回答「做到哪 / 缺什么 / 下一步做什么」。
 *
 * 数据全部来自纯函数 `project-list.ts`：行与卡片共用同一个 `ProjectListItemVM`，
 * 所以两套视图的字段与口径不会漂移。这里只负责渲染与交互回调，
 * 写盘 / 导出 / 打开工作区都由 surface（index.tsx）接，列表自己不调用模型。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  buildProjectListItem,
  buildUnreadableProjectItem,
  describeChapters,
  filterProjectListItems,
  formatCoverageLabel,
  PROJECT_SORTS,
  PROJECT_STATE_FILTERS,
  projectListStats,
  readListPrefs,
  serializeListPrefs,
  sortProjectListItems,
  LIST_PREFS_KEY,
  type ProjectListItemVM,
  type ProjectListView,
  type ProjectListPrefs,
  type ProjectSortKey,
  type ProjectStateFilter,
  type UnreadableProjectRef,
} from './project-list.js';
import type { RequirementSummary } from './requirement-coverage.js';
import ExportFormatNote from './export-format-note.js';
import { ConfirmModal, DecisionCard, NoticeStack, StatusSlot } from '../../../shared/feedback/index.js';
import { isPendingMaterialWarning } from '../../../shared/figures/pending-figures.js';
import { ManuscriptFindingsList, describeFindings } from './manuscript-findings.js';
import { severityCounts, type ManuscriptFinding } from './manuscript-health.js';
import { formatImportedAt, type ProjectFile } from './project-store.js';
import type {
  ProjectClaimBatchResult,
  ProjectClaimConflictInfo,
  ProjectClaimFailedInfo,
  ProjectClaimPrecheckResult,
} from '../../../electron/preload/api-types.js';
import type { CompileFormatSummary } from '../../../shared/docx-format-summary.js';

export interface ProjectListExport {
  projectId: string;
  path: string;
  /** 导出体检：正文引用了不存在的图/表、字面编号与重排结果对不上。 */
  warnings?: string[];
  /** 结构化正文体检（高/中/低分组展示）。 */
  findings?: ManuscriptFinding[];
  /** 本次导出实际按哪套格式走（来自招标要求；没有就是默认中文投标格式）。 */
  format?: CompileFormatSummary;
}

export interface UnclaimedProjectItem {
  project: ProjectFile;
  sessionId: string;
}

export interface BidProjectListViewProps {
  projects: ProjectFile[];
  /** 目录里存在、但 project.json 读不出来的项目（S3）：留在列表里标「无法读取」。 */
  unreadable?: UnreadableProjectRef[];
  /** 目录/读取失败的原因（S3）：独立成态 + 重试，不与首次使用空态混用。 */
  error?: string | null;
  /** 重新读取整份列表（错误态的重试入口）。 */
  onRetry?(): void;
  /** 项目内只读核对摘要，按 project.id 索引；没有就是「未核对」。 */
  summaries: Record<string, RequirementSummary | null>;
  loading: boolean;
  /** 正在导出的项目 id：按钮禁用，防重复点击。 */
  exportingId: string | null;
  lastExport: ProjectListExport | null;
  /** 状态栏文案（新建 / 导出失败等都靠它给一句话反馈）。 */
  status?: string;
  statusTone?: string;
  wizard?: ReactNode;
  accountState?: 'confirmed' | 'unconfirmed' | 'local';
  accountEmail?: string;
  unclaimed?: UnclaimedProjectItem[];
  onClaimPrecheck?(items: UnclaimedProjectItem[]): Promise<ProjectClaimPrecheckResult>;
  onClaim?(items: UnclaimedProjectItem[]): Promise<ProjectClaimBatchResult>;
  onOpenConflict?(conflict: ProjectClaimConflictInfo): void;
  onNewProject(): void;
  onOpen(project: ProjectFile, options?: { chapterId?: string | null; workspaceOpen?: boolean }): void;
  onExport(project: ProjectFile): void;
  onCopyPath(project: ProjectFile): void;
  onStartCheck(project: ProjectFile): void;
  onDismissExport(): void;
}

function readPrefs(): ProjectListPrefs {
  try {
    return readListPrefs(localStorage.getItem(LIST_PREFS_KEY));
  } catch {
    return readListPrefs(null);
  }
}

function writePrefs(prefs: ProjectListPrefs): void {
  try {
    localStorage.setItem(LIST_PREFS_KEY, serializeListPrefs(prefs));
  } catch {
    /* 存储不可用：偏好只在本次会话生效，不影响列表可用性。 */
  }
}

/** 缓存空着时的骨架行数：只占位，不编数（目录回来后就replace成真行）。 */
const SKELETON_ROWS = [0, 1, 2];

/** 按钮上的点击不再冒泡成行点击：否则一次导出会顺手把项目打开两遍。 */
function act(event: { stopPropagation(): void }, fn: () => void): void {
  event.stopPropagation();
  fn();
}

interface RowProps {
  item: ProjectListItemVM;
  project: ProjectFile;
  exporting: boolean;
  onOpen: BidProjectListViewProps['onOpen'];
  onExport: BidProjectListViewProps['onExport'];
  onCopyPath: BidProjectListViewProps['onCopyPath'];
  onStartCheck: BidProjectListViewProps['onStartCheck'];
  variant: 'row' | 'card';
}

function ChapterMeter({ item }: { item: ProjectListItemVM }) {
  if (item.chapters.outlineEmpty) return null;
  const total = item.chapters.total || 1;
  return (
    <div
      className="bw-seg"
      role="img"
      aria-label={`章节进度：${describeChapters(item.chapters)}`}
      data-testid={`chapter-meter-${item.id}`}
    >
      {item.chapters.segments.map((segment) => (
        segment.count > 0 && (
          <span
            key={segment.status}
            className={`bw-seg-part is-${segment.status}`}
            style={{ width: `${(segment.count / total) * 100}%` }}
          />
        )
      ))}
    </div>
  );
}

function CoverageMeter({ item, onStartCheck, project }: {
  item: ProjectListItemVM;
  project: ProjectFile;
  onStartCheck: BidProjectListViewProps['onStartCheck'];
}) {
  const coverage = item.coverage;
  if (coverage.state === 'none') {
    return (
      <div className="bw-proj-coverage is-empty" data-testid={`project-coverage-${item.id}`}>
        <span className="bw-proj-coverage-label">未核对</span>
        <button
          className="bw-btn bw-btn-small bw-proj-inline"
          data-testid={`project-check-${item.id}`}
          onClick={(e) => act(e, () => onStartCheck(project))}
        >开始核对</button>
      </div>
    );
  }
  const pct = coverage.ratio === null ? null : Math.round(coverage.ratio * 100);
  return (
    <div className="bw-proj-coverage" data-testid={`project-coverage-${item.id}`}>
      <span className="bw-proj-coverage-label">{formatCoverageLabel(coverage)}</span>
      {pct !== null && (
        <span className="bw-proj-coverage-pct" title="有正文/资料证据的覆盖率，不代表合规保证">
          {pct}%
        </span>
      )}
      {coverage.stale && <span className="bw-proj-coverage-stale">结果可能过期</span>}
    </div>
  );
}

function ProjectActions({ item, project, exporting, onOpen, onExport }: RowProps) {
  return (
    <div className="bw-proj-actions" data-testid={`project-actions-${item.id}`}>
      <button
        className="bw-btn bw-btn-primary bw-btn-small bw-proj-inline"
        data-testid={`project-continue-${item.id}`}
        onClick={(e) => act(e, () => onOpen(project))}
      >{item.exported ? '继续编辑' : '继续写作'}</button>
      <button
        className="bw-btn bw-btn-small bw-proj-inline"
        data-testid={`project-progress-${item.id}`}
        onClick={(e) => act(e, () => onOpen(project, { chapterId: item.nextChapterId }))}
      >进度</button>
      <button
        className="bw-btn bw-btn-small bw-proj-inline"
        data-testid={`project-export-${item.id}`}
        disabled={!item.canExport || exporting}
        title={item.canExport ? '导出 DOCX' : '还没有正文可导出'}
        onClick={(e) => act(e, () => onExport(project))}
      >{exporting ? '导出中…' : item.exported ? '再次导出' : '导出'}</button>
      <button
        className="bw-btn bw-btn-small bw-proj-inline"
        data-testid={`project-workspace-${item.id}`}
        onClick={(e) => act(e, () => onOpen(project, { workspaceOpen: true }))}
      >打开工作区</button>
    </div>
  );
}

function ProjectIdentity({ item, project, onOpen, onCopyPath }: RowProps) {
  return (
    <div className="bw-proj-identity">
      <button
        className="bw-proj-name"
        data-testid={`project-open-${item.id}`}
        title={item.name}
        onClick={(e) => act(e, () => onOpen(project))}
      >{item.name}</button>
      <div className="bw-proj-meta">
        <span>{item.client ?? '未填甲方'}</span>
        {item.projectCode && <span className="bw-proj-code">{item.projectCode}</span>}
        <span className={`bw-badge ${item.state}`} data-testid={`project-state-${item.id}`}>{item.stateLabel}</span>
      </div>
      <div className="bw-proj-deadline" data-tone={item.deadline.tone}>
        <span>{item.deadline.date ?? '未填截标日期'}</span>
        {item.deadline.daysLeft !== null && <b>{item.deadline.label}</b>}
      </div>
      <div className="bw-proj-path">
        <span title={item.workspacePath}>{item.workspacePath}</span>
        <button
          className="bw-link-btn bw-proj-inline"
          data-testid={`project-copy-${item.id}`}
          onClick={(e) => act(e, () => onCopyPath(project))}
        >复制路径</button>
      </div>
      <div className="bw-proj-updated">更新于 {item.updatedLabel}</div>
    </div>
  );
}

function ChapterCell({ item }: { item: ProjectListItemVM }) {
  return (
    <div className="bw-proj-chapters" data-testid={`project-chapters-${item.id}`}>
      <div className="bw-proj-field-label">章节进度</div>
      <div className="bw-proj-chapters-head">
        <b>{item.chapters.outlineEmpty ? '0 / 0' : `${item.chapters.done} / ${item.chapters.total}`}</b>
        <span>{item.chapters.outlineEmpty ? '大纲尚未生成' : '定稿 / 总章数'}</span>
      </div>
      <ChapterMeter item={item} />
      {item.chapters.outlineEmpty
        ? <div className="bw-proj-hint">大纲尚未生成，先确认资料与补充需求</div>
        : (
          <div className="bw-proj-seg-legend">
            {item.chapters.segments
              .filter((segment) => segment.count > 0)
              .map((segment) => (
                <span key={segment.status} className={`is-${segment.status}`}>{segment.label} {segment.count}</span>
              ))}
          </div>
        )}
      {item.progressMismatch && (
        <div
          className="bw-proj-hint"
          title={`project.json 记录 ${item.progressMismatch.stored.done}/${item.progressMismatch.stored.total}，章节明细 ${item.progressMismatch.derived.done}/${item.progressMismatch.derived.total}；本页以章节明细为准，不改文件`}
        >进度字段与章节明细不一致，已按明细显示</div>
      )}
    </div>
  );
}

/**
 * 「无法读取」行（S3 / P1-18）：项目还在目录里，只是 project.json 读不出来。
 * 不编章节数字、不给导出/进度动作——只告诉用户这一行出了什么，以及正文没被删。
 */
function UnreadableProjectRow({ item, onRetry }: { item: ProjectListItemVM; onRetry?(): void }) {
  return (
    <div
      className="bw-proj-item bw-proj-row"
      data-testid="project-unreadable-row"
      data-workspace={item.workspacePath}
      data-state="unreadable"
    >
      <div className="bw-proj-identity">
        <span className="bw-proj-name">{item.name}</span>
        <div className="bw-proj-meta">
          <span>无法读取项目文件</span>
          <span className={`bw-badge ${item.state}`} data-testid="project-state-unreadable">{item.stateLabel}</span>
        </div>
        <div className="bw-proj-path"><span title={item.workspacePath}>{item.workspacePath}</span></div>
        <div className="bw-proj-updated">更新于 {item.updatedLabel}</div>
      </div>
      <div className="bw-proj-chapters">
        <div className="bw-proj-field-label">章节进度</div>
        <div className="bw-proj-hint">文件读不出来，章节进度未知</div>
      </div>
      <div className="bw-proj-req">
        <div className="bw-proj-field-label">需求响应</div>
        <div className="bw-proj-hint">文件读不出来，核对结果未知</div>
      </div>
      <div className="bw-proj-next">
        <div className="bw-proj-field-label">下一步</div>
        <div className="bw-proj-hint" data-testid="project-unreadable-reason">
          {item.unreadableReason ?? 'project.json 读不出来'}；正文文件不会因此被删除。
        </div>
        {onRetry && (
          <button
            className="bw-btn bw-btn-small bw-proj-inline"
            data-testid="project-unreadable-retry"
            onClick={(e) => act(e, onRetry)}
          >重新读取</button>
        )}
      </div>
    </div>
  );
}

function ProjectRow(props: RowProps) {
  const { item, project, onOpen, variant } = props;
  return (
    <div
      className={`bw-proj-item bw-proj-${variant}`}
      data-testid={`project-${variant}-${item.id}`}
      data-state={item.state}
      onClick={(event) => {
        // 行内按钮自己已经 stopPropagation；禁用态按钮上的点击不再触发 onClick，
        // 仍可能把事件冒泡到行上（连点导出时误开项目），这里按事件源兜底拦掉。
        if ((event.target as HTMLElement | null)?.closest?.('button, a, input, select, textarea')) return;
        onOpen(project);
      }}
    >
      <ProjectIdentity {...props} />
      <ChapterCell item={item} />
      <div className="bw-proj-req">
        <div className="bw-proj-field-label">需求响应</div>
        <CoverageMeter item={item} project={project} onStartCheck={props.onStartCheck} />
      </div>
      <div className="bw-proj-next">
        <div className="bw-proj-field-label">下一步</div>
        <ProjectActions {...props} />
      </div>
    </div>
  );
}

/** 空态两种：首次使用解释「项目 = 一个工作区」，筛选无结果只给清除筛选。 */
function ProjectEmptyState({ variant, onNewProject, onClearFilters }: {
  variant: 'first-use' | 'no-results';
  onNewProject(): void;
  onClearFilters(): void;
}) {
  if (variant === 'no-results') {
    return (
      <div className="bw-project-empty" data-testid="project-empty-no-results">
        <h3>没有符合当前条件的项目</h3>
        <p>换个关键词，或清除筛选回到全部项目。</p>
        <button className="bw-btn" data-testid="project-empty-clear" onClick={onClearFilters}>清除筛选</button>
      </div>
    );
  }
  return (
    <div className="bw-project-empty" data-testid="project-empty-first-use">
      <h3>还没有项目</h3>
      <p>每个标书项目是一个独立工作区：资料放在 input，正文放在 output/manuscript，导出结果在 output/final。</p>
      <p>新建项目后先确认甲方与截标日期，再让智能体生成大纲，就能在列表里看到章节进度与需求缺口。</p>
      <button className="bw-btn bw-btn-primary" data-testid="project-empty-new" onClick={onNewProject}>＋ 新建第一个项目</button>
    </div>
  );
}

export default function BidProjectListView({
  projects,
  unreadable,
  error,
  onRetry,
  summaries,
  loading,
  exportingId,
  lastExport,
  status,
  statusTone,
  wizard,
  accountState = 'local',
  accountEmail,
  unclaimed = [],
  onClaimPrecheck,
  onClaim,
  onOpenConflict,
  onNewProject,
  onOpen,
  onExport,
  onCopyPath,
  onStartCheck,
  onDismissExport,
}: BidProjectListViewProps) {
  const [prefs, setPrefs] = useState<ProjectListPrefs>(() => readPrefs());
  const [query, setQuery] = useState('');
  const [onlyPending, setOnlyPending] = useState(false);
  const [selectedUnclaimed, setSelectedUnclaimed] = useState<Set<string>>(new Set());
  const [claimPrechecking, setClaimPrechecking] = useState(false);
  const [claimBusy, setClaimBusy] = useState(false);
  const [claimModal, setClaimModal] = useState<{
    targets: UnclaimedProjectItem[];
    conflicts: ProjectClaimConflictInfo[];
    failed: ProjectClaimFailedInfo[];
    nonConflict: UnclaimedProjectItem[];
  } | null>(null);
  const [claimResult, setClaimResult] = useState<ProjectClaimBatchResult | null>(null);
  const [claimError, setClaimError] = useState<string | null>(null);
  const claimGateRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const valid = new Set(unclaimed.map((entry) => entry.sessionId));
    setSelectedUnclaimed((prev) => {
      const next = new Set([...prev].filter((id) => valid.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [unclaimed]);

  const selectedItems = useMemo(
    () => unclaimed.filter((entry) => selectedUnclaimed.has(entry.sessionId)),
    [unclaimed, selectedUnclaimed],
  );

  const openClaimModal = async (targets: UnclaimedProjectItem[]): Promise<void> => {
    if (claimPrechecking || claimBusy || claimGateRef.current.has('project.claim')) return;
    const candidates = targets.filter((entry) => entry.sessionId);
    if (candidates.length === 0) return;
    if (!onClaimPrecheck || !onClaim) {
      setClaimError('当前版本不支持项目认领，请升级后重试');
      return;
    }
    setClaimError(null);
    setClaimPrechecking(true);
    try {
      const pre = await onClaimPrecheck(candidates);
      if (!pre.ok) {
        setClaimError(pre.message ?? '认领前检查失败');
        return;
      }
      const conflicts = Array.isArray(pre.conflicts) ? pre.conflicts : [];
      const failed = Array.isArray(pre.failed) ? pre.failed : [];
      const excludedSessions = new Set([
        ...conflicts.map((entry) => entry.sessionId),
        ...failed.map((entry) => entry.sessionId),
      ]);
      const excludedProjects = new Set([
        ...conflicts.map((entry) => entry.projectId),
        ...failed.map((entry) => entry.projectId),
      ].filter((value): value is string => Boolean(value)));
      const claimable = candidates.filter((entry) => (
        !excludedSessions.has(entry.sessionId) && !excludedProjects.has(entry.project.id)
      ));
      if (claimable.length === 0 && conflicts.length === 0 && failed.length > 0) {
        setClaimError(failed[0].message ?? '所选项目不可认领');
        return;
      }
      setClaimModal({ targets: claimable, conflicts, failed, nonConflict: claimable });
    } catch (error) {
      setClaimError(error instanceof Error ? error.message : String(error));
    } finally {
      setClaimPrechecking(false);
    }
  };

  const confirmClaim = async (): Promise<void> => {
    const modal = claimModal;
    if (!modal || !onClaim) return;
    const key = 'project.claim';
    if (claimGateRef.current.has(key) || claimBusy) return;
    const toClaim = modal.conflicts.length > 0 ? modal.nonConflict : modal.targets;
    if (toClaim.length === 0) return;
    claimGateRef.current.add(key);
    setClaimBusy(true);
    try {
      const result = await onClaim(toClaim);
      setClaimModal(null);
      if (result.succeeded.length === 0 && result.conflicts.length === 0 && result.failed.length === 0) {
        setClaimError(result.message ?? '项目认领未完成');
      } else {
        setClaimResult(result);
      }
      if (result.succeeded.length > 0) {
        const done = new Set(result.succeeded.map((entry) => entry.sessionId));
        setSelectedUnclaimed((prev) => new Set([...prev].filter((id) => !done.has(id))));
      }
    } catch (error) {
      setClaimError(`认领失败：${error instanceof Error ? error.message : String(error)}`);
      setClaimModal(null);
    } finally {
      claimGateRef.current.delete(key);
      setClaimBusy(false);
    }
  };

  const updatePrefs = (patch: Partial<ProjectListPrefs>): void => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      writePrefs(next);
      return next;
    });
  };

  // 摘要按 project.updatedAt 缓存（见 index.tsx），这里只负责按 id 取。
  // 「无法读取」的项目也进同一个 VM 列表：搜索/排序/筛选口径与正常行一致，
  // 但它们的四态筛选与「仅看待补需求」不会命中（见 filterProjectListItems）。
  const allItems = useMemo(
    () => [
      ...projects.map((project) => buildProjectListItem(project, summaries[project.id] ?? null)),
      ...(unreadable ?? []).map((ref) => buildUnreadableProjectItem(ref)),
    ],
    [projects, summaries, unreadable],
  );
  const stats = useMemo(() => projectListStats(allItems), [allItems]);
  const items = useMemo(
    () => sortProjectListItems(
      filterProjectListItems(allItems, { query, state: prefs.state, onlyPending }),
      prefs.sort,
    ),
    [allItems, query, prefs.state, prefs.sort, onlyPending],
  );
  const projectsById = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects],
  );
  const hasFilters = Boolean(query.trim()) || prefs.state !== 'all' || onlyPending;
  // 缓存空着（真首次 / 被清掉）时也不能干等目录：先把外壳 + 骨架行画出来，
  // 目录与 project.json 到了再逐行补（真机上目录那一相可能要好几秒）。
  const showSkeleton = loading && allItems.length === 0;
  const clearFilters = (): void => {
    setQuery('');
    setOnlyPending(false);
    updatePrefs({ state: 'all' });
  };

  const rowProps = {
    exporting: false,
    onOpen,
    onExport,
    onCopyPath,
    onStartCheck,
  };
  const confirmingAccount = accountState === 'unconfirmed';
  const claimSummary = claimResult
    ? `已认领 ${claimResult.succeeded.length} 项；冲突 ${claimResult.conflicts.length} 项；失败 ${claimResult.failed.length} 项`
    : '';
  const claimFailedDetail = claimResult
    ? [
      ...claimResult.conflicts.map((entry) => `冲突：${entry.name ?? entry.projectId ?? entry.sessionId} · 同一商机已有项目：${entry.existingProjectName ?? '未命名项目'}`),
      ...claimResult.failed.map((entry) => `失败：${entry.name ?? entry.projectId ?? entry.sessionId} · ${entry.message ?? entry.code}`),
    ].join('\n')
    : '';

  return (
    <div className="bw-root bw-list">
      <div className="bw-list-head">
        <div>
          <h2>我的标书项目</h2>
          <div className="bw-list-stats" data-testid="project-list-stats">
            {confirmingAccount
              ? '正在确认账号…'
              : showSkeleton
                ? '正在读取项目…'
                : `共 ${stats.total} 个项目 · 编制中 ${stats.drafting} · 7 天内截标 ${stats.dueSoon}`}
          </div>
        </div>
        {!confirmingAccount && <button className="bw-btn bw-btn-primary" onClick={onNewProject}>＋ 新建项目</button>}
      </div>
      {confirmingAccount ? (
        <div className="bw-report-confirming" data-testid="project-account-confirming" role="status">
          正在确认账号…
        </div>
      ) : (
        <>
      {claimError && (
        <DecisionCard
          title="项目认领未完成"
          detail={claimError}
          tone="error"
          testId="project-claim-error"
          actions={<button type="button" className="bw-btn bw-btn-small" onClick={() => setClaimError(null)}>关闭</button>}
        />
      )}
      {claimResult && (
        <DecisionCard
          title={claimSummary}
          detail={claimFailedDetail || undefined}
          tone={claimResult.conflicts.length > 0 || claimResult.failed.length > 0 ? 'error' : 'ok'}
          testId="project-claim-result"
          actions={<button type="button" className="bw-btn bw-btn-small" data-testid="project-claim-result-close" onClick={() => setClaimResult(null)}>关闭</button>}
        />
      )}
      {accountState === 'confirmed' && (
        <section className="bw-unclaimed" data-testid="unclaimed-projects">
          <div className="bw-unclaimed-head">
            <h3 data-testid="unclaimed-title">本机未归属项目（{unclaimed.length}）</h3>
            <button
              type="button"
              className="bw-btn bw-btn-small"
              data-testid="unclaimed-claim-selected"
              disabled={selectedItems.length === 0 || claimBusy || claimPrechecking}
              onClick={() => void openClaimModal(selectedItems)}
            >认领所选（{selectedItems.length}）</button>
          </div>
          {unclaimed.length === 0 ? (
            <p className="bw-hint" data-testid="unclaimed-empty">本机没有待认领的雷达导入项目。</p>
          ) : (
            <div className="bw-unclaimed-list">
              {unclaimed.map((entry) => {
                const project = entry.project;
                const importedAt = project.source?.importedAt ?? 0;
                const imported = formatImportedAt(importedAt) || '未记录';
                const snapshotTitle = project.source?.snapshot?.title;
                const origin = snapshotTitle || project.source?.targetTenderId || '未记录';
                return (
                  <div className="bw-unclaimed-row" key={entry.sessionId} data-testid={`unclaimed-row-${project.id}`}>
                    <input
                      type="checkbox"
                      aria-label={`选择 ${project.name}`}
                      data-testid={`unclaimed-check-${project.id}`}
                      checked={selectedUnclaimed.has(entry.sessionId)}
                      disabled={claimBusy || claimPrechecking}
                      onChange={(event) => {
                        setSelectedUnclaimed((prev) => {
                          const next = new Set(prev);
                          if (event.target.checked) next.add(entry.sessionId);
                          else next.delete(entry.sessionId);
                          return next;
                        });
                      }}
                    />
                    <div className="bw-unclaimed-fields">
                      <b className="bw-unclaimed-name">{project.name}</b>
                      <span>采购人 {project.client ?? '未记录'}</span>
                      <span>截止 {project.deadline ?? '未记录'}</span>
                      <span>导入时间 {imported}</span>
                      <span title={project.source?.targetTenderId}>来源商机 {origin}</span>
                    </div>
                    <button
                      type="button"
                      className="bw-btn bw-btn-small"
                      data-testid={`unclaimed-claim-${project.id}`}
                      disabled={claimBusy || claimPrechecking}
                      onClick={() => void openClaimModal([entry])}
                    >认领到当前账号</button>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}
      {claimModal && (
        <ConfirmModal
          title="认领本机项目到当前账号"
          busy={claimBusy}
          confirmLabel={claimModal.conflicts.length > 0
            ? `只认领无冲突项（${claimModal.nonConflict.length} 个）`
            : '确认认领'}
          confirmDisabled={claimModal.conflicts.length > 0 && claimModal.nonConflict.length === 0}
          onConfirm={() => void confirmClaim()}
          onClose={() => { if (!claimBusy) setClaimModal(null); }}
          testId="project-claim-modal"
        >
          <p data-testid="project-claim-body">
            将把以下 {claimModal.targets.length} 个项目归到你当前账号 {accountEmail ?? ''}：
          </p>
          <ul className="bw-claim-list" data-testid="project-claim-list">
            {claimModal.targets.map((entry) => (
              <li key={entry.sessionId}>
                {entry.project.name} · {formatImportedAt(entry.project.source?.importedAt ?? 0) || '未记录'}
              </li>
            ))}
          </ul>
          <p>认领后其他账号不可见；只写 project.json 的 source.accountId，不改项目内容。</p>
          {claimModal.failed.length > 0 && (
            <div className="bw-claim-conflicts" data-testid="project-claim-failed">
              <b>以下项目不可认领</b>
              {claimModal.failed.map((entry) => (
                <div key={entry.sessionId}>{entry.name ?? entry.projectId ?? entry.sessionId} · {entry.message ?? entry.code}</div>
              ))}
            </div>
          )}
          {claimModal.conflicts.length > 0 && (
            <div className="bw-claim-conflicts" data-testid="project-claim-conflicts">
              <b>当前账号已有同一条商机的项目</b>
              {claimModal.conflicts.map((conflict) => {
                const local = claimModal.targets.find((entry) => (
                  entry.sessionId === conflict.sessionId
                  || (conflict.projectId !== undefined && entry.project.id === conflict.projectId)
                ));
                return (
                  <div className="bw-claim-conflict-row" key={conflict.sessionId} data-testid={`claim-conflict-${conflict.sessionId}`}>
                    <span>
                      {local?.project.name ?? conflict.name ?? '未命名项目'} · 同一商机已有项目：{conflict.existingProjectName ?? '未命名项目'}
                    </span>
                    <button
                      type="button"
                      className="bw-link-btn"
                      data-testid={`claim-conflict-open-${conflict.sessionId}`}
                      onClick={() => { if (!claimBusy) onOpenConflict?.(conflict); }}
                    >打开已有项目</button>
                  </div>
                );
              })}
            </div>
          )}
          <p className="bw-hint">取消不会写入任何文件。</p>
        </ConfirmModal>
      )}
      {wizard}
      {/* 渠道 3 / 4：列表页的读盘失败与导出结果是浮层（fixed），不在列表上方插行。 */}
      {(error || lastExport) && (
      <NoticeStack testId="project-list-notices">
      {/* S3：目录/读取失败是**独立**的一态，绝不和「还没有项目」混用。 */}
      {error && (
        <div className="bw-status bw-status-error" role="alert" data-testid="project-list-error">
          <span>项目列表读取失败：{error}。下面的内容可能是上一次读取的结果。</span>
          {onRetry && (
            <button className="bw-btn bw-btn-small" data-testid="project-list-retry" onClick={onRetry}>
              重试
            </button>
          )}
        </div>
      )}
      {lastExport && (
        <div className="bw-export-banner" role="status" data-testid="project-export-banner">
          <span>已导出到「{lastExport.path}」</span>
          <ExportFormatNote format={lastExport.format} />
          {lastExport.warnings?.some(isPendingMaterialWarning) && (
            <ul className="bw-export-pending-list" data-testid="project-export-pending-materials">
              <li className="bw-export-pending-head">素材待补充（不影响导出）：在 Word 里双击占位图即可换成实际素材</li>
              {lastExport.warnings.filter(isPendingMaterialWarning).map((warning, index) => (
                <li key={index}>{warning}</li>
              ))}
            </ul>
          )}
          {lastExport.findings && lastExport.findings.length > 0 && (
            <span data-testid="project-export-findings-summary">
              {describeFindings(lastExport.findings)}
              {severityCounts(lastExport.findings).high > 0 && '（高严重度请先改）'}
            </span>
          )}
          {((lastExport.findings?.length ?? 0) > 0
            || (lastExport.warnings && lastExport.warnings.filter((warning) => !isPendingMaterialWarning(warning)).length > 0)) && (
            <details className="bw-export-warnings" data-testid="project-export-warnings">
              <summary>
                {(lastExport.findings?.length ?? 0)
                  + (lastExport.warnings?.filter((warning) => !isPendingMaterialWarning(warning)).length ?? 0)} 条提示（请逐条核对）
              </summary>
              <ManuscriptFindingsList findings={lastExport.findings ?? []} />
              <ul>
                {(lastExport.warnings ?? [])
                  .filter((warning) => !isPendingMaterialWarning(warning))
                  .map((warning, index) => (
                    <li key={index}>{warning}</li>
                  ))}
              </ul>
            </details>
          )}
          <button
            className="bw-btn bw-btn-small"
            onClick={() => {
              const project = projectsById.get(lastExport.projectId);
              if (project) onOpen(project, { workspaceOpen: true });
            }}
          >打开工作区</button>
          <button className="bw-link-btn" onClick={onDismissExport}>知道了</button>
        </div>
      )}
      </NoticeStack>
      )}
      <div className="bw-toolbar" role="search">
        <input
          className="bw-list-search"
          type="search"
          aria-label="搜索项目"
          placeholder="搜索项目名 / 甲方 / 项目编号"
          data-testid="project-search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="bw-filter-chips" role="group" aria-label="按状态筛选">
          {PROJECT_STATE_FILTERS.map((filter) => (
            <button
              key={filter.value}
              className={`bw-chip${prefs.state === filter.value ? ' is-active' : ''}`}
              aria-pressed={prefs.state === filter.value}
              data-testid={`project-filter-${filter.value}`}
              onClick={() => updatePrefs({ state: filter.value as ProjectStateFilter })}
            >{filter.label}</button>
          ))}
        </div>
        <button
          className={`bw-chip${onlyPending ? ' is-active' : ''}`}
          aria-pressed={onlyPending}
          data-testid="project-only-pending"
          onClick={() => setOnlyPending((value) => !value)}
        >仅看待补需求</button>
        <label className="bw-sort">
          <span>排序</span>
          <select
            aria-label="排序"
            data-testid="project-sort"
            value={prefs.sort}
            onChange={(e) => updatePrefs({ sort: e.target.value as ProjectSortKey })}
          >
            {PROJECT_SORTS.map((sort) => <option key={sort.value} value={sort.value}>{sort.label}</option>)}
          </select>
        </label>
        <div className="bw-view-switch" role="group" aria-label="视图切换">
          {(['list', 'cards'] as ProjectListView[]).map((view) => (
            <button
              key={view}
              className={`bw-chip${prefs.view === view ? ' is-active' : ''}`}
              aria-pressed={prefs.view === view}
              data-testid={`project-view-${view}`}
              onClick={() => updatePrefs({ view })}
            >{view === 'list' ? '列表' : '卡片'}</button>
          ))}
        </div>
      </div>
      {hasFilters && (
        <div className="bw-filter-summary" data-testid="project-filter-summary">
          <span>筛选结果 {items.length} / {allItems.length}</span>
          <button className="bw-link-btn" data-testid="project-clear-filters" onClick={clearFilters}>清除筛选</button>
        </div>
      )}
      {prefs.view === 'list' && (items.length > 0 || showSkeleton) && (
        <div className="bw-proj-columns" aria-hidden="true">
          <span>项目与工作区</span><span>章节进度</span><span>需求响应</span><span>下一步操作</span>
        </div>
      )}
      <div className={prefs.view === 'list' ? 'bw-proj-list' : 'bw-proj-cards'} data-testid="project-list-body">
        {showSkeleton && SKELETON_ROWS.map((_, index) => (
          <div
            key={`project-skeleton-${index}`}
            className="bw-proj-item bw-proj-row bw-proj-skeleton"
            data-testid="project-row-skeleton"
            aria-hidden="true"
          >
            <div className="bw-proj-identity">
              <span className="bw-skeleton-line bw-skeleton-line-lg" />
              <span className="bw-skeleton-line bw-skeleton-line-sm" />
            </div>
            <div className="bw-proj-chapters"><span className="bw-skeleton-line" /></div>
            <div className="bw-proj-req"><span className="bw-skeleton-line" /></div>
            <div className="bw-proj-next"><span className="bw-skeleton-line bw-skeleton-line-sm" /></div>
          </div>
        ))}
        {items.map((item) => {
          if (item.unreadable) {
            return <UnreadableProjectRow key={item.id} item={item} onRetry={onRetry} />;
          }
          const project = projectsById.get(item.id)!;
          return (
            <ProjectRow
              key={item.id}
              {...rowProps}
              item={item}
              project={project}
              exporting={exportingId === item.id}
              variant={prefs.view === 'list' ? 'row' : 'card'}
            />
          );
        })}
      </div>
      {/* 加载中的说法只留一处（页头统计那一行）+ 骨架行；两句一样的文案没意义。 */}
      {loading && <div className="bw-empty bw-list-reading" data-testid="project-list-loading">目录与项目文件读取中，读完的项目会逐行出现</div>}
      {!loading && allItems.length === 0 && !error && <ProjectEmptyState variant="first-use" onNewProject={onNewProject} onClearFilters={clearFilters} />}
      {!loading && allItems.length > 0 && items.length === 0 && (
        <ProjectEmptyState variant="no-results" onNewProject={onNewProject} onClearFilters={clearFilters} />
      )}
      {status && <StatusSlot text={status} tone={statusTone as 'info' | 'ok' | 'error' | undefined} testId="project-list-status" />}
        </>
      )}
    </div>
  );
}
