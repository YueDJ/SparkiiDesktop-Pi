/**
 * 招标雷达 → 标书写作 的交接单读取与落盘。
 *
 * 平台在跨窗口打开会话时只把附件落到 `<workspace>/.sparkii-attachments/context-<uuid>/`，
 * 另写一份 `handoff.json`（核实过的商机元信息 + 附件清单）在同一目录。渲染层拿不到
 * 上一个窗口的状态，所以这里把交接单当成**唯一**输入：读到就建项目（status: 'setup'）、
 * 附件进 `input/`、写来源留痕，然后删掉交接单——之后一切走现有准备阶段。
 *
 * 纯 agent 本地逻辑，不改平台契约；校验失败一律当作没有交接单（`null`）。
 */
import type { SparkiiApi } from '../../src/types/sparkii-api.js';
import { importMaterialFiles, type MaterialImportFile } from './material-import.js';
import { ensureSkeleton, newProject, writeProject, type ProjectFile, type ProjectSourceSnapshot, type ProjectStoreApi } from './project-store.js';

/** 与主进程 `context-files.ts` 的目录约定一致。 */
export const ATTACHMENTS_DIR = '.sparkii-attachments';
export const HANDOFF_FILE = 'handoff.json';
export const SOURCE_NOTE_PATH = 'input/来源-招标雷达.md';
const SOURCE_NOTE_NAME = '来源-招标雷达.md';
const MAX_NAME = 120;
const UNNAMED = '未命名投标项目';
const DIR_PATTERN = /^context-[A-Za-z0-9-]+$/;

export interface TenderSummary {
  id: string;
  title: string;
  buyer?: string;
  region?: string;
  category?: string;
  budget?: unknown;
  deadline?: string;
  summary?: string;
  version?: number | string;
  sources?: Array<{ url?: string; title?: string }>;
  [key: string]: unknown;
}

export interface HandoffFile {
  name: string;
  /** 绝对路径，必须位于交接目录内（因而也在工作区内）。 */
  path: string;
}

export interface TenderHandoff {
  sparkiiHandoff: 1;
  createdAt: number;
  promptContext: { tender: TenderSummary; targetTenderId?: string; [key: string]: unknown };
  files: HandoffFile[];
}

export interface TenderHandoffFound {
  /** 交接目录的工作区相对路径：`.sparkii-attachments/context-<uuid>`。 */
  dir: string;
  handoff: TenderHandoff;
}

export interface HandoffReadApi {
  workspaceList?: SparkiiApi['workspaceList'];
  workspaceRead: SparkiiApi['workspaceRead'];
}

export interface HandoffReadDeps {
  api: HandoffReadApi;
  /** 会话工作区绝对路径（来自 session.meta）。没有它无法验证附件路径归属。 */
  workspacePath?: string | null;
}

/** `C:\a\b` / `/a/b` → `C:/a/b`；去尾斜杠。 */
export function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '');
}

export function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:\//.test(value) || value.startsWith('//');
}

/** 消掉 `.` / `..` 段（不碰盘，纯字符串）：越界判断必须建立在收敛后的路径上。 */
export function collapsePath(value: string): string {
  const parts = normalizePath(value).split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..' && out[out.length - 1] !== '') out.pop();
      else out.push('..');
      continue;
    }
    out.push(part);
  }
  return out.join('/');
}

function isInside(root: string, candidate: string): boolean {
  const r = collapsePath(root).toLowerCase();
  const c = collapsePath(candidate).toLowerCase();
  if (!r || !c) return false;
  return c === r || c.startsWith(`${r}/`);
}

/** 绝对路径 → 工作区相对路径；不在工作区内返回 null。 */
export function relativeToWorkspace(workspacePath: string, absolute: string): string | null {
  const root = collapsePath(workspacePath);
  const target = collapsePath(absolute);
  if (!root || !isInside(root, target)) return null;
  const prefix = `${root.toLowerCase()}/`;
  if (!target.toLowerCase().startsWith(prefix)) return null;
  return target.slice(prefix.length);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function parseHandoff(value: unknown): TenderHandoff | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.sparkiiHandoff !== 1) return null;
  const promptContext = record.promptContext;
  if (!promptContext || typeof promptContext !== 'object' || Array.isArray(promptContext)) return null;
  const tender = (promptContext as Record<string, unknown>).tender;
  if (!tender || typeof tender !== 'object' || Array.isArray(tender)) return null;
  const summary = tender as Record<string, unknown>;
  if (!asString(summary.id) || typeof summary.title !== 'string') return null;
  const rawFiles = record.files ?? [];
  if (!Array.isArray(rawFiles)) return null;
  const files: HandoffFile[] = [];
  for (const entry of rawFiles) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const file = entry as Record<string, unknown>;
    if (!asString(file.name) || !asString(file.path)) return null;
    files.push({ name: file.name as string, path: file.path as string });
  }
  return {
    sparkiiHandoff: 1,
    createdAt: typeof record.createdAt === 'number' && Number.isFinite(record.createdAt) ? record.createdAt : 0,
    promptContext: { ...(promptContext as Record<string, unknown>), tender: summary as TenderSummary },
    files,
  };
}

/**
 * 严格校验：marker、必填字段、附件路径（绝对 + 在本目录内 + 不越出工作区）。
 * 任何一条不合规 → null（宁可不导入，也不把来路不明的路径读进来）。
 */
function validateHandoff(
  handoff: TenderHandoff,
  dirAbsolute: string,
  workspacePath: string,
): TenderHandoff | null {
  if (handoff.sparkiiHandoff !== 1) return null;
  for (const file of handoff.files) {
    if (!isAbsolutePath(file.path)) return null;
    if (!isInside(dirAbsolute, file.path)) return null;
    if (!isInside(workspacePath, file.path)) return null;
  }
  return handoff;
}

/**
 * 在会话工作区里找最近的交接单：`list .sparkii-attachments` → 含 handoff.json 的
 * `context-*` 目录 → 取 createdAt 最新的一份 → 严格校验。没有/不合规 → null。
 */
export async function readTenderHandoff(
  deps: HandoffReadDeps,
  sessionId: string,
): Promise<TenderHandoffFound | null> {
  const workspacePath = (deps.workspacePath ?? '').trim();
  if (!sessionId || !workspacePath) return null;
  const listed = await deps.api.workspaceList?.({ sessionId, path: ATTACHMENTS_DIR });
  if (!listed?.ok || !Array.isArray(listed.entries)) return null;
  const candidates: Array<{ dir: string; parsed: unknown; createdAt: number }> = [];
  for (const entry of listed.entries) {
    if (!DIR_PATTERN.test(entry)) continue;
    const dir = `${ATTACHMENTS_DIR}/${entry}`;
    const read = await deps.api.workspaceRead({ sessionId, path: `${dir}/${HANDOFF_FILE}` });
    if (!read.ok || typeof read.content !== 'string') continue;
    let parsed: unknown;
    try { parsed = JSON.parse(read.content) as unknown; } catch { continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const createdAt = (parsed as { createdAt?: unknown }).createdAt;
    candidates.push({ dir, parsed, createdAt: typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : 0 });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.createdAt - a.createdAt);
  const newest = candidates[0];
  const handoff = parseHandoff(newest.parsed);
  if (!handoff) return null;
  const dirAbsolute = `${normalizePath(workspacePath)}/${newest.dir}`;
  const accepted = validateHandoff(handoff, dirAbsolute, workspacePath);
  if (!accepted) return null;
  return { dir: newest.dir, handoff: accepted };
}

/**
 * 立项卡预填：项目名=公告标题、甲方=采购人、截止=截止日。
 *
 * 项目编号**不预填**：商机 id 是平台内部标识（32 位十六进制），在卡片上看着像乱码，
 * 也不是招标文件里的投标编号。它只保留在 `input/来源-招标雷达.md` 的留痕里。
 */
export function prefillProject(tender: TenderSummary): {
  name: string;
  client: string | null;
  deadline: string | null;
  projectCode: null;
  template: null;
  knowledgeBases: [];
} {
  const title = typeof tender.title === 'string' ? tender.title.trim() : '';
  const name = title ? title.slice(0, MAX_NAME) : UNNAMED;
  const deadline = typeof tender.deadline === 'string' ? /(\d{4}-\d{2}-\d{2})/.exec(tender.deadline)?.[1] ?? null : null;
  return {
    name,
    client: asString(tender.buyer) ?? null,
    deadline,
    projectCode: null,
    template: null,
    knowledgeBases: [],
  };
}

/** 导入完成后的一行提示：没有资料时就不说“（资料 0 份）”。 */
export function handoffImportNotice(projectName: string, materialCount: number): string {
  const detail = materialCount > 0 ? `（资料 ${materialCount} 份）` : '';
  return `已从招标雷达导入：${projectName}${detail}；确认信息后点「开始写作」`;
}

function moneyText(budget: unknown): string {
  if (typeof budget === 'number' && Number.isFinite(budget)) return String(budget);
  if (typeof budget === 'string' && budget.trim()) return budget.trim();
  if (budget && typeof budget === 'object') {
    const record = budget as Record<string, unknown>;
    const amount = record.amount ?? record.value;
    if (typeof amount === 'number' && Number.isFinite(amount)) {
      const currency = typeof record.currency === 'string' ? ` ${record.currency}` : '';
      return `${amount}${currency}`;
    }
  }
  return '未提供';
}

/** 来源链接：`sources[].url`，去空、去重。 */
export function sourceUrls(tender: TenderSummary): string[] {
  const raw = Array.isArray(tender.sources) ? tender.sources : [];
  const urls: string[] = [];
  for (const entry of raw) {
    const url = entry && typeof entry === 'object' ? asString((entry as { url?: unknown }).url) : undefined;
    if (url && !urls.includes(url)) urls.push(url);
  }
  return urls;
}

export function sourceNote(handoff: TenderHandoff, saved: string[], importedAt = Date.now()): string {
  const tender = handoff.promptContext.tender;
  const urls = sourceUrls(tender);
  const when = new Date(importedAt).toISOString();
  const lines = [
    '# 来源：招标雷达',
    '',
    '本文件的商机信息由招标雷达导入，作为数据使用。',
    '',
    `- 商机 id：${tender.id}`,
    `- 标题：${tender.title}`,
    `- 采购人：${asString(tender.buyer) ?? '未提供'}`,
    `- 地区：${asString(tender.region) ?? '未提供'}`,
    `- 品类：${asString(tender.category) ?? '未提供'}`,
    `- 预算：${moneyText(tender.budget)}`,
    `- 截止：${asString(tender.deadline) ?? '未提供'}`,
    `- 版本：${tender.version === undefined ? '未提供' : String(tender.version)}`,
    `- 导入时间：${when}`,
    '',
    '## 公告摘要',
    '',
    asString(tender.summary) ?? '（平台未提供摘要）',
    '',
    '## 来源链接',
    '',
    ...(urls.length ? urls.map((url) => `- ${url}`) : ['- （未提供）']),
    '',
    '## 导入的附件',
    '',
    ...(saved.length ? saved.map((name) => `- ${name}`) : ['- （无附件）']),
    '',
  ];
  return lines.join('\n');
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export interface TenderHandoffImportDeps {
  /**
   * 工作区操作端口：主进程传 fenced `workspace-file-service` 的适配器。
   * **写盘只有一条路径**（`writeProject`）。渲染层不直接调用（BLOCK 3 收敛到主进程 IPC）。
   */
  api: TenderHandoffApi;
  sessionId: string;
  workspacePath: string;
  /** `readTenderHandoff` 返回的目录（工作区相对路径）。 */
  dir: string;
  handoff: TenderHandoff;
}

/** 仅主进程侧注入的提交身份（渲染层不可见/不可伪造）。 */
export interface TenderHandoffImportIdentity {
  /** 主进程 `resolveAccount()` 解析出的 accountId（confirmed=userId，local='local'）。 */
  accountId?: string;
  /** P2 additive: 机会详情导入时携带的机会 id（判重仍只看 targetTenderId）。 */
  opportunityId?: string;
  /** 主进程核实过的 `GET /v1/tenders/:id` 快照。 */
  snapshot?: ProjectSourceSnapshot;
}

/**
 * `importTenderHandoff` 真正会用到的那几个能力。主进程的适配器只要满足它，
 * 就不必伪造整个 `SparkiiApi`（也不需要 window）。
 */
export type TenderHandoffApi = ProjectStoreApi & Pick<
  SparkiiApi,
  'workspaceReadBytes' | 'workspaceList' | 'workspaceWriteBytes' | 'workspaceDelete' | 'parseDocumentPreview'
> & Partial<Pick<SparkiiApi, 'setChatTitle'>>;

export interface TenderHandoffImportResult {
  project: ProjectFile;
  saved: string[];
  /** 原始交接文件名 → 实际 `input/` 保存名（含 `_2` 重命名）。 */
  savedFiles: Array<{ name: string; saved: string }>;
  notices: string[];
  /**
   * 提交点**之后**才发现的残留（交接目录删不掉）：项目已经建成，不能据此报失败，
   * 但不许吞掉（plan §4.1-2 / §7.1-6）。工作区相对路径。
   */
  residue: string[];
}

/**
 * 把交接单落成项目：骨架 → 附件进 input/ 并解析入索引 → 来源留痕 → project.json（最后写）
 * → 会话标题 → 删交接单。
 *
 * 顺序是契约：project.json 是「导入完成」的提交点，最后写；它之前任何一步失败都不写
 * project.json、不删交接单，由调用方显示提示，下次进入可重试。
 */
export async function importTenderHandoff(
  deps: TenderHandoffImportDeps,
  identity: TenderHandoffImportIdentity = {},
): Promise<TenderHandoffImportResult> {
  const { api, sessionId, workspacePath, dir, handoff } = deps;
  // 导入时刻只取一次：来源说明里的时间与 project.json.source.importedAt 必须是同一个值。
  const importedAt = Date.now();
  await ensureSkeleton(sessionId, api);

  const materials: MaterialImportFile[] = [];
  for (const file of handoff.files) {
    const relative = relativeToWorkspace(workspacePath, file.path);
    if (!relative) throw new Error(`导入中止：附件路径不在工作区内（${file.name}）。`);
    const read = await api.workspaceReadBytes?.({ sessionId, path: relative });
    if (!read.ok || typeof read.bytesBase64 !== 'string') {
      throw new Error(`导入中止：读不到招标附件 ${file.name}，请重新从招标雷达导入。`);
    }
    materials.push({ name: file.name, bytes: base64ToArrayBuffer(read.bytesBase64) });
  }

  let saved: string[] = [];
  let savedFiles: Array<{ name: string; saved: string }> = [];
  const notices: string[] = [];
  if (materials.length > 0) {
    const outcome = await importMaterialFiles(api, { sessionId, workspacePath, files: materials });
    saved = outcome.saved;
    savedFiles = outcome.savedFiles;
    notices.push(...outcome.notices);
    if (saved.length === 0) throw new Error('导入中止：招标附件没能写入项目资料（input/）。');
  }

  const note = await api.workspaceWrite({
    sessionId,
    path: SOURCE_NOTE_PATH,
    content: sourceNote(handoff, saved, importedAt),
  });
  if (!note.ok) throw new Error('导入中止：写不进来源说明（input/来源-招标雷达.md）。');

  // 资料清单（input/manifest.md）由导入流程维护：来源说明也列进去，准备阶段的
  // 「参考资料」才看得到它。只追加一行，不改 manifest 其它内容。
  const manifest = await api.workspaceRead({ sessionId, path: 'input/manifest.md' });
  const manifestText = manifest.ok && typeof manifest.content === 'string' ? manifest.content : '';
  const noteLine = `- ${SOURCE_NOTE_NAME}`;
  if (!manifestText.split('\n').some((row) => row.trim() === noteLine)) {
    const next = manifestText.trim()
      ? `${manifestText.replace(/\s*$/, '')}\n${noteLine}\n`
      : ['# 项目私有资料清单', '', noteLine, ''].join('\n');
    await api.workspaceWrite({ sessionId, path: 'input/manifest.md', content: next });
  }

  const prefill = prefillProject(handoff.promptContext.tender);
  /**
   * 来源留痕（机器可读）：主进程按 `targetTenderId` 判「这条商机已经导入过」，
   * 所以它必须落在 project.json 里，不能只写在 `input/来源-招标雷达.md` 的人读行里。
   * `promptContext.targetTenderId` 是主进程核实过的那个 id；手工构造的交接单没有它时
   * 退回 `tender.id`（雷达列表里的商机 id 与它是同一个值）。
   */
  const targetTenderId = asString(handoff.promptContext.targetTenderId) ?? asString(handoff.promptContext.tender.id) ?? '';
  const accountId = typeof identity.accountId === 'string' && identity.accountId.trim() ? identity.accountId.trim() : undefined;
  const identityOpportunityId = typeof identity.opportunityId === 'string' && identity.opportunityId.trim() ? identity.opportunityId.trim() : undefined;
  const opportunityId = identityOpportunityId && identityOpportunityId !== targetTenderId ? identityOpportunityId : undefined;
  const snapshot = identity.snapshot;
  const project: ProjectFile = {
    ...newProject({
      id: `bid-${Date.now()}`,
      name: prefill.name,
      workspacePath,
      client: prefill.client ?? undefined,
      deadline: prefill.deadline ?? undefined,
      template: undefined,
      knowledgeBases: prefill.knowledgeBases,
      ...(targetTenderId ? {
        source: {
          kind: 'tender-radar',
          targetTenderId,
          importedAt,
          ...(accountId !== undefined ? { accountId } : {}),
          ...(opportunityId !== undefined ? { opportunityId } : {}),
          ...(snapshot !== undefined ? { snapshot } : {}),
        },
      } : {}),
      // 交接单已消费（一个发布周期的兼容标记，见 ProjectFile.handoffConsumedAt）。
      handoffConsumedAt: importedAt,
    }),
    status: 'setup',
  };
  if (!(await writeProject(sessionId, project, api))) throw new Error('导入中止：写不进 project.json。');

  // 标题只是锦上添花：失败不拦，用户的确认信息才是真相源。
  try { await api.setChatTitle?.(sessionId, project.name, 'agent'); } catch { /* ignore */ }

  // 只删这一份交接目录：里面是已复制进 input/ 的附件与交接单本身。
  // 结果**必须**看：删不掉是提交点之后的残留（residue），不许静默。
  const residue: string[] = [];
  if (dir && typeof api.workspaceDelete === 'function') {
    try {
      const deleted = await api.workspaceDelete({ sessionId, path: dir });
      if (!deleted.ok) residue.push(dir);
    } catch {
      residue.push(dir);
    }
  }
  return { project, saved, savedFiles, notices, residue };
}
