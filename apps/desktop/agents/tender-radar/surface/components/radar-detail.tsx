import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Markdown } from '@sparkii/ui';
import type { Analysis, AnalysisProgress, AnnotationList, SimilarCase, SimilarCasesResult, TenderDocument, TenderTimelineItem } from '@sparkii/connectors';
import type { AnalysisTaskView } from '../analysis-task-store.js';
import { Icon } from './icons.js';
import { PrivacyBadge } from './radar-list.js';
import { ConfirmModal, Layer } from './radar-forms.js';
import { DocumentPreview, formatFileSize, kindLabel, previewKindOf, type PreviewKind } from './document-preview.js';
import { DecisionCard, StatusSlot } from '../../../../shared/feedback/index.js';

/** True fixed slot heights (px) for NON-EMPTY slots: once rendered they stay at this height and
 *  overflow scrolls inside the slot instead of pushing the fact strip/tabs/body down.
 *  Empty slots are not rendered at all (no reserved blank band). */
export const ARCHIVE_SLOT_HEIGHT = 78;
export const DETAIL_ALERT_SLOT_HEIGHT = 92;
import {
  ARCHIVED_BANNER_NOTE, ARCHIVED_READONLY_NOTE, ARCHIVED_RESULT_ACTION_NOTE, GENERATE_CONFIRM_NOTE, UNCLAIMED_ARCHIVED_RESULT_HINT, accountMatchBaseCopy, analysisTiming, archiveBannerLine, attachmentLabels, bandLabel, buildChangeFeed, claimDisplay, dailyQuotaBlocked, dailyQuotaBlockedReason, dailyQuotaLine, deadlineState, decisionOf, describeBasis, dimensionLabel, documentGroups, evidenceBasis, factStripOf, factsOf, followersOf, formatWhen,
  hasStructuredPages, isArchivedTeam, isClaimedTeam, isPrivate, nextStepReason, originalScopeNotes, pageGapLabel, parseDocumentAnchor, parseFailureReasonLabel, reportSummaryOf, riskItemsOf, LOCAL_RISK_EMPTY_NOTE, RISK_EMPTY_NOTE, SIMILAR_BASIS_MISSING, SIMILAR_HISTORY_CAPTION, similarEndpointMissing, similarLatestLine,
  LOCAL_STATUS_NAMES, moneyText, openableInPlace, partialNotice, tabsFor, teamAttachments, legacyStatusBlockedReason, legacyStatusHint, legacyStatusValue,
  creditCodeMissingMarker, type ChangeEntry, type DailyQuota, type DeadlineState, type Decision, type DetailTab, type DocumentAttachmentMeta, type FactCell, type FactRow, type Opportunity, type PartialNotice, type PersonalNote, type RiskItem,
} from '../model.js';

export interface AttachmentBytes { name: string; bytes: Uint8Array; contentType?: string; warning?: string }
export interface AttachmentCopy {
  attachmentId: string;
  attachmentsVersion: number;
  name: string;
  contentType: string;
  sizeBytes: number;
  downloadedAt: number;
  lastAccessAt: number;
  superseded: number;
  archivedOwner: number;
}
export interface DetailActions {
  generate(item: Opportunity): void;
  cancel(analysisId: string): void;
  export(item: Opportunity): void;
  share(item: Opportunity): void;
  claim(item: Opportunity): void;
  status(item: Opportunity, status: string): void;
  feedback(item: Opportunity, worthwhile: boolean): void;
  saveNote(item: Opportunity, text: string, anchor?: string, id?: string): Promise<void>;
  deleteNote(item: Opportunity, id: string): Promise<void>;
  loadOriginal(item: Opportunity): Promise<TenderDocument>;
  loadTimeline(item: Opportunity): Promise<TenderTimelineItem[]>;
  /** 一页同类中标 + 平台给的 `page.total`（按相似度序的全部历史条数）；传 cursor 取下一页。 */
  loadCases(item: Opportunity, cursor?: string): Promise<SimilarCasesResult>;
  /** Bytes for preview / open-in-place; never writes to the server. */
  readAttachment(item: Opportunity, id: string): Promise<AttachmentBytes>;
  /** Materialize a real file with its original name and hand it to the OS. */
  openAttachment(item: Opportunity, id: string): Promise<void>;
  saveAttachment(item: Opportunity, id: string): Promise<void>;
  /** Local archived/historical copies from the main index (no network). */
  listAttachmentCopies?(item: Opportunity): Promise<AttachmentCopy[]>;
  readAttachmentCopy?(item: Opportunity, copy: AttachmentCopy): Promise<AttachmentBytes>;
  openAttachmentCopy?(item: Opportunity, copy: AttachmentCopy): Promise<void>;
  saveAttachmentCopy?(item: Opportunity, copy: AttachmentCopy): Promise<void>;
  loadContact(ownerId: string): Promise<{ name?: string; phone?: string }>;
  deleteContact(ownerId: string): Promise<void>;
  /** P1-2 read-only team annotation pagination (GET /annotations) for detail count display. */
  loadAnnotations?(item: Opportunity, cursor?: string): Promise<AnnotationList>;
}
function Loading({ label = '正在加载…' }: { label?: string }) { return <div className="empty-state" role="status"><span className="spinner" />{label}</div>; }
function forbiddenReadCode(error: unknown): 'FORBIDDEN' | 'ACCESS_DISABLED' | undefined {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code ?? '') : '';
  const status = error && typeof error === 'object' && 'status' in error ? (error as { status?: unknown }).status : undefined;
  if (code === 'ACCESS_DISABLED') return 'ACCESS_DISABLED';
  if (code === 'FORBIDDEN' || status === 403) return 'FORBIDDEN';
  return undefined;
}
function Failure({ error, retry, onDismiss }: { error: string; retry?(): void; onDismiss?(): void }) {
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (dismissed === error) return null;
  return <div role="alert"><DecisionCard
    tone="error"
    testId="detail-error-card"
    title="读取失败"
    detail={error}
    actions={<>
      {retry ? <button type="button" className="btn small" onClick={retry}>重试</button> : null}
      <button type="button" className="btn small ghost" onClick={() => { setDismissed(error); onDismiss?.(); }}>关闭</button>
    </>}
  /></div>;
}
function Timeline({ items }: { items: Array<{ id: string; title: string; occurredAt?: string; at?: string; detail?: string; kind?: string }> }) {
  return <div className="timeline">{items.map((item) => <div className="tl-item done" key={item.id}><div className="tl-time">{formatWhen(item.occurredAt ?? item.at)}</div><div className="tl-title">{item.title}</div><div className="tl-text">{item.detail}</div></div>)}</div>;
}

/**
 * 首屏事实条（5 格）：采购人 / 投标截止 / 预算 / 品类 / 匹配度。
 * 五格全部来自 `factStripOf`，未知格写「—」并在 title 里说清是谁没提供；不因状态整页变骨架。
 */
function FactStrip({ cells, item, score }: { cells: FactCell[]; item: Opportunity; score?: { total: number; band?: string } }) {
  const band = score ? bandLabel(score.band) : null;
  return <dl className="fact-strip" data-testid="fact-strip" aria-label="商机事实">
    {cells.map((cell) => {
      const full = cell.unit ? `${cell.value} ${cell.unit}` : cell.value;
      return <div className={`fact-cell ${cell.tone}`} key={cell.key} data-fact-cell={cell.key}>
        <dt>{cell.label}</dt>
        <dd
          data-testid={cell.key === 'deadline' ? 'deadline-copy' : undefined}
          title={cell.title ?? cell.hint ?? full}
        >
          {cell.tone === 'missing'
            ? <span className="fact-missing">—</span>
            : <b>{full}</b>}
          {cell.key === 'score' && score
            ? <span className="fact-band">{band ?? '平台未给档位'}</span>
            : null}
          {cell.key === 'score' && score && isPrivate(item)
            ? <span className="badge outline local-estimate" title="按本地规则估算，未使用平台数据">本地估算</span>
            : null}
        </dd>
      </div>;
    })}
  </dl>;
}

/** 一句判断：平台结论 + 第一条平台给的理由（没有理由就只说结论，不编）。 */
function judgementSay(decision: Decision): string {
  const reason = decision.reasons.map((entry) => entry.trim()).find(Boolean);
  return reason ? `${decision.label}：${reason}` : decision.label;
}

function DecisionBar({ item, decision, pendingExpired, onRefresh }: {
  item: Opportunity; decision: Decision;
  pendingExpired: boolean; onRefresh(): void;
}) {
  const summary = isPrivate(item)
    ? item.description?.replace(/\s+/g, ' ').slice(0, 120) || '本机手动录入的商机'
    : item.facts?.summary ?? item.summary;
  const unscored = decision.verdict === 'unscored';
  const pending = decision.code === 'pending' && !pendingExpired;
  const expired = decision.code === 'pending' && pendingExpired;
  return <section className={`decision-bar ${decision.verdict}${pending ? ' pending' : ''}`} data-testid="decision-bar" aria-label="决策结论">
    <div className="decision-head">
      <span className={`verdict ${decision.verdict}${pending ? ' pending' : ''}`} data-testid="decision-verdict" title={decision.code ? `评分状态代码：${decision.code}` : undefined}>
        {pending ? <span className="verdict-dot" aria-hidden="true" /> : null}{expired ? '还没算完' : decision.label}
      </span>
      <p className="decision-summary" data-testid="decision-say">{unscored && expired ? '还没算完，可稍后刷新一次' : judgementSay(decision)}</p>
    </div>
    <p className="decision-sub">{summary || '平台没有给这条商机的摘要。'}</p>
    {unscored && expired
      ? <button className="btn small" onClick={onRefresh}>刷新</button>
      : null}
  </section>;
}

/**
 * 「谁在跟」：认领人 / 跟进状态 / 最近一次动作 / 是否已导入标书。
 * 认领人只有 UUID 时显示「某成员」并把 id 放 title（`followersOf` 已处理）。
 */
function WhoFollows({ rows, item, busy, onStatus, bidImported, offline = false, lifecycleEnabled = true }: {
  rows: ReturnType<typeof followersOf>;
  item: Opportunity;
  busy: boolean;
  onStatus(status: string): void;
  bidImported?: { imported: boolean; projectName?: string } | null;
  offline?: boolean;
  lifecycleEnabled?: boolean;
}) {
  if (!rows.length) return null;
  const privateItem = isPrivate(item);
  const archived = lifecycleEnabled && isArchivedTeam(item);
  const bidRow = privateItem || !bidImported
    ? null
    : { key: 'bid-import', label: '标书项目', value: bidImported.imported ? `已导入${bidImported.projectName ? ` · ${bidImported.projectName}` : ''}` : '未导入', title: bidImported.imported ? '导入入口在「下一步」里' : undefined };
  return <section className="who-follows" data-testid="who-follows" aria-label="谁在跟这条商机">
    <div className="section-head"><h2>谁在跟</h2><span className="muted">{privateItem ? '只保存在本机' : archived ? '已归档 · 仅可回填中标/未中标结果' : '来自平台的认领与跟进'}</span></div>
    <dl>{rows.map((row) => <div className="fact-row value" key={row.key} data-who={row.key} title={row.title}>
      <dt>{row.label}</dt>
      <dd>{row.key === 'status' && !privateItem
        ? (() => { const legacyStatus = legacyStatusValue(item); const hint = legacyStatusHint(item);
          return <><select aria-label="商机状态" value={legacyStatus} disabled={busy || offline} title={offline ? '当前离线，联网后才能提交' : hint ?? undefined} onChange={(event) => { const value = event.target.value; if (legacyStatusBlockedReason(item, value)) return; onStatus(value); }}><option value="new" disabled={Boolean(legacyStatusBlockedReason(item, 'new'))}>新商机</option><option value="following" disabled={Boolean(legacyStatusBlockedReason(item, 'following'))}>跟进中</option><option value="paused" disabled={Boolean(legacyStatusBlockedReason(item, 'paused'))}>已暂停</option><option value="won" disabled={Boolean(legacyStatusBlockedReason(item, 'won'))}>已中标</option><option value="lost" disabled={Boolean(legacyStatusBlockedReason(item, 'lost'))}>未中标</option></select>{hint ? <p className="muted legacy-status-hint" data-testid="legacy-status-hint">{hint}</p> : null}</>; })()
        : row.value}</dd>
    </div>)}
    {bidRow ? <div className="fact-row value" data-who={bidRow.key} title={bidRow.title}><dt>{bidRow.label}</dt><dd>{bidRow.value}</dd></div> : null}
    </dl>
    {archived ? <p className="muted archived-result-note" data-testid="archived-result-action-note">{ARCHIVED_RESULT_ACTION_NOTE}</p> : null}
    {archived && !isClaimedTeam(item) ? <p className="archived-result-hint" data-testid="detail-archived-result-hint" role="note">{UNCLAIMED_ARCHIVED_RESULT_HINT}</p> : null}
  </section>;
}

/** 右栏抄近路：原文 / 附件 / 同类中标各一格，点开就是二屏对应的 tab。 */
function Shortcuts({ rows, onGo }: { rows: Array<{ key: DetailTab; label: string; note: string; warn?: boolean }>; onGo(tab: DetailTab): void }) {
  if (!rows.length) return null;
  return <section className="shortcuts-card" data-testid="detail-shortcuts" aria-label="二屏入口">
    {rows.map((row) => <button className={`shortcut${row.warn ? ' miss' : ''}`} key={row.key} data-shortcut={row.key} onClick={() => onGo(row.key)}>
      <span>{row.label}</span><span className="sp" /><span className="n">{row.note}</span><span className="chev" aria-hidden="true">›</span>
    </button>)}
  </section>;
}

/** 「风险与缺口」：判据来自 `riskItemsOf`；没有判据就说没有判据，不编风险。 */
function RiskPanel({ items, onGo, note = RISK_EMPTY_NOTE }: { items: RiskItem[]; onGo(tab: DetailTab): void; note?: string }) {
  return <section className="risk-panel" data-testid="risk-panel" aria-label="风险与缺口">
    <div className="section-head"><h2>风险与缺口</h2><span className="muted">决定「能不能跟」，不是「想不想跟」</span></div>
    {items.length
      ? <div className="risk-list">{items.map((entry) => <div className={`risk ${entry.tone}`} key={entry.key} data-risk={entry.key} data-tone={entry.tone}>
        <span className="risk-ic" aria-hidden="true">!</span>
        <p><b>{entry.title}</b>{/[。！？；]$/.test(entry.title) ? ' ' : '：'}{entry.body}</p>
        {entry.target && entry.actionLabel ? <button className="risk-act" onClick={() => onGo(entry.target!)}>{entry.actionLabel}</button> : null}
      </div>)}</div>
      : <p className="risk-empty" data-testid="risk-empty">{note}</p>}
  </section>;
}

/** 首屏的详评摘要：只给三行 + 一个「读全文」，全文在二屏。 */
function ReportSummary({ analysis, partial, lastFailure, onReadFull }: {
  analysis: Analysis | null; partial: PartialNotice | null; lastFailure?: { title: string; at: string; reason?: string } | null;
  onReadFull(): void;
}) {
  const lines = reportSummaryOf(analysis);
  return <section className="summary-card" data-testid="report-summary" aria-label="团队详评摘要">
    <div className="section-head">
      <h2>团队详评 · 摘要</h2>
      <span className="muted">{analysis ? `v${analysis.version} · ${formatWhen(analysis.completedAt ?? analysis.createdAt)} 生成` : '还没有团队详评'}</span>
    </div>
    {lines.length
      ? <ul className="summary-lines">{lines.map((line) => <li key={line.key}><b>{line.title}</b>：{line.text}</li>)}</ul>
      : <p className="muted">{analysis ? '平台没有返回可摘要的章节；全文在二屏。' : '生成后这里会出现三行摘要，全文进二屏。'}</p>}
    <div className="summary-more">
      {analysis
        ? <><button className="btn small" onClick={onReadFull}>读全文 →</button>{partial ? <span className="badge warn">{partial.badge}</span> : null}</>
        : null}
    </div>
    {!analysis && lastFailure ? <p className="muted" data-testid="analysis-failure">平台记录：{lastFailure.title} · 失败{lastFailure.at ? ` · ${formatWhen(lastFailure.at)}` : ''}{lastFailure.reason ? `（${lastFailure.reason}）` : '（平台没有给出失败原因）'}</p> : null}
  </section>;
}

function FactTable({ rows }: { rows: FactRow[] }) {
  return <section className="fact-table" data-testid="facts-table" aria-label="商机事实">
    <div className="section-head"><h2>关键事实</h2><span className="muted">来自平台字段与本机录入</span></div>
    <dl>{rows.map((row) => <div className={`fact-row ${row.tone}`} key={row.key} data-fact={row.key}>
      <dt>{row.label}</dt>
      <dd title={row.title}>{row.tone === 'missing' ? <span className="fact-hint">{row.hint}</span> : row.value}</dd>
    </div>)}</dl>
  </section>;
}

function FitPanel({ item, busy, actions, pendingExpired, onRefresh, analysis, document, deadline, casesTotal, casesLoad, offline = false, lifecycleEnabled = true }: {
  item: Opportunity; busy: boolean; actions: DetailActions; pendingExpired: boolean; onRefresh(): void;
  analysis: Analysis | null; document: TenderDocument | null;
  /** 三个数字里的另两个：距截止与同类中标条数（条数只认平台 `page.total`）。 */
  deadline: DeadlineState;
  casesTotal: number | undefined;
  casesLoad: 'idle' | 'loading' | 'ready' | 'unavailable' | 'failed';
  offline?: boolean;
  lifecycleEnabled?: boolean;
}) {
  const score = item.score;
  const archived = lifecycleEnabled !== false && isArchivedTeam(item);
  const decision = decisionOf(item);
  const pending = decision.code === 'pending' && !pendingExpired;
  const expired = decision.code === 'pending' && pendingExpired;
  // 没检查过原文就不许说“未发现缺失”：依据只从「属于这条商机的已加载文档」推导。
  const basis = isPrivate(item) ? null : evidenceBasis(item.id, analysis, document);
  const dimensions = (score?.dimensions ?? []).flatMap((dimension) => {
    // 平台 7/7 维都给了 `label`，虽然 `reason` 全为空；不能因此把 20/25 整项丢掉。
    const label = dimensionLabel(dimension.key, dimension.reason, dimension.label);
    if (!label) return [];
    const rawScore = typeof dimension.score === 'number' && Number.isFinite(dimension.score) ? dimension.score : 0;
    const max = typeof dimension.max === 'number' && Number.isFinite(dimension.max) && dimension.max > 0 ? dimension.max : null;
    return [{ ...dimension, label, score: rawScore, max, percent: max ? Math.max(0, Math.min(100, (rawScore / max) * 100)) : 0 }];
  });
  const platformBand = bandLabel(score?.band);
  // 依据 = 维度自带的 `reason`（平台写的“为什么”）。`reason` 为空的维度只出分数，不凑依据。
  const supports = dimensions.filter((dimension) => dimension.reason?.trim()).slice(0, 3);
  const lists: Array<[string, string[]]> = score ? [['平台评分理由', score.reasons ?? []]] : [];
  const days = deadline.days;
  const daysText = days === null ? '—' : days < 0 ? `已过 ${-days} 天` : `${days} 天`;
  const casesText = casesLoad === 'unavailable' ? '平台未开放' : typeof casesTotal === 'number' ? `${casesTotal} 条` : '—';
  return <section className="fit-panel" data-testid="fit-panel" aria-label="匹配度与依据">
    <div className="fit-nums" data-testid="fit-nums">
      <div className="vd-score" data-testid="fit-score">
        {score
          ? <b>{score.total}</b>
          : <b className="dim" title={decision.code ? `评分状态代码：${decision.code}` : undefined}>—</b>}
        <span className="vd-label">匹配度</span>
        {score && platformBand ? <small className={`vd-band ${score.band}`}>{platformBand}</small> : null}
        {!score
          ? <small className={`badge outline${pending ? ' pending' : ''}`}>{expired ? '还没算完' : decision.label}</small>
          : null}
        {isPrivate(item) && score ? <span className="badge outline local-estimate" title="按本地规则估算，未使用平台数据">本地估算</span> : null}
      </div>
      <div className="vd-num"><b>{daysText}</b><span>距截止</span></div>
      <div className={`vd-num${casesLoad === 'unavailable' ? ' muted' : ''}`}><b>{casesText}</b><span>同类中标</span></div>
    </div>
    {basis ? <>
      <p className="evidence-basis" data-testid="evidence-basis" title={basis.details.length ? basis.details.join('\n') : undefined}>依据：<b>{basis.main}</b></p>
      {/* 页级缺口与 contentGaps 是两件事：主行被缺口处数占着时，页级事实自己占一行。 */}
      {basis.pageGap ? <p className="evidence-page-gap" data-testid="evidence-page-gap">{basis.pageGap}</p> : null}
    </> : null}
    {score ? <>
      {supports.length ? <ul className="fit-reasons" data-testid="fit-basis">{supports.map((dimension) => <li key={dimension.key} data-basis={dimension.key}>
        <i aria-hidden="true" /><span><b>{dimension.label}</b>：{dimension.reason}</span>
      </li>)}</ul> : null}
      {dimensions.length ? <div className="fit-dims" data-testid="fit-dims">{dimensions.map((dimension) => <div className="fit-dim" key={dimension.key} data-dim={dimension.key}>
        <span className="fit-dim-label">{dimension.label}</span>
        <b>{dimension.score}{dimension.max !== null ? <small>/{dimension.max}</small> : null}</b>
        <div className="fit-bar" aria-hidden="true"><i style={{ width: `${dimension.percent}%` }} /></div>
      </div>)}</div> : null}
      {/* 私有行只有本地规则分：它的理由就留在首屏；平台长句理由下沉二屏，不然会把首屏顶出折。 */}
      {isPrivate(item) && lists.filter(([, entries]) => entries.length).length
        ? <div className="fit-lists">{lists.filter(([, entries]) => entries.length).map(([title, entries]) => <div className="fit-list" key={title}>
          <h3>{title}</h3><ul>{entries.map((entry) => <li key={entry}>{entry}</li>)}</ul>
        </div>)}</div>
        : null}
      {!isPrivate(item) && lists.filter(([, entries]) => entries.length).length
        ? <p className="fit-more" data-testid="fit-reasons-more">{lists.reduce((total, [, entries]) => total + entries.length, 0)} 条平台评分理由在二屏「团队详评」里。</p>
        : null}
    </> : <div className={`fit-empty${pending ? ' pending' : ''}`} data-testid="fit-empty">
      <p><b>{expired ? '还没算完' : decision.label}</b>{pending ? <span className="verdict-dot" aria-hidden="true" /> : null}</p>
      <p className="muted">{expired ? '可稍后刷新一次；客户端不会自动重试。' : `${decision.reasons[0]}。评分后会给出匹配理由与硬性门槛。`}</p>
      {expired ? <button className="btn small" onClick={onRefresh}>刷新</button> : null}
      {decision.retry ? <button
        className="btn primary small"
        data-testid="fit-generate-retry"
        onClick={() => { if (!archived) actions.generate(item); }}
        disabled={busy || archived || offline}
        aria-disabled={busy || archived || offline ? 'true' : undefined}
        title={archived ? '已归档商机不能生成新详评' : offline ? '当前离线，联网后才能提交' : undefined}
      >{isPrivate(item) || !item.scoreUnavailable ? '生成评分' : '重算评分'}</button> : null}
    </div>}
  </section>;
}

/**
 * 原文：一个渲染器内部分支。
 * - 老形状（pages 里没有 source）→ 按 page 分组、显示页码，一行中性说明，绝不写「暂不完整」；
 * - 新形状 → 公告 / 各附件 / 附件文本 / 未标注来源分区，公告不标页码。
 * 段头与正文都只读 model 的 `documentGroups`，渲染层不做任何排序或补写。
 */
function DocumentBody({ document, attachments, focusAnchor, onShowAttachment }: {
  document: TenderDocument;
  attachments: readonly DocumentAttachmentMeta[];
  focusAnchor?: string | null;
  onShowAttachment?(attachmentId: string): void;
}) {
  const legacy = !hasStructuredPages(document.pages);
  const groups = documentGroups(document, attachments);
  // 原文缺什么：只列能从平台字段验证的判据；“可能只包含部分内容”这种暗示式兜底已撤掉。
  const scopeNotes = originalScopeNotes(document, attachments);
  return <div className="doc-paper" data-testid="document-body" data-shape={legacy ? 'legacy' : 'structured'}>
    <h2>{legacy ? '原文' : '招标原文'}</h2>
    {scopeNotes.length ? <ul className="doc-scope" data-testid="document-scope">
      {scopeNotes.map((note) => <li key={note}>{note}</li>)}
    </ul> : null}
    {groups.map((group) => <section key={group.key} className="doc-group" data-doc-group={group.kind} data-attachment-id={group.attachmentId}>
      <header className="doc-group-head">
        <h4 data-att-header={group.kind === 'attachment' ? group.ordinal : undefined} title={group.displayName ? '按招标文件内容识别' : undefined}>{group.title}</h4>
        {group.listed === false ? <span className="badge outline" title="原文里有这个附件，但附件列表里没有它">未出现在附件列表</span> : null}
        {group.listed && group.attachmentId && onShowAttachment
          ? <button className="btn small ghost doc-att-jump" onClick={() => onShowAttachment(group.attachmentId!)}><Icon name="paperclip" size={12} />查看附件</button>
          : null}
      </header>
      {group.blocks.map((block, index) => block.kind === 'gap'
        ? <p className="doc-gap" key={`gap-${index}`} data-doc-gap={block.count}>{block.text}</p>
        : <p key={`text-${index}`} className={block.anchor && block.anchor === focusAnchor ? 'doc-focus' : undefined} data-doc-anchor={block.anchor}>{block.text}</p>)}
      {/* 页级缺口：只复述平台 `pagesWithoutText`；用独立 testid 与 `[data-doc-gap]` 分开。 */}
      {group.pagesWithoutText?.length
        ? <p className="doc-page-gap" data-page-gap={group.pagesWithoutText.join('、')}>{pageGapLabel(group.pagesWithoutText)}</p>
        : null}
    </section>)}
  </div>;
}

/**
 * 原文区空态：`status` 三个值三套话，每套都是「可以验证的一句 + 一个出口」。
 *
 * - `missing`（任何版本都没有正文）：平台尚未抓取/解析，不把它说成「只收录了公告」；
 * - `outdated`（当前版本没有、旧版本有）：**旧版本内容不下发**，所以必须写明「我们这边看不到旧版内容」，
 *   不假装能打开、也不弄一个点了没东西的入口；
 * - `ok`/未知却 `pages: []`（老回包）：只说「这次没返回正文」，不推任何版本事实。
 *
 * 出口 = 再问一次平台（抓取完成后这里会变成正文）。客户端没有其它补救手段，也就不提了。
 */
function OriginalEmpty({ document, onRefresh }: { document: TenderDocument; onRefresh(): void }) {
  const status = document.status;
  const copy = status === 'missing'
    ? {
      heading: '任何版本都没有正文',
      body: '平台还没有抓取并解析过这条商机的正文（任何公告版本都没有）。等平台抓取成功后，这里会出现正文；本机无法补全。',
    }
    : status === 'outdated'
      ? {
        heading: '当前版本还没有正文，旧版本有',
        body: '我们这边看不到旧版内容：平台只下发当前版本的正文，旧版本的正文不会发到客户端，所以这里没有东西可以打开。平台重新抓取当前版本后才会出现在这里。',
      }
      : {
        heading: '原文暂不可用',
        body: '平台这次没有返回任何正文；若上方有错误提示，可按提示重试。',
      };
  return <div className="empty-state" data-testid="original-empty" data-document-status={status ?? 'unknown'}>
    <span className="empty-icon"><Icon name="doc" /></span>
    <h3>{copy.heading}</h3>
    <p className="muted">{copy.body}</p>
    <button className="btn small" onClick={onRefresh}>刷新原文</button>
  </div>;
}

function ChangeFeed({ entries }: { entries: ChangeEntry[] }) {
  return <div className="timeline change-feed" data-testid="change-feed">{entries.map((entry) => <div className="tl-item done" key={entry.id} data-testid="change-entry">
    {/* 平台没给发生时间就不印「—」：那是缺数据，不是时间。 */}
    {entry.at ? <div className="tl-time">{formatWhen(entry.at)}</div> : null}
    <div className="tl-title" data-testid="change-title" title={entry.hint}>{entry.title}</div>
    {entry.badge ? <div className="tl-badges"><span className="badge outline" data-testid="change-badge">{entry.badge}</span></div> : null}
    {entry.details?.length
      ? entry.details.map((line, index) => <div className="tl-text" key={`${entry.id}-${index}`} data-testid="change-detail">{line}</div>)
      : entry.detail ? <div className="tl-text" data-testid="change-detail">{entry.detail}</div> : null}
  </div>)}</div>;
}
function parseStatusLabel(status?: string, reason?: string): string {
  if (status === 'parsed') return '已解析';
  if (status === 'parsing') return '解析中';
  if (status === 'no_text_layer') return '无文字层';
  if (status === 'failed') {
    const reasonLabel = parseFailureReasonLabel(reason);
    return reasonLabel ? `解析失败 · ${reasonLabel}` : '解析失败';
  }
  // No status at all means the service never told us; do not claim the file is queued.
  return '解析状态未知';
}
function AttachmentRow({ label, name, size, meta, kind, local, reading, highlight, onPreview, onOpen, onSave, busy }: {
  label: string; name: string; size?: number; meta: string; kind: PreviewKind | null; local: boolean; reading?: boolean; highlight?: boolean;
  onPreview?(): void; onOpen(): void; onSave(): void; busy: boolean;
}) {
  return <div className={`attach-row${highlight ? ' highlight' : ''}`} data-testid="attachment-row" data-highlighted={highlight ? 'true' : 'false'} aria-busy={reading ? 'true' : undefined}>
    <span className={`attach-icon attach-kind-${kind ?? 'file'}`} aria-hidden="true">{kind ? kindLabel(kind) : <Icon name="doc" size={14} />}</span>
    <div className="attach-main">
      <div className="attach-name" title={label}>{label}</div>
      <div className="attach-meta">{typeof size === 'number' ? formatFileSize(size) : '大小未知'} · {meta}{local ? ' · 已在本机' : ''}{reading ? ' · 正在读取…' : ''}{!kind && !openableInPlace(name) ? <span className="attach-note"> · 该类型不支持预览</span> : null}</div>
    </div>
    <div className="attach-actions">
      {kind && onPreview ? <button className="btn small" onClick={onPreview} disabled={busy}><Icon name="eye" size={12} />预览</button> : null}
      {openableInPlace(name) ? <button className="btn small" onClick={onOpen} disabled={busy} title={local ? '用系统默认程序打开（临时目录会留一份副本，退出时清理）' : '用系统默认程序打开'}><Icon name="external" size={12} />在本机打开</button> : null}
      <button className="btn small ghost" onClick={onSave} disabled={busy}><Icon name="download" size={12} />下载</button>
    </div>
  </div>;
}
export function RadarDetail({ item, items, notes, analysis, progress, task, generating, busy, error, onError, onSelect, actions, localContactAvailable, onRefreshDetail, onRetryHydrate, bidSlot, quota, bidImported, offline = false, annotationPanel, onDismissError, onReadForbidden, attachmentWarning, attachmentCacheRevision, onDismissAttachmentWarning, timelineRefreshToken = 0, lifecycleEnabled = true, crmEnabled = false }: {
  item: Opportunity; items: Opportunity[]; notes: PersonalNote[]; analysis: Analysis | null; progress: AnalysisProgress | null;
  /** Store-driven task view (hydrating/reconnecting/terminal). `progress` stays for legacy callers/tests. */
  task?: AnalysisTaskView | null;
  /** Per-tender create POST in flight. */
  generating?: boolean;
  onRetryHydrate?(): void;
  busy: boolean; error: string | null; onError(message: string | null): void; onSelect(item: Opportunity): void; actions: DetailActions; localContactAvailable: boolean;
  /** Re-fetch the detail once; used by the degraded pending state, never a poll loop. */
  onRefreshDetail?(): void;
  /**
   * 「导入到标书写作」那一格：渲染好的节点，状态属于 surface 的 `createBidImporter`。
   * 详情页保持哑视图（不持有导入态），PR-3 的 `BidImportSlot` 也挂在这里。
   */
  bidSlot?: ReactNode;
  /**
   * 每日团队详评次数（契约 §14.2 的 `usage.dailyAnalysis`）。
   * `undefined` / `null` = 没拿到额度（未放行账号 403、读不到、还没拉）——**一行都不渲染**，
   * 且按钮照常可点：拿不到数不等于用完了。
   */
  quota?: DailyQuota | null;
  /**
   * 「谁在跟」里的「标书项目」一行：只读展示导入态，动作仍在 `bidSlot` 里。
   * `undefined`/`null` = 拿不到导入态（旧 surface）——这一行不出现，不猜「未导入」。
   */
  bidImported?: { imported: boolean; projectName?: string } | null;
  /** Offline read-only state: cached detail stays visible, writes stay disabled with a reason. */
  offline?: boolean;
  /** Per-bit lifecycle capability: ready+lifecycle=false never shows archived read-only/banner chrome. */
  lifecycleEnabled?: boolean;
  /** P2 CRM gate: only crm:true renders tender detail account-match hint. */
  crmEnabled?: boolean;
  /** P1-4 team annotations + local notes two-zone panel (only when capabilities.annotations=true). */
  annotationPanel?: ReactNode;
  /** Persistent error cards must be manually dismissible (shared/feedback §9.2). */
  onDismissError?(): void;
  /** Any read GET 403 (detail sub-resources too) enters the whole-cache revoke branch (§3.5/§4.2). */
  onReadForbidden?(code?: 'FORBIDDEN' | 'ACCESS_DISABLED'): void;
  /** Main-reported attachment cleanup warning (persistent until dismissed). */
  attachmentWarning?: string | null;
  attachmentCacheRevision?: number;
  onDismissAttachmentWarning?(): void;
  /** Bumped after a write succeeds so WhoFollows/timeline refresh immediately (D3). */
  timelineRefreshToken?: number;
}) {
  const [tab, setTab] = useState<DetailTab>(() => (tabsFor(item).includes('original') ? 'original' : 'team'));
  const [document, setDocument] = useState<TenderDocument | null>(null);
  const [timeline, setTimeline] = useState<TenderTimelineItem[]>([]);
  const [timelineLoading, setTimelineLoading] = useState(false);
  const [timelineError, setTimelineError] = useState<string | null>(null);
  const [timelineDismissed, setTimelineDismissed] = useState(false);
  const [timelineAttempt, setTimelineAttempt] = useState(0);
  const [documentError, setDocumentError] = useState<string | null>(null);
  const [casesError, setCasesError] = useState<string | null>(null);
  const [casesAttempt, setCasesAttempt] = useState(0);
  const [cases, setCases] = useState<SimilarCase[]>([]);
  /** 平台给的 `page.total`（按相似度序的全部历史条数）；`undefined` = 老服务端没给。 */
  const [casesTotal, setCasesTotal] = useState<number | undefined>(undefined);
  /** `unavailable` = 平台没有这个接口；`failed` = 我们的请求失败了。两者不许混成空态。 */
  const [casesLoad, setCasesLoad] = useState<'idle' | 'loading' | 'ready' | 'unavailable' | 'failed'>('idle');
  const [casesHasMore, setCasesHasMore] = useState(false);
  const [casesCursor, setCasesCursor] = useState<string | undefined>(undefined);
  const [casesLoadingMore, setCasesLoadingMore] = useState(false);
  const [casesMoreError, setCasesMoreError] = useState<string | null>(null);
  const [casesMoreNote, setCasesMoreNote] = useState<string | null>(null);
  const casesRef = useRef<SimilarCase[]>([]);
  casesRef.current = cases;
  const itemIdRef = useRef(item.id);
  itemIdRef.current = item.id;
  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState('');
  const [anchor, setAnchor] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [contact, setContact] = useState<{ name?: string; phone?: string } | null>(null);
  const [contactLoading, setContactLoading] = useState(false);
  const [contactError, setContactError] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ name: string; kind: PreviewKind; bytes: ArrayBuffer } | null>(null);
  /** Which attachment row is fetching bytes; the row shows progress and its actions stay disabled. */
  const [fileBusyId, setFileBusyId] = useState<string | null>(null);
  const [localCopies, setLocalCopies] = useState<AttachmentCopy[]>([]);
  const [copiesLoaded, setCopiesLoaded] = useState(false);
  const [fileWarning, setFileWarning] = useState<string | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  /** 原文段头的「查看附件」落到附件 tab：切过去并高亮那一行（同一组件内，不发新请求）。 */
  const [highlightAttachment, setHighlightAttachment] = useState<string | null>(null);
  /** 批注 anchor（announcement:p2 / att:<id>:p3）定位到原文里的那一块。 */
  const [focusAnchor, setFocusAnchor] = useState<string | null>(null);
  /** Which verdict was already sent for this report; the strip is single-use to keep counts honest. */
  const [feedbackSent, setFeedbackSent] = useState<'yes' | 'no' | null>(null);
  const [annotations, setAnnotations] = useState<{ state: 'idle' | 'loading' | 'ready' | 'incomplete' | 'error'; items: Array<{ id: string; authorName: string; body: string; createdAt: string; editedAt: string | null; source: string; canEdit: boolean }> }>({ state: 'idle', items: [] });
  const annotationsFetchRef = useRef<string | null>(null);
  const onReadForbiddenRef = useRef(onReadForbidden);
  onReadForbiddenRef.current = onReadForbidden;
  const fileBusy = fileBusyId !== null;
  const archived = lifecycleEnabled && isArchivedTeam(item);
  const [confirming, setConfirming] = useState<{ title: string; body: string; confirmLabel: string; run(): Promise<void> } | null>(null);
  const privateItem = isPrivate(item);
  const paneRef = useRef<HTMLElement | null>(null);
  const documentLoadRef = useRef<string | null>(null);
  /** 二屏分区条的锚：右栏抄近路 / 「读全文」都落到这里（不新建第二套路由）。 */
  const tabsRef = useRef<HTMLDivElement | null>(null);
  // 从列表（可能滚到很下面）进入详情时，不要把外层/详情区留在旧位置。
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    pane.scrollTop = 0;
    pane.closest('.radar-content')?.scrollTo?.({ top: 0 });
  }, [item.id]);
  /** pending 30 秒后退化：停动效、改静态文案，并给一个「刷新」按钮（只发一次详情请求）。 */
  const pendingCode = isPrivate(item) ? undefined : item.scoreUnavailable?.code;
  const [pendingExpired, setPendingExpired] = useState(false);
  const [pendingRevision, setPendingRevision] = useState(0);
  useEffect(() => {
    setPendingExpired(false);
    if (pendingCode !== 'pending') return undefined;
    const timer = setTimeout(() => setPendingExpired(true), 30_000);
    return () => clearTimeout(timer);
  }, [item.id, pendingCode, pendingRevision]);
  const refreshDetail = () => {
    setPendingExpired(false);
    setPendingRevision((revision) => revision + 1);
    onRefreshDetail?.();
  };
  /*
   * 只在「确实换了商机」时重置详情本地状态，并用 layout effect 同步提交：
   * 初始挂载的默认值本来就是重置后的值，跳过它；否则挂载后的 passive effect 可能在
   * 用户/测试已经点了 tab 之后才执行 setTab('team')，把刚切过去的附件 tab 顶回团队详评。
   */
  const resetItemIdRef = useRef(item.id);
  useLayoutEffect(() => {
    if (resetItemIdRef.current === item.id) return;
    resetItemIdRef.current = item.id;
    const nextTabs = tabsFor(item);
    setTab((current) => nextTabs.includes(current) ? current : (nextTabs.includes('original') ? 'original' : 'team')); setLoading(false); setDocument(null); setTimeline([]); setTimelineError(null); setTimelineDismissed(false); setTimelineAttempt(0); setDocumentError(null); setCasesError(null); setCasesAttempt(0); setCases([]); setCasesTotal(undefined); setCasesLoad('idle'); setCasesHasMore(false); setCasesCursor(undefined); setCasesLoadingMore(false); setCasesMoreError(null); setCasesMoreNote(null); setDraft(''); setAnchor(''); setEditing(null); setContact(null); setContactError(null); setPreview(null); setFeedbackSent(null); setHighlightAttachment(null); setFocusAnchor(null); setLocalCopies([]); setCopiesLoaded(false); setFileWarning(null); setAttachmentError(null); setAnnotations({ state: 'idle', items: [] }); annotationsFetchRef.current = null; documentLoadRef.current = null; onError(null);
  }, [item.id, onError]);
  /*
   * Team annotations are counted ONLY after the user opens the annotation tab
   * (design §6.2 / owner ruling 10): no list count, no invented total, truncated
   * pagination says 已加载. Reads stop after MAX_PAGES=10 or when hasMore=false.
   */
  useEffect(() => {
    if (annotationPanel || tab !== 'personal' || privateItem || !actions.loadAnnotations || annotationsFetchRef.current === item.id) return undefined;
    let alive = true;
    const tenderId = item.id;
    annotationsFetchRef.current = tenderId;
    setAnnotations({ state: 'loading', items: [] });
    void (async () => {
      const collected: Array<{ id: string; authorName: string; body: string; createdAt: string; editedAt: string | null; source: string; canEdit: boolean }> = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      let complete = false;
      try {
        for (let page = 0; page < 10; page += 1) {
          const result = await actions.loadAnnotations!(item, cursor);
          if (!alive || itemIdRef.current !== tenderId) return;
          for (const entry of result?.items ?? []) {
            if (!seen.has(entry.id)) { seen.add(entry.id); collected.push(entry); }
          }
          if (result?.page?.hasMore !== true) { complete = true; break; }
          const next = result.page.cursor;
          if (!next || page === 9) { complete = false; break; }
          cursor = next;
        }
        if (alive && itemIdRef.current === tenderId) setAnnotations({ state: complete ? 'ready' : 'incomplete', items: collected });
      } catch (reason) {
        const forbiddenCode = forbiddenReadCode(reason);
        if (forbiddenCode && onReadForbiddenRef.current) onReadForbiddenRef.current(forbiddenCode);
        else if (alive && itemIdRef.current === tenderId) setAnnotations({ state: 'error', items: collected });
      }
    })();
    return () => { alive = false; };
  }, [annotationPanel, tab, privateItem, actions, item]);
  const attachmentVersionDep = !isPrivate(item) ? item.attachmentsVersion : undefined;
  const archiveStateDep = !isPrivate(item) ? item.archiveState : undefined;
  useEffect(() => {
    if (isPrivate(item) || !actions.listAttachmentCopies) {
      setLocalCopies([]);
      setCopiesLoaded(true);
      return undefined;
    }
    let alive = true;
    setCopiesLoaded(false);
    actions.listAttachmentCopies(item)
      .then((copies) => { if (alive) { setLocalCopies(copies); setCopiesLoaded(true); } })
      .catch(() => { if (alive) { setLocalCopies([]); setCopiesLoaded(true); } });
    return () => { alive = false; };
  }, [item.id, attachmentVersionDep, archiveStateDep, attachmentCacheRevision]);
  useEffect(() => {
    if (!localContactAvailable) return;
    let alive = true;
    setContactLoading(true); setContactError(null);
    actions.loadContact(item.id)
      .then((value) => { if (alive) setContact(value); })
      .catch((reason: unknown) => { if (alive) setContactError(reason instanceof Error ? reason.message : String(reason)); })
      .finally(() => { if (alive) setContactLoading(false); });
    return () => { alive = false; };
  }, [item.id, localContactAvailable]);
  useEffect(() => {
    if (privateItem) { setTimeline([]); setTimelineLoading(false); setTimelineError(null); setTimelineDismissed(false); return; }
    let alive = true;
    setTimelineLoading(true);
    setTimelineError(null);
    setTimelineDismissed(false);
    actions.loadTimeline(item)
      .then((value) => { if (alive) setTimeline(value); })
      .catch((reason: unknown) => {
        if (!alive) return;
        const forbiddenCode = forbiddenReadCode(reason);
        if (forbiddenCode && onReadForbiddenRef.current) onReadForbiddenRef.current(forbiddenCode);
        else setTimelineError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => { if (alive) setTimelineLoading(false); });
    return () => { alive = false; };
  }, [item.id, privateItem, timelineAttempt, timelineRefreshToken]);
  /*
   * 同类中标一页：进详情就取（首屏「同类中标条数」与依据 2 都读它，不能等到点开二屏 tab）。
   * 只发一次：tab 切换不再重发（重读会多打一次请求，也可能把已展示的条数刷掉）。
   * 「平台还没有这个接口」与「我们的请求失败」分开记，两者不许混成空结果。
   */
  useEffect(() => {
    if (privateItem) return;
    let alive = true;
    setCasesLoad('loading');
    setCasesError(null);
    setCasesHasMore(false); setCasesCursor(undefined); setCasesLoadingMore(false); setCasesMoreError(null); setCasesMoreNote(null);
    actions.loadCases(item)
      // 分页追加也不重排：服务端顺序就是展示顺序（similar.go 已按 similarity 排好）。
      .then((value) => {
        if (!alive) return;
        setCases(Array.isArray(value?.items) ? value.items : []);
        setCasesTotal(typeof value?.total === 'number' && Number.isFinite(value.total) ? value.total : undefined);
        setCasesHasMore(value?.hasMore === true);
        setCasesCursor(typeof value?.cursor === 'string' && value.cursor ? value.cursor : undefined);
        setCasesLoad('ready');
      })
      .catch((reason: unknown) => {
        if (!alive) return;
        const forbiddenCode = forbiddenReadCode(reason);
        if (forbiddenCode && onReadForbiddenRef.current) { onReadForbiddenRef.current(forbiddenCode); return; }
        // 「平台还没有这个接口」是平台的回答，不是空结果；其余失败走既有错误文案。
        if (similarEndpointMissing(reason)) { setCases([]); setCasesTotal(undefined); setCasesLoad('unavailable'); return; }
        setCasesLoad('failed');
        setCasesError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => { alive = false; };
  }, [item.id, privateItem, casesAttempt]);
  /** 相似案例按平台 cursor 增量追加：去重、保留已有卡片；失败只提示不清空。 */
  const loadMoreCases = async () => {
    if (casesLoadingMore || !casesHasMore || !casesCursor) return;
    const itemId = item.id;
    const cursor = casesCursor;
    const existing = casesRef.current;
    const seen = new Set(existing.map((row) => row.id));
    setCasesLoadingMore(true);
    setCasesMoreError(null);
    setCasesMoreNote(null);
    try {
      const value = await actions.loadCases(item, cursor);
      if (itemIdRef.current !== itemId) return;
      const incoming = Array.isArray(value?.items) ? value.items : [];
      const fresh = incoming.filter((row) => { if (seen.has(row.id)) return false; seen.add(row.id); return true; });
      if (fresh.length) setCases((current) => {
        const currentSeen = new Set(current.map((row) => row.id));
        return [...current, ...fresh.filter((row) => !currentSeen.has(row.id))];
      });
      if (typeof value?.total === 'number' && Number.isFinite(value.total)) setCasesTotal(value.total);
      const nextCursor = typeof value?.cursor === 'string' && value.cursor ? value.cursor : undefined;
      setCasesCursor(nextCursor);
      setCasesHasMore(value?.hasMore === true && fresh.length > 0 && nextCursor !== cursor);
      if (fresh.length === 0) setCasesMoreNote('这一页没有返回更多记录');
    } catch (reason: unknown) {
      if (itemIdRef.current !== itemId) return;
      const forbiddenCode = forbiddenReadCode(reason);
      if (forbiddenCode && onReadForbiddenRef.current) { onReadForbiddenRef.current(forbiddenCode); return; }
      setCasesMoreError(`加载更多失败：${reason instanceof Error ? reason.message : String(reason)}`);
    } finally {
      if (itemIdRef.current === itemId) setCasesLoadingMore(false);
    }
  };
  const loadDocument = async () => {
    if (privateItem) return;
    const itemId = item.id;
    documentLoadRef.current = itemId;
    setLoading(true); setDocumentError(null);
    try {
      const next = await actions.loadOriginal(item);
      if (itemIdRef.current !== itemId) return;
      setDocument(next);
    }
    catch (reason) {
      if (itemIdRef.current !== itemId) return;
      setDocument(null);
      const forbiddenCode = forbiddenReadCode(reason);
      if (forbiddenCode && onReadForbiddenRef.current) onReadForbiddenRef.current(forbiddenCode);
      else setDocumentError(reason instanceof Error ? reason.message : String(reason));
    } finally { if (itemIdRef.current === itemId) setLoading(false); }
  };
  useEffect(() => {
    if (tab !== 'original' || privateItem || documentLoadRef.current === item.id) return;
    void loadDocument();
  }, [tab, item.id, privateItem]);
  const ensureDocument = (force = false) => {
    if (privateItem) return;
    if (documentLoadRef.current === item.id && !(force && document)) return;
    void loadDocument();
  };
  const save = async () => {
    if (!draft.trim()) return;
    try { await actions.saveNote(item, draft.trim(), anchor.trim() || undefined, editing ?? undefined); setDraft(''); setAnchor(''); setEditing(null); }
    catch (reason) { onError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const removeContact = async () => {
    try { await actions.deleteContact(item.id); setContact(null); setContactError(null); }
    catch (reason) { onError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const withFiles = async (attachmentId: string, run: () => Promise<void>) => {
    setFileBusyId(attachmentId);
    setAttachmentError(null);
    try { await run(); }
    catch (reason) {
      const forbiddenCode = forbiddenReadCode(reason);
      if (forbiddenCode && onReadForbiddenRef.current) onReadForbiddenRef.current(forbiddenCode);
      else setAttachmentError(reason instanceof Error ? reason.message : String(reason));
    }
    finally { setFileBusyId(null); }
  };
  const openPreview = (id: string, label: string) => withFiles(id, async () => {
    const file = await actions.readAttachment(item, id);
    if (file.warning) setFileWarning(file.warning);
    const kind = previewKindOf(file.name, file.contentType);
    if (!kind) { setAttachmentError('该文件类型暂不支持预览，请用“在本机打开”或下载'); return; }
    // No copy beyond the view slice: DocumentPreview copies for its own renderer.
    const view = file.bytes.buffer.slice(file.bytes.byteOffset, file.bytes.byteOffset + file.bytes.byteLength) as ArrayBuffer;
    setPreview({ name: label, kind, bytes: view });
  });
  const copyKeyOf = (copy: AttachmentCopy) => `copy:${copy.attachmentId}:${copy.attachmentsVersion}`;
  const withCopyFiles = async (copy: AttachmentCopy, run: () => Promise<void>) => {
    const key = copyKeyOf(copy);
    setFileBusyId(key);
    setAttachmentError(null);
    try { await run(); }
    catch (reason) { setAttachmentError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setFileBusyId(null); }
  };
  const openCopyPreview = (copy: AttachmentCopy) => withCopyFiles(copy, async () => {
    if (!actions.readAttachmentCopy) throw new Error('平台未提供该附件（已清空或已替换）');
    const file = await actions.readAttachmentCopy(item, copy);
    const kind = previewKindOf(file.name, file.contentType);
    if (!kind) { setAttachmentError('该文件类型暂不支持预览，请用“在本机打开”或下载'); return; }
    const view = file.bytes.buffer.slice(file.bytes.byteOffset, file.bytes.byteOffset + file.bytes.byteLength) as ArrayBuffer;
    setPreview({ name: copy.name, kind, bytes: view });
  });
  const analysisId = !privateItem ? item.analysisSummary?.analysisId : undefined;
  const staleNotes = !privateItem && analysis ? notes.filter((note) => note.basedOn < analysis.version) : [];
  const legacyTaskView: AnalysisTaskView | null = progress ? {
    analysisId: progress.analysisId, tenderId: progress.tenderId, status: progress.status, phase: 'live',
    ...(Number.isFinite(progress.progress) ? { progress: progress.progress } : {}),
    ...(progress.stage ? { stage: progress.stage } : {}),
    ...(progress.message !== undefined ? { message: progress.message } : {}),
    ...(progress.updatedAt ? { updatedAt: progress.updatedAt } : {}),
    ...(progress.error ? { error: progress.error } : {}),
    ...(progress.queuePosition === undefined ? {} : { queuePosition: progress.queuePosition }),
    ...(progress.etaSeconds === undefined ? {} : { etaSeconds: progress.etaSeconds }),
    ...(progress.etaEstimated === undefined ? {} : { etaEstimated: progress.etaEstimated }),
  } : null;
  const taskView = task ?? legacyTaskView;
  const activeAnalysis = taskView && ['hydrating', 'queued', 'running'].includes(taskView.status) ? taskView : null;
  const summaryActive = !privateItem && (item.analysisSummary?.status === 'queued' || item.analysisSummary?.status === 'running');

  const attachments = privateItem ? item.attachments : teamAttachments(item);
  const archivedItem = lifecycleEnabled && !privateItem && item.archiveState === 'archived';
  const currentAttachmentVersion = !privateItem && typeof item.attachmentsVersion === 'number' && Number.isFinite(item.attachmentsVersion)
    ? item.attachmentsVersion : -1;
  const listedAttachmentIds = new Set(attachments.map((entry) => entry.id));
  const historicalCopies = privateItem ? [] : localCopies.filter((copy) => {
    const currentMatch = listedAttachmentIds.has(copy.attachmentId)
      && (currentAttachmentVersion === -1 ? copy.attachmentsVersion === -1 : copy.attachmentsVersion === currentAttachmentVersion);
    return copy.superseded === 1 || !currentMatch;
  });
  const hasSupersededCopies = historicalCopies.some((copy) => copy.superseded === 1);
  const deadline = deadlineState(item);
  const decision = decisionOf(item);
  const changeFeed = isPrivate(item) ? [] : buildChangeFeed(item, timeline);
  // 平台上失败的分析事件（真机 "生成detail分析" + failed）：这是客户端能拿到的唯一“为什么没有详评”。
  // 平台没给原因就直说没给，不编一个。
  const lastAnalysisFailure = isPrivate(item) ? null : (() => {
    const failed = timeline.filter((event) => event.kind === 'analysis' && event.status === 'failed');
    const latest = failed.sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))[0];
    return latest ? { title: latest.title, at: latest.occurredAt, ...(latest.detail?.trim() ? { reason: latest.detail.trim() } : {}) } : null;
  })();
  // 缺口处数只取平台 contentGaps.length（>0）；没加载原文时宁可不写处数。
  const loadedDocument = document && document.tenderId === item.id ? document : null;
  // 附件显示名：与原文段头共用 model 的同一套规则（displayName 优先，附件行下标即 N）。
  const teamAttachmentLabels = privateItem ? [] : attachmentLabels(teamAttachments(item), loadedDocument);
  const gapCount = loadedDocument?.contentGaps?.length ? loadedDocument.contentGaps.length : null;
  // 原文缺什么：只列能验证的判据（未抽取 / 解析失败 / 只有公告），不写“可能不全”。
  // 空态（`pages: []`）由 `OriginalEmpty` 按 `status` 三值自己说，不在这里重复一遍。
  const partial = partialNotice(analysis, gapCount);
  // 额度：只读平台字段；未放行 403 / 拿不到 / 部署前没这个键 → 一行都不写，按钮照常可点。
  const quotaLine = quota ? dailyQuotaLine(quota) : null;
  const quotaBlocked = quota ? dailyQuotaBlocked(quota) : false;
  const quotaBlockedReason = quota ? dailyQuotaBlockedReason(quota) : null;
  const latestCase = similarLatestLine(cases[0]);
  /*
   * 首屏三问（值不值得跟 / 能不能跟 / 下一步做什么）只读 model 的纯函数，
   * 渲染层不再自己推导任何判据：多一个分支就是多一处能说错话的地方。
   */
  const strip = factStripOf(item);
  const risks = riskItemsOf({ item, analysis, attachments, document: loadedDocument, gapCount });
  const facts = isPrivate(item) ? undefined : item.facts;
  const claimName = !privateItem ? claimDisplay(item.claim).value : undefined;
  const reason = nextStepReason({
    item, attachmentCount: attachments.length,
    // 「某成员」不能当人名拼进句子，否则那句就变成了“某成员 已经在跟”。
    claimName: claimName && claimName !== '某成员' && claimName !== '未认领' ? claimName : null,
    partial,
  });
  /** 二屏入口：切 tab + 把分区条滚到顶部（不改变数据层，只改入口位置）。 */
  const goTab = (next: DetailTab) => {
    setTab(next);
    if (next === 'original') ensureDocument(true);
    tabsRef.current?.scrollIntoView?.({ block: 'start' });
  };
  const caseCount = casesLoad === 'unavailable' ? '平台未开放' : typeof casesTotal === 'number' ? `${casesTotal} 条` : '—';
  const originalNote = loadedDocument
    ? loadedDocument.status === 'missing' ? '平台未收录' : `${loadedDocument.pages.length} 段正文`
    : '—';
  const listIndex = items.findIndex((row) => row.id === item.id);
  const prevItem = listIndex > 0 ? items[listIndex - 1] : undefined;
  const nextItem = listIndex >= 0 && listIndex < items.length - 1 ? items[listIndex + 1] : undefined;
  return <div className="detail-view">
    <article className="report-pane" ref={(node) => { paneRef.current = node; }}><div className="report-wrap">
      <header className="detail-header">
        <div className="detail-header-main">
          <div className="detail-title-row"><h1>{item.title}</h1><PrivacyBadge item={item} />{archived ? <span className="badge outline archived-badge" data-testid="detail-archived-badge">已归档</span> : null}{partial ? <span className="badge warn" data-testid="partial-badge" title="这份详评基于平台的部分结果">{partial.badge}</span> : null}</div>
          <p className="detail-meta" data-testid="detail-meta"><span className="mono">{facts?.bidNo?.trim() || '—'}</span><span>{item.region?.trim() || '—'}</span><span>{(facts?.categoryNames?.length ? facts.categoryNames.join('、') : item.category)?.trim() || '—'}</span><span>更新于 {formatWhen(item.updatedAt)}</span></p>
          {crmEnabled && !privateItem && (item as { accountMatch?: string | null }).accountMatch ? <div className="opportunity-match-hint" data-testid="detail-match-hint"><span>{accountMatchBaseCopy((item as { accountMatch?: string | null }).accountMatch)}</span>{(item as { creditCodeMissing?: boolean }).creditCodeMissing ? <span className="badge outline">{creditCodeMissingMarker(true)}</span> : null}</div> : null}
        </div>
        <div className="detail-actions">
          {!privateItem ? <>
            <button
              className={`btn next-primary${item.claim ? '' : ' primary'}`}
              data-testid="claim-toggle"
              onClick={() => { if (!archived) actions.claim(item); }}
              disabled={busy || archived || offline}
              aria-disabled={busy || archived || offline ? 'true' : undefined}
              title={archived ? '归档商机仅支持只读查看与结果回填' : offline ? '当前离线，联网后才能提交' : undefined}
            >{archived ? (item.claim ? '已归档 · 不能取消认领' : '已归档 · 不能认领') : item.claim ? '取消认领' : <><Icon name="user" />认领并跟进</>}</button>
            <div className="next-import">{bidSlot}</div>
          </> : null}
          <div className="detail-nav" aria-label="上下条">
            <button type="button" className="btn small ghost" aria-label="上一条公告" disabled={!prevItem} onClick={() => { if (prevItem) onSelect(prevItem); }}>上一条</button>
            <button type="button" className="btn small ghost" aria-label="下一条公告" disabled={!nextItem} onClick={() => { if (nextItem) onSelect(nextItem); }}>下一条</button>
          </div>
        </div>
      </header>
      {archived ? <div className="archive-slot" data-testid="archive-slot" data-empty="false" style={{ height: ARCHIVE_SLOT_HEIGHT }}>
        <div className="archive-banner" data-testid="archive-banner" role="status">
          <b>{archiveBannerLine(item)}</b>
          <span>{ARCHIVED_BANNER_NOTE}</span>
        </div>
      </div> : null}
      {offline ? <StatusSlot testId="detail-offline-slot" tone="error" text="离线 · 正在显示本地缓存内容；可查看但不能提交写操作。" /> : null}
      {error || attachmentWarning || fileWarning || attachmentError ? <div className="radar-alert-slot detail-alert-slot" data-testid="detail-alert-slot" data-empty="false" style={{ height: DETAIL_ALERT_SLOT_HEIGHT }}>
        {error ? <Failure error={error} retry={onRefreshDetail} onDismiss={onDismissError} /> : null}
        {attachmentWarning || fileWarning ? <DecisionCard
          title="附件缓存清理失败"
          detail={attachmentWarning || fileWarning || ''}
          tone="error"
          testId="attachment-warning"
          actions={<button type="button" className="btn small ghost" data-testid="attachment-warning-close" onClick={() => { setFileWarning(null); onDismissAttachmentWarning?.(); }}>关闭</button>}
        /> : null}
        {attachmentError ? <DecisionCard
          title="附件读取失败"
          detail={attachmentError}
          tone="error"
          testId="attachment-error"
          actions={<button type="button" className="btn small ghost" data-testid="attachment-error-close" onClick={() => setAttachmentError(null)}>关闭</button>}
        /> : null}
      </div> : null}
      <FactStrip cells={strip} item={item} score={item.score ? { total: item.score.total, band: item.score.band } : undefined} />
      <div className="decision-body">
        <div className="decision-main">
          {/* 第一问：值不值得跟（一句判断 + 维度条 + 三个数字 + 依据）。 */}
          <section className="judgement" data-testid="judgement" aria-label="值不值得跟">
            <DecisionBar item={item} decision={decision} pendingExpired={pendingCode === 'pending' && pendingExpired} onRefresh={refreshDetail} />
            <FitPanel item={item} busy={busy} actions={actions} pendingExpired={pendingCode === 'pending' && pendingExpired} onRefresh={refreshDetail} analysis={analysis} document={document} deadline={deadline} casesTotal={casesTotal} casesLoad={casesLoad} offline={offline} lifecycleEnabled={lifecycleEnabled} />
          </section>
          {/* 第二问之一：能不能跟。 */}
          <RiskPanel items={risks} onGo={goTab} note={privateItem ? LOCAL_RISK_EMPTY_NOTE : RISK_EMPTY_NOTE} />
          <ReportSummary analysis={analysis} partial={partial} lastFailure={lastAnalysisFailure} onReadFull={() => goTab('team')} />
        </div>
        <aside className="decision-side">
          {/* 第三问：下一步做什么（1024 下变底部常驻条，主按钮只出现一次）。 */}
          <section className="next-card" data-testid="next-steps" data-primary={privateItem ? 'private' : item.claim ? 'import' : 'claim'} aria-label="下一步" title={reason}>
            <div className="next-head"><h2>下一步</h2><span className="muted">{privateItem ? '仅在本机' : archived ? '已归档 · 只读' : item.claim ? '已认领' : '建议先认领'}</span></div>
            <div className="next-body">
              {privateItem ? <>
                <button className="btn primary next-primary" onClick={() => actions.share(item)} disabled={busy}><Icon name="user" />共享给团队</button>
                <div className="next-row">
                  <button className={`btn small ${item.status === 'following' ? 'soft' : ''}`} onClick={() => actions.status(item, item.status === 'following' ? 'new' : 'following')} disabled={busy}>{item.status === 'following' ? <Icon name="check" /> : <Icon name="lock" />}{item.status === 'following' ? '已跟进 · 本地' : '加入跟进'}</button>
                  <select aria-label="本地商机状态" value={item.status ?? 'new'} disabled={busy} onChange={(event) => actions.status(item, event.target.value)}>{Object.entries(LOCAL_STATUS_NAMES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
                </div>
                <button className="btn small ghost" onClick={() => actions.export(item)} disabled={busy}><Icon name="download" />本地导出</button>
              </> : <>
                <div className="next-row">
                  <button
                    className="btn small"
                    data-testid="generate-detail"
                    onClick={() => { if (!archived) actions.generate(item); }}
                    disabled={busy || archived || offline || Boolean(activeAnalysis) || summaryActive || Boolean(generating) || Boolean(taskView?.submitting) || quotaBlocked}
                    title={archived ? '已归档商机不能生成新详评' : offline ? '当前离线，联网后才能提交' : quotaBlockedReason ?? undefined}
                  ><Icon name="spark" />{archived ? '已归档 · 不能生成新详评' : item.hasDetail ? '重新生成详评' : '生成团队详评'}</button>
                  <button className="btn small ghost" data-testid="export-brief" disabled={!analysisId || busy || offline} onClick={() => actions.export(item)} title={offline ? '当前离线，联网后才能提交' : partial?.badge}><Icon name="download" />导出简报</button>
                </div>
              </>}
              <p className="next-reason" data-testid="next-reason">{reason}</p>
              {archived ? <p className="muted archived-readonly-note" data-testid="archived-readonly-note">{ARCHIVED_READONLY_NOTE}</p> : null}
              {!privateItem && quotaLine ? <span className="quota-line" data-testid="quota-line" data-quota={quota?.state} title={quota?.resetAt ? `平台口径：明日 ${formatWhen(quota.resetAt)} 重置` : undefined}>{quotaLine}</span> : null}
            </div>
          </section>
          <WhoFollows rows={privateItem ? [] : followersOf(item, timeline)} item={item} busy={busy} onStatus={(status) => actions.status(item, status)} bidImported={privateItem ? null : bidImported ?? null} offline={offline} lifecycleEnabled={lifecycleEnabled} />
          {localContactAvailable ? <section className="local-contact-card" data-testid="local-contact-card" aria-label="本地联系人">
            <div className="section-head"><h2>联系人</h2><span className="muted">只在本机</span></div>
            <p className="local-contact"><Icon name="lock" size={10} /><b>{contactLoading ? '读取中…' : contact?.name ?? '未录入'}{contact?.phone ? ` · ${contact.phone}` : ''}</b><button className="icon-btn" aria-label="删除本地联系人" title="删除本地联系人" disabled={busy} onClick={() => setConfirming({ title: '删除本地联系人', body: '联系人只保存在本机，删除后无法恢复。', confirmLabel: '删除', run: removeContact })}><Icon name="trash" size={12} /></button></p>
            {contactError ? <DecisionCard
              title="本地联系人操作失败"
              detail={contactError}
              tone="error"
              testId="contact-error"
              actions={<button type="button" className="btn small ghost" data-testid="contact-error-close" onClick={() => setContactError(null)}>关闭</button>}
            /> : null}
          </section> : null}
          <Shortcuts onGo={goTab} rows={privateItem ? [] : [
            { key: 'original' as DetailTab, label: '招标原文', note: originalNote, warn: originalNote === '平台未收录' },
            { key: 'attachments' as DetailTab, label: '附件', note: `${attachments.length} 份` },
            { key: 'cases' as DetailTab, label: '同类中标', note: caseCount, warn: caseCount === '平台未开放' },
          ]} />
        </aside>
      </div>
      {/* 关键事实（12 行）下沉到二屏：首屏事实条只留决策要的五格，但已知值都还查得到。 */}
      <details className="facts-fold" data-testid="facts-fold">
        <summary><span>关键事实</span><small className="muted">{factsOf(item).filter((row) => row.tone === 'value').length}/{factsOf(item).length} 项有值</small></summary>
        <FactTable rows={factsOf(item)} />
      </details>
      <div className="tabs" role="tablist" aria-label="商机详情分区" ref={tabsRef}>{tabsFor(item).map((key, index, all) => {
        const labels: Record<DetailTab, string> = { team: '团队详评', personal: '批注（我的补充）', original: '招标原文', attachments: privateItem ? '本地附件' : '附件', timeline: privateItem ? '本地时间线' : '时间线', cases: '相似案例' };
        const visibleLabel = key === 'original' ? '招标原文 / 公告要点' : labels[key];
        return <button key={key} role="tab" id={`radar-tab-${key}`} aria-label={visibleLabel} aria-selected={tab === key} aria-controls={tab === key ? `radar-panel-${key}` : undefined} tabIndex={tab === key ? 0 : -1} className={`tab ${tab === key ? 'active' : ''}`} onKeyDown={(event) => {
          const delta = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
          if (!delta) return;
          event.preventDefault();
          const nextKey = all[(index + delta + all.length) % all.length];
          setTab(nextKey);
          if (nextKey === 'original') ensureDocument(true);
          globalThis.document.getElementById(`radar-tab-${nextKey}`)?.focus();
        }} onClick={() => { setTab(key); if (key === 'original') ensureDocument(true); }}>{key === 'personal' ? <Icon name="lock" size={11} /> : null}{visibleLabel}{key === 'team' && analysis ? <span className="tab-count" title={`团队详评的版本 v${analysis.version}`}>· v{analysis.version}</span> : null}{key === 'personal' && notes.length ? <span className="tab-count">{notes.length}</span> : null}{key === 'attachments' && attachments.length ? <span className="tab-count">{attachments.length}</span> : null}</button>;
      })}</div>
      {tab === 'team' ? <div role="tabpanel" id="radar-panel-team" aria-labelledby="radar-tab-team">{!privateItem && (item.score?.reasons ?? []).some((entry) => entry.trim())
        ? <section className="score-reasons" data-testid="score-reasons">
          <div className="section-head"><h3>平台评分理由</h3><span className="muted">平台写的长句，未改写</span></div>
          <ul>{(item.score?.reasons ?? []).filter((entry) => entry.trim()).map((entry) => <li key={entry}>{entry}</li>)}</ul>
        </section> : null}<TeamReport item={item} analysis={analysis} task={taskView} busy={busy} actions={actions} partial={partial} feedbackSent={feedbackSent} onFeedback={(worthwhile) => { setFeedbackSent(worthwhile ? 'yes' : 'no'); actions.feedback(item, worthwhile); }} lastFailure={lastAnalysisFailure} generateDisabled={quotaBlocked || archived} generateDisabledReason={archived ? '已归档商机不能生成新详评' : quotaBlockedReason} generating={generating} onRetryHydrate={onRetryHydrate} archived={archived} offline={offline} />
        {privateItem ? null : timelineLoading || timelineError || timelineDismissed || changeFeed.length ? <details className="tl-fold" data-testid="team-timeline-fold" open={Boolean(timelineError || timelineDismissed) || undefined}>
          <summary><span>变更与行动</span><small className="muted">{timelineError || timelineDismissed ? '读取失败' : timelineLoading ? '读取中…' : `${changeFeed.length} 条`}</small></summary>
          {timelineError ? <DecisionCard
            title="时间线读取失败"
            detail={timelineError}
            tone="error"
            testId="timeline-error-card"
            actions={<><button type="button" className="btn small" data-testid="timeline-retry" onClick={() => setTimelineAttempt((value) => value + 1)}>重试</button><button type="button" className="btn small ghost" data-testid="timeline-error-close" onClick={() => { setTimelineError(null); setTimelineDismissed(true); }}>关闭</button></>}
          /> : timelineDismissed ? <StatusSlot testId="timeline-dismissed-slot" tone="error" text="时间线读取失败，可重试" action={<button type="button" className="btn small" data-testid="timeline-retry" onClick={() => { setTimelineDismissed(false); setTimelineAttempt((value) => value + 1); }}>重试</button>} />
            : timelineLoading ? <p className="muted">正在读取平台的变更记录…</p> : <ChangeFeed entries={changeFeed} />}
        </details> : null}
      </div> : null}
      {tab === 'personal' ? <div role="tabpanel" id="radar-panel-personal" aria-labelledby="radar-tab-personal">{annotationPanel ?? <section className="personal-wrap">{!privateItem && actions.loadAnnotations ? <section className="team-annotations" data-testid="team-annotations" aria-label="团队批注">
        <div className="section-head">
          <h3 data-testid="team-annotations-heading">{annotations.state === 'ready' ? `团队批注（${annotations.items.length} 条）` : annotations.state === 'incomplete' ? `团队批注（已加载 ${annotations.items.length} 条）` : annotations.state === 'loading' ? '团队批注（读取中…）' : annotations.state === 'error' ? '团队批注（读取失败）' : '团队批注'}</h3>
          <span className="badge outline">团队成员可见</span>
        </div>
        {annotations.items.length ? <div className="annotation-list" data-testid="team-annotation-list">
          {annotations.items.map((annotation) => <div className="annotation-item" key={annotation.id} data-testid={`team-annotation-${annotation.id}`}>
            <div className="nc-meta"><b>{annotation.authorName || '某成员'}</b> · {formatWhen(annotation.createdAt)}{annotation.editedAt ? <span className="badge outline">已编辑</span> : null}{annotation.source === 'local' ? <span className="badge outline">本机导入</span> : null}</div>
            <div className="nc-text">{annotation.body}</div>
          </div>)}
        </div> : annotations.state === 'ready' ? <p className="muted">还没有团队批注</p> : annotations.state === 'error' ? <p className="muted">团队批注读取失败；本机批注仍可使用。</p> : null}
      </section> : null}<StatusSlot testId="stale-notes-note" tone="info" text={staleNotes.length ? '部分批注基于旧版详评，未自动合并。' : ''} /><div className="personal-editor"><h3>我的补充 / 修改</h3><textarea aria-label="我的补充" value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="记录判断、需要确认的点…" /><input aria-label="批注定位" value={anchor} onChange={(event) => setAnchor(event.target.value)} placeholder="批注定位（选填）" /><div className="pe-actions"><span>{notes.length} 条批注 · 仅保存在本机</span><button className="btn primary small" disabled={!draft.trim() || busy} onClick={() => void save()}>{editing ? '更新' : '保存'}</button>{editing ? <button className="btn small" onClick={() => { setEditing(null); setDraft(''); }}>取消</button> : null}</div></div><div><div className="section-head"><h3>我的批注</h3><span className="local-tag"><Icon name="lock" size={10} /></span></div>{notes.length ? <div className="note-list">{notes.map((note) => <div className="note-card" key={note.id}><div className="nc-head">{parseDocumentAnchor(note.anchor) ? <button className="nc-anchor nc-jump" title="在招标原文里定位" onClick={() => { setFocusAnchor(note.anchor ?? null); setTab('original'); if (!document) void loadDocument(); }}>{note.anchor}</button> : <span className="nc-anchor">{note.anchor || '全文补充'}</span>}<span className="local-tag"><Icon name="lock" size={10} /></span><button className="icon-btn" aria-label="编辑" onClick={() => { setEditing(note.id); setDraft(note.text); setAnchor(note.anchor ?? ''); }}><Icon name="edit" size={13} /></button><button className="icon-btn" aria-label="删除" disabled={busy} onClick={() => setConfirming({ title: '删除批注', body: '批注只保存在本机，删除后无法恢复。', confirmLabel: '删除', run: () => actions.deleteNote(item, note.id) })}><Icon name="trash" size={13} /></button></div><div className="nc-text">{note.text}</div><div className="nc-meta">{formatWhen(note.createdAt)} · 基于团队详评版本 v{note.basedOn}</div></div>)}</div> : <div className="empty-state"><span className="empty-icon"><Icon name="edit" /></span><h3>还没有批注</h3></div>}</div></section>}</div> : null}
      {/* 原文版本由服务端保证：/document 只返回当前版本（tender.CurrentVersion）的 chunk，客户端不做任何版本过滤。 */}
      {tab === 'original' ? <div role="tabpanel" id="radar-panel-original" aria-labelledby="radar-tab-original">{privateItem ? null : loading ? <Loading label="正在读取招标原文…" /> : !document
        ? documentError ? <DecisionCard
          title="原文读取失败"
          detail={documentError}
          tone="error"
          testId="document-error-card"
          actions={<><button type="button" className="btn small" data-testid="document-retry" onClick={() => void loadDocument()}>重试</button><button type="button" className="btn small ghost" data-testid="document-error-close" onClick={() => setDocumentError(null)}>关闭</button></>}
        /> : <div className="empty-state" data-testid="original-unavailable"><span className="empty-icon"><Icon name="doc" /></span><h3>原文暂不可用</h3><p className="muted">这次没有读到原文，可重试读取。</p><button type="button" className="btn small" data-testid="original-unavailable-retry" onClick={() => void loadDocument()}>重试</button></div>
        : document.pages.length === 0
          ? <OriginalEmpty document={document} onRefresh={() => void loadDocument()} />
          : <DocumentBody document={document} attachments={attachments} focusAnchor={focusAnchor} onShowAttachment={(attachmentId) => { setHighlightAttachment(attachmentId); setFocusAnchor(null); setTab('attachments'); }} />}</div> : null}

      {tab === 'attachments' ? <div role="tabpanel" id="radar-panel-attachments" aria-labelledby="radar-tab-attachments">
        {archivedItem ? <p className="attach-hint" data-testid="attachment-archived-status">已归档 · 附件只读；平台清空或替换后，本机已下载副本仍可查看。</p> : null}
        {attachments.length || historicalCopies.length ? <section className="attach-list">
          <p className="attach-hint">{privateItem ? '文件已随商机保存到本机；可直接打开，无需先下载。' : '团队附件按当前内容版本缓存在本机（小于 2 MB）；平台更新或归档后会重新读取。'}</p>
          {attachments.map((file, index) => {
            const local = privateItem;
            // 本地附件保留用户文件名；团队附件按统一规则显示（displayName 优先，否则「附件 N · 页数」）。
            const name = local ? file.name : teamAttachmentLabels[index]!;
            return <AttachmentRow key={file.id} label={name} name={file.name} size={file.size} meta={local ? '本地附件' : parseStatusLabel('parseStatus' in file ? file.parseStatus : undefined, 'parseFailureReason' in file ? file.parseFailureReason : undefined)} kind={previewKindOf(file.name, 'contentType' in file ? file.contentType : file.type)} local={local}
              highlight={highlightAttachment === file.id}
              busy={busy || fileBusy}
              reading={fileBusyId === file.id}
              onPreview={() => openPreview(file.id, name)}
              onOpen={() => void withFiles(file.id, () => actions.openAttachment(item, file.id))}
              onSave={() => void withFiles(file.id, () => actions.saveAttachment(item, file.id))}
            />;
          })}
          {historicalCopies.length ? <section className="attach-copies" data-testid="attachment-local-copies">
            <div className="section-head"><h3>本机已下载副本</h3></div>
            {archivedItem && hasSupersededCopies ? <p className="attach-hint" data-testid="attachment-cleared-note">平台已清空该附件；本机保留了此前下载的副本</p> : null}
            {historicalCopies.map((copy) => {
              const key = copyKeyOf(copy);
              return <AttachmentRow key={key} label={copy.name} name={copy.name} size={copy.sizeBytes} meta="平台已替换/清空 · 本机副本" kind={previewKindOf(copy.name, copy.contentType)} local={false}
                busy={busy || fileBusy}
                reading={fileBusyId === key}
                onPreview={() => openCopyPreview(copy)}
                onOpen={() => void withCopyFiles(copy, async () => {
                  if (!actions.openAttachmentCopy) throw new Error('平台未提供该附件（已清空或已替换）');
                  await actions.openAttachmentCopy(item, copy);
                })}
                onSave={() => void withCopyFiles(copy, async () => {
                  if (!actions.saveAttachmentCopy) throw new Error('平台未提供该附件（已清空或已替换）');
                  await actions.saveAttachmentCopy(item, copy);
                })}
              />;
            })}
          </section> : null}
        </section> : <div className="empty-state" data-testid="attachments-empty"><span className="empty-icon"><Icon name="paperclip" /></span>{privateItem ? <h3>还没有本地附件</h3> : archivedItem
          ? (!copiesLoaded
            ? <><h3>正在读取本机附件副本…</h3><p className="muted">正在确认本机是否保留了此前下载的副本。</p></>
            : <><h3>平台未提供该附件（已清空或已替换）</h3><p className="muted">不是网络错误：平台已清空或替换了附件，本机也没有此前下载的副本。</p></>)
          : <><h3>平台侧还没有这条商机的标书文件</h3><p className="muted">不是加载失败：平台没有为这条商机提供附件。</p></>}</div>}
      </div> : null}
      {tab === 'timeline' ? <div role="tabpanel" id="radar-panel-timeline" aria-labelledby="radar-tab-timeline"><section>{privateItem ? item.timeline.length ? <Timeline items={item.timeline} /> : <div className="empty-state"><h3>还没有本地时间线</h3></div> : null}</section></div> : null}
      {tab === 'cases' ? <div role="tabpanel" id="radar-panel-cases" aria-labelledby="radar-tab-cases">{casesLoad === 'loading' ? <Loading /> : casesLoad === 'unavailable'
        ? <div className="empty-state" data-testid="cases-unavailable"><span className="empty-icon"><Icon name="doc" /></span><h3>平台还未开放同类中标数据</h3><p className="muted">不是检索失败：平台的同类中标接口还没有上线。</p></div>
        : casesLoad === 'idle' ? <div className="empty-state" data-testid="cases-idle"><span className="empty-icon"><Icon name="doc" /></span><h3>同类中标尚未加载</h3><button type="button" className="btn small" data-testid="cases-idle-retry" onClick={() => { setCasesLoad('loading'); setCasesAttempt((value) => value + 1); }}>重试</button></div>
        : casesLoad === 'failed' ? <DecisionCard
          title="同类中标读取失败"
          detail={casesError ?? '请稍后重试。'}
          tone="error"
          testId="cases-error-card"
          actions={<><button type="button" className="btn small" data-testid="cases-retry" onClick={() => setCasesAttempt((value) => value + 1)}>重试</button><button type="button" className="btn small ghost" data-testid="cases-error-close" onClick={() => { setCasesError(null); setCasesLoad('idle'); }}>关闭</button></>}
        />
          : casesLoad === 'ready' ? <>
            {/* 头两句只说平台事实：条数是 `page.total`（按相似度序的全部历史，不是一页的条数），
                第一行是平台排在最前的那一家（不自己排序）。*/}
            {casesTotal !== undefined || cases.length ? <div className="case-summary" data-testid="cases-summary">
              <p className="case-caption" data-testid="cases-caption">{SIMILAR_HISTORY_CAPTION}{casesTotal !== undefined ? ` · 共 ${casesTotal} 条` : ''}</p>
              {latestCase ? <p className="case-latest" data-testid="cases-latest">{latestCase}</p> : null}
            </div> : null}
            {cases.length
              ? <div className="case-grid" data-testid="case-grid">{cases.map((row) => <SimilarCard key={row.id} row={row} />)}</div>
              /* 平台说共有 N 条、这一页却一条也没有：既不是“没有同类中标”，也不是“没上线”。*/
              : casesTotal !== undefined && casesTotal > 0
                ? <div className="empty-state" data-testid="cases-empty-page"><span className="empty-icon"><Icon name="doc" /></span><h3>这一页没有返回记录</h3><p className="muted">平台报告共 {casesTotal} 条同类中标，这一页没有返回内容；不是「没有同类中标」。</p></div>
                : <div className="empty-state" data-testid="cases-empty"><span className="empty-icon"><Icon name="doc" /></span><h3>没有找到同类中标记录</h3><p className="muted">不是检索失败：平台查过这条商机，确实没有同类中标记录。</p></div>}
            {casesMoreError ? <DecisionCard
              title="加载更多同类中标失败"
              detail={casesMoreError}
              tone="error"
              testId="cases-more-error"
              actions={<button type="button" className="btn small ghost" data-testid="cases-more-error-close" onClick={() => setCasesMoreError(null)}>关闭</button>}
            /> : null}
            {casesMoreNote ? <p className="muted" data-testid="cases-more-note">{casesMoreNote}</p> : null}
            {casesHasMore ? <div className="case-more">
              <button type="button" className="btn small" data-testid="cases-load-more" disabled={casesLoadingMore || !casesCursor} onClick={() => void loadMoreCases()}>
                {casesLoadingMore ? '正在加载…' : '加载更多'}
              </button>
            </div> : null}
          </> : null}</div> : null}
    </div></article>
    {preview ? <Layer title={preview.name} onClose={() => setPreview(null)} wide><div className="attach-preview">{<DocumentPreview kind={preview.kind} bytes={preview.bytes} />}</div></Layer> : null}
    {confirming ? <ConfirmModal title={confirming.title} confirmLabel={confirming.confirmLabel} busy={busy} onClose={() => setConfirming(null)} onConfirm={() => { const run = confirming.run; setConfirming(null); void run(); }}><p>{confirming.body}</p></ConfirmModal> : null}
  </div>;
}
/**
 * 中标同行卡片：只渲染平台给的 `basis`，不自己推品类族/金额档（那些规则在服务端）。
 * 不显示 `similarity` 百分比，也不给「高度相关/相关/弱相关」这类评价档位。
 * 顺序就是数组顺序——不排序、不分组。
 */
function SimilarCard({ row }: { row: SimilarCase }) {
  const basis = describeBasis(row.basis);
  const winner = [
    row.winnerName ?? '未提供',
    moneyText(row.winnerMoney?.amount),
    row.awardedAt ? formatWhen(row.awardedAt) : undefined,
  ].filter((part): part is string => Boolean(part)).join(' · ');
  return <div className="case-card" data-testid="case-card" {...(basis ? {} : { title: SIMILAR_BASIS_MISSING })}>
    <div className="case-top"><span className="case-title">{row.title}</span></div>
    {basis ? <div className="case-basis" data-testid="case-basis">{basis}</div> : null}
    {row.summary ? <div className="case-meta">{row.summary}</div> : null}
    <div className="case-winner" data-testid="case-winner">中标：{winner}</div>
    {row.region ? <div className="case-region">地区：{row.region}</div> : null}
    {row.sourceUrl ? <a href={row.sourceUrl} target="_blank" rel="noreferrer">打开出处<Icon name="external" size={11} /></a> : null}
  </div>;
}
const CITATION_REF_LABELS: Record<'evidence' | 'requirement' | 'fact', string> = {
  evidence: '原文证据', requirement: '招标要求', fact: '招标事实',
};

function TeamReport({ item, analysis, task, busy, actions, partial, feedbackSent, onFeedback, lastFailure, generateDisabled, generateDisabledReason, generating, onRetryHydrate, archived = false, offline = false }: { item: Opportunity; analysis: Analysis | null; task: AnalysisTaskView | null; busy: boolean; actions: DetailActions; partial: PartialNotice | null; feedbackSent?: 'yes' | 'no' | null; onFeedback?(worthwhile: boolean): void; lastFailure?: { title: string; at: string; reason?: string } | null; generateDisabled?: boolean; generateDisabledReason?: string | null; generating?: boolean; onRetryHydrate?(): void; archived?: boolean; offline?: boolean }) {
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const errorFeedback = (key: string, testId: string, title: string, detail: string, retry?: { testId: string; run(): void }) => {
    if (dismissedError === key) {
      return <StatusSlot testId={`${testId}-dismissed`} tone="error" text={`${title}，可重试`} action={retry ? <button type="button" className="btn small" data-testid={retry.testId} onClick={retry.run}>重试</button> : undefined} />;
    }
    return <DecisionCard
      title={title}
      detail={detail}
      tone="error"
      testId={testId}
      actions={<>
        {retry ? <button type="button" className="btn small" data-testid={retry.testId} onClick={retry.run}>重试</button> : null}
        <button type="button" className="btn small ghost" data-testid={`${testId}-close`} onClick={() => setDismissedError(key)}>关闭</button>
      </>}
    />;
  };
  /*
   * 生成入口就地一份（空态：生成 / 失败态：重试 / 部分结果：补齐），右栏继续保留一颗
   * 同名次按钮。同一动作在同一个视图里只能有一颗主按钮（这里那颗是 primary，右栏是 small），
   * 两处文案用同一句话（`GENERATE_CONFIRM_NOTE`），不出现「入口在右栏」这种互相矛盾的说法。
   */
  const live = task && ['queued', 'running'].includes(task.status) ? task : null;
  const summaryActive = !isPrivate(item) && (item.analysisSummary?.status === 'queued' || item.analysisSummary?.status === 'running');
  const inPlaceGenerate = (label: string, primary: boolean) => <button
    className={`btn ${primary ? 'primary ' : ''}small`.trim()}
    data-testid="team-generate"
    onClick={() => { if (!archived && !offline) actions.generate(item); }}
    disabled={busy || archived || offline || Boolean(live) || summaryActive || Boolean(generateDisabled) || Boolean(generating)}
    title={archived ? '已归档商机不能生成新详评' : offline ? '当前离线，联网后才能提交' : generateDisabledReason ?? undefined}
  ><Icon name="spark" />{archived ? '已归档 · 不能生成新详评' : label}</button>;
  if (isPrivate(item)) return <div className="empty-report"><span className="er-icon"><Icon name="user" size={24} /></span><h2>共享后可生成团队详评</h2><div className="er-meta">共享入口在右栏「下一步」；联系人、电话与我的补充不会跟着共享。</div></div>;
  if (task?.status === 'hydrating') {
    if (task.phase === 'hydrating-error' || task.hydratingError) {
      const message = task.hydratingError ?? '请稍后重试';
      return <>{errorFeedback(`hydrate:${message}`, 'hydrate-error', '读取进度失败', message, { testId: 'hydrate-retry', run: () => onRetryHydrate?.() })}</>;
    }
    return <div className="progress-card" data-testid="analysis-hydrating">
      <div className="progress-head"><h2>正在同步分析进度…</h2></div>
      <p className="muted">正在向平台读取这次团队详评的真实进度，不会用假百分比占位。</p>
    </div>;
  }
  if (task?.status === 'failed') {
    const message = task.error?.message ?? '团队详评生成失败';
    return <div className="empty-report">{dismissedError === `failed:${message}`
      ? <StatusSlot testId="analysis-failed-dismissed" tone="error" text="团队详评生成失败，可重试" action={inPlaceGenerate('重试', false)} />
      : <DecisionCard title="团队详评生成失败" detail={message} tone="error" testId="analysis-failed-card" actions={<>{inPlaceGenerate('重试', false)}<button type="button" className="btn small ghost" data-testid="analysis-failed-close" onClick={() => setDismissedError(`failed:${message}`)}>关闭</button></>} />}</div>;
  }
  if (task?.status === 'cancelled') return <div className="empty-report"><StatusSlot testId="analysis-cancelled" tone="info" text="这次详评已取消，可重新生成" action={inPlaceGenerate('重新生成', false)} /></div>;
  if (live) {
    /*
     * 排队态与运行态是两种事实，卡片上说哪一种由平台给什么决定：
     *  - `queued`：真机回包的 `progress` 恒为 85，看上去像“第 4 步卡住”；排队不是进度，
     *    所以这里不印百分比、不画进度条，只说「排队第 N 位 / 预计约 X 分钟」
     *    （字段没来就直说平台还没给，不造空壳）；
     *  - `running`：四步进度条照旧按 percent 走，行尾追加平台的预计；进度未知
     *    （undefined，绝不造 0）时只说「正在同步分析进度…」。
     */
    const timing = analysisTiming(live);
    const queued = live.status === 'queued';
    const knownProgress = live.progress !== undefined && Number.isFinite(live.progress);
    const percent = queued || !knownProgress ? null : Math.min(100, Math.max(0, Math.round(live.progress as number)));
    const syncing = percent === null && !queued;
    const phaseNote = live.phase === 'reconnecting'
      ? '实时进度重连中，已保留上次进度…'
      : live.phase === 'polling'
        ? '正在重新获取进度…'
        : null;
    const hydrateError = live.phase === 'hydrating-error' || Boolean(live.hydratingError);
    return <div className="progress-card">
      <div className="progress-head"><h2>{queued ? '排队中' : syncing ? '正在同步分析进度…' : '正在生成团队详评'}</h2>{percent === null ? null : <span className="badge blue">{percent}%</span>}</div>
      {hydrateError
        ? errorFeedback(`hydrate:${live.hydratingError ?? '请稍后重试'}`, 'hydrate-error', '读取进度失败', live.hydratingError ?? '请稍后重试', { testId: 'hydrate-retry', run: () => onRetryHydrate?.() })
        : phaseNote ? <p className="progress-phase-note" data-testid="progress-phase">{phaseNote}</p> : null}
      {timing.line
        ? <p className="progress-timing" data-testid="progress-timing" data-queue-position={timing.queuePosition} data-eta-minutes={timing.etaMinutes}>{timing.line}{timing.estimated ? <span className="badge warn" data-testid="eta-estimated">估算中</span> : null}</p>
        : queued ? <p className="progress-timing muted" data-testid="progress-timing-missing">正在排队，平台还没给出队位与预计时间</p> : null}
      <div className="progress-steps">{['读取招标文件', '匹配产品与资质', '检索相似案例', '生成报告'].map((label, index) => <div className={`step ${percent !== null && percent >= (index + 1) * 25 ? 'done' : ''}`} key={label}><span className="step-dot">{percent !== null && percent >= (index + 1) * 25 ? <Icon name="check" size={10} /> : index + 1}</span>{label}</div>)}</div>
      {percent === null ? null : <div className="progress-bar"><div className="progress-fill" style={{ width: `${percent}%` }} /></div>}
      {live.message ? <p className="muted">{live.message}</p> : null}
      <button className="btn small" onClick={() => actions.cancel(live.analysisId)}>取消</button>
    </div>;
  }
  if (task?.status === 'succeeded' && !analysis) return <div className="empty-report" data-testid="report-loading"><span className="spinner" />正在读取团队详评…{task.reportError ? errorFeedback(`report:${task.reportError}`, 'report-error', '团队详评读取失败', task.reportError, { testId: 'report-retry', run: () => onRetryHydrate?.() }) : null}</div>;
  if (!analysis) return <div className="empty-report" data-testid="team-report-empty"><span className="er-icon"><Icon name="spark" size={24} /></span><h2>还没有团队详评</h2><div className="er-meta">{GENERATE_CONFIRM_NOTE}</div><div className="er-actions">{inPlaceGenerate('生成团队详评', true)}</div><StatusSlot testId="analysis-failure" tone="info" text={lastFailure ? `平台记录：${lastFailure.title} · 失败${lastFailure.at ? ` · ${formatWhen(lastFailure.at)}` : ''}${lastFailure.reason ? `（${lastFailure.reason}）` : '（平台没有给出失败原因）'}` : ''} /></div>;
  return <div className="team-report">{task?.reportError ? errorFeedback(`report:${task.reportError}`, 'report-error', '团队详评读取失败', task.reportError, { testId: 'report-retry', run: () => onRetryHydrate?.() }) : null}{partial ? <div className="partial-note" data-testid="report-partial" role="status">
    <p><span className="badge warn">{partial.badge}</span></p>
    {partial.reasons.length ? <ul data-testid="partial-reasons">{partial.reasons.map((reason) => <li key={reason} data-testid="partial-reason">{reason}</li>)}</ul> : null}
    <p className="partial-actions">{inPlaceGenerate('补齐缺失', false)}</p>
  </div> : null}{analysis.sections.map((section) => <section className="report-section" key={section.number}><div className="section-head"><span className="section-num">{section.number}</span><h3>{section.title}</h3></div><Markdown text={section.markdown} />{section.citations.length ? <div className="citation-list">{section.citations.map((id) => { const citation = analysis.citations.find((entry) => entry.id === id); return citation ? <div className="citation" key={id}>{citation.ref ? <span className="c-type">{CITATION_REF_LABELS[citation.ref]}</span> : null}<span>{citation.title} {citation.locator}</span></div> : null; })}</div> : null}</section>)}<div className="feedback-strip"><span>{feedbackSent ? '已反馈，感谢' : '这条详评对你有用吗'}</span><button className="btn small" disabled={busy || offline || Boolean(feedbackSent)} title={offline ? '当前离线，联网后才能提交' : undefined} onClick={() => onFeedback ? onFeedback(true) : actions.feedback(item, true)}>值得</button><button className="btn small ghost" disabled={busy || offline || Boolean(feedbackSent)} title={offline ? '当前离线，联网后才能提交' : undefined} onClick={() => onFeedback ? onFeedback(false) : actions.feedback(item, false)}>不值得</button></div></div>;
}
