/**
 * In-memory projection of what the tender-radar surface currently shows.
 *
 * The renderer pushes a bounded, serializable description of its own React state
 * (scope, filters, visible rows, selected row, UI flags) several times a second at
 * most. `radar.view.get` serves a *sanitized* copy of that projection to the model,
 * so the model can "look at the screen" without any context-pack injection into the
 * user message.
 *
 * Trust model: the renderer is semi-trusted. Main rebuilds the payload field by
 * field, re-reads the persisted privacy flags from the local store, and drops every
 * private row when the user has not enabled "我的商机". Nothing here touches the
 * radar service or the network.
 */
import { redactContactData } from '@sparkii/connectors';

export interface TenderRadarPrivacyFlags {
  privateModelAllowed: boolean;
  personalContextAllowed: boolean;
}

export interface SanitizedViewOpportunity {
  id: string;
  title: string;
  buyer?: string;
  region?: string;
  category?: string;
  budget?: number;
  deadline?: string;
  score?: number;
  band?: string;
  hasDetail: boolean;
  private?: true;
}

export interface SanitizedViewSnapshot {
  available: true;
  revision: number;
  capturedAt: string;
  ageMs: number;
  scope: 'all' | 'team' | 'private';
  /** 用户选的“这一轮对话带什么上下文”。'none' = 用户明说不给，不是快照缺失。 */
  contextMode: 'tender' | 'list' | 'none';
  filters: { q?: string; category?: string; region?: string; band?: string; status?: string; urgent?: boolean; hasDetail?: boolean; sort?: string };
  counts: { visible: number; total: number; strong: number; dueWithin7d: number; following: number };
  visible: SanitizedViewOpportunity[];
  hiddenPrivateItems: number;
  truncated: boolean;
  selected: (SanitizedViewOpportunity & {
    analysisVersion?: number;
    analysisStatus?: string;
    followUpStatus?: string;
    attachments?: number;
    tab?: string;
  }) | null;
  ui: { view: 'list' | 'detail'; offline: boolean; mode: 'mock' | 'live' | null; detailError?: string; chatOpen: boolean };
  privacy: TenderRadarPrivacyFlags;
}

const TTL_MS = 10 * 60_000;
const MAX_OWNERS = 64;
const MAX_SNAPSHOT_BYTES = 64 * 1024;
const MAX_VISIBLE = 30;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const DEADLINE = /^20\d{2}-\d{2}-\d{2}$/;
const BANDS = new Set(['strong', 'follow', 'watch', 'reject', 'excluded']);
const SCOPES = new Set(['all', 'team', 'private']);
const CONTEXT_MODES = new Set(['tender', 'list', 'none']);
const SORTS = new Set(['recommended', 'latest', 'deadline', 'score', 'budget']);
const FOLLOW_UP = new Set(['new', 'viewed', 'ignored', 'following', 'following-team', 'won', 'lost', 'paused']);
const ANALYSIS_STATUS = new Set(['queued', 'running', 'succeeded', 'failed', 'cancelled']);
const TABS = new Set(['team', 'personal', 'original', 'attachments', 'timeline', 'cases']);

const failure = (code: string, message: string) => ({ ok: false as const, error: { code, message } });
const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

function clipped(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const redacted = redactContactData(value).trim();
  if (!redacted) return undefined;
  return redacted.length > max ? `${redacted.slice(0, max)}…` : redacted;
}

function count(value: unknown, max = 100_000): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(Math.floor(value), max) : undefined;
}

function visibleFlag(value: unknown): true | undefined {
  return value === true ? true : undefined;
}

function sanitizeOpportunity(input: unknown): SanitizedViewOpportunity | null {
  const value = object(input);
  if (!value || typeof value.id !== 'string' || !ID.test(value.id)) return null;
  const title = clipped(value.title, 160);
  if (!title) return null;
  const item: SanitizedViewOpportunity = { id: value.id, title, hasDetail: value.hasDetail === true };
  const buyer = clipped(value.buyer, 80);
  const region = clipped(value.region, 40);
  const category = clipped(value.category, 40);
  if (buyer) item.buyer = buyer;
  if (region) item.region = region;
  if (category) item.category = category;
  const budget = count(value.budget, 10 ** 12);
  if (budget !== undefined) item.budget = budget;
  if (typeof value.deadline === 'string' && DEADLINE.test(value.deadline)) item.deadline = value.deadline;
  const score = count(value.score, 100);
  if (score !== undefined) item.score = score;
  if (typeof value.band === 'string' && BANDS.has(value.band)) item.band = value.band;
  if (visibleFlag(value.private)) item.private = true;
  return item;
}

/**
 * Rebuild a bounded snapshot from renderer input. Returns null when the input is not
 * a snapshot at all; individual rows that fail validation are dropped.
 *
 * `privateIds` is main's own list of local private opportunity ids (read from the
 * persisted store). It is authoritative: a row is treated as private when the
 * renderer flags it OR its id is in that list, so a renderer that forgets the flag
 * cannot smuggle a private opportunity into the model context.
 */
export function sanitizeViewSnapshot(
  input: unknown,
  privacy: TenderRadarPrivacyFlags,
  meta: { revision: number; capturedAt: number; now?: number } = { revision: 0, capturedAt: Date.now() },
  privateIds: ReadonlySet<string> = new Set(),
): SanitizedViewSnapshot | null {
  const value = object(input);
  if (!value) return null;
  // 'none' 是用户“不想给上下文”：主进程不信渲染进程“我已经清空了”的自述，行与筛选一律扔掉，
  // 只留 contextMode 与计数（模型要能区分“用户不给”和“拿不到快照”）。缺字段时按旧快照读作 'list'。
  const contextMode: SanitizedViewSnapshot['contextMode'] = typeof value.contextMode === 'string' && CONTEXT_MODES.has(value.contextMode)
    ? value.contextMode as SanitizedViewSnapshot['contextMode']
    : 'list';
  const noContext = contextMode === 'none';
  const sourceVisible = Array.isArray(value.visible) ? value.visible : [];
  const allowed: SanitizedViewOpportunity[] = [];
  let hiddenPrivateItems = 0;
  for (const entry of sourceVisible) {
    const item = sanitizeOpportunity(entry);
    if (!item) continue;
    const isPrivate = item.private === true || privateIds.has(item.id);
    if (isPrivate && !privacy.privateModelAllowed) { hiddenPrivateItems += 1; continue; }
    allowed.push(isPrivate ? { ...item, private: true } : item);
  }
  const truncated = allowed.length > MAX_VISIBLE;
  const visible = allowed.slice(0, MAX_VISIBLE);

  let selected: SanitizedViewSnapshot['selected'] = null;
  const rawSelected = object(value.selected);
  if (rawSelected && !noContext) {
    const base = sanitizeOpportunity(rawSelected);
    const isPrivate = base ? base.private === true || privateIds.has(base.id) : false;
    if (base && (!isPrivate || privacy.privateModelAllowed)) {
      selected = { ...(isPrivate ? { ...base, private: true as const } : base) };
      const version = count(rawSelected.analysisVersion, 100_000);
      if (version !== undefined) selected.analysisVersion = version;
      if (typeof rawSelected.analysisStatus === 'string' && ANALYSIS_STATUS.has(rawSelected.analysisStatus)) selected.analysisStatus = rawSelected.analysisStatus;
      if (typeof rawSelected.followUpStatus === 'string' && FOLLOW_UP.has(rawSelected.followUpStatus)) selected.followUpStatus = rawSelected.followUpStatus;
      const attachments = count(rawSelected.attachments, 1000);
      if (attachments !== undefined) selected.attachments = attachments;
      if (typeof rawSelected.tab === 'string' && TABS.has(rawSelected.tab)) selected.tab = rawSelected.tab;
    } else if (base) {
      hiddenPrivateItems += 1;
    }
  }

  const rendererHidden = count(value.hiddenPrivateItems, 100_000) ?? 0;
  const hiddenTotal = Math.max(hiddenPrivateItems, rendererHidden);
  const rawCounts = object(value.counts) ?? {};
  // Private-only scopes carry no team aggregates; with the switch off the caller may
  // only be looking at "我的", and even a count is business metadata.
  const rawFilters = object(value.filters) ?? {};
  const rawUi = object(value.ui) ?? {};
  const filters: SanitizedViewSnapshot['filters'] = {};
  for (const key of noContext ? [] as const : ['q', 'category', 'region', 'band', 'status'] as const) {
    const text = clipped(rawFilters[key], key === 'q' ? 60 : 40);
    if (text) filters[key] = text;
  }
  if (!noContext) {
    if (typeof rawFilters.urgent === 'boolean') filters.urgent = rawFilters.urgent;
    if (typeof rawFilters.hasDetail === 'boolean') filters.hasDetail = rawFilters.hasDetail;
    if (typeof rawFilters.sort === 'string' && SORTS.has(rawFilters.sort)) filters.sort = rawFilters.sort;
  }

  const ui: SanitizedViewSnapshot['ui'] = {
    view: rawUi.view === 'detail' ? 'detail' : 'list',
    offline: rawUi.offline === true,
    mode: rawUi.mode === 'mock' || rawUi.mode === 'live' ? rawUi.mode : null,
    chatOpen: rawUi.chatOpen === true,
  };
  const detailError = clipped(rawUi.detailError, 160);
  if (detailError) ui.detailError = detailError;

  const privateScopeHidden = !privacy.privateModelAllowed && (value.scope === 'private');
  return {
    available: true,
    revision: meta.revision,
    capturedAt: new Date(meta.capturedAt).toISOString(),
    ageMs: Math.max(0, (meta.now ?? Date.now()) - meta.capturedAt),
    scope: typeof value.scope === 'string' && SCOPES.has(value.scope) ? value.scope as SanitizedViewSnapshot['scope'] : 'all',
    contextMode,
    filters,
    // 计数不是行内容：'none' 也照留，否则模型会把“切到不带上下文”读成“列表空了”。
    counts: privateScopeHidden ? ZERO_COUNTS : clampedCounts(rawCounts, noContext ? [] : visible, noContext ? 0 : hiddenTotal),
    visible: noContext ? [] : visible,
    hiddenPrivateItems: noContext ? 0 : hiddenTotal,
    truncated: noContext ? false : truncated,
    selected: noContext ? null : selected,
    ui,
    // Echo main's persisted flags, never the renderer's claim.
    privacy: { privateModelAllowed: privacy.privateModelAllowed, personalContextAllowed: privacy.personalContextAllowed },
  };
}

const ZERO_COUNTS = { visible: 0, total: 0, strong: 0, dueWithin7d: 0, following: 0 } as const;

function clampedCounts(raw: Record<string, unknown>, visible: SanitizedViewOpportunity[], hidden: number): SanitizedViewSnapshot['counts'] {
  const total = count(raw.total) ?? visible.length + hidden;
  const clamp = (value: number) => Math.max(0, Math.min(value, total));
  return {
    visible: clamp(count(raw.visible) ?? visible.length + hidden),
    total,
    strong: clamp(count(raw.strong) ?? 0),
    dueWithin7d: clamp(count(raw.dueWithin7d) ?? 0),
    following: clamp(count(raw.following) ?? 0),
  };
}

interface Entry { snapshot: unknown; revision: number; capturedAt: number; principalId: string }

/** Per-session projection store. Ephemeral by design: never persisted to disk. */
export class TenderRadarViewSnapshots {
  private readonly entries = new Map<string, Entry>();
  private revision = 0;

  set(owner: string, snapshot: unknown, principalId = ''): { ok: true; revision: number } | { ok: false; error: { code: string; message: string } } {
    if (typeof owner !== 'string' || !owner.startsWith('session:')) {
      return failure('PRINCIPAL_DENIED', 'view snapshots require a registered desktop session');
    }
    if (!object(snapshot)) return failure('INVALID_ARGS', 'invalid view snapshot');
    let size = 0;
    try { size = Buffer.byteLength(JSON.stringify(snapshot), 'utf8'); } catch { return failure('INVALID_ARGS', 'invalid view snapshot'); }
    if (size > MAX_SNAPSHOT_BYTES) return failure('INVALID_ARGS', 'view snapshot is too large');
    this.prune();
    this.revision += 1;
    this.entries.set(owner, { snapshot, revision: this.revision, capturedAt: Date.now(), principalId });
    return { ok: true, revision: this.revision };
  }

  get(owner: string): Entry | undefined {
    const entry = this.entries.get(owner);
    if (!entry) return undefined;
    if (Date.now() - entry.capturedAt > TTL_MS) {
      this.entries.delete(owner);
      return undefined;
    }
    return entry;
  }

  clear(owner: string): void {
    this.entries.delete(owner);
  }

  /** Drop every projection for one desktop user (privacy tightened), leaving other windows alone. */
  clearPrincipal(principalId: string): void {
    for (const [owner, entry] of this.entries) {
      if (!principalId || entry.principalId === principalId) this.entries.delete(owner);
    }
  }

  clearAll(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  private prune(): void {
    const now = Date.now();
    for (const [owner, entry] of this.entries) {
      if (now - entry.capturedAt > TTL_MS) this.entries.delete(owner);
    }
    while (this.entries.size >= MAX_OWNERS) {
      const oldest = [...this.entries.entries()].sort((a, b) => a[1].capturedAt - b[1].capturedAt)[0];
      if (!oldest) break;
      this.entries.delete(oldest[0]);
    }
  }
}
