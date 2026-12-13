/**
 * 雷达商机 → 标书写作「导入」的客户端状态机（PR-1 的最小版本）。
 *
 * 这里只做四件事，其余都不在本文件：
 *
 * 1. **幂等**：进程内 `Map<targetTenderId, sessionId>`（快路径）+ **盘上判重**（`lookup`，
 *    读 `project.json.source.targetTenderId`）。为什么两层都要：进程内 `Map` 只活在
 *    一次 surface 挂载里，而导入成功就切到标书写作、雷达 surface 被卸载，切回来再点
 *    同一商机会建第二份项目 + 第二条会话（真机实测，见
 *    `docs/verification/2026-12-13-bid-import-real-device.md` §4）。所以 `Map` 只是
 *    “已经查过了”的快路径，**真相源是盘上那份 project.json**。
 * 2. **单飞**：全局 1 把 + 按 `targetTenderId` 1 把。进行中重复点返回 `ALREADY_IMPORTING`，
 *    UI 把按钮置 disabled（不把用户塞进无超时队列）。
 * 3. **错误码映射（含未知码兜底）**：任何未映射的 `code` 都拿一句诚实的通用文案 + 可重试，
 *    **不得回落成 `TRANSPORT_ERROR`/「网络连接中断」**。闸门码的中文文案已经在
 *    `api-client.ts` 的 `GATE_COPY`（#98 B 段），这里不重复实现它。
 *
 * 不做：F1–F5 的决策卡/toast 动作槽/`[看原因]` 渠道、`bid.importTender` 单一命令与
 * 事务性提交协议（PR-2）、已有一份且已开始写作时的「打开已有 / 新建一份 / 取消」
 * （PR-3 的 F4）。本片命中就只打开，不新建。
 */

/** 导入动作名就是工具名本身；预检与 `openAgentWithContext` 两处必须传同一个值。 */
export const BID_IMPORT_ACTION = 'bid.create_project';
export const BID_IMPORT_AGENT = 'bid-writing';
/** 进行中重复点：不是失败，是「等一下」，所以 UI 侧只置灰、不弹告警。 */
export const ALREADY_IMPORTING = 'ALREADY_IMPORTING';

/** 这一条属于 PR-3 的哪个失败态：F1 票过期、F2 提交前失败、F5 平台/权限拒绝。 */
export type BidImportFamily = 'F1' | 'F2' | 'F5';

export interface BidImportFailure {
  family: BidImportFamily;
  /** 一句给用户看的话：发生什么 + 下一步做什么。不许出现「网络连接中断」。 */
  message: string;
  /** 原始码：用户唯一能贴给我们的线索（真正展示它的 `[看原因]` 是 PR-3）。 */
  code: string;
  retryable: boolean;
}

type Copy = Omit<BidImportFailure, 'code'>;

const EXPIRED: Copy = {
  family: 'F1', message: '这台机器上的平台连接已过期，读不到商机附件；重新连接后再导入，项目还没有建。', retryable: false,
};
const REJECTED = (reason: string): Copy => ({
  family: 'F5', message: `平台拒绝了这个商机的导入：${reason}，项目没有建成。`, retryable: true,
});
const RETRY = (reason: string): Copy => ({
  family: 'F2', message: `导入没有完成，项目没有建成；${reason}`, retryable: true,
});

/**
 * 已知码 → 文案。只写主进程/平台真会发出来的那些；不在表里的一律按未知码兜底。
 */
const KNOWN: Record<string, Copy> = {
  AUTHENTICATION_REQUIRED: EXPIRED,
  PLATFORM_EXPIRED: EXPIRED,
  PLATFORM_SESSION_EXPIRED: EXPIRED,
  PLATFORM_OFFLINE: EXPIRED,
  TARGET_UNKNOWN: REJECTED('它不在本机的团队商机列表里'),
  TARGET_DENIED: REJECTED('不在你的团队可见范围内'),
  TARGET_CHANGED: REJECTED('它在导入过程中被改动了'),
  CONTEXT_FILES_DENIED: REJECTED('附件没能取到'),
  PRIVACY_DENIED: REJECTED('内容里含不能共享的联系方式'),
  APPROVAL_DENIED: REJECTED('这次操作已被取消'),
  ANALYSIS_DENIED: REJECTED('这份团队详评和当前商机对不上'),
  INVALID_ARGS: REJECTED('提交的内容不符合要求'),
  VALIDATION_ERROR: REJECTED('提交的内容不符合要求'),
  FORBIDDEN: { family: 'F5', message: '平台拒绝了这个商机的导入：你已无权操作这条商机，项目没有建成。', retryable: false },
  NOT_FOUND: { family: 'F5', message: '平台拒绝了这个商机的导入：这条商机在平台上已不存在，项目没有建成。', retryable: true },
  PLATFORM_ACCESS_DISABLED: { family: 'F5', message: '平台拒绝了这个商机的导入：该部署未开放客户端接入，项目没有建成。', retryable: false },
  TRANSPORT_ERROR: RETRY('这次请求没有拿到平台的回应，可以直接重试。'),
  // 主进程自己的「根本没拿到响应」标记：这才是该重试的传输问题。
  CONNECTOR_IO: RETRY('这次请求没有拿到平台的回应，可以直接重试。'),
  SERVICE_UNAVAILABLE: RETRY('暂时连不上招标雷达服务，稍后重试即可。'),
  UNAVAILABLE: RETRY('这次导入的通道暂不可用，稍后重试即可。'),
  CONTEXT_OPEN_FAILED: RETRY('会话没能建起来，可以直接重试。'),
  RATE_LIMITED: RETRY('操作太频繁了，稍后重试即可。'),
  QUOTA_EXCEEDED: { family: 'F2', message: '导入没有完成，项目没有建成；额度已用完，请找管理员开通后再试。', retryable: true },
  INTERNAL_ERROR: RETRY('服务出了点问题，可以直接重试。'),
  SOURCE_UNAVAILABLE: RETRY('数据源暂时不可用，稍后重试即可。'),
  ALREADY_IMPORTING: { family: 'F2', message: '这条商机正在导入中，请稍候。', retryable: false },
};

/**
 * 未知码的兜底：一句通用但诚实的话 + 可重试 + 保留原始码。
 * 为什么不是「传输失败」：对方明确回了一个码，说明它回了话；而我们不认识这个码，
 * 所以不能替它编一个「网络连接中断」。
 */
const UNKNOWN: Copy = { family: 'F5', message: '平台没有接受这个商机的导入，项目没有建成；可以稍后重试。', retryable: true };

/** 连码都没有（IPC 抛了句人类可读的错 / 主进程崩在建会话前后）：可重试，不是「平台拒绝」。 */
const NO_CODE: Copy = { family: 'F2', message: '导入没有完成，项目没有建成；可以直接重试。', retryable: true };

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

/** 任何失败（码 / 异常 / 信封）→ 一句用户能看懂的话 + 能不能重试。未知码永远落兜底。 */
export function classifyImportFailure(error: unknown): BidImportFailure {
  const code = importCodeOf(error);
  const known = code ? KNOWN[code] : undefined;
  if (known) return { ...known, code };
  if (!code) return { ...NO_CODE, code: '' };
  return { ...UNKNOWN, code };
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
}

export interface BidImportDeps {
  /** 预检：与导入走同一个动作名，否则豁免名单在不同判定点对不上。 */
  validate(targetTenderId: string, action: string): Promise<{ ok: boolean; error?: unknown }>;
  open(targetTenderId: string, action: string): Promise<{ ok: boolean; sessionId?: string; error?: unknown }>;
  /** 第二次点击：打开刚建的那个会话（不新建）。 */
  openSession?(sessionId: string): Promise<{ ok: boolean }> | void;
  /**
   * 只读判重（盘上 `project.json.source`）。不可用或读不到 → `null`，按“没导入过”处理。
   * 这是跨导航幂等的那一层：`Map` 冷了也得能认出来。
   */
  lookup?(targetTenderId: string): Promise<BidImportLookup | null>;
}

export interface BidImporter {
  /** 同商机重复调用只建一次；成功后第二次（包括换了一个 surface 实例）返回 `reused: true`。 */
  importOnce(targetTenderId: string): Promise<BidImportResult>;
  /** 已经导入过的会话 id（没导入过是 undefined）；UI 用它决定按钮是不是「已导入」。 */
  sessionFor(targetTenderId: string): string | undefined;
  /** 打开已导入的会话；没导入过返回 false（调用方不该走到这里）。 */
  openImported(targetTenderId: string): Promise<boolean>;
  /** 有没有导入在飞（全局 1 把）—— UI 用它把按钮置灰。 */
  busy(): boolean;
  /**
   * 只读探一次判重（带进程内缓存 + 单飞）：详情页打开时用它把按钮显示成「已导入」。
   * 命中不会建任何东西——要打开会话走 `openImported`。
   */
  probe(targetTenderId: string): Promise<BidImportLookup | null>;
}

const failure = (code: string, source: unknown): BidImportErr => ({
  ok: false,
  code: code || importCodeOf(source),
  failure: classifyImportFailure(source ?? code),
});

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

  const openExisting = async (sessionId: string): Promise<boolean> => {
    if (typeof deps.openSession !== 'function') return false;
    const opened = await deps.openSession(sessionId);
    return !opened || opened.ok !== false;
  };

  const run = async (targetTenderId: string): Promise<BidImportResult> => {
    try {
      // 先查判重（跨导航的那一层）：命中就只切开已有会话，**不调** openAgentWithContext。
      // 没有判重 IPC（旧部署 / 测试替身）时完全不进这条分支，行为与之前一致。
      if (typeof deps.lookup === 'function') {
        const found = await probe(targetTenderId);
        if (found) {
          await openExisting(found.sessionId);
          return { ok: true, sessionId: found.sessionId, reused: true };
        }
      }
      const checked = await deps.validate(targetTenderId, BID_IMPORT_ACTION);
      if (!checked.ok) return failure(importCodeOf(checked.error), checked.error ?? { code: 'IMPORT_REJECTED' });
      const opened = await deps.open(targetTenderId, BID_IMPORT_ACTION);
      if (!opened.ok || typeof opened.sessionId !== 'string' || !opened.sessionId) {
        return failure(importCodeOf(opened.error), opened.error ?? { code: 'IMPORT_FAILED' });
      }
      imported.set(targetTenderId, opened.sessionId);
      return { ok: true, sessionId: opened.sessionId, reused: false };
    } catch (reason) {
      return failure(importCodeOf(reason), reason);
    }
  };

  const importOnce = (targetTenderId: string): Promise<BidImportResult> => {
    const done = imported.get(targetTenderId);
    if (done) return Promise.resolve({ ok: true, sessionId: done, reused: true });
    // 全局一把 + 按商机一把：第二条（无论哪条商机）立刻拿到 ALREADY_IMPORTING，不排队。
    if (active || inFlight.has(targetTenderId)) {
      return Promise.resolve(failure(ALREADY_IMPORTING, ALREADY_IMPORTING));
    }
    active = true;
    const pending = run(targetTenderId).finally(() => { inFlight.delete(targetTenderId); active = false; });
    inFlight.set(targetTenderId, pending);
    return pending;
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
  };
}
