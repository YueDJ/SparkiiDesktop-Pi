/**
 * 雷达商机 → 标书写作「导入」的客户端状态机 + 码表（PR-1 幂等，PR-3 三态/F1–F5）。
 *
 * 这里做五件事，其余都不在本文件：
 *
 * 1. **幂等**：进程内 `Map<targetTenderId, sessionId>`（快路径）+ **盘上判重**（`lookup`，
 *    读 `project.json.source.targetTenderId`）。为什么两层都要：进程内 `Map` 只活在
 *    一次 surface 挂载里，而导入成功就切到标书写作、雷达 surface 被卸载，切回来再点
 *    同一商机会建第二份项目 + 第二条会话（真机实测，见
 *    `docs/verification/2026-12-13-bid-import-real-device.md` §4）。所以 `Map` 只是
 *    "已经查过了"的快路径，**真相源是盘上那份 project.json**。
 * 2. **单飞**：全局 1 把 + 按 `targetTenderId` 1 把。进行中重复点返回 `ALREADY_IMPORTING`，
 *    UI 把按钮置 disabled（不把用户塞进无超时队列）。
 * 3. **失败态 F1/F2/F3/F5 + 渠道**：F1 票过期、F2 提交前失败（已回滚）、F3 项目建好但
 *    工作台没打开、F5 平台/权限拒绝。**码 → 中文文案的唯一主人是这里**（UI 只渲染，
 *    不拼英文、不借「网络」）。F3 不靠码判：失败后重新探一次盘上判重，真有 project.json
 *    才归 F3——「项目已建好」必须有物证。
 * 4. **未知码兜底 F5**：任何未映射的 code 都拿 F5 的一句诚实文案 + `[看原因]`，
 *    **不得回落成 `TRANSPORT_ERROR`/「网络连接中断」**。闸门码的中文文案已经在
 *    `api-client.ts` 的 `GATE_COPY`（#98 B 段），这里不重复实现它。
 * 5. **F4 的判据**：已有项目且 `status !== 'setup'`（写作中/已导出）= 需要一次确认；
 *    `setup` 只是「已导入」，直接打开。F4 的模态由 `use-bid-import` 渲染。
 * 6. **supersede（PR-4）**：`[新建一份]` 走 `importOnce(id, { force: true })`——显式跳过
 *    “已导入就复用”的两层判重，让主进程真的建第二份，并写一个更大的 `source.importedAt`。
 *    判重口径 = 「同 `targetTenderId` 里 `importedAt` 最新的那一份」（主进程
 *    `findLatestBySource` / `findLatestBySourceBatch`）；旧的那份不删、不改，在标书写作里
 *    照常存在。为什么不用 `supersededBy` 字段：那要写另一个工作区，就多了一个提交点。
 * 7. **列表行的批量判重（PR-4）**：`probeMany` 一次 IPC 拿整张表（`lookupMany`），
 *    结果回填同一份 `known`/`imported` 缓存——详情页与列表行因此永远指着同一份状态。
 *
 * 不做：`bid.importTender` 单一命令与事务性提交协议（PR-2）。
 */

import type { ProjectSourceSnapshot } from '../../../shared/bid-project/project-store.js';

/** 导入动作名 = 工具名本身。PR-2 之后它只出现在**主进程命令内部**（审计的 `action`），
 *  渲染层不再自己预检（预检已删）。 */
export const BID_IMPORT_ACTION = 'bid.create_project';
export const BID_IMPORT_AGENT = 'bid-writing';
/** 进行中重复点：不是失败，是「等一下」，所以 UI 侧只置灰、不弹告警。 */
export const ALREADY_IMPORTING = 'ALREADY_IMPORTING';

/** 落在哪个 DESIGN 渠道：失败一律常驻行内决策卡（含原始码/请求 id 的明细可再次打开）；toast 只留给非失败瞬时提示。 */
export type BidImportChannel = 'card' | 'toast';
/** 失败态家族。F4 不是失败（已有项目），由 `use-bid-import` 的模态承担，不由这里产出。 */
export type BidImportFamily = 'F1' | 'F2' | 'F3' | 'F5';

export interface BidImportFailure {
  family: BidImportFamily;
  channel: BidImportChannel;
  /** 主行：发生什么（设计师原句）。不许出现「网络连接中断」。 */
  message: string;
  /** 次行：下一步 / 原因细节（设计师原句）；没有就给空串。 */
  detail: string;
  /** 原始码：用户唯一能贴给我们的线索，`[看原因]` 展示它。 */
  code: string;
  retryable: boolean;
  /** F3 才有：失败后探到的那份项目（`[打开项目]` 打开它）。 */
  project?: BidImportLookup;
  /** F2 的详情里有残留路径时才填（PR-2 的回滚清单才产出它）。 */
  residue?: string[];
  /** 平台返回的请求 id（`[看原因]` 里可复制；拿不到就不显示这一行）。 */
  requestId?: string;
}

type Copy = { family: BidImportFamily; channel: BidImportChannel; message: string; detail: string; retryable: boolean };

/**
 * F1：票过期 / 未登录，什么都没建。文案是设计师 §4.4 的原句。
 * 这里说的是「项目还没建」——F1 的下一步是重连，不是「重试导入」。
 */
const EXPIRED: Copy = {
  family: 'F1', channel: 'card',
  message: '这台机器上的平台连接已过期，读不到商机附件。',
  detail: '重新连接后会回到这一步，项目还没建。',
  retryable: false,
};
/** F5：平台/权限拒绝，什么都没建。[看原因] 是唯一细节出口，**不给** [重新连接]。 */
const REJECTED = (reason: string): Copy => ({
  family: 'F5', channel: 'card',
  message: `平台拒绝了这个商机的导入：${reason}。`,
  detail: '导入被拒绝，项目没有建成。',
  retryable: true,
});
/** F2：提交前失败（主进程已回滚 / 根本没拿到结果）。常驻失败卡 + [重试]/[看原因]，不自动消失。 */
const RETRY = (reason: string): Copy => ({
  family: 'F2', channel: 'card',
  message: '导入没有完成，项目没有建成。',
  detail: reason,
  retryable: true,
});
/** F3：项目建好了，只是工作台没打开。**永不说**「项目没有建成」。 */
export const CREATED_NOT_OPENED = {
  message: '项目已建好，但没能打开工作台。',
  detail: '可以直接打开这个项目继续。',
};

/**
 * 已知码 → 文案。只写主进程/平台真会发出来的那些；不在表里的一律按未知码兜底 F5。
 * 码表是**唯一**的中文所有权：UI 不许再自己拼一句。
 */
const KNOWN: Record<string, Copy> = {
  AUTHENTICATION_REQUIRED: EXPIRED,
  PLATFORM_EXPIRED: EXPIRED,
  PLATFORM_SESSION_EXPIRED: EXPIRED,
  PLATFORM_OFFLINE: EXPIRED,
  // PR-2 的主进程命令码表：拒绝类落 F5，提交前失败落 F2（项目没建成，可重试）。
  ROLE_DENIED: REJECTED('当前账号没有导入团队商机的权限'),
  ATTACHMENT_FAILED: RETRY('商机附件没能取到，项目没有建成。'),
  ATTACHMENT_TOO_LARGE: RETRY('附件合计超过 16 MB，项目没有建成。'),
  ATTACHMENT_UNREADABLE: RETRY('商机附件回包无法读取，项目没有建成。'),
  ATTACHMENT_METADATA_INVALID: RETRY('商机附件信息不合法，项目没有建成。'),
  ATTACHMENT_DOWNLOAD_FAILED: RETRY('商机附件下载失败，项目没有建成。'),
  WORKSPACE_FAILED: RETRY('工作区没能准备好，项目没有建成。'),
  PROJECT_COMMIT_FAILED: RETRY('项目文件没能写成，项目没有建成。'),
  TARGET_UNKNOWN: REJECTED('它不在本机的团队商机列表里'),
  TARGET_DENIED: REJECTED('不在你的团队可见范围内'),
  TARGET_CHANGED: REJECTED('它在导入过程中被改动了'),
  CONTEXT_FILES_DENIED: REJECTED('附件没能取到'),
  PRIVACY_DENIED: REJECTED('内容里含不能共享的联系方式'),
  APPROVAL_DENIED: REJECTED('这次操作已被取消'),
  ANALYSIS_DENIED: REJECTED('这份团队详评和当前商机对不上'),
  INVALID_ARGS: REJECTED('提交的内容不符合要求'),
  VALIDATION_ERROR: REJECTED('提交的内容不符合要求'),
  FORBIDDEN: REJECTED('你已无权操作这条商机'),
  NOT_FOUND: REJECTED('这条商机在平台上已不存在'),
  PLATFORM_ACCESS_DISABLED: REJECTED('该部署未开放客户端接入'),
  TRANSPORT_ERROR: RETRY('这次请求没有拿到平台的回应，可以直接重试。'),
  // 主进程自己的「根本没拿到响应」标记：这才是该重试的传输问题。
  CONNECTOR_IO: RETRY('这次请求没有拿到平台的回应，可以直接重试。'),
  SERVICE_UNAVAILABLE: RETRY('暂时连不上招标雷达服务，稍后重试即可。'),
  UNAVAILABLE: RETRY('这次导入的通道暂不可用，稍后重试即可。'),
  CONTEXT_OPEN_FAILED: RETRY('会话没能建起来，可以直接重试。'),
  // 项目已建好、只是没打开：`settle()` 会用盘上判重改判成 F3；
  // 判重也读不到时退到这句诚实的话，绝不说「没建成」。
  OPEN_FAILED: { family: 'F3', channel: 'card', message: CREATED_NOT_OPENED.message, detail: CREATED_NOT_OPENED.detail, retryable: false },
  RATE_LIMITED: RETRY('操作太频繁了，稍后重试即可。'),
  QUOTA_EXCEEDED: RETRY('额度已用完，请找管理员开通后再试。'),
  INTERNAL_ERROR: RETRY('服务出了点问题，可以直接重试。'),
  SOURCE_UNAVAILABLE: RETRY('数据源暂时不可用，稍后重试即可。'),
  // 账号身份尚未确认（有票但无匹配 userId）：拒绝导入并给出约定文案，不当成平台拒绝。
  IDENTITY_UNCONFIRMED: {
    family: 'F2', channel: 'card',
    message: '当前账号尚未确认，请联网后重试。',
    detail: '当前账号尚未确认，请联网后重试',
    retryable: true,
  },
  // 「等一下」不是失败：它什么都不用做，也不该被当成一次导入失败记账。
  ALREADY_IMPORTING: { family: 'F2', channel: 'toast', message: '这条商机正在导入中，请稍候。', detail: '', retryable: false },
};

/**
 * 未知码的兜底：F5 + [看原因] + 保留原始码。
 * 为什么不是「传输失败」：对方明确回了一个码，说明它回了话；我们不认识它，
 * 就不能替它编一个「网络连接中断」。
 */
const UNKNOWN: Copy = {
  family: 'F5', channel: 'card',
  message: '平台没有接受这个商机的导入。',
  detail: '导入被拒绝，项目没有建成；可以稍后重试。',
  retryable: true,
};

/** 连码都没有（IPC 抛了句人类可读的错 / 主进程崩在建会话前后）：常驻失败卡，可显式重试，不是「平台拒绝」。 */
const NO_CODE: Copy = {
  family: 'F2', channel: 'card',
  message: '导入没有完成，项目没有建成。',
  detail: '这次请求没有拿到结果，可以直接重试。',
  retryable: true,
};

const IDENTIFIER = /^[A-Z][A-Z0-9_]*(?:_[A-Z0-9]+)+$/;

/**
 * 取出失败码。三种形态都会遇到：`{ code }` 信封、`TenderRadarError.code`、
 * 以及主进程偶尔把内部标识符塞进 `message`（例如 `unhandled`）。
 * 只认「大写标识符」形态 —— 人类的句子一律当没有码，走可重试的通用文案。
 */
export function importCodeOf(error: unknown): string {
  if (typeof error === 'string') {
    const value = error.trim();
    return IDENTIFIER.test(value) ? value : '';
  }
  if (!error || typeof error !== 'object') return '';
  const record = error as { code?: unknown; message?: unknown };
  if (typeof record.code === 'string' && record.code.trim()) return record.code.trim();
  if (typeof record.message === 'string') {
    const value = record.message.trim();
    return IDENTIFIER.test(value) ? value : '';
  }
  return '';
}

/** 平台把 request id 放在哪几处（拿不到就是 undefined，`[看原因]` 不显示这一行）。 */
export function importRequestIdOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as { requestId?: unknown; request_id?: unknown };
  const value = record.requestId ?? record.request_id;
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** 任何失败（码 / 异常 / 信封）→ 一个失败态 + 落在哪个渠道。未知码永远落 F5 兜底。 */
export function classifyImportFailure(error: unknown): BidImportFailure {
  const code = importCodeOf(error);
  const known = code ? KNOWN[code] : undefined;
  const copy = known ?? (code ? UNKNOWN : NO_CODE);
  const requestId = importRequestIdOf(error);
  return { ...copy, code, ...(requestId ? { requestId } : {}) };
}

/** F3 的唯一构造点：`project` 必须是**盘上真读到的那一份**（失败后重新探的）。 */
export function createdNotOpened(project: BidImportLookup, code = 'CONTEXT_OPEN_FAILED'): BidImportFailure {
  return {
    family: 'F3', channel: 'card', code,
    message: CREATED_NOT_OPENED.message, detail: CREATED_NOT_OPENED.detail, retryable: false, project,
  };
}

export interface BidImportOk { ok: true; sessionId: string; reused: boolean }
export interface BidImportErr { ok: false; code: string; failure: BidImportFailure }
export type BidImportResult = BidImportOk | BidImportErr;

/** 盘上判重的命中项（主进程 `sparkii:bidImportLookup` 的返回值）。 */
export interface BidImportLookup {
  sessionId: string;
  projectName?: string;
  status?: string;
  importedAt?: number;
  /** `project.json.source.snapshot`（旧项目可能没有）。 */
  snapshot?: ProjectSourceSnapshot;
}

export interface BidImportDeps {
  /**
   * **唯一**导入命令（主进程 `sparkii:bidImportTender`）：复核一次 + 取附件 + 建会话 +
   * 写交接单 + **提交 project.json** + 回滚 + 导航，全部在主进程。
   * 渲染层**不再预检**（plan §6-C1-4：预检删掉，判定只在命令内部做一次）。
   */
  importTender(targetTenderId: string, action: string, force?: boolean, opportunityId?: string): Promise<{
    ok: boolean;
    sessionId?: string;
    code?: string;
    message?: string;
    retryable?: boolean;
    requestId?: string;
    residue?: string[];
    error?: unknown;
  }>;
  /** 第二次点击：打开刚建的那个会话（不新建）。 */
  openSession?(sessionId: string): Promise<{ ok: boolean }> | void;
  /**
   * 只读判重（盘上 `project.json.source`）。不可用或读不到 → `null`，按“没导入过”处理。
   * 这是跨导航幂等的那一层：`Map` 冷了也得能认出来。
   */
  lookup?(targetTenderId: string): Promise<BidImportLookup | null>;
  /**
   * 只读判重的**批量**版（列表行）：一次 IPC 拿整张表（`targetTenderId → 最新一份`）。
   * **不要**逐行退回 `lookup`——那正是 PR-4 要避免的 N 次 IPC。
   */
  lookupMany?(targetTenderIds: string[]): Promise<Record<string, BidImportLookup> | null>;
}

export interface BidImportOptions {
  /** F4 的「新建一份」：显式新建第二份（supersede），不复用已有的那一份。 */
  force?: boolean;
  /** P2 additive: 来源机会 id（仅写入 project.json.source.opportunityId，不参与判重）。 */
  opportunityId?: string;
}

export interface BidImporter {
  /** 同商机重复调用只建一次；成功后第二次（包括换了一个 surface 实例）返回 `reused: true`。
   *  `force: true`（F4 的「新建一份」）是唯一例外：显式建第二份，旧的那份不删。 */
  importOnce(targetTenderId: string, options?: BidImportOptions): Promise<BidImportResult>;
  /** 已经导入过的会话 id（没导入过是 undefined）；UI 用它决定按钮是不是「已导入」。 */
  sessionFor(targetTenderId: string): string | undefined;
  /** 打开已导入的会话；没导入过返回 false（调用方不该走到这里）。 */
  openImported(targetTenderId: string): Promise<boolean>;
  /** 有没有导入在飞（全局 1 把）—— UI 用它把按钮置灰。 */
  busy(): boolean;
  /**
   * **不吃缓存**地再读一次盘上判重。两个调用点：
   *  - 点击时先探一次：`status !== 'setup'` 的已有项目 → F4 模态（唯一需要确认的情形）；
   *  - 失败之后探一次：真读到项目就归 F3（「项目已建好，但没能打开工作台」），
   *    而不是把「建好了但没打开」报成一次失败。
   */
  recheck(targetTenderId: string): Promise<BidImportLookup | null>;
  /**
   * 只读探一次判重（带进程内缓存 + 单飞）：详情页打开时用它把按钮显示成「已导入」。
   * 命中不会建任何东西——要打开会话走 `openImported`。
   */
  probe(targetTenderId: string): Promise<BidImportLookup | null>;
  /**
   * 列表行的批量探（**一次** IPC）：返回命中的 `targetTenderId → 那一份`，
   * 并回填同一份缓存（所以列表与详情页不会出现两个口径）。
   * 没有批量通道（旧部署 / 测试替身）时返回已缓存的那部分，不退回逐行 IPC。
   */
  probeMany(targetTenderIds: string[]): Promise<Map<string, BidImportLookup>>;
  /** 认领成功等外部变化后清掉进程内判重缓存（下一次 probe/lookup 重新读盘）。 */
  clearCache(): void;
}

const failure = (code: string, source: unknown, residue?: string[]): BidImportErr => ({
  ok: false,
  code: code || importCodeOf(source),
  failure: {
    ...classifyImportFailure(source ?? code),
    ...(residue && residue.length ? { residue } : {}),
  },
});

/** 判重返回值的形状校验：会话 id 必须是非空字符串，否则当没命中。 */
function usableLookup(found: BidImportLookup | null | undefined): BidImportLookup | null {
  return found && typeof found.sessionId === 'string' && found.sessionId ? found : null;
}

/**
 * 幂等 + 单飞。`imported` 是“已经查过”的快路径：它会在 surface 重挂载时归零，
 * 所以**真相源是盘上那份 project.json**（`deps.lookup`）——两者命中都算已导入。
 */
export function createBidImporter(deps: BidImportDeps): BidImporter {
  const imported = new Map<string, string>();
  /** 盘上判重的结果（包含项目名/状态，UI 次行要用）；与 `imported` 同命。 */
  const known = new Map<string, BidImportLookup>();
  const probing = new Map<string, Promise<BidImportLookup | null>>();
  const inFlight = new Map<string, Promise<BidImportResult>>();
  let active = false;

  /**
   * 只读探一次（带缓存 + 单飞）：同一商机的详情页 effect 与按钮点击共享一次 IPC。
   * 判重本身失败**不能**挡住导入：读不到就当没导入过，按老路子建。
   */
  const probe = (targetTenderId: string): Promise<BidImportLookup | null> => {
    const hit = known.get(targetTenderId);
    if (hit) return Promise.resolve(hit);
    const running = probing.get(targetTenderId);
    if (running) return running;
    const pending = (async () => {
      try {
        const found = await deps.lookup?.(targetTenderId);
        if (!found || typeof found.sessionId !== 'string' || !found.sessionId) return null;
        known.set(targetTenderId, found);
        imported.set(targetTenderId, found.sessionId);
        return found;
      } catch {
        return null;
      } finally {
        probing.delete(targetTenderId);
      }
    })();
    probing.set(targetTenderId, pending);
    return pending;
  };

  /**
   * 不吃缓存的一次判重。失败/读不到一律 null（判重坏了不能挡住导入）。
   * 命中时顺手把结果记进缓存：`probe` / `sessionFor` 与它同源。
   */
  const recheck = async (targetTenderId: string): Promise<BidImportLookup | null> => {
    if (typeof deps.lookup !== 'function') return null;
    let found: BidImportLookup | null = null;
    try { found = usableLookup(await deps.lookup(targetTenderId)); } catch { found = null; }
    if (!found) return null;
    known.set(targetTenderId, found);
    imported.set(targetTenderId, found.sessionId);
    return found;
  };

  const openExisting = async (sessionId: string): Promise<boolean> => {
    if (typeof deps.openSession !== 'function') return false;
    const opened = await deps.openSession(sessionId);
    return !opened || opened.ok !== false;
  };

  const run = async (targetTenderId: string, force = false, opportunityId?: string): Promise<BidImportResult> => {
    /** 每个失败出口都要过一遍「是不是其实建好了」（F3 的物证判据）。 */
    const settle = async (err: BidImportErr): Promise<BidImportErr> => {
      if (err.ok || err.code === ALREADY_IMPORTING) return err;
      const found = await recheck(targetTenderId);
      return found ? { ok: false, code: 'CONTEXT_OPEN_FAILED', failure: createdNotOpened(found, err.code || 'CONTEXT_OPEN_FAILED') } : err;
    };
    try {
      // 先查判重（跨导航的那一层）：命中就只切开已有会话，**不调** openAgentWithContext。
      // 没有判重 IPC（旧部署 / 测试替身）时完全不进这条分支，行为与之前一致。
      // `force` = F4 的「新建一份」：用户已经确认要另起一份，这两层判重都必须让路。
      if (!force && typeof deps.lookup === 'function') {
        const found = await probe(targetTenderId);
        if (found) {
          await openExisting(found.sessionId);
          return { ok: true, sessionId: found.sessionId, reused: true };
        }
      }
      const result = opportunityId
        ? await deps.importTender(targetTenderId, BID_IMPORT_ACTION, force || undefined, opportunityId)
        : await deps.importTender(targetTenderId, BID_IMPORT_ACTION, force || undefined);
      if (!result.ok || typeof result.sessionId !== 'string' || !result.sessionId) {
        let source: unknown = result.code
          ? { code: result.code, message: result.message }
          : (result.error ?? { code: 'IMPORT_FAILED' });
        if (result.requestId && source && typeof source === 'object') {
          const record = source as Record<string, unknown>;
          source = source instanceof Error
            ? { code: importCodeOf(source), message: source.message, requestId: result.requestId }
            : { ...record, requestId: result.requestId };
        }
        return settle(failure(
          importCodeOf(result.code) || importCodeOf(result.error),
          source,
          result.residue,
        ));
      }
      imported.set(targetTenderId, result.sessionId);
      return { ok: true, sessionId: result.sessionId, reused: false };
    } catch (reason) {
      return settle(failure(importCodeOf(reason), reason));
    }
  };

  const importOnce = (targetTenderId: string, options?: BidImportOptions): Promise<BidImportResult> => {
    const force = options?.force === true;
    const opportunityId = typeof options?.opportunityId === 'string' && options.opportunityId.trim() && options.opportunityId.trim() !== targetTenderId
      ? options.opportunityId.trim() : undefined;
    // 快路径缓存只适用于“不新建”的那条路；显式新建必须真的走一次命令。
    if (!force) {
      const done = imported.get(targetTenderId);
      if (done) return Promise.resolve({ ok: true, sessionId: done, reused: true });
    }
    // 全局一把 + 按商机一把：第二条（无论哪条商机）立刻拿到 ALREADY_IMPORTING，不排队。
    if (active || inFlight.has(targetTenderId)) {
      return Promise.resolve(failure(ALREADY_IMPORTING, ALREADY_IMPORTING));
    }
    active = true;
    const pending = run(targetTenderId, force, opportunityId).finally(() => { inFlight.delete(targetTenderId); active = false; });
    inFlight.set(targetTenderId, pending);
    return pending;
  };

  /**
   * 列表行的批量探：**一次** IPC 拿整张表。已经在缓存里的直接给（详情页可能刚探过），
   * 剩下的合并成一次 `lookupMany`；没有批量通道就只给缓存里的部分（不退回逐行 IPC）。
   * 结果回填 `known`/`imported`，所以之后详情页的 `probe`、点击、`openImported` 都用同一份。
   */
  const probeMany = async (targetTenderIds: string[]): Promise<Map<string, BidImportLookup>> => {
    const hits = new Map<string, BidImportLookup>();
    const missing: string[] = [];
    for (const value of targetTenderIds) {
      const target = typeof value === 'string' ? value.trim() : '';
      if (!target) continue;
      const cached = known.get(target);
      if (cached) hits.set(target, cached);
      else if (!missing.includes(target)) missing.push(target);
    }
    if (missing.length === 0 || typeof deps.lookupMany !== 'function') return hits;
    let found: Record<string, BidImportLookup> | null = null;
    try { found = await deps.lookupMany(missing); } catch { return hits; }
    if (!found || typeof found !== 'object') return hits;
    for (const target of missing) {
      const usable = usableLookup(found[target]);
      if (!usable) continue;
      known.set(target, usable);
      imported.set(target, usable.sessionId);
      hits.set(target, usable);
    }
    return hits;
  };

  return {
    importOnce,
    sessionFor: (targetTenderId) => imported.get(targetTenderId),
    async openImported(targetTenderId) {
      // 盘上判重也是合法来源：入口按钮刚从「已导入」点进来时，`Map` 可能还没熟。
      const sessionId = imported.get(targetTenderId) ?? (await probe(targetTenderId))?.sessionId;
      if (!sessionId) return false;
      return openExisting(sessionId);
    },
    busy: () => active,
    probe,
    probeMany,
    recheck,
    clearCache: () => {
      known.clear();
      imported.clear();
      probing.clear();
      inFlight.clear();
    },
  };
}
