import { useEffect, useState } from 'react';
import { Markdown } from '@sparkii/ui';
import type { Analysis, AnalysisProgress, SimilarCase, TenderDocument, TenderTimelineItem } from '@sparkii/connectors';
import { Icon } from './icons.js';
import { money, PrivacyBadge } from './radar-list.js';
import { ConfirmModal, Layer } from './radar-forms.js';
import { DocumentPreview, formatFileSize, kindLabel, previewKindOf, type PreviewKind } from './document-preview.js';
import { formatWhen, isPrivate, LOCAL_STATUS_NAMES, openableInPlace, tabsFor, teamAttachments, type DetailTab, type Opportunity, type PersonalNote } from '../model.js';

export interface AttachmentBytes { name: string; bytes: Uint8Array; contentType?: string }
export interface DetailActions {
  generate(item: Opportunity): void;
  cancel(analysisId: string): void;
  export(item: Opportunity): void;
  share(item: Opportunity): void;
  claim(item: Opportunity): void;
  status(item: Opportunity, status: string): void;
  feedback(item: Opportunity, worthwhile: boolean): void;
  createBid(item: Opportunity): void;
  saveNote(item: Opportunity, text: string, anchor?: string, id?: string): Promise<void>;
  deleteNote(item: Opportunity, id: string): Promise<void>;
  loadOriginal(item: Opportunity): Promise<TenderDocument>;
  loadTimeline(item: Opportunity): Promise<TenderTimelineItem[]>;
  loadCases(item: Opportunity): Promise<SimilarCase[]>;
  /** Bytes for preview / open-in-place; never writes to the server. */
  readAttachment(item: Opportunity, id: string): Promise<AttachmentBytes>;
  /** Materialize a real file with its original name and hand it to the OS. */
  openAttachment(item: Opportunity, id: string): Promise<void>;
  saveAttachment(item: Opportunity, id: string): Promise<void>;
  loadContact(ownerId: string): Promise<{ name?: string; phone?: string }>;
  deleteContact(ownerId: string): Promise<void>;
  openBidAvailable: boolean;
}
function Loading({ label = '正在加载…' }: { label?: string }) { return <div className="empty-state" role="status"><span className="spinner" />{label}</div>; }
function Failure({ error, retry }: { error: string; retry?(): void }) { return <div className="state-banner error" role="alert">{error}{retry ? <button className="btn small" onClick={retry}>重试</button> : null}</div>; }
function Timeline({ items }: { items: Array<{ id: string; title: string; occurredAt?: string; at?: string; detail?: string; kind?: string }> }) {
  return <div className="timeline">{items.map((item) => <div className="tl-item done" key={item.id}><div className="tl-time">{formatWhen(item.occurredAt ?? item.at)}</div><div className="tl-title">{item.title}</div><div className="tl-text">{item.detail}</div></div>)}</div>;
}
function parseStatusLabel(status?: string): string {
  if (status === 'parsed') return '已解析';
  if (status === 'parsing') return '解析中';
  if (status === 'failed') return '解析失败';
  // No status at all means the service never told us; do not claim the file is queued.
  return '解析状态未知';
}
function AttachmentRow({ name, size, meta, kind, local, reading, onPreview, onOpen, onSave, busy }: {
  name: string; size?: number; meta: string; kind: PreviewKind | null; local: boolean; reading?: boolean;
  onPreview?(): void; onOpen(): void; onSave(): void; busy: boolean;
}) {
  return <div className="attach-row" data-testid="attachment-row" aria-busy={reading ? 'true' : undefined}>
    <span className={`attach-icon attach-kind-${kind ?? 'file'}`} aria-hidden="true">{kind ? kindLabel(kind) : <Icon name="doc" size={14} />}</span>
    <div className="attach-main">
      <div className="attach-name" title={name}>{name}</div>
      <div className="attach-meta">{typeof size === 'number' ? formatFileSize(size) : '大小未知'} · {meta}{local ? ' · 已在本机' : ''}{reading ? ' · 正在读取…' : ''}{!kind && !openableInPlace(name) ? <span className="attach-note"> · 该类型不支持预览</span> : null}</div>
    </div>
    <div className="attach-actions">
      {kind && onPreview ? <button className="btn small" onClick={onPreview} disabled={busy}><Icon name="eye" size={12} />预览</button> : null}
      {openableInPlace(name) ? <button className="btn small" onClick={onOpen} disabled={busy} title={local ? '用系统默认程序打开（临时目录会留一份副本，退出时清理）' : '用系统默认程序打开'}><Icon name="external" size={12} />在本机打开</button> : null}
      <button className="btn small ghost" onClick={onSave} disabled={busy}><Icon name="download" size={12} />下载</button>
    </div>
  </div>;
}
export function RadarDetail({ item, items, notes, analysis, progress, busy, error, onError, onSelect, actions, localContactAvailable }: {
  item: Opportunity; items: Opportunity[]; notes: PersonalNote[]; analysis: Analysis | null; progress: AnalysisProgress | null;
  busy: boolean; error: string | null; onError(message: string | null): void; onSelect(item: Opportunity): void; actions: DetailActions; localContactAvailable: boolean;
}) {
  const [tab, setTab] = useState<DetailTab>('team');
  const [document, setDocument] = useState<TenderDocument | null>(null);
  const [timeline, setTimeline] = useState<TenderTimelineItem[]>([]);
  const [cases, setCases] = useState<SimilarCase[]>([]);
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
  /** Which verdict was already sent for this report; the strip is single-use to keep counts honest. */
  const [feedbackSent, setFeedbackSent] = useState<'yes' | 'no' | null>(null);
  const fileBusy = fileBusyId !== null;
  const [confirming, setConfirming] = useState<{ title: string; body: string; confirmLabel: string; run(): Promise<void> } | null>(null);
  const privateItem = isPrivate(item);
  useEffect(() => {
    setTab('team'); setDocument(null); setTimeline([]); setCases([]); setDraft(''); setAnchor(''); setEditing(null); setContact(null); setContactError(null); setPreview(null); setFeedbackSent(null); onError(null);
  }, [item.id, onError]);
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
    if (privateItem || (tab !== 'timeline' && tab !== 'cases')) return;
    let alive = true;
    setLoading(true); onError(null);
    const load = tab === 'timeline' ? actions.loadTimeline(item) : actions.loadCases(item);
    load.then((value) => { if (!alive) return; if (tab === 'timeline') setTimeline(value as TenderTimelineItem[]); else setCases(value as SimilarCase[]); })
      .catch((reason: unknown) => { if (alive) onError(reason instanceof Error ? reason.message : String(reason)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [item.id, privateItem, tab]);
  const loadDocument = async () => {
    if (privateItem) return;
    setLoading(true); onError(null);
    try { setDocument(await actions.loadOriginal(item)); } catch (reason) { onError(reason instanceof Error ? reason.message : String(reason)); } finally { setLoading(false); }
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
    try { await run(); }
    catch (reason) { onError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setFileBusyId(null); }
  };
  const openPreview = (id: string) => withFiles(id, async () => {
    const file = await actions.readAttachment(item, id);
    const kind = previewKindOf(file.name, file.contentType);
    if (!kind) { onError('该文件类型暂不支持预览，请用“在本机打开”或下载'); return; }
    // No copy beyond the view slice: DocumentPreview copies for its own renderer.
    const view = file.bytes.buffer.slice(file.bytes.byteOffset, file.bytes.byteOffset + file.bytes.byteLength) as ArrayBuffer;
    setPreview({ name: file.name, kind, bytes: view });
  });
  const analysisId = !privateItem ? item.analysisSummary?.analysisId : undefined;
  const staleNotes = !privateItem && analysis ? notes.filter((note) => note.basedOn < analysis.version) : [];
  const activeAnalysis = progress && ['queued', 'running'].includes(progress.status) ? progress : null;
  const attachments = privateItem ? item.attachments : teamAttachments(item);
  return <div className="detail-view">
    <aside className="mini-list" aria-label="当前商机列表"><div className="mini-list-head">当前列表<span>{items.length}</span></div>{items.map((row) => <button key={row.id} className={row.id === item.id ? 'active' : ''} title={row.title} onClick={() => onSelect(row)}>{row.title}<small>{row.score?.total ?? '—'} · {row.category}</small></button>)}</aside>
    <article className="report-pane"><div className="report-wrap">
      <header className="detail-header"><div className="detail-title-row"><h1>{item.title}</h1><PrivacyBadge item={item} /></div><div className="detail-meta">{item.buyer || '待补充'}<span>·</span>{item.region}<span>·</span>{item.category}<span>·</span>{money(privateItem ? item.budget : item.budget?.amount)}</div><div className="detail-facts"><span>截止时间<b>{item.deadline ?? '待确认'}</b></span><span>匹配度<b>{item.score?.total ?? '—'} / 100</b></span>{!privateItem ? <span>状态<select aria-label="商机状态" value={item.followUp?.status ?? 'new'} disabled={busy} onChange={(event) => actions.status(item, event.target.value)}><option value="new">新商机</option><option value="following">跟进中</option><option value="paused">已暂停</option><option value="won">已中标</option><option value="lost">未中标</option></select></span> : null}{localContactAvailable ? <span className="local-contact">联系人<Icon name="lock" size={10} /><b>{contactLoading ? '读取中…' : contact?.name ?? '未录入'}{contact?.phone ? ` · ${contact.phone}` : ''}</b><button className="icon-btn" aria-label="删除本地联系人" title="删除本地联系人" disabled={busy} onClick={() => setConfirming({ title: '删除本地联系人', body: '联系人只保存在本机，删除后无法恢复。', confirmLabel: '删除', run: removeContact })}><Icon name="trash" size={12} /></button>{contactError ? <small className="error-text" role="alert">{contactError}</small> : null}</span> : null}</div>
        <div className="detail-actions">
          {privateItem ? <><button className="btn" onClick={() => actions.share(item)} disabled={busy}><Icon name="user" />共享给团队</button><button className={`btn ${item.status === 'following' ? 'soft' : ''}`} onClick={() => actions.status(item, item.status === 'following' ? 'new' : 'following')} disabled={busy}>{item.status === 'following' ? <Icon name="check" /> : <Icon name="lock" />}{item.status === 'following' ? '已跟进 · 本地' : '加入跟进'}</button><select aria-label="本地商机状态" value={item.status ?? 'new'} disabled={busy} onChange={(event) => actions.status(item, event.target.value)}>{Object.entries(LOCAL_STATUS_NAMES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select><span className="badge purple" title="本地状态"><Icon name="lock" size={10} /></span><button className="btn" onClick={() => actions.export(item)} disabled={busy}><Icon name="download" />本地导出</button></> : <><button className="btn" onClick={() => actions.claim(item)} disabled={busy}>{item.claim ? '取消认领' : '认领商机'}</button><button className="btn primary" onClick={() => actions.generate(item)} disabled={busy || Boolean(activeAnalysis)}><Icon name="spark" />{item.hasDetail ? '重新生成详评' : '生成团队详评'}</button><button className="btn" disabled={!analysisId || busy} onClick={() => actions.export(item)}><Icon name="download" />导出简报</button><button className="btn" disabled={!actions.openBidAvailable || busy} title={actions.openBidAvailable ? '导入到标书写作' : '平台能力暂不可用'} onClick={() => actions.createBid(item)}><Icon name="doc" />导入到标书写作</button></>}
        </div>
      </header>
      {error ? <Failure error={error} /> : null}
      <div className="tabs" role="tablist" aria-label="商机详情分区">{tabsFor(item).map((key, index, all) => {
        const labels: Record<DetailTab, string> = { team: '团队详评', personal: '我的补充', original: '招标原文', attachments: privateItem ? '本地附件' : '附件', timeline: privateItem ? '本地时间线' : '时间线', cases: '相似案例' };
        return <button key={key} role="tab" id={`radar-tab-${key}`} aria-label={labels[key]} aria-selected={tab === key} aria-controls={tab === key ? `radar-panel-${key}` : undefined} tabIndex={tab === key ? 0 : -1} className={`tab ${tab === key ? 'active' : ''}`} onKeyDown={(event) => {
          const delta = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
          if (!delta) return;
          event.preventDefault();
          const nextKey = all[(index + delta + all.length) % all.length];
          setTab(nextKey);
          if (nextKey === 'original') void loadDocument();
          globalThis.document.getElementById(`radar-tab-${nextKey}`)?.focus();
        }} onClick={() => { setTab(key); if (key === 'original') void loadDocument(); }}>{key === 'personal' ? <Icon name="lock" size={11} /> : null}{labels[key]}{key === 'team' && analysis ? <span className="tab-count">v{analysis.version}</span> : null}{key === 'personal' && notes.length ? <span className="tab-count">{notes.length}</span> : null}{key === 'attachments' && attachments.length ? <span className="tab-count">{attachments.length}</span> : null}</button>;
      })}</div>
      {tab === 'team' ? <div role="tabpanel" id="radar-panel-team" aria-labelledby="radar-tab-team"><TeamReport item={item} analysis={analysis} progress={activeAnalysis} busy={busy} actions={actions} feedbackSent={feedbackSent} onFeedback={(worthwhile) => { setFeedbackSent(worthwhile ? 'yes' : 'no'); actions.feedback(item, worthwhile); }} /></div> : null}
      {tab === 'personal' ? <div role="tabpanel" id="radar-panel-personal" aria-labelledby="radar-tab-personal"><section className="personal-wrap">{staleNotes.length ? <div className="state-banner offline" role="status">部分批注基于旧版详评，未自动合并。</div> : null}<div className="personal-editor"><h3>我的补充 / 修改</h3><textarea aria-label="我的补充" value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="记录判断、需要确认的点…" /><input aria-label="批注定位" value={anchor} onChange={(event) => setAnchor(event.target.value)} placeholder="批注定位（选填）" /><div className="pe-actions"><span>{notes.length} 条批注 · 仅保存在本机</span><button className="btn primary small" disabled={!draft.trim() || busy} onClick={() => void save()}>{editing ? '更新' : '保存'}</button>{editing ? <button className="btn small" onClick={() => { setEditing(null); setDraft(''); }}>取消</button> : null}</div></div><div><div className="section-head"><h3>我的批注</h3><span className="local-tag"><Icon name="lock" size={10} /></span></div>{notes.length ? <div className="note-list">{notes.map((note) => <div className="note-card" key={note.id}><div className="nc-head"><span className="nc-anchor">{note.anchor || '全文补充'}</span><span className="local-tag"><Icon name="lock" size={10} /></span><button className="icon-btn" aria-label="编辑" onClick={() => { setEditing(note.id); setDraft(note.text); setAnchor(note.anchor ?? ''); }}><Icon name="edit" size={13} /></button><button className="icon-btn" aria-label="删除" disabled={busy} onClick={() => setConfirming({ title: '删除批注', body: '批注只保存在本机，删除后无法恢复。', confirmLabel: '删除', run: () => actions.deleteNote(item, note.id) })}><Icon name="trash" size={13} /></button></div><div className="nc-text">{note.text}</div><div className="nc-meta">{formatWhen(note.createdAt)} · 基于 v{note.basedOn}</div></div>)}</div> : <div className="empty-state"><span className="empty-icon"><Icon name="edit" /></span><h3>还没有批注</h3></div>}</div></section></div> : null}
      {tab === 'original' ? <div role="tabpanel" id="radar-panel-original" aria-labelledby="radar-tab-original">{privateItem ? null : loading ? <Loading label="正在读取招标原文…" /> : document ? <div className="doc-paper"><h2>{item.title}</h2><div className="doc-meta">{item.buyer} · {item.region} · {item.deadline}</div>{document.pages.map((page) => <section key={page.page}><h4>第 {page.page} 页</h4><p>{page.text}</p></section>)}</div> : <div className="empty-state"><h3>招标原文</h3><button className="btn" onClick={() => void loadDocument()}>读取原文</button></div>}</div> : null}
      {tab === 'attachments' ? <div role="tabpanel" id="radar-panel-attachments" aria-labelledby="radar-tab-attachments">{attachments.length ? <section className="attach-list"><p className="attach-hint">{privateItem ? '文件已随商机保存到本机；可直接打开，无需先下载。' : '团队附件首次打开会读取一次，小于 2 MB 的文件随后缓存在本机。'}</p>{attachments.map((file) => {
        const name = file.name;
        const local = privateItem;
        return <AttachmentRow key={file.id} name={name} size={file.size} meta={local ? '本地附件' : parseStatusLabel('parseStatus' in file ? file.parseStatus : undefined)} kind={previewKindOf(name, 'contentType' in file ? file.contentType : file.type)} local={local}
          busy={busy || fileBusy}
          reading={fileBusyId === file.id}
          onPreview={() => openPreview(file.id)}
          onOpen={() => void withFiles(file.id, () => actions.openAttachment(item, file.id))}
          onSave={() => void withFiles(file.id, () => actions.saveAttachment(item, file.id))}
        />;
      })}</section> : <div className="empty-state"><span className="empty-icon"><Icon name="paperclip" /></span><h3>{privateItem ? '还没有本地附件' : '这条商机还没有附件'}</h3></div>}</div> : null}
      {tab === 'timeline' ? <div role="tabpanel" id="radar-panel-timeline" aria-labelledby="radar-tab-timeline">{loading ? <Loading /> : <section>{privateItem ? item.timeline.length ? <Timeline items={item.timeline} /> : <div className="empty-state"><h3>还没有本地时间线</h3></div> : timeline.length ? <Timeline items={timeline} /> : <div className="empty-state"><h3>还没有时间线</h3></div>}</section>}</div> : null}
      {tab === 'cases' ? <div role="tabpanel" id="radar-panel-cases" aria-labelledby="radar-tab-cases">{loading ? <Loading /> : cases.length ? <div className="case-grid">{cases.map((row) => <div className="case-card" key={row.id}><div className="case-top"><span className="case-title">{row.title}</span><span className="case-fit">{Math.round(row.similarity * 100)}%</span></div><div className="case-meta">{row.summary}</div>{row.sourceUrl ? <a href={row.sourceUrl} target="_blank" rel="noreferrer">打开出处<Icon name="external" size={11} /></a> : null}</div>)}</div> : <div className="empty-state"><h3>还没有相似案例</h3></div>}</div> : null}
    </div></article>
    {preview ? <Layer title={preview.name} onClose={() => setPreview(null)} wide><div className="attach-preview">{<DocumentPreview kind={preview.kind} bytes={preview.bytes} />}</div></Layer> : null}
    {confirming ? <ConfirmModal title={confirming.title} confirmLabel={confirming.confirmLabel} busy={busy} onClose={() => setConfirming(null)} onConfirm={() => { const run = confirming.run; setConfirming(null); void run(); }}><p>{confirming.body}</p></ConfirmModal> : null}
  </div>;
}
function TeamReport({ item, analysis, progress, busy, actions, feedbackSent, onFeedback }: { item: Opportunity; analysis: Analysis | null; progress: AnalysisProgress | null; busy: boolean; actions: DetailActions; feedbackSent?: 'yes' | 'no' | null; onFeedback?(worthwhile: boolean): void }) {
  if (isPrivate(item)) return <div className="empty-report"><span className="er-icon"><Icon name="user" size={24} /></span><h2>共享后可生成团队详评</h2><button className="btn primary" onClick={() => actions.share(item)} disabled={busy}>共享给团队</button></div>;
  if (progress?.status === 'failed') return <div className="state-banner error" role="alert">{progress.error?.message ?? '团队详评生成失败'}<button className="btn small" onClick={() => actions.generate(item)}>重试</button></div>;
  if (progress?.status === 'cancelled') return <div className="state-banner offline">团队详评已取消<button className="btn small" onClick={() => actions.generate(item)}>重新生成</button></div>;
  if (progress) return <div className="progress-card"><div className="progress-head"><h2>正在生成团队详评</h2><span className="badge blue">{Math.round(progress.progress)}%</span></div><div className="progress-steps">{['读取招标文件', '匹配产品与资质', '检索相似案例', '生成报告'].map((label, index) => <div className={`step ${progress.progress >= (index + 1) * 25 ? 'done' : ''}`} key={label}><span className="step-dot">{progress.progress >= (index + 1) * 25 ? <Icon name="check" size={10} /> : index + 1}</span>{label}</div>)}</div><div className="progress-bar"><div className="progress-fill" style={{ width: `${progress.progress}%` }} /></div>{progress.message ? <p className="muted">{progress.message}</p> : null}<button className="btn small" onClick={() => actions.cancel(progress.analysisId)}>取消</button></div>;
  if (!analysis) return <div className="empty-report"><span className="er-icon"><Icon name="spark" size={24} /></span><h2>还没有团队详评</h2><button className="btn primary" disabled={busy} onClick={() => actions.generate(item)}>生成团队详评</button><div className="er-meta">约 1–3 分钟 · 生成前确认额度与成本</div></div>;
  return <div className="team-report">{analysis.sections.map((section) => <section className="report-section" key={section.number}><div className="section-head"><span className="section-num">{section.number}</span><h3>{section.title}</h3></div><Markdown text={section.markdown} />{section.citations.length ? <div className="citation-list">{section.citations.map((id) => { const citation = analysis.citations.find((entry) => entry.id === id); return citation ? <div className="citation" key={id}><span className="c-type">{citation.kind}</span><span>{citation.title} {citation.locator}</span></div> : null; })}</div> : null}</section>)}<div className="feedback-strip"><span>{feedbackSent ? '已反馈，感谢' : '这条详评对你有用吗'}</span><button className="btn small" disabled={busy || Boolean(feedbackSent)} onClick={() => onFeedback ? onFeedback(true) : actions.feedback(item, true)}>值得</button><button className="btn small ghost" disabled={busy || Boolean(feedbackSent)} onClick={() => onFeedback ? onFeedback(false) : actions.feedback(item, false)}>不值得</button></div></div>;
}
