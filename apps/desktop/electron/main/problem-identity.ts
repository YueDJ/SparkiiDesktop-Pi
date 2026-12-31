/**
 * 问题身份（诊断包与 ErrorStore 的唯一身份函数；纯函数，无 Electron/DB 依赖）。
 *
 * fingerprint = sha256(canonical(v1 | component | errorCode | normalizeMessageTemplate(message)))
 * 只包含稳定结构化输入：绝不纳入 stackTop、函数名、行号、绝对路径、文件名、
 * 会话/请求 ID、时间戳或数字等动态内容，因此跨构建/跨版本稳定。
 * 给用户的问题编号由 problemCodeOf(fingerprint) / resolveProblemCodes(all) 纯函数派生，不落库。
 */
import { createHash } from 'node:crypto';
import { CREDENTIAL_SHAPES } from '../../shared/diagnostics/privacy-rules.mjs';

export const PROBLEM_IDENTITY_VERSION = 1;
export const PROBLEM_TEMPLATE_MAX_LENGTH = 512;
export const PROBLEM_CODE_BASE_LENGTH = 12;
export const PROBLEM_CODE_COLLISION_LENGTH = 16;
export const PROBLEM_CODE_RE = /^E-(?:[0-9A-F]{12}|[0-9A-F]{16})$/;
export const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

export type Component =
  | 'unknown'
  | 'ui'
  | 'agent-host'
  | 'agent'
  | 'main'
  | 'renderer'
  | 'document-parse'
  | 'settings'
  | 'contract-export'
  | 'contract-review'
  | 'memory'
  | 'approval-gate'
  | 'approval'
  | 'bid-import'
  | 'platform-session'
  | 'platform'
  | 'update'
  | 'runtime'
  | 'knowledge-scrub'
  | 'knowledge'
  | 'workflow';

export interface ProblemIdentityInput {
  component: string;
  errorCode: string;
  message: string;
}

export interface ProblemIdentity {
  fingerprint: string;
  problemCode: string;
  component: Component;
  errorCode: string;
  messageTemplate: string;
  /** 兼容别名：等于 messageTemplate。 */
  template: string;
  canonical: string;
}

export interface SourceIdentity {
  component: Component;
  errorCode: string;
}

const COMPONENTS = new Set<Component>([
  'unknown', 'ui', 'agent-host', 'agent', 'main', 'renderer', 'document-parse', 'settings',
  'contract-export', 'contract-review', 'memory', 'approval-gate', 'approval', 'bid-import',
  'platform-session', 'platform', 'update', 'runtime', 'knowledge-scrub', 'knowledge', 'workflow',
]);

function asComponent(value: string): Component {
  const key = String(value ?? '').trim().toLowerCase() as Component;
  return COMPONENTS.has(key) ? key : 'unknown';
}

function shortHash(value: string, length = 8): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, length).toUpperCase();
}

/** 归一化/校验错误码：小写/连字符/空格 → 稳定大写枚举；未知/超长稳定收束不丢事件。 */
export function normalizeErrorCode(errorCode: unknown): string {
  const raw = String(errorCode ?? '').trim();
  const cleaned = raw
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^[-_.]+|[-_.]+$/g, '')
    .replace(/_{2,}/g, '_')
    .toUpperCase();
  if (!cleaned) return 'UNKNOWN_ERROR';
  if (ERROR_CODE_RE.test(cleaned)) return cleaned;
  const head = cleaned.replace(/[^A-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'UNKNOWN';
  const normalized = `${head}_${shortHash(raw)}`;
  return ERROR_CODE_RE.test(normalized) ? normalized : `UNKNOWN_${shortHash(raw)}`;
}

/** source → 固定 component/errorCode 映射（不把动态 profile 显示名写进 hash）。 */
export const SOURCE_IDENTITY: Record<string, SourceIdentity> = {
  'unknown': { component: 'unknown', errorCode: 'UNKNOWN_ERROR' },
  'session-content-policy': { component: 'agent-host', errorCode: 'SESSION_CONTENT_POLICY' },
  'knowledge-scrub.open': { component: 'knowledge-scrub', errorCode: 'SCRUB_OPEN_FAILED' },
  'knowledge-scrub.sweep': { component: 'knowledge-scrub', errorCode: 'SCRUB_SWEEP_FAILED' },
  'knowledge-scrub.session': { component: 'knowledge-scrub', errorCode: 'SCRUB_SESSION_FAILED' },
  'knowledge-scrub': { component: 'knowledge-scrub', errorCode: 'SCRUB_FAILED' },
  '文档解析': { component: 'document-parse', errorCode: 'DOCUMENT_PARSE_FAILED' },
  '系统设置': { component: 'settings', errorCode: 'SETTINGS_ERROR' },
  // 真实 agent manifest displayName 与历史来源：统一映射固定 ui/AGENT_ERROR，
  // 绝不把显示名（或改名后的新显示名）哈希进 errorCode/fingerprint。
  '通用智能体': { component: 'ui', errorCode: 'AGENT_ERROR' },
  '标书写作智能体': { component: 'ui', errorCode: 'AGENT_ERROR' },
  '合同审核智能体': { component: 'ui', errorCode: 'AGENT_ERROR' },
  '企业知识问答': { component: 'ui', errorCode: 'AGENT_ERROR' },
  '财务采购审核': { component: 'ui', errorCode: 'AGENT_ERROR' },
  '招标雷达': { component: 'ui', errorCode: 'AGENT_ERROR' },
  '运行中心': { component: 'ui', errorCode: 'RUNTIME_ERROR' },
  '合同审核': { component: 'ui', errorCode: 'CONTRACT_REVIEW_ERROR' },
  'contract-export': { component: 'contract-export', errorCode: 'CONTRACT_EXPORT_ERROR' },
  'contract-review': { component: 'contract-review', errorCode: 'CONTRACT_REVIEW_ERROR' },
  'memory-preview': { component: 'memory', errorCode: 'MEMORY_PREVIEW_DROPPED' },
  'gate': { component: 'approval-gate', errorCode: 'GATE_ERROR' },
  'approval': { component: 'approval', errorCode: 'APPROVAL_ERROR' },
  'bid-import-cleanup': { component: 'bid-import', errorCode: 'BID_IMPORT_CLEANUP' },
  'platform-session.settings': { component: 'platform-session', errorCode: 'PLATFORM_SESSION_SETTINGS' },
  'platform-session.legacy-cleanup': { component: 'platform-session', errorCode: 'LEGACY_CLEANUP_FAILED' },
  'platform-session.legacy-supersede': { component: 'platform-session', errorCode: 'LEGACY_SUPERSEDE' },
  'platform-session': { component: 'platform-session', errorCode: 'PLATFORM_SESSION_ERROR' },
  'update': { component: 'update', errorCode: 'UPDATE_FAILED' },
  'renderer': { component: 'renderer', errorCode: 'RENDERER_ERROR' },
  'main': { component: 'main', errorCode: 'MAIN_ERROR' },
  'agent-host': { component: 'agent-host', errorCode: 'AGENT_HOST_ERROR' },
  'agent': { component: 'agent', errorCode: 'AGENT_ERROR' },
  'knowledge': { component: 'knowledge', errorCode: 'KNOWLEDGE_ERROR' },
  'workflow': { component: 'workflow', errorCode: 'WORKFLOW_ERROR' },
  'runtime': { component: 'runtime', errorCode: 'RUNTIME_ERROR' },
  'ui': { component: 'ui', errorCode: 'UI_ERROR' },
};

/**
 * 旧 source 的有界映射（v2.1 C-02）：
 *  - 已知 source / 真实 displayName / 旧测试 source 查固定表；
 *  - 稳定 profile slug（general/bid-writing/tender-radar/knowledge-qa 等 ASCII slug）→ agent-host/AGENT_<SLUG>；
 *  - 任意含非 ASCII（中文等）的动态显示名 → 固定 ui/AGENT_ERROR（不按显示名进 hash，改名/换语言不换编号）；
 *  - 真正未知的 ASCII/自由来源 → unknown + UNKNOWN_<8hex> 兜底。
 */
export function resolveSourceIdentity(source: string): SourceIdentity {
  const key = String(source ?? '').trim();
  if (SOURCE_IDENTITY[key]) return { ...SOURCE_IDENTITY[key] };
  if (/^[a-z][a-z0-9-]{1,48}$/.test(key)) {
    return { component: 'agent-host', errorCode: normalizeErrorCode(`AGENT_${key.replace(/-/g, '_')}`) };
  }
  // 显示名（中文/空格/大写等非 slug 形态）统一映射固定 ui/AGENT_ERROR；只对真正未知的
  // 小写 ASCII/dotted 来源保留 UNKNOWN_<8hex> 兜底。
  if (/[^a-z0-9.-]/.test(key) || /[A-Z]/.test(key)) return { component: 'ui', errorCode: 'AGENT_ERROR' };
  return { component: 'unknown', errorCode: `UNKNOWN_${shortHash(key || 'unknown')}` };
}

// 引号/路径/动态片段归一化正则（顺序敏感）。
const WINDOWS_PATH_RE = /(?:\\\\\?\\|\\\\|file:\/\/\/?)?[A-Za-z]:(?:[\\/][^\s"'`<>|，。；：）)\]}]*)+/g;
const UNC_PATH_RE = /(?:\\\\|\/\/)[^\s"'`<>|]+(?:[\\/][^\s"'`<>|]+)*/g;
const UNIX_PATH_RE = /(?:^|[\s(（:：=\[])\/(?:Users|home|root|tmp|var|opt|etc|mnt|Volumes|private|data)\/[^\s"'`<>|，。；：）)\]]*/g;
// 含空格路径：先按“到失败语义/句末定界符”跨空格吸收；再在候选内切出最早尾随叙述边界，
// 用 <PATH> 替换路径前缀并保留叙述，避免无扩展名文件名残留或把整句吞掉。
const PATH_SPACE_STOP = '(?:解析失败|读取失败|写入失败|编辑失败|打开失败|保存失败|导入失败|导出失败|处理失败|编译失败|渲染失败|加载失败|校验失败|失败|出错|错误|异常|不存在|未找到|未发现|找不到|无法|不可用|已损坏|为空|已存在|重复|超时|中断|拒绝|权限不足)';
const WINDOWS_PATH_WITH_SPACES_RE = new RegExp(String.raw`(?:\\\\\?\\|\\\\|file:\/\/\/?)?[A-Za-z]:(?:[\\/][^\r\n\x22\x27\x60<>|，。；：）)\]}]*?)(?=\s*${PATH_SPACE_STOP}|[，。；：,;!?！？)\]}）]|$)`, 'g');
const UNC_PATH_WITH_SPACES_RE = new RegExp(String.raw`(?:\\\\|\/\/)[^\\/\s\x22\x27\x60<>|]+[\\/][^\r\n\x22\x27\x60<>|，。；：）)\]}]*?(?=\s*${PATH_SPACE_STOP}|[，。；：,;!?！？)\]}）]|$)`, 'g');
const UNIX_PATH_WITH_SPACES_RE = new RegExp(String.raw`(^|[\s(（:：=\[])\/(?:Users|home|root|tmp|var|opt|etc|mnt|Volumes|private|data)\/[^\r\n\x22\x27\x60<>|，。；：）)\]}]*?(?=\s*${PATH_SPACE_STOP}|[，。；：,;!?！？)\]}）]|$)`, 'g');
// 路径候选里最早出现的尾随叙述边界（需前导空白，避免把路径里的日期/UTC 目录名误判为叙述）。
const TRAILING_NARRATIVE_RE = /\s+(?=(?:于|会话|第|sha\d*|trace|id|请(?:重试|检查|确认)|原因|详情|因为|由于)(?=\s|$|[：:，,。；;])|\d{4}[-/]\d{1,2}|\d{1,2}:\d{2}|[0-9a-f]{8}-[0-9a-f]{4})/i;
function splitTrailingNarrative(value: string): { pathPart: string; tail: string } {
  const match = TRAILING_NARRATIVE_RE.exec(value);
  if (!match) return { pathPart: value, tail: '' };
  return { pathPart: value.slice(0, match.index), tail: value.slice(match.index) };
}
const FILE_URL_WITH_EXT_RE = /\bfile:\/\/[^\r\n"'`<>，。；]*?\.(?:docx?|xlsx?|pptx?|pdf|txt|md|markdown|jsonl?|ya?ml|csv|zip|rar|7z|png|jpe?g|gif|webp|bmp|svg|log|xml|html?)\b/gi;
const FILE_URL_RE = /\bfile:\/\/[^\s"'`<>]+/gi;
const HTTP_URL_RE = /\bhttps?:\/\/[^\s"'`<>]+/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ISO_TIME_RE = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const DATE_TIME_RE = /\b\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?\b/g;
const TIME_RE = /\b\d{1,2}:\d{2}(?::\d{2})?\b/g;
const HEX_RE = /\b[0-9a-f]{8,}\b/gi;
const LONG_RANDOM_RE = /\b(?=[A-Za-z0-9_-]{24,})(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+\b/g;
const FILE_EXT_RE = /(?:^|[\s(（:：=\[【"'`「『])((?:[^\s"'`<>|，。；：（）()\[\]【】/\\]+\s+)*[^\s"'`<>|，。；：（）()\[\]【】/\\]+\.(?:docx?|xlsx?|pptx?|pdf|txt|md|markdown|jsonl?|ya?ml|csv|zip|rar|7z|png|jpe?g|gif|webp|bmp|svg|exe|msi|dll|log|xml|html?|tsx?|jsx?|mjs|cjs|py|java|go|rs|sql|db|sqlite|tmp|bak))(?=$|[\s,.;:!?，。；：！？）)\]】」』])/gi;
const FAILURE_TERMS_SRC = '(?:解析失败|读取失败|写入失败|编辑失败|打开失败|保存失败|导入失败|导出失败|处理失败|编译失败|渲染失败|加载失败|校验失败|验证失败|同步失败|上传失败|下载失败|失败|出错|错误|异常|不存在|未找到|未发现|找不到|无法读取|无法打开|无法写入|无法找到|无法访问|无法解析|无法处理|无法保存|无法删除|无法加载|打不开|读不到|写不进|不可用|已损坏|为空|已存在|重复|超时|中断|拒绝|无权限|权限不足)';
const FREE_FILENAME_BEFORE_VERB_RE = new RegExp(String.raw`(^|[\s(（:：=\[【,，;；])([^\s\x22\x27\x60<>|，。；：（）()\[\]【】/\\]+(?:\s+[^\s\x22\x27\x60<>|，。；：（）()\[\]【】/\\]+)*?)(?=(?:\s+[：:]?\s*|[：:]\s*)${FAILURE_TERMS_SRC})`, 'g');
const ACTION_FILENAME_RE = new RegExp(String.raw`(^|[\s(（:：=\[【,，;；])((?:无法)?(?:打开|读取|写入|编辑|导入|导出|解析|保存|删除|访问|查找|加载|处理|渲染|编译)\s+)(?!<(?:PATH|FILE|URL|QUOTED|REDACTED|TIME|ID|HEX|EMAIL|N)>)([^\s\x22\x27\x60<>|，。；：（）()\[\]【】/\\]+(?:\s+[^\s\x22\x27\x60<>|，。；：（）()\[\]【】/\\]+)*?)(?=\s*${FAILURE_TERMS_SRC}|[，。；,;:：]|$)`, 'gi');
const QUOTED_RE = /(["'`「『“”])([^"'`」』“”\r\n]{1,400})(["'`」』“”])/g;
const PATH_KEY_VALUE_EXT_RE = new RegExp(String.raw`\b(path|file|filename|fileName|dir|directory|cwd|root|workspace|sessionFile|backupPath)\s*[=:]\s*((?:[A-Za-z]:[\\/]|\\\\|\/\/|\/)[^\r\n\x22\x27\x60<>，。；;]*?)(?=\s*${PATH_SPACE_STOP}|[，。；：,;!?！？\r\n]|$)`, 'gi');
const FILE_KEY_VALUE_EXT_RE = new RegExp(String.raw`\b(file|filename|fileName)\s*[=:]\s*([^\r\n\x22\x27\x60<>，。；;]+?)(?=\s*${PATH_SPACE_STOP}|[，。；：,;!?！？\r\n]|$)`, 'gi');
const PATH_KEY_VALUE_RE = /\b(path|file|filename|fileName|dir|directory|cwd|root|workspace|sessionFile|backupPath)\s*[=:]\s*(?!(?:<[A-Z]+>))([^\s,;，；]+)/gi;
const NUMBER_RE = /\d+(?:\.\d+)?/g;
const MARKER_RE = /\[(?:已删除|REDACTED|removed)\]/gi;
// C-11: credential shapes are sourced from shared/diagnostics/privacy-rules.mjs
// (same regexes as Logger.scrubCredentials and verify-bundle static checks).
function sharedCredentialPattern(id: string, replacement: string): [RegExp, string] {
  const shape = CREDENTIAL_SHAPES.find((item) => item.id === id);
  if (!shape) throw new Error('credential shape missing: ' + id);
  return [new RegExp(shape.regex.source, shape.regex.flags), replacement];
}
const CREDENTIAL_PATTERNS: Array<[RegExp, string]> = [
  sharedCredentialPattern('platform-ticket', '<REDACTED>'),
  sharedCredentialPattern('bare-sk', '<REDACTED>'),
  sharedCredentialPattern('bearer', '<REDACTED>'),
  sharedCredentialPattern('assignment', '$1=<REDACTED>'),
  sharedCredentialPattern('userinfo', '<REDACTED>'),
];

/**
 * 消息归一化模板：凭据/marker/路径/文件名/URL/UUID/hex/数字/时间 → 稳定 token。
 * 模板最长 512 字符，确定性/纯函数。
 */
export function normalizeMessageTemplate(message: unknown): string {
  let text = typeof message === 'string' ? message : String(message ?? '');
  text = text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u001f\u007f]+/g, ' ');
  // 凭据形状与 PrivacyRedactions marker 先稳定映射。
  for (const [pattern, replacement] of CREDENTIAL_PATTERNS) text = text.replace(pattern, replacement);
  text = text.replace(MARKER_RE, '<REDACTED>');
  text = text.replace(/<REDACTED>/g, '\u0000REDACTED\u0000');
  text = text.replace(QUOTED_RE, (_m, open: string, _inner: string, close: string) => `${open}<QUOTED>${close}`);
  text = text.replace(FILE_URL_WITH_EXT_RE, '<URL>');
  text = text.replace(FILE_URL_RE, '<URL>');
  text = text.replace(HTTP_URL_RE, '<URL>');
  text = text.replace(EMAIL_RE, '<EMAIL>');
  text = text.replace(PATH_KEY_VALUE_EXT_RE, (_m, key: string, candidate: string) => {
    const { tail } = splitTrailingNarrative(candidate);
    return `${key}=<PATH>${tail}`;
  });
  text = text.replace(FILE_KEY_VALUE_EXT_RE, (_m, key: string, candidate: string) => {
    const { tail } = splitTrailingNarrative(candidate);
    return `${key}=<FILE>${tail}`;
  });
  text = text.replace(WINDOWS_PATH_WITH_SPACES_RE, (match) => {
    const { tail } = splitTrailingNarrative(match);
    return `<PATH>${tail}`;
  });
  text = text.replace(UNC_PATH_WITH_SPACES_RE, (match) => {
    const { tail } = splitTrailingNarrative(match);
    return `<PATH>${tail}`;
  });
  text = text.replace(UNIX_PATH_WITH_SPACES_RE, (match, prefix: string) => {
    const candidate = match.slice(prefix.length);
    const { tail } = splitTrailingNarrative(candidate);
    return `${prefix}<PATH>${tail}`;
  });
  text = text.replace(WINDOWS_PATH_RE, '<PATH>');
  text = text.replace(UNC_PATH_RE, '<PATH>');
  text = text.replace(UNIX_PATH_RE, (match) => {
    const prefix = match.startsWith('/') ? '' : match.slice(0, 1);
    return `${prefix}<PATH>`;
  });
  text = text.replace(PATH_KEY_VALUE_RE, (_m, key: string) => `${key}=<PATH>`);
  text = text.replace(ISO_TIME_RE, '<TIME>');
  text = text.replace(DATE_TIME_RE, '<TIME>');
  text = text.replace(TIME_RE, '<TIME>');
  text = text.replace(UUID_RE, '<ID>');
  text = text.replace(FREE_FILENAME_BEFORE_VERB_RE, (_m, prefix: string, file: string) => {
    const action = /^((?:无法)?(?:打开|读取|写入|编辑|导入|导出|解析|保存|删除|访问|查找|加载|处理|渲染|编译)\s+)(.+)$/.exec(file);
    return action ? `${prefix}${action[1]}<FILE>` : `${prefix}<FILE>`;
  });
  text = text.replace(ACTION_FILENAME_RE, (_m, prefix: string, action: string) => `${prefix}${action}<FILE>`);
  text = text.replace(FILE_EXT_RE, (match, file: string) => {
    const index = match.indexOf(file);
    return `${match.slice(0, index)}<FILE>`;
  });
  // 路径遇到空格时前半段先变 <PATH>，残留的 <FILE>（含空格文件名/扩展名）折回同一个路径 token。
  text = text.replace(/<PATH>(?:\s*<FILE>)+/g, '<PATH>');
  text = text.replace(HEX_RE, '<HEX>');
  text = text.replace(LONG_RANDOM_RE, '<ID>');
  text = text.replace(NUMBER_RE, '<N>');
  text = text.replace(/\u0000REDACTED\u0000/g, '<REDACTED>');
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > PROBLEM_TEMPLATE_MAX_LENGTH) {
    text = `${text.slice(0, PROBLEM_TEMPLATE_MAX_LENGTH - 1)}…`;
  }
  return text;
}

export function canonicalProblemIdentityInput(input: ProblemIdentityInput): string {
  const component = asComponent(input.component);
  const errorCode = normalizeErrorCode(input.errorCode);
  return `v${PROBLEM_IDENTITY_VERSION}|${component}|${errorCode}|${normalizeMessageTemplate(input.message)}`;
}

export function fingerprintOf(input: ProblemIdentityInput): string {
  return createHash('sha256').update(canonicalProblemIdentityInput(input), 'utf8').digest('hex');
}

/** 由 fingerprint 纯函数派生默认展示码（12 hex）；碰撞时由 resolveProblemCodes 扩到 16。 */
export function problemCodeOf(fingerprint: string, length = PROBLEM_CODE_BASE_LENGTH): string {
  const hex = String(fingerprint ?? '').toLowerCase().replace(/[^0-9a-f]/g, '');
  const size = Math.max(6, Math.min(64, Math.floor(length)));
  const source = hex.length >= size ? hex : `${hex}${'0'.repeat(size - hex.length)}`;
  return `E-${source.slice(0, size).toUpperCase()}`;
}

export function problemIdentity(input: ProblemIdentityInput): ProblemIdentity {
  const component = asComponent(input.component);
  const errorCode = normalizeErrorCode(input.errorCode);
  const messageTemplate = normalizeMessageTemplate(input.message);
  const canonical = `v${PROBLEM_IDENTITY_VERSION}|${component}|${errorCode}|${messageTemplate}`;
  const fingerprint = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return {
    fingerprint,
    problemCode: problemCodeOf(fingerprint),
    component,
    errorCode,
    messageTemplate,
    template: messageTemplate,
    canonical,
  };
}

/**
 * 全库作用域问题编号解析：默认 12 hex；同 12 位前缀有多个不同 fingerprint 的碰撞组
 * 统一扩为 16 hex（正则 ^E-(?:[0-9A-F]{12}|[0-9A-F]{16})$）。结果与输入顺序无关。
 */
export function resolveProblemCodes(allFingerprints: Iterable<string>): Map<string, string> {
  const unique = [...new Set([...allFingerprints].map((fp) => String(fp ?? '').toLowerCase()))].filter((fp) => /^[0-9a-f]{64}$/.test(fp));
  const groups = new Map<string, string[]>();
  for (const fp of unique) {
    const prefix = fp.slice(0, PROBLEM_CODE_BASE_LENGTH);
    const list = groups.get(prefix);
    if (list) list.push(fp);
    else groups.set(prefix, [fp]);
  }
  const result = new Map<string, string>();
  for (const fps of groups.values()) {
    if (fps.length === 1) {
      result.set(fps[0]!, problemCodeOf(fps[0]!, PROBLEM_CODE_BASE_LENGTH));
      continue;
    }
    // 碰撞组统一扩到 16 位；若极端 fixture 在 16 位仍碰撞，保持合法的 16 位结果（不产出 20+ 位非法码），
    // 调用方以完整 fingerprint 作为唯一键定位。
    for (const fp of fps) result.set(fp, problemCodeOf(fp, PROBLEM_CODE_COLLISION_LENGTH));
  }
  // 非 64hex 的 fingerprint 也给出确定性短码，避免调用方拿不到值。
  for (const raw of [...new Set([...allFingerprints].map((fp) => String(fp ?? '').toLowerCase()))]) {
    if (!result.has(raw) && raw) result.set(raw, problemCodeOf(raw, PROBLEM_CODE_BASE_LENGTH));
  }
  return result;
}

/** 兼容旧命名。 */
export function assignProblemCodes(fingerprints: Iterable<string>): Map<string, string> {
  return resolveProblemCodes(fingerprints);
}
