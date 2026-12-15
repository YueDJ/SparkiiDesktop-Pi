/**
 * First-writing prompt builder for bid-writing's setup confirmation.
 *
 * The prompt must describe the workspace's ACTUAL files (relative workspace
 * paths only), never a guessed fixed file list. Listing comes from the fenced
 * `workspaceList` IPC right before the prompt is sent; if listing fails we
 * degrade to a fixed instruction telling the model to use `ls`, never error or
 * invent files.
 */
import type { SparkiiApi } from '../../src/types/sparkii-api.js';

export const NO_LISTING_FALLBACK = '发送前无清单，请先用 ls 查看 input/，不要猜文件名';
export const MAX_LIST_ENTRIES = 60;
export const MAX_LIST_CHARS = 4000;

export interface WorkspaceListing {
  root: string[];
  input: string[];
  manuscript: string[];
}

export interface StartPromptListingApi {
  workspaceList?: SparkiiApi['workspaceList'];
}

const INPUT_METADATA_NAMES = new Set([
  'manifest.md',
  '来源-招标雷达.md',
  'requirements.md',
  'requirements.json',
  'notes.md',
  'note.md',
  'readme.md',
  'readme.txt',
  '说明.md',
  '备注.md',
]);

function isMetadataInputName(name: string): boolean {
  const lower = name.toLowerCase();
  if (INPUT_METADATA_NAMES.has(lower)) return true;
  // Other radar source notes (e.g. 来源-招标雷达-2.md / 来源_xxx.txt).
  if (/^来源[-_].*\.(md|txt)$/i.test(name)) return true;
  // Extensionless entries are usually directories (or empty folders), not tender files.
  if (!/\.[a-z0-9]+$/i.test(name)) return true;
  return false;
}

/** Filter reserved/hidden/index/temp entries before they reach the prompt. */
export function filterWorkspaceEntries(entries: readonly unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    if (typeof raw !== 'string') continue;
    const name = raw.trim();
    if (!name || name === '.' || name === '..') continue;
    if (name.toLowerCase() === '.sparkii') continue;
    if (name.startsWith('.')) continue; // .index, hidden temp/index files
    if (name.startsWith('~$')) continue; // Office lock/temp files
    if (/\.(tmp|temp|swp|swo|bak)$/i.test(name)) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

async function listEntries(
  api: StartPromptListingApi,
  sessionId: string,
  path: string,
): Promise<string[] | null> {
  if (typeof api?.workspaceList !== 'function') return null;
  try {
    const result = await api.workspaceList({ sessionId, path });
    if (!result || result.ok !== true || !Array.isArray(result.entries)) return null;
    return filterWorkspaceEntries(result.entries);
  } catch {
    return null;
  }
}

/**
 * Read `.` and `input/` actual entries (and optionally output/manuscript).
 * Root/input failures degrade to null; output/manuscript failure is optional.
 */
export async function collectWorkspaceListing(
  api: StartPromptListingApi,
  sessionId: string,
): Promise<WorkspaceListing | null> {
  const root = await listEntries(api, sessionId, '.');
  if (root === null) return null;
  const input = await listEntries(api, sessionId, 'input');
  if (input === null) return null;
  const manuscript = await listEntries(api, sessionId, 'output/manuscript') ?? [];
  return { root, input, manuscript };
}

function formatListing(listing: WorkspaceListing): { text: string; truncated: boolean } {
  const items: string[] = [];
  const seen = new Set<string>();
  const add = (item: string) => {
    if (seen.has(item)) return;
    seen.add(item);
    items.push(item);
  };
  for (const entry of listing.root) {
    // Root directory entries are represented by their actual children below
    // (input/..., output/manuscript/...); avoid echoing bare folder names.
    if (entry === 'input' || entry === 'output') continue;
    add(entry);
  }
  for (const entry of listing.input) add(`input/${entry}`);
  for (const entry of listing.manuscript) add(`output/manuscript/${entry}`);

  const lines: string[] = [];
  let chars = 0;
  let truncated = false;
  for (const item of items) {
    if (lines.length >= MAX_LIST_ENTRIES) {
      truncated = true;
      break;
    }
    const nextChars = chars + item.length + 3;
    if (nextChars > MAX_LIST_CHARS) {
      truncated = true;
      break;
    }
    lines.push(`- ${item}`);
    chars = nextChars;
  }
  return { text: lines.join('\n') || '（工作区尚未发现常规文件）', truncated };
}

function classifyInput(inputFiles: string[]): {
  hasFormalDocument: boolean;
  hasRequirementsMd: boolean;
  hasRequirementsJson: boolean;
  attachments: string[];
} {
  const lower = new Set(inputFiles.map((name) => name.toLowerCase()));
  const attachments = inputFiles.filter((name) => !isMetadataInputName(name));
  return {
    hasFormalDocument: attachments.length > 0,
    hasRequirementsMd: lower.has('requirements.md'),
    hasRequirementsJson: lower.has('requirements.json'),
    attachments,
  };
}

export interface StartWritingPromptInput {
  projectName: string;
  client?: string | null;
  deadline?: string | null;
  projectCode?: string | null;
  template?: string | null;
  knowledgeBaseNames: string[];
  setupReq?: string;
  listing: WorkspaceListing | null;
}

export function buildStartWritingPrompt(input: StartWritingPromptInput): string {
  const kbNames = input.knowledgeBaseNames.join('、') || '（未选）';
  const lines = [
    `请开始撰写标书项目「${input.projectName}」。`,
    `项目元信息：甲方 ${input.client?.trim() || '未填'}；截止日 ${input.deadline?.trim() || '未填'}；编号 ${input.projectCode?.trim() || '未填'}；模板 ${input.template?.trim() || '未填'}。`,
    `公司知识库：${kbNames}。`,
  ];
  const req = (input.setupReq ?? '').trim();
  if (req) lines.push(`补充需求与要求：\n${req}`);

  if (input.listing) {
    const formatted = formatListing(input.listing);
    lines.push(`发送前工作区实际清单（相对工作区根，仅列实际存在的条目）：\n${formatted.text}${formatted.truncated ? '\n…（清单已截断，请用 ls 查看完整目录）' : ''}`);
    const info = classifyInput(input.listing.input);
    if (!info.hasFormalDocument) {
      const requirementLine = info.hasRequirementsMd
        ? '当前 input/ 下无正式招标文件，但清单中存在准备阶段填写的补充需求 input/requirements.md：请阅读它，并结合上方的补充需求与要求。'
        : '当前 input/ 下无正式招标文件，也没有补充需求文件 input/requirements.md。';
      const forbiddenLine = info.hasRequirementsMd
        ? '不得引用或读取不存在的 input/招标文件.md、input/补充需求.md；不得编造评分办法、资格条件、废标条款或格式要求。'
        : '不得引用或读取不存在的 input/招标文件.md、input/requirements.md、input/补充需求.md；不得编造评分办法、资格条件、废标条款或格式要求。';
      const requirementsJsonLine = info.hasRequirementsJson
        ? '实际清单中已存在 input/requirements.json：请先读取它再按需合并修改，保留已有条目的 status/evidence，不要覆盖已有判定；新增 items 只能来自实际存在的 input/来源-招标雷达.md 中可核对的真实信息（quote/source.file 指向实际文件），缺失内容在 note 写明「待正式招标文件确认」；大纲标注「按公告/品类常规草稿，待招标文件确认」。'
        : '可基于 input/来源-招标雷达.md 中的公告元信息生成大纲草稿，大纲标注「按公告/品类常规草稿，待招标文件确认」；需要时可创建 input/requirements.json，但 items 只能来自实际存在的 input/来源-招标雷达.md 中可核对的真实信息（quote/source.file 指向实际文件），缺失内容在 note 写明「待正式招标文件确认」。';
      lines.push(requirementLine, forbiddenLine, requirementsJsonLine);
    } else {
      lines.push(
        'input/ 下存在正式招标资料（以上清单已列出实际原件与已解析的同名 .md，如存在）。请以清单为准读取实际文件，优先读同名 .md，或使用 document.read 读取原件。',
        info.hasRequirementsMd
          ? 'input/requirements.md 已存在，请一并参考其中的补充需求。'
          : '当前不存在 input/requirements.md，请勿引用或读取它。',
        '不得猜固定文件名；文件不存在就跳过并在回复中说明。',
      );
    }
    lines.push('请先 ls 查看工作区/input 或直接读取 input/manifest.md 等上列实际文件；不要直接 read 目录（input），要列目录请用 ls。');
  } else {
    lines.push(
      NO_LISTING_FALLBACK,
      '请先用 ls 查看工作区与 input/ 的实际文件再动手；不得猜文件名或引用不存在的文件（如 input/招标文件.md、input/requirements.md、input/补充需求.md）。',
      '若 input/ 只有 input/manifest.md、input/来源-招标雷达.md 而无正式招标文件，按无正式招标文件口径：可基于公告元信息生成大纲草稿，input/requirements.json 只能收录可核对条目并在 note 标注「待正式招标文件确认」，不得编造评分/资格/废标/格式条款。',
    );
  }

  lines.push(
    '请先阅读 project.json 与实际存在的 input/ 资料，根据资料制定章节大纲，把大纲写入 project.json 的 chapters 字段（稳定 id + 标题 + file 文件名，保留其它字段不变），然后与我讨论确认；正文按确认的大纲逐章推进。',
    '工具调用若返回 isError、拒绝访问、ENOENT 或 EISDIR，不得声称该操作已完成；请先读错误信息，用 ls 或正确路径纠正后重试；最终只报告真实成功的结果，并简要说明中途失败后重试的情况。',
  );
  return lines.join('\n');
}
