// settings.update 解析、归一化、默认值与校验（契约 §5）。
// 注意：本文件本地定义 AppSettingsLike，绝不 import settings.ts（归 G4，避免循环依赖）。

import type { PublicKeyMap, UpdateSettingsPublic } from './types.js';

/** 本地结构类型：只描述 AppSettings.update 子树，不与 settings.ts 耦合。 */
export interface AppSettingsLike {
  update?: {
    baseUrl?: string;
    autoCheck?: boolean;
    checkIntervalHours?: number;
    checkOnStartup?: boolean;
    startupDelaySeconds?: number;
    checkOnNetworkResume?: boolean;
    checkOnSystemResume?: boolean;
    remindIntervalHours?: number;
    requestTimeoutMs?: number;
    autoDownload?: false;
    [key: string]: unknown;
  };
  platform?: {
    baseUrl?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/**
 * 构建期由 `build:main` 的 esbuild define 注入 `SPARKII_UPDATE_URL`。
 * 未注入（单测 / 未配置）时为空串 = 关闭自动检查，设置页可手填。
 * typeof 守卫避免未注入时 ReferenceError。
 *
 * 平台登录后更新源跟随当前登录的平台服务器：更新地址由
 * `settings.platform.baseUrl` 的 origin 派生为 `<origin>/sparkii-updates/`，
 * 换登录服务器后自动跟随，无需重新构建。未登录平台时才回落到这里
 * （`settings.update.baseUrl` 显式填写仍优先，用于手动覆盖）。
 */
export const DEFAULT_UPDATE_URL: string =
  typeof __SPARKII_UPDATE_URL__ !== 'undefined' ? (__SPARKII_UPDATE_URL__ as string) : '';

/** 构建期占位默认值（electron-builder 的 publish.url 同一口径）；运行时视为「未设置」。 */
export const PLACEHOLDER_UPDATE_URL = 'http://localhost/sparkii-updates/';

/** 平台服务器同源静态更新目录（已登录平台不再走这里；仅保留给旧版本兼容 / 过渡期）。 */
export const PLATFORM_UPDATE_PATH = '/sparkii-updates/';

/**
 * R1 鉴权镜像更新端点前缀（PlatformOwner 定稿，无别名）：
 * `GET {platformOrigin}/api/v1/client-download/update/sparkii-updates/<相对路径>`。
 * 仅登录态使用；静态 `/sparkii-updates/` 过渡期保留给 0.2.4 及更早版本。
 */
export const PLATFORM_UPDATE_AUTH_PREFIX = '/api/v1/client-download/update/sparkii-updates/';

export type UpdateSourceKind = 'manual' | 'platform' | 'none';

/**
 * 未登录口径集中开关（owner 已拍板）：false/未登录时不允许自动检查/下载，
 * 也不静默回落公开静态源；保持单点便于将来按产品口径翻转。
 */
export const ALLOW_PLATFORM_UPDATE_WHEN_LOGGED_OUT = false;

export function shouldAutoCheckPlatformUpdate(loggedIn: boolean): boolean {
  return loggedIn || ALLOW_PLATFORM_UPDATE_WHEN_LOGGED_OUT;
}

/** 历史遗留的 localhost 占位值按「未设置」处理，不参与优先级判定。 */
export function isPlaceholderUpdateUrl(raw: string): boolean {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' || u.hostname.toLowerCase() !== 'localhost' || u.port) return false;
    if (u.username || u.password || u.search || u.hash) return false;
    return u.pathname === '/sparkii-updates' || u.pathname === '/sparkii-updates/';
  } catch {
    return false;
  }
}

/**
 * 从当前登录平台的 baseUrl 派生更新源：只取 origin + `/sparkii-updates/`。
 * 非法 scheme / 凭据 / query / hash 一律 fail closed（返回 null），绝不拼出诡异 URL。
 * 派生结果仍经 normalizeBaseUrl，与用户手填地址共用同一套归一化判据。
 */
export function derivePlatformUpdateUrl(platformBaseUrl: unknown): string | null {
  if (typeof platformBaseUrl !== 'string') return null;
  const trimmed = platformBaseUrl.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;
  // 显式拒绝原始 ? / #（含空 query/hash），不全依赖 URL parser 归一化后的 search/hash。
  if (trimmed.includes('?') || trimmed.includes('#')) return null;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  if (u.search || u.hash) return null;
  if (!u.hostname) return null;
  const normalized = normalizeBaseUrl(`${u.origin}${PLATFORM_UPDATE_PATH}`);
  return normalized.ok ? normalized.url : null;
}

export interface ResolveUpdateOptions {
  /**
   * 平台当前是否处于已登录会话（有票）。生产由 PlatformSession.platformSessionExists() 提供；
   * 退出登录后仍会保留 settings.platform.baseUrl 作为记住的服务器地址，必须靠这个标志区分，
   * 否则会继续用旧登录遗留的派生源检查。未提供时按 settings.platform.baseUrl 是否存在推断（单测用）。
   */
  platformLoggedIn?: boolean;
}

export type NormalizeResult = { ok: true; url: string } | { ok: false; reason: string };

/**
 * baseUrl 归一化：只接受 http / https；无 query/hash/用户名密码；路径以 / 结尾。
 * 任何其它 scheme、凭据、query、hash 一律拒绝（fail closed）。
 */
export function normalizeBaseUrl(raw: string): NormalizeResult {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return { ok: false, reason: 'INVALID_BASE_URL' };
  if (!/^https?:\/\//i.test(trimmed)) return { ok: false, reason: 'INVALID_BASE_URL' };
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'INVALID_BASE_URL' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, reason: 'INVALID_BASE_URL' };
  }
  if (u.username || u.password) return { ok: false, reason: 'INVALID_BASE_URL' };
  if (u.search || u.hash) return { ok: false, reason: 'INVALID_BASE_URL' };
  if (!u.pathname.endsWith('/')) u.pathname += '/';
  return { ok: true, url: u.href };
}

export function isHttpUrl(url: string): boolean {
  return /^http:\/\//i.test(url);
}

/** 解析后的完整设置（含派生 isHttp 与写死的 autoDownload）。 */
export interface ResolvedUpdateSettings extends UpdateSettingsPublic {
  /** 原始（未归一化）baseUrl，留空表示关闭自动检查。 */
  baseUrlRaw: string;
  /**
   * 更新源类型（仅主进程内部使用，不暴露给 renderer）：
   *  - manual：用户显式填写 `settings.update.baseUrl`（开发/应急，不带平台票）；
   *  - platform：登录平台后由 `platform.baseUrl` 派生（走鉴权镜像端点并带票）；
   *  - none：未登录且无手填源（按 owner 定稿：不自动检查 / 不下载 / 不回落公开静态源）。
   */
  source: UpdateSourceKind;
  /** 未登录且没有手填源：需要先登录平台才能检查更新（集中开关见 policy）。 */
  authRequired: boolean;
}

const positiveInt = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;
const bool = (v: unknown, fallback: boolean): boolean =>
  typeof v === 'boolean' ? v : fallback;

/**
 * 解析 AppSettingsLike.update，给出 §7.4 全部默认值。
 * - autoDownload 恒写死 false（硬约束，不接受配置覆盖）。
 * - 更新源优先级：显式自定义 settings.update.baseUrl（非 localhost 占位）> 已登录平台派生
 *   `<platform origin>/sparkii-updates/` > DEFAULT_UPDATE_URL（同样忽略 localhost 占位）；留空 = 关闭自动检查。
 * - 已登录但 platform.baseUrl 非法/带凭据/带 query/hash 时 fail closed（不派生），也不偷偷回落到默认源。
 * - 非空但非法的 baseUrl 归一化为 ''（关闭自动检查）并标记，绝不退化放行到非法 scheme。
 */
export function resolveUpdateSettings(
  s: AppSettingsLike,
  options?: ResolveUpdateOptions,
): ResolvedUpdateSettings {
  const u = s?.update ?? {};
  const settingRaw = typeof u.baseUrl === 'string' ? u.baseUrl.trim() : undefined;
  const platformRaw = typeof s?.platform?.baseUrl === 'string' ? s.platform.baseUrl.trim() : '';
  const platformLoggedIn = options?.platformLoggedIn ?? Boolean(platformRaw);
  let raw: string;
  let source: UpdateSourceKind;
  let authRequired = false;
  if (settingRaw !== undefined && !isPlaceholderUpdateUrl(settingRaw)) {
    // 用户显式填写的更新源（含显式留空 = 关闭自动检查）优先，保留手动覆盖能力。
    // 手填源只用于开发/应急：不注入平台票，保持现有静态行为。
    raw = settingRaw;
    source = 'manual';
  } else if (platformLoggedIn) {
    // 已登录平台：由当前登录服务器 origin 派生；非法地址 fail closed。
    raw = derivePlatformUpdateUrl(platformRaw) ?? '';
    source = raw ? 'platform' : 'none';
  } else if (shouldAutoCheckPlatformUpdate(false)) {
    // 仅在集中开关被显式打开时才可能回落公共静态源；当前口径下不会走到。
    const fallback = (DEFAULT_UPDATE_URL ?? '').trim();
    raw = isPlaceholderUpdateUrl(fallback) ? '' : fallback;
    source = raw ? 'manual' : 'none';
  } else {
    // owner 已定稿：未登录平台不自动检查/下载，也不静默回落公开静态源。
    raw = '';
    source = 'none';
    authRequired = true;
  }
  let baseUrl = '';
  if (raw) {
    const n = normalizeBaseUrl(raw);
    if (n.ok) baseUrl = n.url;
    else source = 'none';
  }
  const autoDownload = false as const; // 恒 false，写死
  return {
    baseUrl,
    baseUrlRaw: raw,
    source: baseUrl ? source : 'none',
    authRequired,
    autoCheck: bool(u.autoCheck, true),
    checkIntervalHours: positiveInt(u.checkIntervalHours, 24),
    checkOnStartup: bool(u.checkOnStartup, true),
    startupDelaySeconds: positiveInt(u.startupDelaySeconds, 90),
    checkOnNetworkResume: bool(u.checkOnNetworkResume, true),
    checkOnSystemResume: bool(u.checkOnSystemResume, true),
    remindIntervalHours: positiveInt(u.remindIntervalHours, 24),
    requestTimeoutMs: positiveInt(u.requestTimeoutMs, 8000) || 8000,
    autoDownload,
    isHttp: isHttpUrl(baseUrl),
  };
}

/**
 * 发布公钥（编译期常量对象，§5.4 / §6.3 / §8.3）。
 *
 * 两个来源，二者都空即 fail closed：
 *  1. 构建期 define：`build:main` 把 `SPARKII_RELEASE_KEYS_FILE` 指向的公钥清单原文内联为
 *     `__SPARKII_RELEASE_PUBLIC_KEYS__`（私钥永不进仓库，也不进构建机环境变量之外的地方）。
 *  2. `registerPublicKeys()`：单测 / 内部工具运行时注入。
 *
 * 空对象时 verifySignatureEnvelope 一律失败（拒绝一切更新），绝不允许「无公钥 ⇒ 放行未签名」。
 */
const KID_RE = /^[A-Za-z0-9._-]+$/;

export const RELEASE_PUBLIC_KEYS: PublicKeyMap = parseReleasePublicKeys(
  typeof __SPARKII_RELEASE_PUBLIC_KEYS__ !== 'undefined' ? __SPARKII_RELEASE_PUBLIC_KEYS__ : '',
);

/**
 * 解析注入的公钥清单文本。接受三种形态（G1 的 release-keys.mjs 产出第 1 种）：
 *   { kid, notBefore, notAfter, publicKeyPem }            // 单条
 *   { <kid>: { pem | publicKeyPem, notBefore, notAfter } } // 映射
 *   [ { kid, ... }, … ]                                    // 数组
 * 任一条目非法（kid 形态 / 空 PEM / 日期不可解析）即整批丢弃并返回空表（fail closed）。
 */
export function parseReleasePublicKeys(text: string): PublicKeyMap {
  const raw = (text ?? '').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  const entries: unknown[] = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' && parsed !== null
      ? (typeof (parsed as { kid?: unknown }).kid === 'string'
        ? [parsed]                                  // 单条形态
        : Object.entries(parsed as Record<string, unknown>).map(([kid, v]) => ({ kid, ...(v as object) })))
      : [];
  const out: PublicKeyMap = {};
  for (const item of entries) {
    const e = item as {
      kid?: unknown; pem?: unknown; publicKeyPem?: unknown; notBefore?: unknown; notAfter?: unknown;
    };
    const kid = typeof e.kid === 'string' ? e.kid : '';
    const pem = typeof e.pem === 'string' ? e.pem : typeof e.publicKeyPem === 'string' ? e.publicKeyPem : '';
    const notBefore = typeof e.notBefore === 'string' ? e.notBefore : '';
    const notAfter = typeof e.notAfter === 'string' ? e.notAfter : '';
    if (!KID_RE.test(kid) || !pem.trim() || Number.isNaN(Date.parse(notBefore)) ||
        Number.isNaN(Date.parse(notAfter))) {
      return {}; // 一批里任一条目不可信 ⇒ 全批丢弃，避免「半套公钥表」放行
    }
    out[kid] = { pem, notBefore, notAfter };
  }
  return out;
}

/** 供测试 / 主 Agent 注入公钥（合并，不覆盖已有键之外的语义）。 */
export function registerPublicKeys(keys: PublicKeyMap): void {
  for (const kid of Object.keys(keys)) {
    RELEASE_PUBLIC_KEYS[kid] = keys[kid];
  }
}
