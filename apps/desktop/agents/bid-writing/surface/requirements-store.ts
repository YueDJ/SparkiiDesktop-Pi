/**
 * `input/requirements.json` — 投标要求清单（评分点 / 资格 / 格式 / 截止）数据模型。
 *
 * 这是「漏项」可见化的唯一真相源：智能体把招标文件拆成逐条要求写进这份文件，
 * 工作台的只读矩阵面板读它，`requirement_check` 把 status/evidence 写回它。
 *
 * 读的一侧必须宽容：老项目没有这个文件、用户手工改坏了 JSON，都只能退回空态，
 * 不允许抛错，也不允许把解析失败当成「没有要求」而去覆盖原文件。
 */
import type { SparkiiApi, WorkspaceFileResult } from '../../../src/types/sparkii-api.js';

export type RequirementKind = 'scoring' | 'qualification' | 'format' | 'deadline' | 'other';

export type RequirementStatus = 'uncovered' | 'covered' | 'partial';

export interface RequirementItem {
  /** 稳定编号，面板行 key 与 requirement_check 匹配都用它。 */
  id: string;
  kind: RequirementKind;
  /** 要求正文（可核对的一句话，尽量保留招标文件措辞）。 */
  text: string;
  /** 原文摘录 / 页码，供人工核对来源；没有就省略，不要编造。 */
  quote?: string;
  /** 评分分值。**缺失表示招标文件未注明**，绝不以 0 代替。 */
  points?: number;
  /** 是否废标/资格性强制项。缺失同样表示未注明。 */
  mandatory?: boolean;
  /** 命中的章节 id（对应 project.json.chapters[].id）；空 = 还没挂章节。 */
  chapterId: string;
  owner: string;
  status: RequirementStatus;
  /** 覆盖证据（来自正文片段或资料），requirement_check 写回。 */
  evidence: string;
  note: string;
  /** 归一化时无法识别的额外字段，原样保留，避免写回时静默丢弃。 */
  extra?: Record<string, unknown>;
}

export interface RequirementsSource {
  file: string;
  importedAt: number;
}

export interface RequirementsFile {
  version: number;
  source: RequirementsSource;
  items: RequirementItem[];
  /** 最后一次写回时间（导入或漏项自检），面板用于显示新鲜度。 */
  updatedAt?: number;
  /** 顶层无法识别的额外字段，原样保留。 */
  extra?: Record<string, unknown>;
}

export const REQUIREMENTS_FILE = 'input/requirements.json';
export const REQUIREMENTS_VERSION = 1;

/** 读结果：ok / missing（老项目）/ corrupt（文件在但读不懂，必须保留原文件）。 */
export type RequirementsRead =
  | { state: 'ok'; data: RequirementsFile; raw: string }
  | { state: 'missing' }
  | { state: 'corrupt'; raw: string; error: string };

export const KIND_LABEL: Record<RequirementKind, string> = {
  scoring: '评分',
  qualification: '资格',
  format: '格式',
  deadline: '截止',
  other: '其它',
};

export const STATUS_LABEL: Record<RequirementStatus, string> = {
  uncovered: '未覆盖',
  covered: '已覆盖',
  partial: '部分',
};

const KINDS: RequirementKind[] = ['scoring', 'qualification', 'format', 'deadline', 'other'];
const STATUSES: RequirementStatus[] = ['uncovered', 'covered', 'partial'];
/** 已知字段名，其余键进 item.extra。 */
const KNOWN_ITEM_KEYS = new Set([
  'id', 'kind', 'text', 'quote', 'points', 'mandatory', 'chapterId', 'owner',
  'status', 'evidence', 'note', 'extra',
]);
const KNOWN_TOP_KEYS = new Set(['version', 'source', 'items', 'updatedAt', 'extra']);

function api(): SparkiiApi {
  return ((window as unknown as { sparkii?: SparkiiApi }).sparkii ?? {}) as SparkiiApi;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** "5分" / "5" / 5 都收；读不出数字 → undefined（不是 0）。 */
export function parsePoints(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : undefined;
  if (typeof value === 'string') {
    const m = value.replace(/[,，\s]/g, '').match(/-?\d+(?:\.\d+)?/);
    if (!m) return undefined;
    const n = Number(m[0]);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  }
  return undefined;
}

/** true/false 之外一律 undefined：不把"没写"读成"非强制"。 */
export function parseMandatory(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (['true', 'yes', 'y', '1', '是', '强制', '必须'].includes(v)) return true;
    if (['false', 'no', 'n', '0', '否', '非强制'].includes(v)) return false;
  }
  return undefined;
}

export function normalizeKind(value: unknown): RequirementKind {
  const v = str(value).toLowerCase();
  if ((KINDS as string[]).includes(v)) return v as RequirementKind;
  if (v.includes('评分') || v.includes('score')) return 'scoring';
  if (v.includes('资格') || v.includes('资质') || v.includes('qualif')) return 'qualification';
  if (v.includes('格式') || v.includes('目录') || v.includes('format')) return 'format';
  if (v.includes('截止') || v.includes('工期') || v.includes('deadline')) return 'deadline';
  return 'other';
}

export function normalizeStatus(value: unknown): RequirementStatus {
  const v = str(value).toLowerCase();
  if ((STATUSES as string[]).includes(v)) return v as RequirementStatus;
  if (v === 'covered' || v === 'done' || v === '已覆盖' || v === '覆盖') return 'covered';
  if (v === 'partial' || v === '部分' || v === '部分覆盖') return 'partial';
  return 'uncovered';
}

function normalizeItem(raw: unknown, index: number): RequirementItem {
  const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) if (!KNOWN_ITEM_KEYS.has(k)) extra[k] = v;
  const item: RequirementItem = {
    // 缺编号不丢条目：用序号兜底，面板仍然逐条显示（id 只是匹配键）。
    id: str(r.id) || `R-${String(index + 1).padStart(3, '0')}`,
    kind: normalizeKind(r.kind),
    text: str(r.text),
    chapterId: str(r.chapterId),
    owner: str(r.owner),
    status: normalizeStatus(r.status),
    evidence: str(r.evidence),
    note: str(r.note),
  };
  const quote = str(r.quote);
  if (quote) item.quote = quote;
  // 分值/强制性缺失时**不写字段**：面板据此显示"未注明"，写回时也不会补 0 或 false。
  const points = parsePoints(r.points);
  if (points !== undefined) item.points = points;
  const mandatory = parseMandatory(r.mandatory);
  if (mandatory !== undefined) item.mandatory = mandatory;
  if (Object.keys(extra).length) item.extra = extra;
  return item;
}

export type ParseResult =
  | { ok: true; data: RequirementsFile }
  | { ok: false; error: string };

/**
 * 宽容解析：字段级问题就地归一化，结构级问题（不是 JSON / items 不是数组）报错，
 * 由调用方呈现"无法解析、已保留原文件"。
 */
export function parseRequirements(text: string): ParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (typeof parsed !== 'object' || parsed === null) return { ok: false, error: '不是 JSON 对象' };
  const root = parsed as Record<string, unknown>;
  if (!Array.isArray(root.items)) return { ok: false, error: '缺少 items 数组' };

  const src = (typeof root.source === 'object' && root.source !== null ? root.source : {}) as Record<string, unknown>;
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(root)) if (!KNOWN_TOP_KEYS.has(k)) extra[k] = v;

  const data: RequirementsFile = {
    version: typeof root.version === 'number' && Number.isFinite(root.version) ? root.version : REQUIREMENTS_VERSION,
    source: {
      file: str(src.file) || 'input/招标文件.md',
      importedAt: typeof src.importedAt === 'number' ? src.importedAt : 0,
    },
    items: root.items.map(normalizeItem),
  };
  if (typeof root.updatedAt === 'number') data.updatedAt = root.updatedAt;
  if (Object.keys(extra).length) data.extra = extra;
  return { ok: true, data };
}

/** 稳定序列化：按键名固定顺序输出，便于 diff 与人工核对。 */
export function serializeRequirements(data: RequirementsFile): string {
  const items = data.items.map((item) => {
    const out: Record<string, unknown> = {
      id: item.id,
      kind: item.kind,
      text: item.text,
    };
    if (item.quote) out.quote = item.quote;
    if (item.points !== undefined) out.points = item.points;
    if (item.mandatory !== undefined) out.mandatory = item.mandatory;
    out.chapterId = item.chapterId;
    out.owner = item.owner;
    out.status = item.status;
    out.evidence = item.evidence;
    out.note = item.note;
    if (item.extra) Object.assign(out, item.extra);
    return out;
  });
  const out: Record<string, unknown> = {
    version: data.version,
    source: { file: data.source.file, importedAt: data.source.importedAt },
    updatedAt: data.updatedAt ?? Date.now(),
    items,
  };
  if (data.extra) Object.assign(out, data.extra);
  return `${JSON.stringify(out, null, 2)}\n`;
}

/** 读清单。没有文件 → missing；读不懂 → corrupt（原样带回 raw，供人工修复）。 */
export async function readRequirements(sessionId: string): Promise<RequirementsRead> {
  const r: WorkspaceFileResult = await api().workspaceRead({ sessionId, path: REQUIREMENTS_FILE });
  if (!r.ok || typeof r.content !== 'string' || !r.content.trim()) return { state: 'missing' };
  const parsed = parseRequirements(r.content);
  return parsed.ok
    ? { state: 'ok', data: parsed.data, raw: r.content }
    : { state: 'corrupt', raw: r.content, error: parsed.error };
}

/** 写清单（agents 侧的落盘路径：必须写文件，不许只回聊天）。 */
export async function writeRequirements(sessionId: string, data: RequirementsFile): Promise<boolean> {
  const next: RequirementsFile = { ...data, updatedAt: Date.now() };
  const r: WorkspaceFileResult = await api().workspaceWrite({
    sessionId,
    path: REQUIREMENTS_FILE,
    content: serializeRequirements(next),
  });
  return r.ok;
}

/** requirement_check 的一条判定。 */
export interface CoverageCheck {
  /** 优先按 id 匹配；没有 id 时按 requirement 正文匹配。 */
  id?: string;
  requirement?: string;
  covered?: boolean;
  status?: string;
  evidence?: string;
  chapterId?: string | null;
  note?: string;
}

export interface ApplyCoverageResult {
  data: RequirementsFile;
  updated: RequirementItem[];
  /** 没有匹配到任何条目的判定 —— 交回调用方，不静默吞掉。 */
  unmatched: CoverageCheck[];
}

function sameText(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/[\s，。、；：:;,.!?！？"“”'']/g, '');
  return norm(a) === norm(b);
}

/**
 * 把漏项自检结果写回条目：status/evidence（以及章节绑定），保留其它字段。
 * 只认 id 与正文精确匹配；匹配不上的一律进 unmatched，绝不新建条目。
 */
export function applyCoverage(data: RequirementsFile, checks: CoverageCheck[]): ApplyCoverageResult {
  const items = data.items.map((item) => ({ ...item }));
  const byId = new Map(items.map((item) => [item.id, item]));
  const updated: RequirementItem[] = [];
  const unmatched: CoverageCheck[] = [];
  for (const check of checks) {
    const id = str(check.id);
    const target = (id ? byId.get(id) : undefined)
      ?? items.find((item) => item.text && check.requirement && sameText(item.text, check.requirement));
    if (!target) { unmatched.push(check); continue; }
    const nextStatus = check.status !== undefined
      ? normalizeStatus(check.status)
      : check.covered === true ? 'covered' : check.covered === false ? 'uncovered' : undefined;
    if (nextStatus && target.status !== nextStatus) {
      target.status = nextStatus;
      updated.push(target);
    }
    const evidence = str(check.evidence);
    if (evidence && target.evidence !== evidence) {
      target.evidence = evidence;
      if (!updated.includes(target)) updated.push(target);
    }
    const chapterId = str(check.chapterId);
    if (chapterId && !target.chapterId) {
      target.chapterId = chapterId;
      if (!updated.includes(target)) updated.push(target);
    }
    const note = str(check.note);
    if (note) {
      target.note = note;
      if (!updated.includes(target)) updated.push(target);
    }
  }
  return { data: { ...data, items }, updated, unmatched };
}

export interface RequirementCounts {
  total: number;
  covered: number;
  partial: number;
  uncovered: number;
  points: number;
}

export function countRequirements(items: RequirementItem[]): RequirementCounts {
  const counts: RequirementCounts = { total: items.length, covered: 0, partial: 0, uncovered: 0, points: 0 };
  for (const item of items) {
    counts[item.status] += 1;
    if (item.points !== undefined) counts.points += item.points;
  }
  return counts;
}

/** 筛选：只看未覆盖（未覆盖 + 部分覆盖 —— 部分覆盖也是漏项）。 */
export function filterRequirements(items: RequirementItem[], onlyUncovered: boolean): RequirementItem[] {
  return onlyUncovered ? items.filter((item) => item.status !== 'covered') : items;
}

/** 分值呈现：缺失显示"未注明"，绝不显示 0 分。 */
export function formatPoints(points: number | undefined): string {
  return points === undefined ? '未注明' : `${points} 分`;
}

/** 强制性呈现：缺失显示"未注明"。 */
export function formatMandatory(mandatory: boolean | undefined): string {
  if (mandatory === undefined) return '未注明';
  return mandatory ? '强制' : '非强制';
}
