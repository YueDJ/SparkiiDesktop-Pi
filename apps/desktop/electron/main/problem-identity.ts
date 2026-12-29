/**
 * 问题身份（诊断包与 ErrorStore 的唯一身份函数；纯函数，无 Electron/DB 依赖）。
 *
 * fingerprint = sha256(canonical(v1 | component | errorCode | normalizeMessageTemplate(message)))
 * 只包含稳定结构化输入：绝不纳入 stackTop、函数名、行号、绝对路径、文件名、
 * 会话/请求 ID、时间戳或数字等动态内容，因此跨构建/跨版本稳定。
 * 给用户的问题编号由 problemCodeOf(fingerprint) / resolveProblemCodes(all) 纯函数派生，不落库。
 */
import { createHash } from 'node:crypto';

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
  '通用智能体': { component: 'ui', errorCode: 'AGENT_ERROR' },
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

const STABLE_SOURCE_SLUGS = new Set(Object.keys(SOURCE_IDENTITY));

/**
 * 旧 source 的有界映射：已知 source 查表；稳定 profile slug（general/bid-writing/
 * tender-radar/knowledge-qa 等，ASCII slug）落到固定 agent-host component；
 * 动态显示名/未知中文/任意自由文本落 unknown + UNKNOWN_<8hex>（不进显示明文）。
 */
export function resolveSourceIdentity(source: string): SourceIdentity {
  const key = String(source ?? '').trim();
  if (SOURCE_IDENTITY[key]) return { ...SOURCE_IDENTITY[key] };
  if (/^[a-z][a-z0-9-]{1,48}$/.test(key)) {
    return { component: 'agent-host', errorCode: normalizeErrorCode(`AGENT_${key.replace(/-/g, '_')}`) };
  }
  if (/^(?:[a-z][a-z0-9-]{1,48})$/.test(key)) return { component: 'agent-host', errorCode: normalizeErrorCode(`AGENT_${key}`) };
  return { component: 'unknown', errorCode: `UNKNOWN_${shortHash(key || 'unknown')}` };
}

// 引号/路径/动态片段归一化正则（顺序敏感）。
const WINDOWS_PATH_RE = /(?:\\\\\?\\|\\\\|file:\/\/\/?)?[A-Za-z]:(?:[\\/][^\s"'`<>|，。；：）)\]}]*)+/g;
const UNC_PATH_RE = /(?:\\\\|\/\/)[^\s"'`<>|]+(?:[\\/][^\s"'`<>|]+)*/g;
const UNIX_PATH_RE = /(?:^|[\s(（:：=\[])\/(?:Users|home|root|tmp|var|opt|etc|mnt|Volumes|private|data)\/[^\s"'`<>|，。；：）)\]]*/g;
const FILE_URL_RE = /file:\/\/[^\s"'`<>]+/gi;
const HTTP_URL_RE = /\bhttps?:\/\/[^\s"'`<>]+/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ISO_TIME_RE = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const DATE_TIME_RE = /\b\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?\b/g;
const TIME_RE = /\b\d{1,2}:\d{2}(?::\d{2})?\b/g;
const HEX_RE = /\b[0-9a-f]{8,}\b/gi;
const LONG_RANDOM_RE = /\b(?=[A-Za-z0-9_-]{24,})(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+\b/g;
const FILE_EXT_RE = /(?:^|[\s(（:：=\[【"'`「『])([^\s"'`<>|，。；：）)\]】」』/\\]+\.(?:docx?|xlsx?|pptx?|pdf|txt|md|markdown|jsonl?|ya?ml|csv|zip|rar|7z|png|jpe?g|gif|webp|bmp|svg|exe|msi|dll|log|xml|html?|tsx?|jsx?|mjs|cjs|py|java|go|rs|sql|db|sqlite|tmp|bak))(?=$|[\s,.;:!?，。；：！？）)\]】」』])/gi;
const QUOTED_RE = /(["'`「『“”])([^"'`」』“”\r\n]{1,400})(["'`」』“”])/g;
const PATH_KEY_VALUE_RE = /\b(path|file|filename|fileName|dir|directory|cwd|root|workspace|sessionFile|backupPath)\s*[=:]\s*([^\s,;，；]+)/gi;
const NUMBER_RE = /\d+(?:\.\d+)?/g;
const MARKER_RE = /\[(?:已删除|REDACTED|removed)\]/gi;
const CREDENTIAL_PATTERNS: Array<[RegExp, string]> = [
  [/\b(?:sk-spk-|spk_)[A-Za-z0-9_-]+/gi, '<REDACTED>'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, '<REDACTED>'],
  [/\b(api[_-]?key|password|passwd|secret|token|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=<REDACTED>'],
  [/[A-Za-z0-9._%+-]+:[^@\s]+@[A-Za-z0-9.-]+/g, '<REDACTED>'],
];

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, '/');
}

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
  text = text.replace(FILE_URL_RE, '<URL>');
  text = text.replace(HTTP_URL_RE, '<URL>');
  text = text.replace(EMAIL_RE, '<EMAIL>');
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
  text = text.replace(FILE_EXT_RE, (match, file: string) => {
    const index = match.indexOf(file);
    return `${match.slice(0, index)}<FILE>`;
  });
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
  for (const [prefix, fps] of groups) {
    if (fps.length === 1) {
      result.set(fps[0]!, problemCodeOf(fps[0]!, PROBLEM_CODE_BASE_LENGTH));
      continue;
    }
    // 碰撞组统一扩到 16 位；若 16 位仍碰撞（固定 fixture 极端情况）按 fingerprint 字典序加长到 20/24 仅作防御。
    let length = PROBLEM_CODE_COLLISION_LENGTH;
    while (length <= 64) {
      const buckets = new Map<string, string[]>();
      for (const fp of fps) {
        const code = problemCodeOf(fp, length);
        const bucket = buckets.get(code);
        if (bucket) bucket.push(fp);
        else buckets.set(code, [fp]);
      }
      if ([...buckets.values()].every((bucket) => bucket.length === 1)) {
        for (const [code, bucket] of buckets) result.set(bucket[0]!, code);
        break;
      }
      length += 4;
      if (length > 64) {
        for (const fp of fps) result.set(fp, problemCodeOf(fp, 64));
      }
    }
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
