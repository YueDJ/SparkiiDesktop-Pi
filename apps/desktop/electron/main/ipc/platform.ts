import { ipcMain, app, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { type PiProviderInfo } from '@sparkii/agent-host';
import { runWorkflow, selectModel, createWorkflowRouteAction, type WorkflowRunHooks } from '../workflow.js';
import { executeOntologyTool } from '../ontology-tools.js';
import { loadSettings, updateSettings, type AppSettings } from '../settings.js';
import type { UpdateActionResult, UpdateSettingsPatch, UpdateSettingsPublic, UpdateState } from '../../preload/api-types.js';
import { patchRagSettings, ragFromSettings, type KnowledgeSelection } from '../rag-settings.js';
import { checkKnowledgeBaseUrl, isKnowledgeBackendId, knowledgeBackendSettings, patchKnowledgeSettings, type KnowledgeBackendId, type KnowledgeSettingsPartial } from '../knowledge-settings.js';
import { invalidBackendProbeResult, type KnowledgeProbeOverride } from '../knowledge-probe.js';
import { documentParseFromSettings } from '../document-parse-settings.js';
import { profilePoolMeta } from '../pool-meta.js';
import { buildProviderList, findReservedProviderConflict, isReservedKnowledgeProviderId, type ProviderApi } from '../provider-catalog.js';
import { PLATFORM_PROVIDER_ID } from '../platform-llm.js';
import { allocateAutoWorkspace } from '../workspace.js';
import { buildAgentSaddle } from '../saddle.js';
import { writePiModelsConfig } from '../pi-model-config.js';
import { probeProviderModels } from '../provider-probe.js';
import { redactChatEventForRenderer } from '../chat-event-redaction.js';
import { isTrustedAttachmentSender, writeAttachmentForOpen } from '../open-attachment.js';
import { type TaskGrant } from '@sparkii/approval';
import type { TaskAdmissionToken } from '../security/task-lifecycle.js';

import type { IpcContext } from './context.js';
import { documentsDir } from '../documents-dir.js';

export function createPlatformIpcRegistrars(ctx: IpcContext): Record<string, () => void> {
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
  const { rt, getWindow, logger, broker, senderId, transientPromptCancels, actionRouter, assertTaskOwner, bindRuntimeActions, startSessionTask, win, openSessions, sessionKnowledgeSelections, persistKnowledgeSelection, sessionKnowledgeSelection, inFlightWorkflowRuns, anchorDir, withProbeSlot, providerProbeTarget, removeTransientWaiter, ensureProcessPipe, bindConnectorRead, cacheRagFile, probeKnowledgeConnection, probeRag } = ctx;
  return {
    'sparkii:probeOntologyGraph': () => {
      ipcMain.handle('sparkii:probeOntologyGraph', async () => {
          if (rt.platform.managedByPlatform()) {
            return { ok: false, error: '平台模式下只提供 SparkiiRAG 数据集，本机本体连接不可用' };
          }
          const result = await executeOntologyTool({
            toolName: 'ontology.graph_summary',
            args: {},
            profileId: '',
            settings: await loadSettings(rt.dataDir),
            credential: await rt.knowledgeToken('sparkiionto'),
          });
          if (!result.ok) {
            return { ok: false, error: result.error?.message ?? '图谱自检失败' };
          }
          const summary = (result.data ?? {}) as {
            nodeCount?: number;
            edgeCount?: number;
            nodeTypes?: Record<string, number>;
          };
          return {
            ok: true,
            nodeCount: typeof summary.nodeCount === 'number' ? summary.nodeCount : 0,
            edgeCount: typeof summary.edgeCount === 'number' ? summary.edgeCount : 0,
            nodeTypes: summary.nodeTypes,
          };
        });
    },
    'sparkii:getSettings': () => {
      ipcMain.handle('sparkii:getSettings', async () => {
          const settings = await loadSettings(rt.dataDir);
          const {
            rag: _storedRag,
            sparkiionto: _storedOnto,
            documentParse: _storedDp,
            activeProviderId: rawActiveProviderId,
            providers: rawProviders,
            ...rest
          } = settings;
          const platformActive = rawActiveProviderId === PLATFORM_PROVIDER_ID;
          const apiKey = rawActiveProviderId && !platformActive ? await rt.keyFor(rawActiveProviderId) : null;
          const ragKey = await rt.keyFor('sparkiirag');
          const ontoToken = await rt.knowledgeToken('sparkiionto');
          return {
            ...rest,
            ...(rawActiveProviderId && !platformActive ? { activeProviderId: rawActiveProviderId } : {}),
            ...(rawProviders ? { providers: rawProviders.filter((p) => p?.id !== PLATFORM_PROVIDER_ID) } : {}),
            ...(apiKey ? { apiKey } : {}),
            rag: { ...ragFromSettings(settings), hasApiKey: Boolean(ragKey) },
            // 绝不回传 token：只回 hasToken。
            sparkiionto: { ...knowledgeBackendSettings('sparkiionto', settings), hasToken: Boolean(ontoToken) },
            documentParse: documentParseFromSettings(settings),
          };
        });
    },
    'sparkii:getApiKey': () => {
      ipcMain.handle('sparkii:getApiKey', (_e, providerId: string) => {
          if (isReservedKnowledgeProviderId(providerId)) return null;
          if (providerId === PLATFORM_PROVIDER_ID) return null;
          return rt.keyFor(providerId);
        });
    },
    'sparkii:listProviders': () => {
      ipcMain.handle('sparkii:listProviders', async () => {
          const settings = await loadSettings(rt.dataDir);
          const runtimeProviders = await withProbeSlot(async (client) => {
            const resp = await client.send({ type: 'list_providers' });
            if (!resp.success) throw new Error(resp.error ?? 'list_providers failed');
            return (resp.data ?? []) as PiProviderInfo[];
          });
          return buildProviderList(runtimeProviders, (settings.providers ?? []).filter((p) => p?.id !== PLATFORM_PROVIDER_ID));
        });
    },
    'sparkii:saveSettings': () => {
      ipcMain.handle('sparkii:saveSettings', async (_e, settings: unknown) => {
          const s = settings as AppSettings & {
            apiKey?: string;
            rag?: unknown;
            sparkiionto?: unknown;
            documentParse?: unknown;
          };
          // 唯一持久化自定义服务商的路径：知识后端凭据/平台 provider id 都是保留名。
          const conflict = findReservedProviderConflict(s.providers);
          if (conflict) {
            return {
              ok: false,
              error: `自定义服务商 id "${conflict}" 是保留名（sparkiirag / sparkiionto / ${PLATFORM_PROVIDER_ID}），请改用其它 id`,
            };
          }
          if (s.activeProviderId === PLATFORM_PROVIDER_ID) {
            return {
              ok: false,
              error: `服务商 id "${PLATFORM_PROVIDER_ID}" 是平台保留名，不能在本机配置`,
            };
          }
          const { apiKey, rag: _dropRag, sparkiionto: _dropOnto, documentParse: _dropDp, ...rest } = s;
          await updateSettings(rt.dataDir, (prev) => ({
            ...prev,
            ...rest,
            approvalTrustedDirs: prev.approvalTrustedDirs,
            rag: prev.rag,
            sparkiionto: prev.sparkiionto,
            documentParse: prev.documentParse,
          }));
          if (rest.logLevel) logger.level = rest.logLevel;
          if (s.activeProviderId) {
            await rt.setKey(s.activeProviderId, apiKey ?? '');
            await rt.pool.broadcast(
              apiKey
                ? { type: 'set_api_key', provider: s.activeProviderId, apiKey }
                : { type: 'remove_api_key', provider: s.activeProviderId },
            );
          }
          if (rt.syncPiModelConfig) await rt.syncPiModelConfig();
          else await writePiModelsConfig(rt.piAgentDir, s.providers ?? []);
          return { ok: true };
        });
    },
    'sparkii:saveKnowledgeSettings': () => {
      ipcMain.handle('sparkii:saveKnowledgeSettings', async (_e, backend: string, partial: KnowledgeSettingsPartial = {}) => {
          if (!isKnowledgeBackendId(backend)) return { ok: false, error: `未知知识后端：${backend || '（空）'}` };
          const next = partial ?? {};
          // 托管态字段级闸门（§2.1）：地址/凭据归平台，本机不得修改；绑定/阈值继续允许。
          if (rt.platform.managedByPlatform()) {
            if ((typeof next.baseUrl === 'string' && next.baseUrl.trim()) || (typeof next.apiKey === 'string' && next.apiKey.trim())) {
              return { ok: false, error: '平台托管态下连接地址与凭据由平台提供，无法在本机修改' };
            }
          }
          // 写严格：只在用户真的提供地址时校验，空地址沿用既有值。
          if (typeof next.baseUrl === 'string' && next.baseUrl.trim()) {
            const check = checkKnowledgeBaseUrl(next.baseUrl);
            if (!check.ok) return { ok: false, error: `知识库地址无效：${check.reason}` };
          }
          await patchKnowledgeSettings(rt.dataDir, backend, {
            baseUrl: next.baseUrl,
            similarityThreshold: next.similarityThreshold,
            vectorSimilarityWeight: next.vectorSimilarityWeight,
            bindings: next.bindings,
          });
          const token = typeof next.apiKey === 'string' ? next.apiKey.trim() : '';
          if (token) await rt.setKnowledgeToken(backend, token);
          return { ok: true };
        });
    },
    'sparkii:saveRagSettings': () => {
      ipcMain.handle('sparkii:saveRagSettings', async (_e, partial: {
          baseUrl?: string;
          similarityThreshold?: number;
          vectorSimilarityWeight?: number;
          bindings?: Array<{ agentId: string; defaultDatasetId: string }>;
          apiKey?: string;
        } = {}) => {
          // 托管态字段级闸门（§2.1）：**必须继续允许 bindings**（平台不包含默认库），
          // 所以不能整条拒绕；只挡地址与凭据。
          if (rt.platform.managedByPlatform()) {
            if ((typeof partial.baseUrl === 'string' && partial.baseUrl.trim()) || (typeof partial.apiKey === 'string' && partial.apiKey.trim())) {
              return { ok: false, error: '平台托管态下连接地址与凭据由平台提供，无法在本机修改' };
            }
          }
          await patchRagSettings(rt.dataDir, {
            baseUrl: partial.baseUrl,
            similarityThreshold: partial.similarityThreshold,
            vectorSimilarityWeight: partial.vectorSimilarityWeight,
            bindings: partial.bindings,
          });
          if (typeof partial.apiKey === 'string' && partial.apiKey.trim()) {
            await rt.setKey('sparkiirag', partial.apiKey);
          }
          return { ok: true };
        });
    },
    'sparkii:testRagConnection': () => {
      ipcMain.handle('sparkii:testRagConnection', async (_e, apiKey?: string | null) => {
          return probeRag(rt, apiKey);
        });
    },
    'sparkii:listRagDatasets': () => {
      ipcMain.handle('sparkii:listRagDatasets', async (_e, apiKey?: string | null) => {
          return probeRag(rt, apiKey);
        });
    },
    'sparkii:testKnowledgeConnection': () => {
      ipcMain.handle('sparkii:testKnowledgeConnection', async (_e, backend: string, override?: KnowledgeProbeOverride) => {
          if (!isKnowledgeBackendId(backend)) return invalidBackendProbeResult(backend);
          return probeKnowledgeConnection(rt, backend, override);
        });
    },
    'sparkii:listKnowledgeDatasets': () => {
      ipcMain.handle('sparkii:listKnowledgeDatasets', async (_e, backend: string, override?: KnowledgeProbeOverride) => {
          if (!isKnowledgeBackendId(backend)) return invalidBackendProbeResult(backend);
          return probeKnowledgeConnection(rt, backend, override);
        });
    },
    'sparkii:openAttachmentFile': () => {
      ipcMain.handle('sparkii:openAttachmentFile', async (event, args?: { name?: unknown; bytes?: unknown }) => {
          // Same sender discipline as the other privileged IPC handlers: only the app window
          // may ask main to write a file and hand it to the OS.
          const expected = getWindow()?.webContents.id;
          const sender = senderId(event);
          if (!isTrustedAttachmentSender(expected, sender)) {
            await rt.audit.append({ actor: rt.subject.userId, action: 'attachment.open_denied', resource: 'attachment', decision: 'denied' }).catch(() => undefined);
            return { ok: false, error: 'denied' };
          }
          return writeAttachmentForOpen(args ?? {}, join(app.getPath('temp'), 'sparkii-attachments'), (target) => shell.openPath(target));
        });
    },
    'sparkii:openRagDocument': () => {
      ipcMain.handle('sparkii:openRagDocument', async (
          _e,
          args: { backend?: string; datasetId: string; documentId: string; fileName?: string },
        ) => {
          // `backend` 缺省 = sparkiirag（既有 renderer 行为不变），仍然只把 path 回给 renderer。
          const backend: KnowledgeBackendId = isKnowledgeBackendId(args?.backend) ? args.backend : 'sparkiirag';
          const cached = await cacheRagFile({
            datasetId: String(args?.datasetId ?? ''),
            documentId: String(args?.documentId ?? ''),
            fileName: args?.fileName,
          }, backend);
          if (!cached.ok) return { ok: false, error: cached.error.message };
          const error = await shell.openPath(cached.path);
          if (error) return { ok: false, error };
          return { ok: true, path: cached.path };
        });
    },
    'sparkii:getSessionKnowledge': () => {
      ipcMain.handle('sparkii:getSessionKnowledge', (_e, sessionId: string) => {
          try {
            if (typeof sessionId !== 'string' || !sessionId.trim()) return { ok: false, error: 'invalid session', selection: null };
            return { ok: true, selection: sessionKnowledgeSelection(sessionId) };
          } catch (e) {
            return { ok: false, error: (e as Error).message, selection: null };
          }
        });
    },
    'sparkii:setSessionKnowledge': () => {
      ipcMain.handle('sparkii:setSessionKnowledge', (_e, sessionId: string, selection: KnowledgeSelection) => {
          try {
            if (typeof sessionId !== 'string' || !sessionId.trim()) return { ok: false, error: 'invalid session' };
            if (!selection || (selection.mode !== 'ids' && selection.mode !== 'all')) {
              return { ok: false, error: 'invalid selection' };
            }
            let normalized: KnowledgeSelection;
            if (selection.mode === 'ids') {
              if (!Array.isArray(selection.datasetIds) || !selection.datasetIds.every((id) => typeof id === 'string')) {
                return { ok: false, error: 'invalid selection' };
              }
              normalized = { mode: 'ids', datasetIds: [...selection.datasetIds] };
            } else {
              normalized = { mode: 'all' };
            }
            sessionKnowledgeSelections.set(sessionId, normalized);
            persistKnowledgeSelection(sessionId, normalized);
            return { ok: true };
          } catch (e) {
            return { ok: false, error: (e as Error).message };
          }
        });
    },
    'sparkii:listModels': () => {
      ipcMain.handle('sparkii:listModels', async (_e, providerId: string, apiKey?: string | null, override?: { baseUrl?: string; api?: ProviderApi }) => {
          try {
            const target = await providerProbeTarget(providerId, apiKey, override);
            const result = await probeProviderModels({ providerId, ...target });
            return {
              ok: result.ok,
              models: result.models ?? [],
              httpStatus: result.httpStatus,
              reason: result.reason,
              error: result.error,
            };
          } catch (e) {
            return { ok: false, error: (e as Error).message };
          }
        });
    },
    'sparkii:testConnection': () => {
      ipcMain.handle('sparkii:testConnection', async (_e, providerId: string, apiKey?: string | null, override?: { baseUrl?: string; api?: ProviderApi }) => {
          try {
            const target = await providerProbeTarget(providerId, apiKey, override);
            const result = await probeProviderModels({ providerId, ...target });
            return {
              ok: result.ok,
              latencyMs: result.latencyMs,
              httpStatus: result.httpStatus,
              reason: result.reason,
              error: result.error,
            };
          } catch (e) {
            return { ok: false, error: (e as Error).message };
          }
        });
    },
    'sparkii:prompt': () => {
      ipcMain.handle('sparkii:prompt', async (_e, text: string) => {
          const profileId = [...rt.profiles.keys()][0];
          if (!profileId) throw new Error('no profiles installed');
          const sessionId = randomUUID();
          const slot = await rt.pool.acquire(sessionId, {
            saddle: buildAgentSaddle(rt.agentOf(profileId), anchorDir(sessionId), undefined, undefined, undefined, undefined, false, rt.externalServices?.definitions()),
            meta: profilePoolMeta(rt, profileId),
          });
          bindRuntimeActions(slot, sessionId);
          bindConnectorRead(slot, profileId);
          let bindingLease: number | undefined;
          try {
            const binding = rt.pool.getBinding(sessionId);
            if (!binding) throw new Error(`unknown session ${sessionId}`);
            const lease = binding.lease;
            bindingLease = lease;
            const c = binding.client;
            const assertBinding = (): void => {
              const current = rt.pool.getBinding(sessionId);
              if (slot.getSessionId() !== sessionId || rt.pool.get(sessionId) !== c
                || current?.client !== c || current.lease !== lease) {
                throw new Error(`session ${sessionId} is no longer bound`);
              }
            };
            await selectModel(rt, 'chat', sessionId, undefined, assertBinding);
            assertBinding();
            const win = getWindow();
            await new Promise<void>((resolve, reject) => {
              let off = () => {};
              let settled = false;
              let sendSettled = false;
              let terminalEvent = false;
              const finish = (error?: Error) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                off();
                removeTransientWaiter(sessionId, waiter);
                if (error) reject(error);
                else resolve();
              };
              const timer = setTimeout(() => finish(new Error('prompt timeout')), 300_000);
              const waiterAdmission = rt.security?.taskLifecycle.currentAdmission?.(sessionId);
              const waiter = { lease, admission: waiterAdmission, cancel: () => finish(new Error(`session ${sessionId} is no longer bound`)) };
              const waiters = transientPromptCancels.get(sessionId) ?? [];
              waiters.push(waiter);
              transientPromptCancels.set(sessionId, waiters);
              assertBinding();
              off = c.onEvent((ev) => {
                try {
                  assertBinding();
                } catch (error) {
                  finish(error instanceof Error ? error : new Error(String(error)));
                  return;
                }
                win?.webContents.send('sparkii:event:chat-event', redactChatEventForRenderer({ ...ev, sessionId }));
                if (ev.type === 'agent_end' && ev.willRetry !== true) {
                  terminalEvent = true;
                  if (sendSettled) finish();
                }
              });
              c.send({ type: 'prompt', message: text }).then((resp) => {
                try {
                  assertBinding();
                  sendSettled = true;
                  if (!resp.success) finish(new Error(resp.error ?? 'prompt failed'));
                  else if (terminalEvent) finish();
                } catch (error) {
                  finish(error instanceof Error ? error : new Error(String(error)));
                }
              }).catch((error) => finish(error instanceof Error ? error : new Error(String(error))));
            });
          } finally {
            if (bindingLease !== undefined) {
              const current = rt.pool.getBinding(sessionId);
              if (current?.lease === bindingLease) await rt.security?.taskLifecycle.end(sessionId, 'session-ended');
              await rt.pool.release(sessionId, bindingLease);
            }
          }
          return { ok: true };
        });
    },
    'sparkii:runWorkflow': () => {
      ipcMain.handle('sparkii:runWorkflow', async (_e, profileId: string, input: Record<string, unknown>) => {
          const requestedWorkspace = typeof input.workspacePath === 'string' && input.workspacePath.trim()
            ? input.workspacePath
            : undefined;
          const workspacePath = requestedWorkspace
            ?? allocateAutoWorkspace(documentsDir(), profileId).workspacePath;
          let activeWorkflowSessionId: string | undefined;
          const routeAction: WorkflowRunHooks['routeAction'] = createWorkflowRouteAction({
            getActiveSessionId: () => activeWorkflowSessionId,
            assertTaskOwner,
            audit: rt.audit,
            actor: () => rt.subject?.userId ?? 'agent',
            actionRouter,
          });
          const sessionId = await runWorkflow(rt, getWindow, {
            ...input,
            workspacePath,
            workspaceKind: input.workspaceKind === 'user' ? 'user' : 'auto',
          }, broker, profileId, {
            async onReady(id, slot, bindingLease) {
              activeWorkflowSessionId = id;
              const current = rt.pool.getBinding(id);
              if (rt.pool.get(id) !== slot.client || current?.client !== slot.client || current.lease !== bindingLease) {
                throw new Error(`session ${id} is no longer bound`);
              }
              const entry = { slot, profileId, lease: bindingLease };
              inFlightWorkflowRuns.set(id, bindingLease);
              openSessions.set(id, entry);
              const assertBinding = (): void => {
                const live = rt.pool.getBinding(id);
                if (rt.pool.get(id) !== slot.client || live?.client !== slot.client || live.lease !== bindingLease
                  || openSessions.get(id) !== entry || openSessions.get(id)?.lease !== bindingLease
                  || inFlightWorkflowRuns.get(id) !== bindingLease) {
                  throw new Error(`session ${id} is no longer bound`);
                }
              };
              assertBinding();
              ensureProcessPipe(slot);
              bindRuntimeActions(slot, id);
              assertBinding();
              const startedTask = await startSessionTask(id, profileId, true, assertBinding);
              assertBinding();
              return startedTask.admission;
            },
            logger,
            async beforeRelease(id, bindingLease, workflowAdmission) {
              const open = openSessions.get(id);
              const ownsBinding = (): boolean => {
                const current = rt.pool.getBinding(id);
                return current?.lease === bindingLease && open?.lease === bindingLease
                  && openSessions.get(id) === open && rt.pool.get(id) === open?.slot.client;
              };
              if (!open || !ownsBinding()) return false;
              if (workflowAdmission) {
                if (rt.security?.taskLifecycle.currentAdmission?.(id) !== workflowAdmission) return false;
                await rt.security?.taskLifecycle.end(id, 'session-ended', workflowAdmission);
              } else if (rt.security?.taskLifecycle.currentAdmission?.(id) !== undefined) {
                return false;
              }
              if (!ownsBinding() || rt.security?.taskLifecycle.currentAdmission?.(id) !== undefined) return false;
              if (inFlightWorkflowRuns.get(id) === bindingLease) inFlightWorkflowRuns.delete(id);
              getWindow()?.webContents.send('sparkii:event:chat-event', { type: 'session_unbound', sessionId: id });
              if (openSessions.get(id) === open) openSessions.delete(id);
              return true;
            },
            routeAction,
          }, documentsDir());
          return { ok: true, sessionId };
        });
    },
    'sparkii:platformStatus': () => {
      ipcMain.handle('sparkii:platformStatus', () => rt.platform.status());
    },
    'sparkii:platformLogin': () => {
      ipcMain.handle('sparkii:platformLogin', async (_e, input: unknown) => {
          const rec = (input ?? {}) as { baseUrl?: unknown; email?: unknown; password?: unknown; remember?: unknown };
          if (typeof rec.baseUrl !== 'string' || rec.baseUrl.length > 2048
            || typeof rec.email !== 'string' || rec.email.length > 320
            || typeof rec.password !== 'string' || rec.password.length > 1024) {
            return { ok: false, code: 'BAD_CREDENTIALS' };
          }
          return rt.platform.login({
            baseUrl: rec.baseUrl,
            email: rec.email,
            password: rec.password,
            remember: rec.remember !== false,
          });
        });
    },
    'sparkii:platformLogout': () => {
      ipcMain.handle('sparkii:platformLogout', (_e, input?: { clearManaged?: unknown }) =>
          rt.platform.logout({ clearManaged: input?.clearManaged === true }));
    },
    'sparkii:platformRetry': () => {
      ipcMain.handle('sparkii:platformRetry', () => rt.platform.retry());
    },
    'sparkii:platformLlmRetry': () => {
      ipcMain.handle('sparkii:platformLlmRetry', async () => rt.platformLlm?.retry() ?? { ok: false });
    },
    'sparkii:platformLlmUseLocal': () => {
      ipcMain.handle('sparkii:platformLlmUseLocal', async () => rt.platformLlm?.useLocalModel() ?? { ok: false });
    },
    'sparkii:platformDismiss': () => {
      ipcMain.handle('sparkii:platformDismiss', () => rt.platform.dismissGate());
    },
    'sparkii:platformProbe': () => {
      ipcMain.handle('sparkii:platformProbe', async (_e, input?: { baseUrl?: unknown }) => {
          const baseUrl = typeof input?.baseUrl === 'string' && input.baseUrl.length <= 2048 ? input.baseUrl : undefined;
          const probe = await rt.platform.probePublicKey({ ...(baseUrl ? { baseUrl } : {}), force: true });
          return { kind: probe.kind };
        });
    },
    'sparkii:platformRefreshKnowledge': () => {
      ipcMain.handle('sparkii:platformRefreshKnowledge', () => rt.platform.refreshKnowledge());
    },
  };
}
