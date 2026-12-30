// R1 平台鉴权更新源：URL 重写、凭据注入边界、错误归类与脱敏。
//
// 硬约束：
//  - 登录态只把票发到「当前平台 origin + /api/v1/client-download/update/sparkii-updates/」；
//  - 手填源（manual）永远不带 Authorization，不把票发到静态路径 / 非平台 origin；
//  - redirect:'manual' 不跟随 3xx，绝不把票带到重定向目标；
//  - 任何错误信息 / 日志 / 审计不包含票原文。

import { createHash } from 'node:crypto';
import {
  PLATFORM_UPDATE_AUTH_PREFIX,
  type UpdateSourceKind,
} from './config.js';

export interface PlatformUpdateAuth {
  origin: string;
  /** 平台登录票（spk_...），仅在主进程内使用；绝不进 renderer/日志/审计。 */
  ticket: string;
}

export type UpdateAuthState = 'ok' | 'logged_out' | 'auth_required' | 'access_denied';

export type UpdateAuthReason = 'LOGIN_REQUIRED' | 'AUTH_REQUIRED' | 'ACCESS_DISABLED';

export const AUTH_REASONS: readonly UpdateAuthReason[] = [
  'LOGIN_REQUIRED',
  'AUTH_REQUIRED',
  'ACCESS_DISABLED',
];

export function isAuthReason(reason: string | null | undefined): reason is UpdateAuthReason {
  return reason != null && (AUTH_REASONS as readonly string[]).includes(reason);
}

export function authStateForReason(reason: string): UpdateAuthState | null {
  if (reason === 'LOGIN_REQUIRED') return 'logged_out';
  if (reason === 'AUTH_REQUIRED') return 'auth_required';
  if (reason === 'ACCESS_DISABLED') return 'access_denied';
  return null;
}

export function authFailureMessage(reason: string): string {
  if (reason === 'ACCESS_DISABLED') return '客户端更新接入已关闭，请联系管理员';
  if (reason === 'LOGIN_REQUIRED' || reason === 'AUTH_REQUIRED') return '登录平台后检查更新';
  return '操作未完成，请稍后重试';
}

/** 仅用于状态去重/会话变化比较的不可逆指纹（非票原文）。 */
export function updateAuthFingerprint(auth: PlatformUpdateAuth | null | undefined): string | null {
  if (!auth?.ticket || !auth.origin) return null;
  return createHash('sha256')
    .update(`${auth.origin}\0${auth.ticket}`)
    .digest('hex')
    .slice(0, 24);
}

/** 去掉文本里的平台票 / Bearer 头（日志、审计、错误详情的最后一道防线）。 */
export function redactUpdateSecrets(text: string): string {
  return String(text ?? '')
    .replace(/\bspk_[A-Za-z0-9._~+/=-]+/gi, '[redacted]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]');
}

export interface UpdateRequest {
  ok: true;
  url: string;
  headers?: Record<string, string>;
  /** 是否使用了平台票（供审计/测试断言；绝不把票放进返回值以外的位置）。 */
  authenticated: boolean;
  source: UpdateSourceKind;
}

export type UpdateRequestResult = UpdateRequest | { ok: false; reason: string };

function normalizeRelative(relativePath: string): string | null {
  if (typeof relativePath !== 'string') return null;
  const rel = relativePath.trim();
  if (!rel || rel.startsWith('/') || rel.includes('\\') || rel.includes('?') ||
      rel.includes('#') || rel.includes(':')) {
    return null;
  }
  const segs = rel.split('/');
  if (segs.some((seg) => seg === '' || seg === '.' || seg === '..')) return null;
  return rel;
}

function parseOrigin(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * 从“静态更新源 baseUrl + 相对路径”构造实际请求。
 *  - platform：必须是同一平台 origin；改写到鉴权镜像前缀并注入 Bearer 票；
 *  - manual：保持静态 baseUrl + 相对路径，绝不带票；
 *  - none：fail closed。
 */
export function buildUpdateRequest(
  baseUrl: string,
  relativePath: string,
  source: UpdateSourceKind | undefined,
  auth: PlatformUpdateAuth | null | undefined,
): UpdateRequestResult {
  const mode: UpdateSourceKind = source ?? 'manual';
  const rel = normalizeRelative(relativePath);
  if (!rel) return { ok: false, reason: 'INVALID_BASE_URL' };
  const baseOrigin = parseOrigin(baseUrl);
  if (!baseOrigin) return { ok: false, reason: 'INVALID_BASE_URL' };
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return { ok: false, reason: 'INVALID_BASE_URL' };
  }

  if (mode === 'platform') {
    if (!auth || !auth.ticket || !auth.ticket.startsWith('spk_')) {
      return { ok: false, reason: 'LOGIN_REQUIRED' };
    }
    const authOrigin = parseOrigin(auth.origin);
    if (!authOrigin || authOrigin !== baseOrigin) {
      // 票只允许发到当前平台 origin；settings/platform 地址不一致时 fail closed。
      return { ok: false, reason: 'AUTH_SOURCE_MISMATCH' };
    }
    let target: URL;
    try {
      target = new URL(`${PLATFORM_UPDATE_AUTH_PREFIX}${rel}`, authOrigin);
    } catch {
      return { ok: false, reason: 'INVALID_BASE_URL' };
    }
    if (target.origin !== baseOrigin || target.origin !== authOrigin ||
        !target.pathname.startsWith(PLATFORM_UPDATE_AUTH_PREFIX) ||
        target.search || target.hash) {
      return { ok: false, reason: 'INVALID_BASE_URL' };
    }
    return {
      ok: true,
      url: target.href,
      headers: { Authorization: `Bearer ${auth.ticket}` },
      authenticated: true,
      source: 'platform',
    };
  }

  if (mode === 'manual') {
    let target: URL;
    try {
      target = new URL(rel, base);
    } catch {
      return { ok: false, reason: 'INVALID_BASE_URL' };
    }
    if (target.origin !== baseOrigin || !target.pathname.startsWith(base.pathname) ||
        target.search || target.hash) {
      return { ok: false, reason: 'INVALID_BASE_URL' };
    }
    return { ok: true, url: target.href, authenticated: false, source: 'manual' };
  }

  // none：未登录且无手填源（不发起任何更新请求）。
  return { ok: false, reason: 'LOGIN_REQUIRED' };
}

/** 从静态 baseUrl + 实际目标 href 反推相对路径（updater 派生 feed 里的 artifactUrl 用）。 */
export function relativeUpdatePath(baseUrl: string, targetHref: string): string | null {
  let base: URL;
  let target: URL;
  try {
    base = new URL(baseUrl);
    target = new URL(targetHref);
  } catch {
    return null;
  }
  if (target.origin !== base.origin) return null;
  if (!target.pathname.startsWith(base.pathname)) return null;
  const rel = target.pathname.slice(base.pathname.length);
  return normalizeRelative(rel);
}

/** 带具体错误归类的请求异常（401/403/缺票）；service 据此映射状态机。 */
export class UpdateRequestError extends Error {
  constructor(
    readonly reason: string,
    message: string,
    readonly status?: number,
  ) {
    super(redactUpdateSecrets(message));
    this.name = 'UpdateRequestError';
  }
}

export function updateRequestErrorReason(err: unknown): string | null {
  if (err instanceof UpdateRequestError) return err.reason;
  if (typeof err === 'object' && err !== null) {
    const r = (err as { updateReason?: unknown }).updateReason;
    if (typeof r === 'string' && isAuthReason(r)) return r;
  }
  return null;
}

/** 根据 HTTP 状态给出统一归类；非 401/403 返回 null（由调用方按网络/退避处理）。 */
export function mapHttpAuthStatus(status: number): UpdateAuthReason | null {
  if (status === 401) return 'AUTH_REQUIRED';
  if (status === 403) return 'ACCESS_DISABLED';
  return null;
}

/** 测试/诊断用：确保对象序列化后不包含票（不修改原对象）。 */
export function redactValueForLog(value: unknown): unknown {
  if (typeof value === 'string') return redactUpdateSecrets(value);
  if (Array.isArray(value)) return value.map(redactValueForLog);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = /authorization|ticket|token/i.test(k) ? '[redacted]' : redactValueForLog(v);
    }
    return out;
  }
  return value;
}
