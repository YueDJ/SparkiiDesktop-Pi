import { ipcMain, app } from 'electron';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { listPiSessions, readPiSessionEntries, appendPiSessionName } from '@sparkii/agent-host';
import { modelTargetKey, resolveModelTarget, resolveSessionModel, selectModel } from '../workflow.js';
import { readReviewMeta, scanReviewOwners } from '../contract-review/review-store.js';
import { backfillContractReviewSessionTitles } from '../contract-review/session-title-backfill.js';
import { deleteSessionTitleFallback, readSessionTitleFallback } from '../contract-review/session-title-meta.js';
import { deleteContractSessionOwnerRecord } from '../contract-review/session-owner-meta.js';
import { loadSettings, updateSettings } from '../settings.js';
import type { UpdateActionResult, UpdateSettingsPatch, UpdateSettingsPublic, UpdateState } from '../../preload/api-types.js';
import { PLATFORM_PROVIDER_ID } from '../platform-llm.js';
import { doneSentinelSourceForProvider, stripTrailingDoneSentinels } from '@sparkii/ui/trailing-sentinel';
import { allocateAutoWorkspace } from '../workspace.js';
import { buildAgentSaddle } from '../saddle.js';
import { mutateQueues, type QueueMutation } from '../queue-mutation.js';
import type { AgentDataFileRef, DraftPromptContext } from '../../preload/api-types.js';
import { BID_IMPORT_ACTION } from '../bid-import.js';
import { type TaskGrant } from '@sparkii/approval';
import type { TaskAdmissionToken } from '../security/task-lifecycle.js';

import type { IpcContext } from './context.js';
import { documentsDir } from '../documents-dir.js';

export function createChatIpcRegistrars(ctx: IpcContext): Record<string, () => void> {
type OpenSession = {
    slot: Awaited<ReturnType<typeof rt.pool.acquire>>;
    profileId: string;
    lease: number;
  };

type StartedSessionTask = {
    grant?: TaskGrant;
    admission?: TaskAdmissionToken;
  };

type RuntimeRequestBinding = {
    sessionId: string;
    client: OpenSession['slot']['client'];
    lease: number | undefined;
    open?: OpenSession;
    assertBinding: () => void;
  };

interface PromptTurn {
    promptId: string;
    originToken: string;
    taskId?: string;
    admission?: TaskAdmissionToken;
    client: OpenSession['slot']['client'];
    lease: number;
    readyForSettled: boolean;
    terminal: boolean;
    started: boolean;
    retainTask: boolean;
    settled: Promise<void>;
    resolveSettled: () => void;
    queued: Promise<void>;
    releaseQueued: () => void;
  }

type UpdateServiceLike = {
    getAppVersion(): Promise<string>;
    getState(): Promise<UpdateState>;
    checkForUpdate(force?: boolean): Promise<UpdateActionResult>;
    downloadUpdate(opts: { version: string }): Promise<UpdateActionResult>;
    cancelDownload(): Promise<UpdateActionResult>;
    installUpdate(opts: { version: string }): Promise<UpdateActionResult>;
    clearDownloaded(opts: { version: string }): Promise<UpdateActionResult>;
    deferUpdate(): Promise<UpdateActionResult>;
    skipUpdate(opts: { version: string }): Promise<UpdateActionResult>;
    getSettings(): Promise<UpdateSettingsPublic>;
    saveSettings(partial: UpdateSettingsPatch): Promise<UpdateActionResult>;
    resetInstallId(): Promise<UpdateActionResult>;
    whenReady(): Promise<void>;
  };
  const { rt, getWindow, platformModelTarget, platformBlocksLocal, platformRoutingBlocked, platformRoutingBlockedMessage, platformContextHidden, pendingContextPrefixes, sessionDocumentAccess, principalFor, registerPrincipal, ownerFor, unavailable, memoryEnabledFor, resolveProjectTitles, openSessions, appliedModelBySession, promptTurnsBySession, anchorDir, memoryBlockFor, buildSaddle, withProbeSlot, injectProbeKey, chatStateData, assertOpenBinding, assertCapturedBinding, ensureOpenSession, ensureProcessPipe, scrubSessionFileBeforeOpen, readQueues, rebuildQueues, notifyContextOpened, bidImporter, importIdentityUnconfirmed, contractScopeKeyNow, contractTitleBackfillSkipped, CONTRACT_TITLE_BACKFILL_SKIP_TTL_MS, readContractOwnerCustomEntry, resolveContractSessionOwner, assertContractSessionVisible, inferContractProfileFromCwd, hasContractSessionMetadata, adoptOrphanPiSession, createSessionWithContext, promptSession, abortChatSession, appliedSessionTitles, applyChatTitle, withSessionDeletion, ensureSessionRecord, releaseSessionSlotInternal, parseSessionInputs, recoverInFlightAssistant } = ctx;
  return {
    'sparkii:openChatSession': () => {
      ipcMain.handle('sparkii:openChatSession', async (event, sessionId: string) => {
          const preRec = rt.chatSessions.get(sessionId);
          if (preRec) await assertContractSessionVisible(sessionId, preRec.profileId);
          const open = openSessions.get(sessionId);
          if (open) {
            if (!rt.chatSessions.get(sessionId)) throw new Error('session not found');
            registerPrincipal(sessionId, event);
            await scrubSessionFileBeforeOpen((() => {
              try { return rt.chatSessions.rawPiSessionFile(sessionId); } catch { return undefined; }
            })(), sessionId);
            // 进程还活着：起步 = getBranch() + streamingMessage。不读磁盘（首条 assistant 落盘前
            // 文件可能是空的，树上已有步骤行），也不用 get_messages 当时间线。
            const [entriesResp, stateResp] = await Promise.all([
              open.slot.client.send({ type: 'get_session_entries' }),
              open.slot.client.send({ type: 'get_state' }),
            ]);
            const rec = rt.chatSessions.get(sessionId);
            const entries = (entriesResp.data ?? []) as unknown[];
            const state = chatStateData(stateResp.data);
            const streaming = Boolean(state.isStreaming ?? state.streaming ?? false);
            const streamingMessage = state.streamingMessage
              ?? (streaming ? await recoverInFlightAssistant(open.slot.client, entries) : null);
            return {
              entries,
              streamingMessage: streamingMessage ?? null,
              streaming,
              inputs: parseSessionInputs(rec?.inputs),
              workspacePath: rec?.workspacePath ?? null,
              workspaceKind: rec?.workspaceKind ?? null,
            };
          }
          const rec = rt.chatSessions.get(sessionId) ?? (await listPiSessions(join(rt.piAgentDir, 'sessions'))).find((s) => s.id === sessionId);
          if (!rec) throw new Error('session not found');
          const stored = rt.chatSessions.get(sessionId);
          const file = (stored ? rt.chatSessions.rawPiSessionFile(sessionId) : undefined)
            ?? (rec as { piSessionFile?: string | null }).piSessionFile
            ?? (rec as { path?: string }).path;
          // B3/R6：磁盘回退分支（会话不在 chat_sessions 表）也要在读取 entries 前校验 owner。
          // profile 可能来自表记录、review meta/contract_owner、合同专属 metadata 或自动工作区路径反推；
          // 仅当可判定属于 contract-review 时才按 owner/fail-closed 校验（不误伤普通 agent 的用户自选工作区孤儿会话）。
          const diskOwner = await resolveContractSessionOwner(sessionId, file);
          const diskProfileId = stored?.profileId
            ?? (rec as { profileId?: string }).profileId
            ?? (diskOwner || hasContractSessionMetadata(file)
              ? 'contract-review'
              : inferContractProfileFromCwd((rec as { cwd?: string }).cwd));
          await assertContractSessionVisible(sessionId, diskProfileId, file);
          registerPrincipal(sessionId, event);
          const dead = (entries: unknown[]) => ({
            entries,
            streamingMessage: null,
            streaming: false,
            inputs: parseSessionInputs((rec as { inputs?: string }).inputs),
            workspacePath: (rec as { workspacePath?: string | null }).workspacePath ?? null,
            workspaceKind: (rec as { workspaceKind?: 'auto' | 'user' | null }).workspaceKind ?? null,
          });
          if (!file) return dead([]);
          await scrubSessionFileBeforeOpen(file, sessionId);
          try {
            return dead(readPiSessionEntries(file));
          } catch (e) {
            // 空会话或尚未落盘的会话（首条 assistant 才写 jsonl）没有文件，返回空时间线。
            if ((e as NodeJS.ErrnoException).code === 'ENOENT') return dead([]);
            throw e;
          }
        });
    },
    'sparkii:listChatSessions': () => {
      ipcMain.handle('sparkii:listChatSessions', async (
          _e,
          profileId?: string,
          opts?: { includeEmpty?: boolean },
        ) => {
          const all = await listPiSessions(join(rt.piAgentDir, 'sessions'));
          // 文件路径是会话的物理身份，`id` 不是 —— 两者真的会不一致：
          // Pi 在首条消息落盘之前那个 jsonl 是**空文件**，被 `switch_session` resume 时
          // 会给空文件补一个**新的** session id 写进 header，而文件名后缀还是创建时那个
          // （真机样本：`…01a23101-….jsonl` 里 header 写的 `01a23102-…`）。
          // 于是 `listPiSessions` 返回的 id 对不上 chat_sessions 表的主键：只按 id 关联
          // 会把这条会话当孤儿 —— 收养时按工作区路径反推 profileId，推不出来（用户自选
          // 工作区）就整条丢掉，行里只剩 DB 那条 “(no messages)” 的空记录，首条用户消息
          // 永远进不了标题。所以加第二判据：`pi_session_file` 指向同一份 jsonl 就是同一条。
          type ChatRow = NonNullable<ReturnType<typeof rt.chatSessions.get>>;
          // 同一段 IPC 里原来要 list() 两遍、再按 id 逐条 get()/rawPiSessionFile()（每行 2~3 条
          // SQL + 脱敏），20 条会话就是几十次往返；现在只取一次快照，后续都查内存表。
          const rows: ChatRow[] = rt.chatSessions.list();
          const normalizedPath = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
          const rawPiFile = (id: string): string | undefined => {
            try { return rt.chatSessions.rawPiSessionFile(id); } catch { return undefined; }
          };
          const recordById = new Map<string, ChatRow>();
          const recordByFile = new Map<string, ChatRow>();
          for (const row of rows) {
            recordById.set(row.id, row);
            const file = rawPiFile(row.id);
            if (file) recordByFile.set(normalizedPath(file), row);
          }
          // 快照里没有才回落到 get()（它还会试一次脱敏后的 id 作主键）。
          const recordOf = (id: string): ChatRow | undefined => recordById.get(id) ?? rt.chatSessions.get(id);
          const mapped: Array<{
            id: string;
            title?: string;
            firstMessage: string;
            profileId?: string;
            workspacePath?: string;
            updatedAt: number;
            piFile: string | null;
            pinned: boolean;
            archived: boolean;
            sortOrder: number | null;
            empty?: boolean;
            legacy?: boolean;
          }> = [];
          const seenIds = new Set<string>();
          const seenFiles = new Set<string>();
          for (const s of all) {
            const fileKey = s.path ? normalizedPath(s.path) : undefined;
            // 先按 id（精确创建路径），再按 jsonl 路径（id 被 Pi 改写过的旧会话）。
            let rec: ChatRow | undefined = recordOf(s.id) ?? (fileKey ? recordByFile.get(fileKey) : undefined);
            if (!rec) {
              const adopted = await adoptOrphanPiSession(s);
              if (!adopted) continue; // 无法推断归属的会话不进入历史列表
              rec = recordOf(s.id);
            }
            // 关联到表记录时用表主键当行 id：渲染层手里的 sessionId 就是它（高亮/打开都靠它），
            // 否则才退回文件里的 id。首条消息与名字一律取文件内容。
            const rowId = rec?.id ?? s.id;
            seenIds.add(rowId);
            if (fileKey) seenFiles.add(fileKey);
            mapped.push({
              id: rowId,
              title: s.name,
              firstMessage: s.firstMessage,
              profileId: rec?.profileId,
              workspacePath: rec?.workspacePath ?? s.cwd,
              updatedAt: s.modified.getTime(),
              piFile: s.path,
              pinned: rec?.pinned ?? false,
              archived: rec?.archived ?? false,
              sortOrder: rec?.sortOrder ?? null,
              empty: (s.messageCount ?? 0) === 0,
            });
          }
          // P9: a workspace-bound session can be real and user-visible before its
          // first Pi message is flushed. Generic callers may opt into those rows;
          // the default keeps the historical "empty chat drafts are invisible" rule.
          if (opts?.includeEmpty === true) {
            for (const rec of rows) {
              if (seenIds.has(rec.id)) continue;
              // 同一份 jsonl 已经作为上面某一行的来源出现过，就不能再补一条空行：
              // 那正是“标题永远停在「新会话 · 刚刚」”的另一半原因。
              const file = rawPiFile(rec.id);
              if (file && seenFiles.has(normalizedPath(file))) continue;
              mapped.push({
                id: rec.id,
                title: undefined,
                firstMessage: '(no messages)',
                profileId: rec.profileId,
                workspacePath: rec.workspacePath,
                updatedAt: rec.updatedAt,
                piFile: rec.piSessionFile,
                pinned: rec.pinned,
                archived: rec.archived,
                sortOrder: rec.sortOrder,
                empty: true,
              });
            }
          }
          // Read-only display fallback for sessions whose Pi jsonl has no name yet
          // (e.g. a project is created but no message has been sent, then the app is
          // restarted). Must go through the fenced workspace-file service keyed by
          // sessionId — never by bare workspacePath. No business/agent branching:
          // any session workspace containing project.json gets its name field used.
          // Missing/unreadable files fall through silently to the original logic.
          //
          // 这段原来是逐会话串行的 fenced 读：一次准入要走上百次规范路径探测（见
          // chat-session-titles.ts 头注释），8 个会话串起来就是秒级。现在按工作区去重、
          // 4 路并发、并按 project.json 的 mtime 缓存——缓存命中时只剩 stat。
          // R6：contract-review 会话按 owner（review meta / contract_owner 自定义条目）过滤；
          // 登录态只显示当前 userKey 的会话；无 owner legacy v1 仅 local 范围可见并标 legacy。
          const contractScopeKey = contractScopeKeyNow();
          const ownerMap = await scanReviewOwners(rt.dataDir).catch(() => new Map());
          const visibleMapped: typeof mapped = [];
          for (const row of mapped) {
            if (row.profileId !== 'contract-review') {
              visibleMapped.push(row);
              continue;
            }
            const owner = await resolveContractSessionOwner(row.id, row.piFile ?? rawPiFile(row.id), ownerMap);
            if (owner) {
              if (owner.scopeKey === contractScopeKey) visibleMapped.push(row);
            } else if (contractScopeKey === 'local') {
              visibleMapped.push({ ...row, legacy: true });
            }
          }
          mapped.length = 0;
          mapped.push(...visibleMapped);
          // 历史回填：已有 contract-review 会话若 Pi jsonl 无 session_info（旧 WorkbenchHome 从
          // 不发布标题），按 review meta.json.document.fileName 回填；不覆盖真实标题/用户锁定改名。
          // 仅查询 contract-review（或全量）时才执行；无 owner 的旧会话只探测一次，避免每轮列表重复读盘。
          if (!profileId || profileId === 'contract-review') {
            await backfillContractReviewSessionTitles({
              rows: mapped,
              resolveReview: (row) => {
                const skippedUntil = contractTitleBackfillSkipped.get(row.id);
                if (skippedUntil !== undefined && skippedUntil > Date.now()) return null;
                const fromMeta = ownerMap.get(row.id);
                if (fromMeta) return { userKey: fromMeta.userKey, reviewId: fromMeta.reviewId };
                const file = row.piFile ?? rawPiFile(row.id);
                const custom = readContractOwnerCustomEntry(file);
                if (custom?.reviewId) return { userKey: custom.userKey, reviewId: custom.reviewId };
                contractTitleBackfillSkipped.set(row.id, Date.now() + CONTRACT_TITLE_BACKFILL_SKIP_TTL_MS);
                return null;
              },
              readDocumentFileName: async (userKey, reviewId, sessionId) => {
                const metaRead = await readReviewMeta(rt.dataDir, userKey, reviewId).catch(() => null);
                if (!metaRead?.ok) return null;
                // 防旧 session 内 contract_owner 指向别的会话 review 时越权改名。
                if (metaRead.meta.sessionId !== sessionId) return null;
                return metaRead.meta.document.fileName;
              },
              isLockedByUser: (sessionId) => rt.chatSessions.get(sessionId)?.titleLockedByUser === true,
              appendSessionTitle: (piFile, title) => appendPiSessionName(piFile, title),
            });
            // 仅完成 preflight、尚无 Pi jsonl/ review meta 的会话：用主进程持久化的轻量标题兜底。
            for (const row of mapped) {
              if (row.profileId !== 'contract-review' || (typeof row.title === 'string' && row.title.trim())) continue;
              const fallbackTitle = await readSessionTitleFallback(rt.dataDir, row.id).catch(() => null);
              if (fallbackTitle) row.title = fallbackTitle;
            }
          }
          await resolveProjectTitles.apply(mapped);
          const filtered = profileId
            ? mapped.filter((m) => m.profileId === profileId || m.profileId === undefined)
            : mapped;
          return filtered.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
        });
    },
    'sparkii:getChatSession': () => {
      ipcMain.handle('sparkii:getChatSession', async (_e, sessionId: string) => {
          const rec = rt.chatSessions.get(sessionId);
          if (!rec) return null;
          await assertContractSessionVisible(sessionId, rec.profileId);
          return rec;
        });
    },
    'sparkii:createSession': () => {
      ipcMain.handle('sparkii:createSession', createSessionWithContext);
    },
    'sparkii:openAgentWithContext': () => {
      ipcMain.handle('sparkii:openAgentWithContext', async (
          event,
          agentId: string,
          context: DraftPromptContext = {},
          files?: AgentDataFileRef[],
        ) => {
          rt.agentOf(agentId); // unknown agents fail before allocating any workspace
          if (context.externalTarget !== undefined && (files?.length || context.files?.length)) return unavailable();
          if (context.externalTarget !== undefined) {
            //
            // PR-2：**薄封装**（只保留一个发布周期，plan §6-C1-5 / §6-C4）。内部转调唯一命令
            // `sparkii:bidImportTender`：复核一次、取附件、建会话、写交接单、提交 project.json、
            // 回滚、两条审计、导航全在那边；这里**不再**做预检 / `contextFiles` / 第二次建会话。
            // 旧渲染器（PR-3 未上）仍用这个入口，1 秒内拿到 `ok:true` 且项目已建好。
            const target = context.externalTarget;
            const principal = principalFor(event);
            if (!principal || !rt.externalServices || !target || typeof target !== 'object'
              || typeof target.service !== 'string' || typeof target.targetTenderId !== 'string'
              || (target.action !== undefined && typeof target.action !== 'string')) return unavailable();
            const identityBlocked = importIdentityUnconfirmed();
            if (identityBlocked) return { ok: false, error: identityBlocked };
            const imported = await bidImporter.importTender({
              agentId,
              targetTenderId: target.targetTenderId,
              source: 'renderer',
              owner: ownerFor(principal),
              serviceId: target.service,
              action: target.action ?? BID_IMPORT_ACTION,
            });
            if (!imported.ok) {
              return {
                ok: false,
                error: {
                  code: imported.code,
                  message: imported.message,
                  retryable: imported.retryable,
                  ...(imported.residue?.length ? { residue: imported.residue } : {}),
                },
              };
            }
            // 导航已由命令在提交点之后发过一次：这里**不许**再发（只导航一次）。
            return {
              ok: true,
              sessionId: imported.sessionId,
              workspacePath: imported.workspacePath,
              projectId: imported.projectId,
              importedMaterials: imported.importedMaterials,
              reused: imported.reused,
            };
          }
          const result = await createSessionWithContext(event, { ...context, profileId: agentId, files: files ?? context.files }, []);
          if (result.ok && result.sessionId) notifyContextOpened(agentId, result.sessionId);
          return result;
        });
    },
    'sparkii:openAgentSession': () => {
      ipcMain.handle('sparkii:openAgentSession', async (_event, agentId: string, sessionId: string) => {
          if (typeof agentId !== 'string' || typeof sessionId !== 'string' || !sessionId || !rt.agents.has(agentId)) return unavailable();
          const record = rt.chatSessions.get(sessionId) as { profileId?: string } | null;
          if (!record || record.profileId !== agentId) return unavailable();
          try {
            await assertContractSessionVisible(sessionId, record.profileId);
          } catch {
            return { ok: false as const, error: { code: 'FORBIDDEN', message: '无权访问该会话' } };
          }
          notifyContextOpened(agentId, sessionId);
          return { ok: true };
        });
    },
    'sparkii:promptSession': () => {
      ipcMain.handle('sparkii:promptSession', promptSession);
    },
    'sparkii:abortChat': () => {
      ipcMain.handle('sparkii:abortChat', async (_e, sessionId: string) => abortChatSession(sessionId));
    },
    'sparkii:getChatState': () => {
      ipcMain.handle('sparkii:getChatState', async (_e, sessionId: string) => {
          const open = openSessions.get(sessionId);
          if (!open) {
            return {
              streaming: false,
              steering: [],
              followUp: [],
              isCompacting: false,
              contextUsage: null,
            };
          }
          ensureProcessPipe(open.slot);
          const resp = await open.slot.client.send({ type: 'get_state' });
          if (!resp.success) throw new Error(resp.error ?? 'get_state failed');
          const data = chatStateData(resp.data);
          return {
            streaming: data.isStreaming ?? data.streaming ?? false,
            steering: data.steering ?? [],
            followUp: data.followUp ?? [],
            isCompacting: data.isCompacting ?? false,
            // 平台下发 context_window 缺失/0：不显示占比、不判超限（超限由网关 400 invalid_max_tokens 兜）。
            contextUsage: platformContextHidden() ? null : data.contextUsage ?? null,
          };
        });
    },
    'sparkii:queueMutate': () => {
      ipcMain.handle('sparkii:queueMutate', async (_e, sessionId: string, mutation: QueueMutation) => {
          const open = await ensureOpenSession(sessionId);
          const assertBinding = (): void => assertOpenBinding(sessionId, open);
          assertBinding();
          if (rt.sessionPromptGuard) {
            const admission = await rt.sessionPromptGuard(sessionId, open.profileId);
            if (!admission.ok) return admission;
          }
          const activeTurn = promptTurnsBySession.get(sessionId);
          if (!activeTurn?.readyForSettled
            || (!activeTurn.admission && rt.security?.taskLifecycle)
            || activeTurn.client !== open.slot.client || activeTurn.lease !== open.lease) {
            throw new Error(`session ${sessionId} has no current prompt turn`);
          }
          if (activeTurn.admission) rt.security?.taskLifecycle.assertCurrentAdmission?.(sessionId, activeTurn.admission);
          ensureProcessPipe(open.slot);
          const snapshot = await readQueues(open);
          assertBinding();
          const next = mutateQueues(snapshot, mutation);
      
          assertBinding();
          const clearResp = await open.slot.client.send({ type: 'clear_queue' });
          assertBinding();
          if (!clearResp.success) throw new Error(clearResp.error ?? 'clear_queue failed');
          await rebuildQueues(open.slot.client, next, assertBinding, activeTurn.originToken, activeTurn.promptId);
          return { ok: true, steering: next.steering, followUp: next.followUp };
        });
    },
    'sparkii:setChatTitle': () => {
      ipcMain.handle('sparkii:setChatTitle', async (_e, sessionId: string, title: string, source?: 'user' | 'agent') =>
          applyChatTitle(sessionId, title, source));
    },
    'sparkii:completeText': () => {
      ipcMain.handle('sparkii:completeText', async (_e, sessionId: string, text: string) => {
          const open = await ensureOpenSession(sessionId);
          if (rt.sessionPromptGuard) {
            const admission = await rt.sessionPromptGuard(sessionId, open.profileId);
            if (!admission.ok) return admission;
          }
          const assertBinding = (): void => assertOpenBinding(sessionId, open);
          assertBinding();
          const settings = await loadSettings(rt.dataDir);
          assertBinding();
          const platformTarget = platformModelTarget();
          const target = resolveModelTarget(settings, 'title', platformTarget, platformBlocksLocal()) ?? resolveModelTarget(settings, 'default', platformTarget, platformBlocksLocal());
          if (!target) {
            return platformRoutingBlocked()
              ? { ok: false, error: platformRoutingBlockedMessage() }
              : { ok: false };
          }
          if (target.provider === PLATFORM_PROVIDER_ID) {
            // 平台 provider 写 models.json 是异步 onChange 触发的；complete 前先确保同步完成。
            await rt.syncPiModelConfig?.();
            assertBinding();
            const key = await rt.keyFor(target.provider);
            if (key) await open.slot.client.send({ type: 'set_api_key', provider: target.provider, apiKey: key });
          }
          assertBinding();
          const resp = await open.slot.client.send({
            type: 'complete',
            provider: target.provider,
            modelId: target.modelId,
            text: String(text ?? ''),
          });
          assertBinding();
          if (!resp.success) return { ok: false };
          const out = stripTrailingDoneSentinels(String(resp.data ?? ''), doneSentinelSourceForProvider(target.provider)).trim();
          return out ? { ok: true, text: out, provider: target.provider } : { ok: false };
        });
    },
    'sparkii:setChatModel': () => {
      ipcMain.handle('sparkii:setChatModel', async (_e, sessionId: string, model: string | null) => {
          const open = openSessions.get(sessionId);
          const assertBinding = (): void => {
            if (open) assertOpenBinding(sessionId, open);
          };
          const settings = await loadSettings(rt.dataDir);
          assertBinding();
          if (platformRoutingBlocked()) throw new Error(platformRoutingBlockedMessage());
          const target = resolveSessionModel(settings, { model }, platformModelTarget(), platformBlocksLocal());
          if (open) {
            assertBinding();
            ensureProcessPipe(open.slot);
            if (target) {
              const applied = appliedModelBySession.get(sessionId);
              const changed = !applied || applied.provider !== target.provider || applied.modelId !== target.modelId;
              if (changed) {
                assertBinding();
                await selectModel(rt, 'chat', sessionId, `${target.provider}/${target.modelId}`, assertBinding);
                assertBinding();
                appliedModelBySession.set(sessionId, target);
                getWindow()?.webContents.send('sparkii:event:chat-event', {
                  type: 'model_change',
                  sessionId,
                  provider: target.provider,
                  modelId: target.modelId,
                });
              }
            }
          }
          assertBinding();
          rt.chatSessions.update(sessionId, { model: target ? modelTargetKey(target) : null });
          return { ok: true };
        });
    },
    'sparkii:setChatThinkingLevel': () => {
      ipcMain.handle('sparkii:setChatThinkingLevel', async (_e, sessionId: string, level: string | null) => {
          const rec = rt.chatSessions.get(sessionId);
          if (!rec) throw new Error('session not found');
          const open = openSessions.get(sessionId);
          const binding = rt.pool.getBinding(sessionId);
          const client = open?.slot.client ?? binding?.client;
          const lease = open?.lease ?? binding?.lease;
          const assertBinding = (): void => assertCapturedBinding(sessionId, open, client, lease);
          assertBinding();
          if (open && level) {
            ensureProcessPipe(open.slot);
            assertBinding();
            const resp = await open.slot.client.send({ type: 'set_thinking_level', level });
            assertBinding();
            if (!resp.success) throw new Error(resp.error ?? 'set_thinking_level failed');
          }
          if (level) {
            const settings = await loadSettings(rt.dataDir);
            assertBinding();
            const target = resolveSessionModel(settings, rec, platformModelTarget(), platformBlocksLocal());
            if (target) {
              assertBinding();
              await updateSettings(rt.dataDir, (latest) => ({
                ...latest,
                modelThinkingLevels: { ...(latest.modelThinkingLevels ?? {}), [`${target.provider}/${target.modelId}`]: level },
              }));
              assertBinding();
            }
          }
          assertBinding();
          const current = rt.chatSessions.get(sessionId);
          if (!current || current.thinkingLevel !== rec.thinkingLevel) {
            throw new Error(`session ${sessionId} thinking level changed concurrently`);
          }
          rt.chatSessions.update(sessionId, { thinkingLevel: level });
          return { ok: true };
        });
    },
    'sparkii:listThinkingLevels': () => {
      ipcMain.handle('sparkii:listThinkingLevels', async (_e, providerId: string, modelId: string) => {
          return withProbeSlot(async (client) => {
            await injectProbeKey(client, providerId);
            const modelResp = await client.send({ type: 'set_model', provider: providerId, modelId });
            if (!modelResp.success) throw new Error(modelResp.error ?? 'set_model failed');
            const resp = await client.send({ type: 'list_thinking_levels' });
            if (!resp.success) throw new Error(resp.error ?? 'list_thinking_levels failed');
            return (resp.data ?? []) as string[];
          });
        });
    },
    'sparkii:setChatWorkspace': () => {
      ipcMain.handle('sparkii:setChatWorkspace', async (_e, sessionId: string, path: string | null) => {
          const rec = rt.chatSessions.get(sessionId);
          if (!rec) throw new Error('session not found');
          const open = openSessions.get(sessionId);
          const binding = rt.pool.getBinding(sessionId);
          const client = open?.slot.client ?? binding?.client;
          const lease = open?.lease ?? binding?.lease;
          const admission = rt.security?.taskLifecycle.currentAdmission?.(sessionId);
          const assertCurrent = (allowCapturedAdmission = false): void => {
            assertCapturedBinding(sessionId, open, client, lease);
            const current = rt.security?.taskLifecycle.currentAdmission?.(sessionId);
            if (allowCapturedAdmission ? current !== admission : current !== undefined) {
              throw new Error(`session ${sessionId} admission is no longer current`);
            }
          };
          assertCurrent(true);
          const previousSaddle = open ? buildSaddle(open.profileId, sessionId) : undefined;
          const nextWorkspacePath = path ?? allocateAutoWorkspace(documentsDir(), rec.profileId).workspacePath;
          const nextWorkspaceKind = path ? 'user' as const : 'auto' as const;
          const nextSaddle = open ? buildAgentSaddle(
            rt.agentOf(open.profileId),
            anchorDir(sessionId),
            nextWorkspacePath,
            undefined,
            undefined,
            memoryBlockFor(open.profileId, {
              sessionId,
              profileId: open.profileId,
              workspacePath: nextWorkspacePath,
              workspaceKind: nextWorkspaceKind,
            }),
            memoryEnabledFor(open.profileId) && rt.memory?.getSettings().enabled === true,
            rt.externalServices?.definitions(),
          ) : undefined;
          if (admission) await rt.security?.taskLifecycle.end(sessionId, 'workspace-changed', admission);
          else await rt.security?.taskLifecycle.end(sessionId, 'workspace-changed');
          assertCurrent();
          if (open && nextSaddle) {
            assertCurrent();
            const resp = await open.slot.client.send({ type: 'configure_session', saddle: nextSaddle });
            assertCurrent();
            if (!resp.success) throw new Error(`configure_session failed: ${resp.error ?? 'unknown'}`);
          }
          assertCurrent();
          const current = rt.chatSessions.get(sessionId);
          if (!current || current.workspacePath !== rec.workspacePath || current.workspaceKind !== rec.workspaceKind) {
            if (open && previousSaddle) {
              assertCurrent();
              await open.slot.client.send({ type: 'configure_session', saddle: previousSaddle });
              assertCurrent();
            }
            throw new Error(`session ${sessionId} workspace changed concurrently`);
          }
          rt.chatSessions.update(sessionId, { workspaceKind: nextWorkspaceKind, workspacePath: nextWorkspacePath });
          return { ok: true };
        });
    },
    'sparkii:deleteChatSession': () => {
      ipcMain.handle('sparkii:deleteChatSession', async (_e, sessionId: string) => {
          const result = await withSessionDeletion(sessionId, async () => {
            const deletedSession = rt.chatSessions.get(sessionId);
            // 文件名里的 id 与 header.id 可能不同（见 listChatSessions）：已有记录的
            // `pi_session_file` 才是该删的那份 jsonl。必须在 delete 之前取，删完就查不到了。
            let deletedFile: string | undefined;
            try { deletedFile = rt.chatSessions.rawPiSessionFile(sessionId); } catch { deletedFile = undefined; }
            rt.memory?.markSourcesDeleted(sessionId, deletedSession?.workspacePath);
            rt.externalServices?.closeSession(sessionId);
            rt.agentDataSessions?.closeSession(sessionId);
            pendingContextPrefixes.delete(sessionId);
            rt.chatSessions.delete(sessionId);
            appliedSessionTitles.delete(sessionId);
            sessionDocumentAccess.clear(sessionId);
            await deleteContractSessionOwnerRecord(rt.dataDir, sessionId).catch(() => undefined);
            await deleteSessionTitleFallback(rt.dataDir, sessionId).catch(() => undefined);
            rt.security?.approvalMemory.clearSession(sessionId);
            try {
              if (deletedFile) await rm(deletedFile, { force: true });
              else {
                const found = (await listPiSessions(join(rt.piAgentDir, 'sessions'))).find((s) => s.id === sessionId);
                if (found) await rm(found.path, { force: true });
              }
            } catch { /* ignore */ }
            return { ok: true };
          });
          return result ?? { ok: true };
        });
    },
    'sparkii:setSessionPinned': () => {
      ipcMain.handle('sparkii:setSessionPinned', async (_e, sessionId: string, pinned: boolean, profileId?: string) => {
          await ensureSessionRecord(sessionId, profileId);
          rt.chatSessions.update(sessionId, { pinned: !!pinned });
          return { ok: true };
        });
    },
    'sparkii:setSessionArchived': () => {
      ipcMain.handle('sparkii:setSessionArchived', async (_e, sessionId: string, archived: boolean, profileId?: string) => {
          await ensureSessionRecord(sessionId, profileId);
          rt.chatSessions.update(sessionId, { archived: !!archived });
          return { ok: true };
        });
    },
    'sparkii:setSessionOrder': () => {
      ipcMain.handle('sparkii:setSessionOrder', async (_e, sessionId: string, sortOrder: number | null, profileId?: string) => {
          await ensureSessionRecord(sessionId, profileId);
          if (!rt.chatSessions.get(sessionId)) return { ok: true };
          rt.chatSessions.update(sessionId, { sortOrder: sortOrder });
          return { ok: true };
        });
    },
    'sparkii:cancelQueuedSession': () => {
      ipcMain.handle('sparkii:cancelQueuedSession', (_e, queueId: string) => {
          if (!rt.pool.cancelPending(queueId)) throw new Error('queue item not found');
          return { ok: true };
        });
    },
    'sparkii:releaseSessionSlot': () => {
      ipcMain.handle('sparkii:releaseSessionSlot', async (_e, sessionId: string) => {
          await releaseSessionSlotInternal(sessionId);
          return { ok: true };
        });
    },
  };
}
