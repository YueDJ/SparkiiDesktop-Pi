/**
 * PR-2 —— 「招标雷达商机 → 标书写作项目」的唯一命令（主进程）。
 *
 * 为什么要有这个文件：今天这条链是**两段式成功**。雷达拿到 `openAgentWithContext`
 * 的 `ok` 就报成功，而真正的项目是在另一个进程的渲染层里建出来的（surface 读
 * `handoff.json` → 写 `project.json`）。中间任何一步失败，雷达都已经报过成功；
 * 失败留下的工作区 / `context-*` / Pi jsonl 也没人清。
 *
 * 这里把「复核 → 取附件 → 建会话 → 写交接单 → 提交（`project.json` 落盘）」收成
 * **一个**命令，并规定：
 *
 *  1. **判定只做一次**：`resolveTarget` 内部只跑一次 `GET /v1/tenders/:id`
 *     （+ 一次角色复核）。取附件不再复核（`loadAttachments` 吃已验证的 target），
 *     渲染层也不再自己预检。
 *  2. **唯一的提交点** = `project.json` 落盘（host.commit 内部）。它之后的步骤
 *     （清 marker、发导航、写审计）**不得**再把结果变成「失败」；唯一例外是
 *     `notifyOpened` 真的抛错 —— 那种情况项目确实建好了，按 `OPEN_FAILED`（F3）
 *     诚实上报，不谎称没建成。
 *  3. **零残留**：提交点之前任何失败（含 `initializeSessionAdmission` 返回
 *     `ok:false`）都走同一个 `host.rollback`，并把清不掉的路径放进 `residue`。
 *  4. **审计两条**：成功正好一条 `context.opened`，失败正好一条 `context.blocked`，
 *     事件名、`action`、`targetTenderId` 与今天完全一致（`action` 仍是
 *     `bid.create_project`）。
 *  5. **幂等 + 单飞**：盘上已有同 `targetTenderId` 的项目就 `reused:true` 只打开
 *     （显式 `force` = F4 的「新建一份」除外：那是用户确认过的第二份，提交点写新的
 *     `importedAt`，判重随之指向新的一份）；
 *     全局 1 把 + 按商机 1 把，第二次立刻 `ALREADY_IMPORTING`，不排队。
 *
 * 这个模块只放**决策**（顺序、码表、锁、审计、残留口径）。所有副作用都在
 * `BidImportHost` 后面，由 `ipc.ts` 注入（fenced 写盘 / 会话 / 回滚原语）。
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ContextFileBytes } from './context-files.js';

export const BID_IMPORT_AGENT = 'bid-writing';
export const BID_IMPORT_ACTION = 'bid.create_project';
export const BID_IMPORT_SERVICE = 'tender-radar';
/** 进行中重复点：不是失败，是「等一下」。 */
export const ALREADY_IMPORTING = 'ALREADY_IMPORTING';
/** 崩溃窗口标记（分配工作区之后、提交之前存在；成功/失败都删）。 */
export const IMPORT_INFLIGHT_FILE = '.import-inflight';

export type BidImportCode =
  | 'PLATFORM_OFFLINE'
  | 'PLATFORM_EXPIRED'
  | 'ROLE_DENIED'
  | 'TARGET_UNKNOWN'
  | 'TARGET_DENIED'
  | 'ATTACHMENT_FAILED'
  | 'ATTACHMENT_TOO_LARGE'
  | 'ATTACHMENT_UNREADABLE'
  | 'ATTACHMENT_METADATA_INVALID'
  | 'ATTACHMENT_DOWNLOAD_FAILED'
  | 'WORKSPACE_FAILED'
  | 'PROJECT_COMMIT_FAILED'
  | 'ALREADY_IMPORTING'
  | 'OPEN_FAILED'
  | 'IDENTITY_UNCONFIRMED';

export interface BidImportSuccess {
  ok: true;
  projectId: string;
  sessionId: string;
  workspacePath: string;
  importedMaterials: number;
  reused: boolean;
  /**
   * 提交点**之后**才发现的残留（今天唯一一处：交接目录 `workspaceDelete` 失败）。
   * 项目已经建成，所以不能据此报失败；但不许吞掉（plan §4.1-2 / §7.1-6）。
   */
  residue?: string[];
}

export interface BidImportFailure {
  ok: false;
  code: BidImportCode;
  message: string;
  retryable: boolean;
  /** 平台返回的真实 requestId（本地校验失败没有平台请求时不出现这个字段）。 */
  requestId?: string;
  /** 回滚没清干净的路径（清干净时不出现这个字段）。 */
  residue?: string[];
}

export type BidImportResult = BidImportSuccess | BidImportFailure;

export type BidImportSource = 'renderer' | 'tool';

export interface BidImportRequest {
  agentId: string;
  targetTenderId: string;
  /** P2 additive: 来源机会 id（不参与判重；不得与 targetTenderId 相同）。 */
  opportunityId?: string;
  source: BidImportSource;
  /** `session:<id>` / `desktop:<principal>`：平台侧的 owner，审计与传输都用它。 */
  owner: string;
  serviceId?: string;
  /** 审计里的 `action`：两条入口都是 `bid.create_project`（与今天一致）。 */
  action?: string;
  /**
   * F4 的 `[新建一份]`（PR-4 的 supersede）：**显式**新建第二份，跳过盘上判重的复用分支。
   *
   * 为什么 supersede 判据是「同 `targetTenderId` 里 `source.importedAt` 最新的那一份」而
   * 不是给旧项目写一个 `supersededBy` 字段：旧项目在**别的工作区**里，给它打标记就是第二个
   * 写盘点（破坏“唯一提交点 = 本次 project.json 落盘”），而且两次写之间崩溃会留下“两份都
   * 没有标记”的状态；`importedAt` 是提交点自己写的、单调且已在缓存失效规则里（mtime）里，
   * 判重只要取 max 就永远指向新的一份。旧的那份**不删、不改**，在标书写作里照常存在。
   */
  force?: boolean;
}

/** 交接单（与 `context-files.ts` 写进 `handoff.json` 的形态逐字一致）。 */
export interface StagedHandoff {
  sparkiiHandoff: 1;
  createdAt: number;
  promptContext: { targetTenderId: string; tender: Record<string, unknown>; [key: string]: unknown };
  files: Array<{ name: string; path: string }>;
}

export interface BidImportCreated {
  sessionId: string;
  workspacePath: string;
  /** 本次命令新分配的工作区（用户指定路径一律 false，回滚时不许删）。 */
  autoAllocated: boolean;
  /** 交接目录的工作区相对路径：`.sparkii-attachments/context-<uuid>`。 */
  contextDir: string;
}

export interface BidImportPartial {
  sessionId?: string;
  workspacePath?: string;
  autoAllocated?: boolean;
  contextDir?: string;
}

export interface BidImportCommitInput {
  sessionId: string;
  workspacePath: string;
  contextDir: string;
  handoff: StagedHandoff;
}

export type BidImportSimpleError = { code: string; message: string; requestId?: string };

export interface BidImportHost {
  /**
   * 服务端复核（**一次**）：角色 + `GET /v1/tenders/<id>` 回等 id 且
   * `privacy === 'team'`，并写 `target.allowed` / `target.denied` 审计。
   */
  resolveTarget(input: {
    owner: string; serviceId: string; targetTenderId: string; action: string;
  }): Promise<{ ok: true; target: Record<string, unknown> } | { ok: false; error: BidImportSimpleError }>;
  /** 附件 0..n：吃已验证的 target，**不再**复核（C1-1 的 6+N → 1+N）。 */
  loadAttachments(input: {
    owner: string; serviceId: string; targetTenderId: string; target: Record<string, unknown>; action: string;
  }): Promise<{ ok: true; files: ContextFileBytes[] } | { ok: false; error: BidImportSimpleError }>;
  /** 盘上判重（复用 `sparkii:bidImportLookup` 的那套扫描）。只读，不建任何东西。 */
  findExisting(input: {
    agentId: string; targetTenderId: string;
  }): Promise<{ sessionId: string; projectId?: string; workspacePath?: string } | null>;
  /** 打开已有会话（只切界面，不新建）。 */
  openExisting(sessionId: string): void;
  /**
   * 建会话 + 工作区 + 交接单（**先有 sessionId 再写盘**，fenced 服务要求）。
   * 失败时 `partial` 带回已经产生的东西，供 `rollback` 清干净。
   */
  createSession(input: {
    agentId: string; promptContext: Record<string, unknown>; files: readonly ContextFileBytes[];
  }): Promise<
    | ({ ok: true } & BidImportCreated & { handoff: StagedHandoff })
    | { ok: false; error: BidImportSimpleError; partial?: BidImportPartial }
  >;
  /** 提交点：骨架 + 资料 + 来源留痕 + `project.json`（唯一写路径）。 */
  commit(input: BidImportCommitInput): Promise<
    { ok: true; projectId: string; importedMaterials: number; residue: string[] }
    | { ok: false; error: BidImportSimpleError }
  >;
  /** 零残留：九项原语逐个走，清不掉的路径返回（不许抛）。 */
  rollback(input: BidImportPartial): Promise<string[]>;
  /** 两条审计（名字 / action / targetTenderId 与今天一致）。 */
  auditContext(input: {
    owner: string; serviceId: string; event: 'context.opened' | 'context.blocked';
    action: string; targetTenderId: string;
  }): Promise<void>;
  /** 提交点之后的**唯一**导航发射点（按钮与工具共用）。 */
  notifyOpened(agentId: string, sessionId: string): void;
  /** `.import-inflight` 的清理（写由 `createSession` 在分配后立刻做）。 */
  clearInflight(workspacePath: string | undefined): Promise<void>;
  /** 导入收尾：成功后才调度 idle 回收；失败/异常路径清理 timer/refcount/prefix。 */
  finishImport?(input: { sessionId: string; outcome: 'committed' | 'failed' }): void;
}

/** 平台码 → 命令码。未知码不冒充「商机不存在」，按平台不可用上报（F1/F5 由渲染层兜底）。 */
export function mapPlatformFailure(code: string): { code: BidImportCode; retryable: boolean } {
  switch (code) {
    case 'PLATFORM_SESSION_EXPIRED':
    case 'PLATFORM_EXPIRED':
    case 'AUTHENTICATION_REQUIRED':
    case 'UNAUTHORIZED':
      return { code: 'PLATFORM_EXPIRED', retryable: false };
    case 'ROLE_DENIED':
    case 'ROLE_UNAVAILABLE':
    case 'IDENTITY_DENIED':
    case 'FORBIDDEN':
      return { code: 'ROLE_DENIED', retryable: false };
    // TARGET_UNKNOWN / TARGET_CATALOG_UNAVAILABLE are legacy/defensive mappings (not produced by
    // the removed local catalogue gate); keep NOT_FOUND distinct from rejected targets.
    case 'TARGET_UNKNOWN':
    case 'TARGET_CATALOG_UNAVAILABLE':
    case 'NOT_FOUND':
      return { code: 'TARGET_UNKNOWN', retryable: false };
    // `target?.ok === false` 永远是「拒绝了这条商机」，不许并进 TARGET_UNKNOWN。
    case 'TARGET_DENIED':
    case 'TARGET_CHANGED':
    case 'PRIVACY_DENIED':
      return { code: 'TARGET_DENIED', retryable: false };
    default:
      return { code: 'PLATFORM_OFFLINE', retryable: true };
  }
}

/** 码 → 中文（主进程是文案的唯一主人；渲染层直接显示，不再拼英文）。 */
const MESSAGES: Record<BidImportCode, string> = {
  PLATFORM_OFFLINE: '暂时连不上平台，稍后重试即可。',
  PLATFORM_EXPIRED: '这台机器上的平台连接已过期，请重新连接。',
  ROLE_DENIED: '当前账号没有导入团队商机的权限。',
  TARGET_UNKNOWN: '这条商机不在本机的团队商机列表里。',
  TARGET_DENIED: '这条商机不在你的团队可见范围内。',
  ATTACHMENT_FAILED: '商机附件没能取到，项目没有建成。',
  ATTACHMENT_TOO_LARGE: '附件合计超过 16 MB，项目没有建成。',
  ATTACHMENT_UNREADABLE: '商机附件回包无法读取，项目没有建成。',
  ATTACHMENT_METADATA_INVALID: '商机附件信息不合法，项目没有建成。',
  ATTACHMENT_DOWNLOAD_FAILED: '商机附件下载失败，项目没有建成。',
  WORKSPACE_FAILED: '工作区没能准备好，项目没有建成。',
  PROJECT_COMMIT_FAILED: '项目文件没能写成，项目没有建成。',
  ALREADY_IMPORTING: '这条商机正在导入中，请稍候。',
  OPEN_FAILED: '项目已建好，但没能打开工作台。',
  IDENTITY_UNCONFIRMED: '当前账号尚未确认，请联网后重试。',
};

/** 从平台错误里取码：形状不合就当没有码（不把英文句子当码）。 */
function errorCodeOf(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const code = (value as { code?: unknown }).code;
  return typeof code === 'string' ? code : '';
}

const RETRYABLE: Record<BidImportCode, boolean> = {
  PLATFORM_OFFLINE: true,
  PLATFORM_EXPIRED: false,
  ROLE_DENIED: false,
  TARGET_UNKNOWN: false,
  TARGET_DENIED: false,
  ATTACHMENT_FAILED: true,
  ATTACHMENT_TOO_LARGE: true,
  ATTACHMENT_UNREADABLE: true,
  ATTACHMENT_METADATA_INVALID: true,
  ATTACHMENT_DOWNLOAD_FAILED: true,
  WORKSPACE_FAILED: true,
  PROJECT_COMMIT_FAILED: true,
  ALREADY_IMPORTING: false,
  OPEN_FAILED: true,
  IDENTITY_UNCONFIRMED: true,
};

/** 附件错误码 → 命令码：保留具体原因，再兜底到旧的 CONTEXT_FILES_DENIED/ATTACHMENT_FAILED。 */
function attachmentFailureCode(error: BidImportSimpleError): BidImportCode {
  switch (error.code) {
    case 'ATTACHMENT_TOO_LARGE':
    case 'ATTACHMENT_UNREADABLE':
    case 'ATTACHMENT_METADATA_INVALID':
    case 'ATTACHMENT_DOWNLOAD_FAILED':
    case 'ATTACHMENT_FAILED':
      return error.code;
    default:
      break;
  }
  // 旧部署/旧 mock 只有 CONTEXT_FILES_DENIED + 英文原因：按原因归到真实子码。
  const message = error.message.toLowerCase();
  if (message.includes('too large')) return 'ATTACHMENT_TOO_LARGE';
  if (message.includes('could not be read') || message.includes('unreadable')) return 'ATTACHMENT_UNREADABLE';
  if (message.includes('metadata') || message.includes('name is invalid') || message.includes('invalid') || message.includes('too many')) {
    return 'ATTACHMENT_METADATA_INVALID';
  }
  if (message.includes('download') || message.includes('unavailable')) return 'ATTACHMENT_DOWNLOAD_FAILED';
  return 'ATTACHMENT_FAILED';
}

/** 与 `external-service.ts` 的 `safeTargetId` 同一口径（这里只做形状，不碰网络）。 */
function safeTargetId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value) && !/^[A-Za-z]:/.test(value);
}

export interface BidImportCommand {
  /** 唯一入口（按钮路径与工具路径共用它）。 */
  importTender(raw: BidImportRequest): Promise<BidImportResult>;
  /** 有没有导入在飞（UI 置灰用）。 */
  busy(): boolean;
}

export function createBidImportCommand(host: BidImportHost): BidImportCommand {
  let active = false;
  const inFlight = new Set<string>();

  const run = async (request: BidImportRequest): Promise<BidImportResult> => {
    const action = request.action ?? BID_IMPORT_ACTION;
    const serviceId = request.serviceId ?? BID_IMPORT_SERVICE;

    /**
     * 唯一失败出口：**正好一条** `context.blocked`（事件名/action/targetTenderId 不变），
     * 然后返回类型化失败。所有 `ok:false` 都必须经过这里，不允许别处再补一条。
     */
    const fail = async (
      code: BidImportCode,
      message: string,
      retryable: boolean,
      residue: string[] = [],
      requestId?: string,
    ): Promise<BidImportFailure> => {
      await host.auditContext({
        owner: request.owner, serviceId, event: 'context.blocked', action, targetTenderId: request.targetTenderId,
      }).catch(() => undefined);
      return {
        ok: false,
        code,
        message,
        retryable,
        ...(requestId ? { requestId } : {}),
        ...(residue.length ? { residue } : {}),
      };
    };

    // 1. 幂等：盘上有同商机的项目就只打开，不新建（复用 bidImportLookup 的实现）。
    //    `force`（F4 的「新建一份」）是**显式**例外：用户已经确认要另起一份，这里必须建新的
    //    （提交点会写一个更大的 `importedAt`，判重随之指向新的一份；旧的那份不动）。
    const existing = request.force ? null : await host.findExisting({
      agentId: request.agentId, targetTenderId: request.targetTenderId,
    }).catch(() => null);
    if (existing) {
      try {
        host.openExisting(existing.sessionId);
      } catch {
        return fail('OPEN_FAILED', MESSAGES.OPEN_FAILED, true);
      }
      await host.auditContext({
        owner: request.owner, serviceId, event: 'context.opened', action, targetTenderId: request.targetTenderId,
      }).catch(() => undefined);
      return {
        ok: true,
        projectId: existing.projectId ?? '',
        sessionId: existing.sessionId,
        workspacePath: existing.workspacePath ?? '',
        importedMaterials: 0,
        reused: true,
      };
    }

    // 2. 服务端复核（整条链只做这一次）。
    const verified = await host.resolveTarget({
      owner: request.owner, serviceId, targetTenderId: request.targetTenderId, action,
    });
    if (!verified.ok) {
      const mapped = mapPlatformFailure(errorCodeOf(verified.error));
      return fail(mapped.code, MESSAGES[mapped.code], mapped.retryable, [], verified.error.requestId);
    }

    // 3. 附件 0..n：吃已验证的 target，不再复核（不许出现第二次 validateTarget）。
    const attachments = await host.loadAttachments({
      owner: request.owner, serviceId, targetTenderId: request.targetTenderId, target: verified.target, action,
    });
    if (!attachments.ok) {
      const failureCode = attachmentFailureCode(attachments.error);
      return fail(failureCode, MESSAGES[failureCode], RETRYABLE[failureCode], [], attachments.error.requestId);
    }

    // 4. 先建会话（拿到 sessionId + 工作区）——fenced 写盘要求会话先存在。
    const created = await host.createSession({
      agentId: request.agentId,
      promptContext: {
        targetTenderId: request.targetTenderId,
        tender: verified.target,
        ...(request.opportunityId ? { opportunityId: request.opportunityId } : {}),
      },
      files: attachments.files,
    });
    if (!created.ok) {
      // 建会话/工作区这一段的失败一律 WORKSPACE_FAILED（码表只对用户说「工作区没准备好」）；
      // admission 的裸 return 也走这里 —— 见 ipc.ts 的 createSession host 实现。
      const residue = await host.rollback(created.partial ?? {}).catch(() => []);
      // 崩溃标记：失败也删（rollback 也会删；这里再保险一次，rm force 是幂等的）。
      await host.clearInflight(created.partial?.workspacePath).catch(() => undefined);
      if (created.partial?.sessionId) host.finishImport?.({ sessionId: created.partial.sessionId, outcome: 'failed' });
      return fail('WORKSPACE_FAILED', MESSAGES.WORKSPACE_FAILED, RETRYABLE.WORKSPACE_FAILED, residue);
    }

    // 5. 提交点：project.json 落盘。失败必须整条回滚（零残留）。
    let committed: Awaited<ReturnType<BidImportHost['commit']>>;
    try {
      committed = await host.commit({
        sessionId: created.sessionId,
        workspacePath: created.workspacePath,
        contextDir: created.contextDir,
        handoff: created.handoff,
      });
    } catch {
      committed = { ok: false, error: { code: 'PROJECT_COMMIT_FAILED', message: MESSAGES.PROJECT_COMMIT_FAILED } };
    }
    if (!committed.ok) {
      const residue = await host.rollback({
        sessionId: created.sessionId,
        workspacePath: created.workspacePath,
        autoAllocated: created.autoAllocated,
        contextDir: created.contextDir,
      }).catch(() => []);
      // 崩溃标记：失败也删（提交点没达成，磁盘上不该留「正在导入」）。
      await host.clearInflight(created.workspacePath).catch(() => undefined);
      host.finishImport?.({ sessionId: created.sessionId, outcome: 'failed' });
      if (committed.error.code === 'IDENTITY_UNCONFIRMED') {
        return fail('IDENTITY_UNCONFIRMED', MESSAGES.IDENTITY_UNCONFIRMED, true, residue);
      }
      return fail('PROJECT_COMMIT_FAILED', MESSAGES.PROJECT_COMMIT_FAILED, true, residue);
    }

    // 6. 提交点之后：只剩「不会失败」的三件事（清 marker / 发一次导航 / 审计）。
    await host.clearInflight(created.workspacePath).catch(() => undefined);
    try {
      host.notifyOpened(request.agentId, created.sessionId);
    } catch {
      // 项目确实建好了：F3，不许说「没建成」；失败收尾清掉 import refcount/timer/prefix。
      host.finishImport?.({ sessionId: created.sessionId, outcome: 'failed' });
      return fail('OPEN_FAILED', MESSAGES.OPEN_FAILED, true, committed.residue);
    }
    await host.auditContext({
      owner: request.owner, serviceId, event: 'context.opened', action, targetTenderId: request.targetTenderId,
    }).catch(() => undefined);
    host.finishImport?.({ sessionId: created.sessionId, outcome: 'committed' });
    return {
      ok: true,
      projectId: committed.projectId,
      sessionId: created.sessionId,
      workspacePath: created.workspacePath,
      importedMaterials: committed.importedMaterials,
      reused: false,
      ...(committed.residue.length ? { residue: committed.residue } : {}),
    };
  };

  return {
    async importTender(raw: BidImportRequest): Promise<BidImportResult> {
      const request: BidImportRequest = {
        agentId: String(raw?.agentId ?? ''),
        targetTenderId: safeTargetId(raw?.targetTenderId) ? raw.targetTenderId : '',
        source: raw?.source === 'tool' ? 'tool' : 'renderer',
        owner: String(raw?.owner ?? ''),
        ...(raw?.serviceId ? { serviceId: raw.serviceId } : {}),
        ...(raw?.action ? { action: raw.action } : {}),
        ...(raw?.force === true ? { force: true } : {}),
        ...(typeof raw?.opportunityId === 'string' && raw.opportunityId.trim() ? { opportunityId: raw.opportunityId.trim() } : {}),
      };
      const target = request.targetTenderId;
      if (!target || !request.owner || (request.opportunityId !== undefined && request.opportunityId === target)) {
        // 形状不对：不碰网络、不建东西，也不写成「平台拒绝」。
        await host.auditContext({
          owner: request.owner, serviceId: request.serviceId ?? BID_IMPORT_SERVICE,
          event: 'context.blocked', action: request.action ?? BID_IMPORT_ACTION, targetTenderId: target,
        }).catch(() => undefined);
        return { ok: false, code: 'TARGET_UNKNOWN', message: MESSAGES.TARGET_UNKNOWN, retryable: false };
      }
      // 单飞：全局 1 把 + 按商机 1 把。第二条立刻返回，不排队。
      if (active || inFlight.has(target)) {
        await host.auditContext({
          owner: request.owner, serviceId: request.serviceId ?? BID_IMPORT_SERVICE,
          event: 'context.blocked', action: request.action ?? BID_IMPORT_ACTION, targetTenderId: target,
        }).catch(() => undefined);
        return { ok: false, code: ALREADY_IMPORTING, message: MESSAGES.ALREADY_IMPORTING, retryable: false };
      }
      active = true;
      inFlight.add(target);
      try {
        return await run(request);
      } finally {
        inFlight.delete(target);
        active = false;
      }
    },
    busy: () => active,
  };
}

// ── 崩溃窗口的第二层：启动扫描（只进清单，**不自动删**） ─────────────────────
//
// 回滚只在进程活着时有效。崩在「分配工作区之后、提交之前」会留下一个空工作区。
// 判定必须是「无 `project.json` **且** 会话表里没有该工作区行」两条同时成立：
// 只有一条时既可能是活工作区（老会话还在），也可能是用户手建的空目录，
// 两种都不该进清单。`.import-inflight` 只作为证据写进报告，不单独触发。

export interface BidImportOrphan {
  workspacePath: string;
  /** 崩溃标记还在（`<workspace>/.import-inflight`）。 */
  inflight: boolean;
  reason: string;
}

export interface BidImportOrphanScanDeps {
  /** `bid-writing/*` 的父目录（`<documents>/Sparkii/workspaces/bid-writing`）。 */
  workspacesRoot: string;
  /** 会话表里所有 `workspace_path`（大小写/分隔符不敏感比较）。 */
  sessionWorkspacePaths: readonly string[];
}

function pathKey(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/**
 * 扫一遍 `bid-writing/*`，返回「待清理清单」。纯判定 + `existsSync`，**不删任何东西**；
 * 调用方负责写诊断日志与 `errors.db`（`source: 'bid-import-cleanup'`）。
 */
export function findOrphanImportWorkspaces(deps: BidImportOrphanScanDeps): BidImportOrphan[] {
  let entries: string[] = [];
  try {
    // 只在真的存在时读目录：启动扫描不该因为「还没有任何项目」而报错。
    entries = readdirSync(deps.workspacesRoot, { withFileTypes: true })
      .filter((entry: { isDirectory: () => boolean }) => entry.isDirectory())
      .map((entry: { name: string }) => entry.name);
  } catch {
    return [];
  }
  const known = new Set(deps.sessionWorkspacePaths.map(pathKey));
  const orphans: BidImportOrphan[] = [];
  for (const name of entries) {
    const workspacePath = join(deps.workspacesRoot, name);
    if (existsSync(join(workspacePath, 'project.json'))) continue;
    if (known.has(pathKey(workspacePath))) continue;
    const inflight = existsSync(join(workspacePath, IMPORT_INFLIGHT_FILE));
    orphans.push({
      workspacePath,
      inflight,
      reason: '没有 project.json，且会话表里没有该工作区的行',
    });
  }
  return orphans;
}
