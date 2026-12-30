import { ipcMain, dialog, app, shell } from 'electron';
import { mkdir } from 'node:fs/promises';
import { recordErrorSafe } from '../error-store.js';
import { explainModelCompatibility, findCompatibleModels, type ModelCapability } from '@sparkii/model-router';
import { sortAgents } from '../agent-catalog.js';
import { auditFacetsFromCounts, auditStoreFilter, clampAuditLimit, resolveAgentScope, type AuditQueryFilter, type AuditQueryRow } from '../../../src/audit/audit-query.js';
import { loadSettings } from '../settings.js';
import type { UpdateActionResult, UpdateSettingsPatch, UpdateSettingsPublic, UpdateState } from '../../preload/api-types.js';
import { PLATFORM_PROVIDER_ID } from '../platform-llm.js';
import { getCachedRuntimeVerification } from '../runtime-provision.js';
import type { ConnectorRequest, ConnectorSaveConfig } from '../../preload/api-types.js';
import { importUserSkill, listUserSkills, previewUserSkill, uninstallUserSkill } from '../skill-library.js';
import { DEFAULT_APPROVAL_TIMEOUT_MS, isIndividualOnlyProposal, type TaskGrant } from '@sparkii/approval';
import type { TaskAdmissionToken } from '../security/task-lifecycle.js';
import { stagingStampPath } from '../artifacts/pipeline.js';
import { precheckProjectClaim } from '../project-claim.js';
import type { CompileResult } from '../security/docx-compile-service.js';
import type { TocPageTarget } from '../../../shared/manuscript/toc-pages.js';
import type { PendingChapter } from '../../../shared/figures/pending-figures.js';
import type { FigureKind } from '../../../shared/figure-size.js';

import type { IpcContext } from './context.js';

export function createAppIpcRegistrars(ctx: IpcContext): Record<string, () => void> {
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
  const { rt, getWindow, logger, broker, platformModelTarget, platformRoutingBlocked, platformRoutingBlockedMessage, subscriptionOwners, senderId, principalFor, ownerFor, unavailable, rendererReservedPathError, workspaceFiles, readWorkspaceText, diagramRenderer, figurePipeline, artifacts, memoryService, win, withProbeSlot, injectProbeKey, MODEL_CAPABILITY_DEFAULTS, claimItemsFromInput, projectClaimHost, serializedClaim, withSessionDeletion, decideApprovalCore, UPDATE_DISABLED, UPDATE_DISABLED_STATE, UPDATE_DISABLED_SETTINGS, withUpdateService, versionOpts, userLibraryAgent } = ctx;
  return {
    'sparkii:agentDataRead': () => {
      ipcMain.handle('sparkii:agentDataRead', async (event, agentId: string, path: string, sessionId?: string) => {
          const principal = principalFor(event, sessionId);
          if (!principal || !rt.agentData) return unavailable();
          const reserved = await rendererReservedPathError(principal, path);
          return reserved ?? rt.agentData.read(agentId, path, principal);
        });
    },
    'sparkii:agentDataWrite': () => {
      ipcMain.handle('sparkii:agentDataWrite', async (event, agentId: string, path: string, content: string, sessionId?: string) => {
          const principal = principalFor(event, sessionId);
          if (!principal || !rt.agentData) return unavailable();
          const reserved = await rendererReservedPathError(principal, path);
          const rootPath = typeof path === 'string' ? path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '') : '';
          if (!rootPath || rootPath === '.') {
            await rt.audit.append({ actor: principal.principalId, action: 'agent-data.reserved_denied', resource: 'agent-data:', decision: 'denied', ...(principal.sessionId ? { sessionId: principal.sessionId } : {}) }).catch(() => undefined);
            return { ok: false as const, error: { code: 'RESERVED_PATH', message: 'agent-data root is not a writable target' } };
          }
          return reserved ?? rt.agentData.write(agentId, path, content, principal);
        });
    },
    'sparkii:agentDataList': () => {
      ipcMain.handle('sparkii:agentDataList', async (event, agentId: string, path: string, sessionId?: string) => {
          const principal = principalFor(event, sessionId);
          if (!principal || !rt.agentData) return unavailable();
          const reserved = await rendererReservedPathError(principal, path);
          return reserved ?? rt.agentData.list(agentId, path, principal);
        });
    },
    'sparkii:agentDataDelete': () => {
      ipcMain.handle('sparkii:agentDataDelete', async (event, agentId: string, path: string, sessionId?: string) => {
          const principal = principalFor(event, sessionId);
          if (!principal || !rt.agentData) return unavailable();
          const reserved = await rendererReservedPathError(principal, path);
          const rootPath = typeof path === 'string' ? path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '') : '';
          if (!rootPath || rootPath === '.') {
            await rt.audit.append({ actor: principal.principalId, action: 'agent-data.reserved_denied', resource: 'agent-data:', decision: 'denied', ...(principal.sessionId ? { sessionId: principal.sessionId } : {}) }).catch(() => undefined);
            return { ok: false as const, error: { code: 'RESERVED_PATH', message: 'agent-data root is not a deletable target' } };
          }
          return reserved ?? rt.agentData.delete(agentId, path, principal);
        });
    },
    'sparkii:agentDataSeal': () => {
      ipcMain.handle('sparkii:agentDataSeal', async (event, agentId: string, value: string, sessionId?: string) => {
          const principal = principalFor(event, sessionId);
          return principal && rt.agentData ? rt.agentData.seal(agentId, value, principal) : unavailable();
        });
    },
    'sparkii:agentDataUnseal': () => {
      ipcMain.handle('sparkii:agentDataUnseal', async (event, agentId: string, ref: string, sessionId?: string) => {
          const principal = principalFor(event, sessionId);
          return principal && rt.agentData ? rt.agentData.unseal(agentId, ref, principal) : unavailable();
        });
    },
    'sparkii:agentDataDeleteSealed': () => {
      ipcMain.handle('sparkii:agentDataDeleteSealed', async (event, agentId: string, ref: string, sessionId?: string) => {
          const principal = principalFor(event, sessionId);
          return principal && rt.agentData ? rt.agentData.deleteSealed(agentId, ref, principal) : unavailable();
        });
    },
    'sparkii:connectorGetConfig': () => {
      ipcMain.handle('sparkii:connectorGetConfig', async (event, service: string, sessionId?: string) => {
          const principal = principalFor(event, sessionId);
          if (!principal || !rt.externalServices) return unavailable();
          try { return rt.externalServices.getConfig(service); }
          catch { return { ok: false, error: { code: 'UNKNOWN_SERVICE', message: 'unknown external service' } }; }
        });
    },
    'sparkii:connectorSaveConfig': () => {
      ipcMain.handle('sparkii:connectorSaveConfig', async (event, service: string, config: ConnectorSaveConfig, sessionId?: string) => {
          const principal = principalFor(event, sessionId);
          return principal && rt.externalServices ? rt.externalServices.saveConfig(ownerFor(principal), service, config) : unavailable();
        });
    },
    'sparkii:connectorDeleteCredential': () => {
      ipcMain.handle('sparkii:connectorDeleteCredential', async (event, service: string, sessionId?: string) => {
          const principal = principalFor(event, sessionId);
          return principal && rt.externalServices ? rt.externalServices.deleteCredential(ownerFor(principal), service) : unavailable();
        });
    },
    'sparkii:connectorRequest': () => {
      ipcMain.handle('sparkii:connectorRequest', async (event, service: string, request: ConnectorRequest, sessionId?: string) => {
          const principal = principalFor(event, sessionId);
          return principal && rt.externalServices ? rt.externalServices.request(ownerFor(principal), service, request, request?.signalId) : unavailable();
        });
    },
    'sparkii:connectorCancel': () => {
      ipcMain.handle('sparkii:connectorCancel', async (event, service: string, operationId: string, sessionId?: string) => {
          const principal = principalFor(event, sessionId);
          return principal && rt.externalServices ? rt.externalServices.cancel(ownerFor(principal), service, operationId) : unavailable();
        });
    },
    'sparkii:connectorSubscribe': () => {
      ipcMain.handle('sparkii:connectorSubscribe', async (event, service: string, request: ConnectorRequest, sessionId?: string) => {
          const principal = principalFor(event, sessionId);
          if (!principal || !rt.externalServices) return unavailable();
          const id = senderId(event);
          const owner = ownerFor(principal);
          const result = await rt.externalServices.subscribe(owner, service, request, (connectorEvent, subscriptionId) => {
            const win = getWindow();
            if (id !== undefined && win && win.webContents.id !== id) return;
            win?.webContents.send('sparkii:event:connector-event', { subscriptionId, event: connectorEvent });
          });
          if (result.ok) subscriptionOwners.set(result.subscriptionId, { owner, senderId: id });
          return result;
        });
    },
    'sparkii:connectorUnsubscribe': () => {
      ipcMain.handle('sparkii:connectorUnsubscribe', async (event, subscriptionId: string) => {
          const principal = principalFor(event);
          const registered = subscriptionOwners.get(subscriptionId);
          const id = senderId(event);
          if (registered && registered.senderId !== undefined && registered.senderId !== id) return unavailable();
          const owner = registered?.owner ?? (principal ? ownerFor(principal) : '');
          const result = rt.externalServices ? rt.externalServices.unsubscribe(owner, subscriptionId) : unavailable();
          if (result.ok) subscriptionOwners.delete(subscriptionId);
          return result;
        });
    },
    'sparkii:connectorValidateTarget': () => {
      ipcMain.handle('sparkii:connectorValidateTarget', async (event, service: string, targetTenderId: string, action = 'button', sessionId?: string) => {
          const principal = principalFor(event, sessionId);
          return principal && rt.externalServices ? rt.externalServices.validateTarget(ownerFor(principal), service, targetTenderId, action) : unavailable();
        });
    },
    'sparkii:connectorLocalAction': () => {
      ipcMain.handle('sparkii:connectorLocalAction', async (event, service: string, action: string, args: Record<string, unknown>, sessionId?: string) => {
          const principal = principalFor(event, sessionId);
          return principal && rt.externalServices ? rt.externalServices.invokeLocalAction(ownerFor(principal), service, action, args) : unavailable();
        });
    },
    'sparkii:listMemories': () => {
      ipcMain.handle('sparkii:listMemories', () => memoryService().list());
    },
    'sparkii:addMemory': () => {
      ipcMain.handle('sparkii:addMemory', (_e, req: {
          scope: string; text: string; pinned?: boolean; agentId?: string;
          workspacePath?: string; workspaceKind?: 'auto' | 'user'; sessionId?: string; excerpt?: string;
        }) => {
          const rec = typeof req?.sessionId === 'string' ? rt.chatSessions.get(req.sessionId) : undefined;
          const workspacePath = req?.workspacePath || rec?.workspacePath || undefined;
          return memoryService().addMemory({
            ...req,
            workspacePath,
            workspaceKind: req?.workspaceKind ?? (rec && rec.workspaceKind === 'user' ? 'user' : 'auto'),
          });
        });
    },
    'sparkii:updateMemory': () => {
      ipcMain.handle('sparkii:updateMemory', (_e, id: string, patch: { text?: string; pinned?: boolean; status?: 'active' | 'superseded' }) =>
          memoryService().updateMemory(String(id), patch ?? {}));
    },
    'sparkii:deleteMemory': () => {
      ipcMain.handle('sparkii:deleteMemory', async (_e, id: string, opts?: { mode?: 'normal' | 'privacy'; includeHistory?: boolean }) => {
          const memory = memoryService();
          if (opts?.mode !== 'privacy') return memory.deleteMemory(String(id), opts ?? {});
          const sessionId = memory.privacySourceSessionFor(String(id));
          const result = await withSessionDeletion(sessionId, () => memory.deleteMemory(String(id), opts ?? {}), () => memory.privacyDeletePending(sessionId));
          return result ?? { ok: true, removed: [] };
        });
    },
    'sparkii:resolvePending': () => {
      ipcMain.handle('sparkii:resolvePending', (_e, id: string, decision: 'approve' | 'reject') =>
          memoryService().resolvePending(String(id), decision === 'approve' ? 'approve' : 'reject'));
    },
    'sparkii:archiveProject': () => {
      ipcMain.handle('sparkii:archiveProject', (_e, workspacePath: string, archived: boolean) =>
          memoryService().archiveProject(String(workspacePath), archived !== false));
    },
    'sparkii:getMemorySettings': () => {
      ipcMain.handle('sparkii:getMemorySettings', () => memoryService().getSettings());
    },
    'sparkii:saveMemorySettings': () => {
      ipcMain.handle('sparkii:saveMemorySettings', (_e, partial: Record<string, unknown>) =>
          memoryService().saveSettings(partial as never));
    },
    'sparkii:rebuildMemoryIndex': () => {
      ipcMain.handle('sparkii:rebuildMemoryIndex', () => memoryService().rebuildIndex());
    },
    'sparkii:repairProjectMemory': () => {
      ipcMain.handle('sparkii:repairProjectMemory', (_e, workspacePath: string, mode: 'empty' | 'replace', content?: string) =>
          memoryService().repairProjectMemory(String(workspacePath), mode === 'replace' ? 'replace' : 'empty', content));
    },
    'sparkii:searchMemory': () => {
      ipcMain.handle('sparkii:searchMemory', (_e, query: string, opts?: { limit?: number; includeHistory?: boolean }) =>
          memoryService().searchMemory(String(query ?? ''), opts ?? {}));
    },
    'sparkii:renderDiagram': () => {
      ipcMain.handle('sparkii:renderDiagram', async (
          _e,
          req: {
            sessionId: string;
            path: string;
            svg?: string;
            html?: string;
            sourceXml?: string;
            width?: number;
            height?: number;
            scale?: number;
          },
        ) => {
          const rendered = await diagramRenderer.render({
            // 二选一：结构图模板走 `html`，历史调用继续用 `svg`（服务层校验）。
            ...(typeof req?.svg === 'string' ? { svg: req.svg } : {}),
            ...(typeof req?.html === 'string' ? { html: req.html } : {}),
            ...(typeof req?.sourceXml === 'string' ? { sourceXml: req.sourceXml } : {}),
            ...(typeof req?.width === 'number' ? { width: req.width } : {}),
            ...(typeof req?.height === 'number' ? { height: req.height } : {}),
            ...(typeof req?.scale === 'number' ? { scale: req.scale } : {}),
          });
          if (!rendered.ok || !rendered.png) {
            return { ok: false, code: 'RENDER_FAILED', reason: rendered.error ?? 'render failed' };
          }
          return workspaceFiles.execute('writeBytes', {
            sessionId: String(req?.sessionId ?? ''),
            path: String(req?.path ?? ''),
            bytesBase64: rendered.png.toString('base64'),
          });
        });
    },
    'sparkii:compileDocx': () => {
      ipcMain.handle('sparkii:compileDocx', async (
          _e,
          req: {
            sessionId: string;
            outPath: string;
            title: string;
            chapters: Array<{ title: string; markdown: string; number?: number }>;
            images: string[];
            /** imageRef → 导出前取到的版本（I8）：编译期不符 ⇒ VERSION_CHANGED。 */
            imageVersions?: Record<string, string>;
            cover?: { projectCode?: string | null };
            /**
             * 界面上被跳过的空章节（只有标题、没正文，`buildExportChapters` 不导出它们）。
             * 与「有章标题、正文为空」同一类未完成态（P0-4）：导出必须拦并列清单。
             */
            emptyChapters?: string[];
          },
        ) => {
          const sessionId = String(req?.sessionId ?? '');
          // P1-2: heavy export/document modules are loaded on demand (real esbuild chunks).
          // A failed chunk load returns the existing COMPILE_FAILED shape instead of throwing raw.
          let compileDocx: typeof import('../security/docx-compile-service.js').compileDocx;
          let measureDocxPages: typeof import('../security/docx-page-measure.js').measureDocxPages;
          let resolveCompileProfile: typeof import('../security/docx-compile-profile.js').resolveCompileProfile;
          let preparePendingFigures: typeof import('../../../shared/figures/pending-figures.js').preparePendingFigures;
          let figureBaseNameOf: typeof import('../../../shared/manuscript/figure-kind.js').figureBaseNameOf;
          let figureKindOf: typeof import('../../../shared/manuscript/figure-kind.js').figureKindOf;
          try {
            const [compileMod, measureMod, profileMod, pendingMod, figureKindMod] = await Promise.all([
              import('../security/docx-compile-service.js'),
              import('../security/docx-page-measure.js'),
              import('../security/docx-compile-profile.js'),
              import('../../../shared/figures/pending-figures.js'),
              import('../../../shared/manuscript/figure-kind.js'),
            ]);
            compileDocx = compileMod.compileDocx;
            measureDocxPages = measureMod.measureDocxPages;
            resolveCompileProfile = profileMod.resolveCompileProfile;
            preparePendingFigures = pendingMod.preparePendingFigures;
            figureBaseNameOf = figureKindMod.figureBaseNameOf;
            figureKindOf = figureKindMod.figureKindOf;
          } catch (error) {
            return {
              ok: false,
              code: 'COMPILE_FAILED',
              reason: error instanceof Error ? error.message : String(error),
            };
          }
          const chapters: PendingChapter[] = (req?.chapters ?? []).map((c) => ({
            title: String(c.title ?? ''),
            markdown: String(c.markdown ?? ''),
            // 章号只透传：图号靠它（大纲一级章号），占位图改写不碰它。
            ...(Number.isInteger(c.number) ? { number: Number(c.number) } : {}),
          }));
          // P2b：素材占位（`pending:名称`）先换成本次导出的真实图片块——缺素材不再堵导出。
          // 正文文件不动；占位 PNG 与其它图一样走受控写入（Workspace Admission + audit）。
          const prepared = await preparePendingFigures(chapters, {
            exists: async (path) => (await workspaceFiles.execute('readBytes', { sessionId, path })).ok,
            stampOf: async (path) => {
              // 指纹不再落在 output/figures/*.txt：管线内部主目录只允许 staging，
              // 旧路径在这里映射成 output/.pipeline/staging/<basename>（一次迁移，重渲一次）。
              const read = await workspaceFiles.execute('read', { sessionId, path: stagingStampPath(path) });
              return read.ok && typeof read.content === 'string' ? read.content : null;
            },
            render: async ({ name, hint, pngPath, stampPath, stamp }) => {
              // 第二 PNG 写者已拆除：占位图也走管线内部 principal（白名单 + 出处 + 审计）。
              const resolved = await artifacts.resolveWorkspace(sessionId);
              if (!resolved?.workspaceId || !figurePipeline) return { ok: false, reason: '工作区未就绪' };
              const file = String(pngPath).split('/').pop()?.replace(/\.png$/i, '') ?? '';
              return figurePipeline.renderPlaceholder({
                workspaceId: resolved.workspaceId,
                sessionId,
                file,
                title: name,
                hint,
                stampPath,
                stamp,
              });
            },
          });
          const images = [];
          const refs = [
            ...(req?.images ?? []).filter((ref) => !String(ref).trim().toLowerCase().startsWith('pending:')),
            ...prepared.materials.map((material) => material.ref),
          ];
          /**
           * 图类型（规范第 2 批的高度档位）：语义只有一处（`shared/manuscript/figure-kind.ts`）。
           * 这里只负责把 spec 读出来——`output/figures/<name>.json` 的 `type` 说明它是数据图/甘特/
           * 结构图；读不到（没有 .json、人工换过的图、素材占位）就按引用名兜底。
           */
          const figureKindAt = async (ref: string): Promise<FigureKind> => {
            const base = figureBaseNameOf(ref);
            if (!base) return figureKindOf(ref);
            const source = await readWorkspaceText(sessionId, `output/figures/${base}.json`);
            if (!source) return figureKindOf(ref);
            try {
              return figureKindOf(ref, (JSON.parse(source) as { type?: unknown }).type);
            } catch {
              return figureKindOf(ref);
            }
          };
          for (const ref of [...new Set(refs)]) {
            const cleanRef = String(ref).replace(/^\.\//, '').replace(/\\/g, '/');
            const rel = cleanRef.startsWith('figures/')
              ? `output/${cleanRef}`
              : `output/manuscript/${cleanRef}`;
            const read = await workspaceFiles.execute('readBytes', { sessionId, path: rel });
            if (read.ok && read.bytesBase64) {
              const expected = req?.imageVersions?.[String(ref)] ?? req?.imageVersions?.[cleanRef];
              images.push({
                ref: String(ref),
                data: Buffer.from(read.bytesBase64, 'base64'),
                kind: await figureKindAt(String(ref)),
                ...(expected ? { expectedVersion: String(expected) } : {}),
              });
            }
          }
          const formatProfile = await resolveCompileProfile((path) => readWorkspaceText(sessionId, path));
          const title = String(req?.title ?? 'document');
          const cover = { projectCode: req?.cover?.projectCode ?? null };
          const skippedChapters = (req?.emptyChapters ?? []).map((name) => String(name ?? '').trim()).filter(Boolean);
          const deliverable = {
            deliverable: true as const,
            ...(skippedChapters.length ? { emptyChapters: skippedChapters } : {}),
          };
      
          /**
           * 交付闸门（B7 / P0-4）：缺字节、版本变化、三类未完成态**同一套返回形状**，
           * 审计里也留同一条 `denied`——「屏幕说拦了」与「审计说没导」必须可对账。
           */
          const blockedExport = async (result: CompileResult, outPath?: string) => {
            const isGate = result.code === 'FIGURE_UNRESOLVED'
              || result.code === 'VERSION_CHANGED'
              || result.code === 'INCOMPLETE_STATE';
            if (!isGate) {
              return {
                ok: false,
                code: 'COMPILE_FAILED',
                reason: result.error ?? 'compile failed',
                warnings: result.warnings,
              };
            }
            await auditBlocked({
              code: String(result.code),
              reason: result.error ?? 'export blocked',
              figures: result.figures?.map((item) => ({ ref: item.ref, label: item.label, chapter: item.chapter })) ?? [],
              changes: result.changes?.map((item) => ({ ref: item.ref, version: item.version })) ?? [],
              items: result.items?.map((item) => ({ code: item.code, label: item.label, where: item.where })) ?? [],
              ...(outPath ? { path: outPath } : {}),
            });
            return {
              ok: false,
              code: String(result.code),
              reason: result.error ?? 'export blocked',
              ...(result.figures ? { figures: result.figures } : {}),
              ...(result.changes ? { changes: result.changes } : {}),
              ...(result.items ? { items: result.items } : {}),
              warnings: result.warnings,
            };
          };
      
          const auditBlocked = async (payload: {
            code: string;
            reason: string;
            figures?: unknown[];
            changes?: unknown[];
            items?: unknown[];
            path?: string;
          }) => {
            await rt.audit.append({
              actor: rt.subject.userId,
              action: 'docx.export.blocked',
              resource: String(payload.path ?? req?.outPath ?? 'output/final/document.docx'),
              sessionId,
              decision: 'denied',
              capability: payload.code,
              payloadSummary: JSON.stringify({
                code: payload.code,
                reason: payload.reason,
                figures: payload.figures ?? [],
                changes: payload.changes ?? [],
                items: payload.items ?? [],
              }).slice(0, 500),
            }).catch(() => undefined);
          };
      
          /**
           * 目录页码（P0-1）：WPS 12 不刷新 `PAGEREF` 域，页码只能是导出期算出来的静态数字。
           * 算的办法是**量**：先编译一份（目录行留空）→ 用 WPS 转 PDF → 按页定位每条标题/图题/
           * 表题 → 回填静态页码再编译一次 → 再把成品量一遍验收（不一致就按新页码再编译一轮）。
           * 第 0 轮同时跑未完成态闸门：裸 pending: / 空章在这里就拦，不必等一次 4 秒的转 PDF。
           */
          const first = await compileDocx(prepared.chapters, images, title, formatProfile.profile, cover, {
            ...deliverable,
            measuring: true,
          });
          if (!first.ok || !first.docx) return blockedExport(first);
          const targets: TocPageTarget[] = first.tocTargets ?? [];
          const measured = await measureDocxPages(first.docx, targets);
          if (!measured.ok || measured.pages.size === 0) {
            // 量不出来（没装转换器 / 转换失败 / PDF 读不了 / 一条都没定位到）：
            // 与「目录页码空」同一类未完成态——拦下并说清楚怎么修，**不猜**页码。
            const reason = measured.reason
              ?? `目录页码量不出来：${targets.length} 条目录项一条都没在成品 PDF 里定位到`;
            const items = targets.map((target) => ({
              code: 'TOC_UNRESOLVED' as const,
              label: target.text,
              where: '目录',
              reason: '目录条目没有页码：成品分页量不出来',
            }));
            await auditBlocked({
              code: String(measured.code ?? 'TOC_UNMEASURED'),
              reason,
              items: items.slice(0, 50).map((item) => item.label),
            });
            return {
              ok: false,
              code: String(measured.code ?? 'TOC_UNMEASURED'),
              reason,
              items,
              warnings: [reason],
            };
          }
          let compiled = await compileDocx(prepared.chapters, images, title, formatProfile.profile, cover, {
            ...deliverable,
            tocPages: measured.pages,
          });
          if (!compiled.ok || !compiled.docx) return blockedExport(compiled);
          let finalDocx: Buffer = compiled.docx;
      
          // 验收：把**成品**再量一遍，目录行写的页码必须等于实际页（最多纠正两轮）。
          let pages = measured.pages;
          let verified = false;
          let corrections = 0;
          for (; corrections < 2; corrections += 1) {
            const check = await measureDocxPages(finalDocx, targets);
            if (!check.ok) break;
            const wrong = targets.filter((target) => check.pages.get(target.key) !== pages.get(target.key));
            if (wrong.length === 0) {
              verified = true;
              pages = check.pages;
              break;
            }
            // 页码宽度改变了目录的折行/分页：按这一遍量到的页再编译一次。
            pages = check.pages;
            const again = await compileDocx(prepared.chapters, images, title, formatProfile.profile, cover, {
              ...deliverable,
              tocPages: pages,
            });
            if (!again.ok || !again.docx) return blockedExport(again);
            compiled = again;
            finalDocx = again.docx;
          }
      
          const written = await workspaceFiles.execute('writeBytes', {
            sessionId,
            path: String(req?.outPath ?? 'output/final/document.docx'),
            bytesBase64: finalDocx.toString('base64'),
          });
          // 导出体检（正文引用了不存在的图、字面编号对不上、格式要求没识别）随文件一起回给 UI：
          // 不阻断导出，但用户必须看见。素材待替换清单（P0-4）单独回，界面要弹窗 + 一行摘要。
          return {
            ...written,
            warnings: [
              ...formatProfile.warnings,
              ...compiled.warnings,
              ...prepared.warnings,
              ...(verified || corrections === 0 ? [] : ['目录页码复量未完全对齐（已按最接近的一遍写入），建议再导出一次']),
            ],
            materials: compiled.materials ?? [],
            toc: {
              entries: targets.length,
              verified,
              corrections,
              pageCount: measured.pageCount,
              converter: measured.converter?.kind ?? '',
            },
            format: formatProfile.summary,
          };
        });
    },
    'sparkii:projectClaimPrecheck': () => {
      ipcMain.handle('sparkii:projectClaimPrecheck', async (_event, input: unknown) => {
          const items = claimItemsFromInput(input);
          return serializedClaim(() => precheckProjectClaim(projectClaimHost, items));
        });
    },
    'sparkii:listUserSkills': () => {
      ipcMain.handle('sparkii:listUserSkills', async () => {
          const agent = userLibraryAgent(rt);
          if (!agent) return { agent: null, skills: [] };
          return {
            agent: { id: agent.id, name: agent.manifest.displayName ?? agent.id },
            skills: await listUserSkills(agent.skillsDir),
          };
        });
    },
    'sparkii:listAgentSkills': () => {
      ipcMain.handle('sparkii:listAgentSkills', async (_e, agentId: string) => {
          const agent = rt.agents.get(String(agentId ?? ''));
          if (!agent) return { skills: [] };
          return { skills: await listUserSkills(agent.skillsDir) };
        });
    },
    'sparkii:previewUserSkill': () => {
      ipcMain.handle('sparkii:previewUserSkill', async (_e, sourceDir: string) => {
          return previewUserSkill(String(sourceDir ?? ''));
        });
    },
    'sparkii:chooseSkillFolder': () => {
      ipcMain.handle('sparkii:chooseSkillFolder', async () => {
          const e2e = process.env.SPARKII_E2E_SKILL_DIR;
          if (e2e) return { path: e2e };
          const win = getWindow();
          const result = win
            ? await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
            : { canceled: true, filePaths: [] as string[] };
          return result.canceled ? {} : { path: result.filePaths[0] };
        });
    },
    'sparkii:importUserSkill': () => {
      ipcMain.handle('sparkii:importUserSkill', async (_e, opts: { sourceDir?: string; overwrite?: boolean } = {}) => {
          const agent = userLibraryAgent(rt);
          if (!agent) return { ok: false, reason: 'no-user-library' };
          const sourceDir = String(opts.sourceDir ?? '');
          const result = await importUserSkill(agent.skillsDir, sourceDir, { overwrite: opts.overwrite });
          if (result.ok) {
            await rt.audit.append({
              actor: rt.subject.userId,
              action: 'skill.installed',
              resource: result.name,
              payloadSummary: sourceDir,
            });
          }
          return result;
        });
    },
    'sparkii:uninstallUserSkill': () => {
      ipcMain.handle('sparkii:uninstallUserSkill', async (_e, opts: { name?: string } = {}) => {
          const agent = userLibraryAgent(rt);
          if (!agent) return { ok: false, reason: 'no-user-library' };
          const name = String(opts.name ?? '');
          const result = await uninstallUserSkill(agent.skillsDir, name);
          if (result.ok) {
            await rt.audit.append({
              actor: rt.subject.userId,
              action: 'skill.uninstalled',
              resource: name,
              payloadSummary: name,
            });
          }
          return result;
        });
    },
    'sparkii:openUserSkillsDir': () => {
      ipcMain.handle('sparkii:openUserSkillsDir', async () => {
          const agent = userLibraryAgent(rt);
          if (!agent) return { ok: false, reason: 'no-user-library' };
          await mkdir(agent.skillsDir, { recursive: true });
          try {
            await shell.openPath(agent.skillsDir);
          } catch {
            /* headless / E2E: still return the path */
          }
          return { ok: true, path: agent.skillsDir };
        });
    },
    'sparkii:getModelOptions': () => {
      ipcMain.handle('sparkii:getModelOptions', async (_e, agentId?: string) => {
          const settings = await loadSettings(rt.dataDir);
          const platformTarget = platformModelTarget();
          const platformConfig = platformTarget ? rt.platformLlm?.modelConfig?.() : null;
          const optionsRequirements = agentId
            ? (rt.agentOf(agentId).manifest.modelRequirements ?? { requires: ['chat'] })
            : { requires: ['chat'] };
          if (platformTarget && platformConfig) {
            const requirements = optionsRequirements;
            const capabilities = (platformConfig.capabilities ?? ['chat']) as ModelCapability[];
            const declared = platformConfig.capabilitiesDeclared;
            const descriptor = {
              provider: PLATFORM_PROVIDER_ID,
              modelId: platformConfig.model,
              capabilities,
              capabilitiesRegistered: declared,
            };
            const compatibility = declared
              ? explainModelCompatibility([descriptor], requirements)
              : [{ provider: PLATFORM_PROVIDER_ID, modelId: platformConfig.model, compatible: true, missing: [] as ModelCapability[], missingPreferred: [] as ModelCapability[], registered: false }];
            const compatible = compatibility.filter((item) => item.compatible).map((item) => item.modelId);
            return {
              defaultModel: platformConfig.model,
              models: [platformConfig.model],
              provider: PLATFORM_PROVIDER_ID,
              supportsImages: capabilities.includes('vision'),
              modelRequirements: requirements,
              compatibleModels: compatible,
              incompatibleModels: [platformConfig.model].filter((modelId) => !compatible.includes(modelId)),
              modelCompatibility: compatibility.map(({ modelId, compatible: ok, missing, missingPreferred, registered }) => ({
                modelId, compatible: ok, missing, missingPreferred, registered,
              })),
            };
          }
          // 平台目标存在但配置暂不可用，或 local_fallback=off 的 B/D：不探测本地 provider。
          if ((platformTarget && !platformConfig) || platformRoutingBlocked()) {
            return {
              defaultModel: null,
              models: [],
              provider: platformTarget ? PLATFORM_PROVIDER_ID : '',
              supportsImages: false,
              modelRequirements: optionsRequirements,
              compatibleModels: [],
              incompatibleModels: [],
              modelCompatibility: [],
              fallbackBlocked: platformRoutingBlocked(),
              ...(platformRoutingBlocked() ? { error: platformRoutingBlockedMessage() } : {}),
            };
          }
          const providerId = settings.activeProviderId ?? 'deepseek';
          const modelEntries = await withProbeSlot(async (client) => {
            await injectProbeKey(client, providerId);
            const resp = await client.send({ type: 'list_models', provider: providerId });
            if (!resp.success) return [] as Array<{ modelId: string; supportsImages?: boolean }>;
            return (resp.data ?? []) as Array<{ modelId: string; supportsImages?: boolean }>;
          }).catch(() => [] as Array<{ modelId: string; supportsImages?: boolean }>);
          const models = modelEntries.map((m) => m.modelId);
          const supportsImages: Record<string, boolean> = {};
          for (const m of modelEntries) supportsImages[m.modelId] = m.supportsImages ?? false;
          const requirements = agentId
            ? (rt.agentOf(agentId).manifest.modelRequirements ?? { requires: ['chat'] })
            : { requires: ['chat'] };
          const descriptors = modelEntries.map((m) => {
            const registered = MODEL_CAPABILITY_DEFAULTS[m.modelId];
            return {
              provider: providerId,
              modelId: m.modelId,
              // 未登记的模型只知道「能聊天」和「list_models 报的图片支持」，
              // 其余能力一律记作「不知道」，由下游区分「未知」与「已知不支持」。
              capabilities: registered ?? ([
                'chat',
                'toolCall',
                ...(m.supportsImages ? ['vision' as const] : []),
              ] as ModelCapability[]),
              capabilitiesRegistered: registered !== undefined,
            };
          });
          const compatible = findCompatibleModels(descriptors, requirements);
          const compatibleSet = new Set(compatible.map((m) => m.modelId));
          return {
            defaultModel: settings.defaultModel ?? null,
            models,
            provider: providerId,
            supportsImages,
            modelRequirements: requirements,
            compatibleModels: models.filter((modelId) => compatibleSet.has(modelId)),
            incompatibleModels: models.filter((modelId) => !compatibleSet.has(modelId)),
            // 按模型给出「缺哪几项 + 能力是否登记过」，让界面能说清原因而不是笼统警告。
            modelCompatibility: explainModelCompatibility(descriptors, requirements).map(({ modelId, compatible: ok, missing, missingPreferred, registered }) => ({
              modelId,
              compatible: ok,
              missing,
              // 软偏好缺哪几项单独报：硬要求决定「能不能用」，偏好只决定「提示一句更好」。
              missingPreferred,
              registered,
            })),
          };
        });
    },
    'sparkii:getRuntimePool': () => {
      ipcMain.handle('sparkii:getRuntimePool', () => rt.pool.snapshot());
    },
    'sparkii:getLocalSubject': () => {
      ipcMain.handle('sparkii:getLocalSubject', () => ({
          userId: rt.subject.userId,
          roles: rt.subject.roles,
        }));
    },
    'sparkii:listAgents': () => {
      ipcMain.handle('sparkii:listAgents', () =>
          sortAgents([...rt.profiles.values()].map((pr) => ({
            id: pr.profile.manifest.name,
            name: pr.profile.manifest.name,
            displayName: pr.profile.manifest.displayName,
            sortOrder: pr.profile.manifest.sortOrder,
            surfaceType: rt.agentOf(pr.profile.manifest.name).manifest.surface.type,
            projectScoped: rt.agentOf(pr.profile.manifest.name).manifest.surface.projectScoped,
            capabilities: pr.profile.manifest.capabilities,
            knowledge: pr.profile.manifest.knowledge,
          }))),
        );
    },
    'sparkii:listTrustedDirs': () => {
      ipcMain.handle('sparkii:listTrustedDirs', () => rt.security?.trustedDirs.list() ?? []);
    },
    'sparkii:addTrustedDir': () => {
      ipcMain.handle('sparkii:addTrustedDir', async (_e, rawPath: string) => {
          if (!rt.security) return { ok: false, error: { code: 'UNAVAILABLE', message: '平台安全层不可用' } };
          let workspaceRoots: string[] = [];
          try {
            workspaceRoots = rt.chatSessions.list()
              .map((session) => session.workspacePath)
              .filter((path): path is string => typeof path === 'string' && path.trim().length > 0);
          } catch {
            workspaceRoots = [];
          }
          return rt.security.trustedDirs.add(String(rawPath ?? ''), 'settings', { workspaceRoots });
        });
    },
    'sparkii:removeTrustedDir': () => {
      ipcMain.handle('sparkii:removeTrustedDir', async (_e, path: string) => {
          if (!rt.security) return { ok: false };
          return rt.security.trustedDirs.remove(String(path ?? ''));
        });
    },
    'sparkii:listPendingApprovals': () => {
      ipcMain.handle('sparkii:listPendingApprovals', () =>
          rt.gate.listPending().map((proposal) => ({
            ...proposal,
            timeoutMs: proposal.timeoutMs
              ?? rt.profiles.get(proposal.profileId)?.profile.security.approval.timeoutMs
              ?? DEFAULT_APPROVAL_TIMEOUT_MS,
          })));
    },
    'sparkii:decideApproval': () => {
      ipcMain.handle('sparkii:decideApproval', async (
          _e,
          id: string,
          approved: boolean,
          note?: string,
          approvalScope?: 'once' | 'session' | 'trust-dir',
        ) => {
          // 复用 decideApprovalCore：内部调用 rt.gate.decide 并结算 broker.decide（不执行动作）。
          return decideApprovalCore(id, approved, note, approvalScope);
        });
    },
    'sparkii:decideApprovalsBatch': () => {
      ipcMain.handle('sparkii:decideApprovalsBatch', async (
          _e,
          ids: unknown,
          approved: boolean,
          note?: string,
        ) => {
          const requested = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0) : [];
          const results: Array<{ id: string; status: 'approved' | 'denied' | 'skipped' | 'failed'; error?: string }> = [];
          let decidedCount = 0;
          let skippedHighRisk = 0;
          let skippedRequiresIndividual = 0;
          for (const id of [...new Set(requested)]) {
            const pending = rt.gate.get(id);
            if (!pending) {
              // 悬挂 resolver/残留提案：不批量绕过、安全结算为拒绝。
              try { broker.decide(id, { approved: false, status: 'denied', cancelReason: 'user-denied' }); } catch { /* best effort */ }
              results.push({ id, status: 'skipped', error: 'NOT_PENDING' });
              continue;
            }
            if (isIndividualOnlyProposal(pending)) {
              if (pending.risk === 'high-risk') {
                // 高风险永远逐条二次确认，绝不因批量/静音被绕过。
                skippedHighRisk += 1;
                results.push({ id, status: 'skipped', error: 'HIGH_RISK_REQUIRES_INDIVIDUAL_CONFIRM' });
              } else {
                // profile.require-approval / individualOnly 同样必须逐条确认，不允许被批量允许/拒绝绕过。
                skippedRequiresIndividual += 1;
                results.push({ id, status: 'skipped', error: 'REQUIRES_INDIVIDUAL_CONFIRM' });
              }
              continue;
            }
            try {
              const out = await decideApprovalCore(id, approved, note, approved ? 'once' : undefined);
              const status = out?.status === 'approved' ? 'approved' : out?.status === 'denied' ? 'denied' : 'skipped';
              if (status !== 'skipped') decidedCount += 1;
              results.push({ id, status });
            } catch (error) {
              try { broker.decide(id, { approved: false, status: 'denied', cancelReason: 'user-denied' }); } catch { /* best effort */ }
              results.push({ id, status: 'failed', error: error instanceof Error ? error.message : String(error) });
            }
          }
          try {
            await rt.audit.append({
              actor: rt.subject.userId,
              action: approved ? 'approval.batch-approved' : 'approval.batch-denied',
              resource: 'approval',
              decision: approved ? 'approved' : 'denied',
              payloadSummary: JSON.stringify({ requested: requested.length, decided: decidedCount, skippedHighRisk, skippedRequiresIndividual }),
            });
          } catch { /* 审批决定已写各自审计；汇总审计失败不伪造结果 */ }
          return { ok: true, results, decided: decidedCount, skippedHighRisk, skippedRequiresIndividual };
        });
    },
    'sparkii:listSessionApprovals': () => {
      ipcMain.handle('sparkii:listSessionApprovals', () => {
          const memory = rt.security?.approvalMemory;
          if (!memory) return [];
          return memory.list().map((grant) => ({ ...grant }));
        });
    },
    'sparkii:revokeSessionApproval': () => {
      ipcMain.handle('sparkii:revokeSessionApproval', async (_e, input: {
          sessionId?: string; kind?: 'shell' | 'tool'; toolName?: string; resourceKey?: string;
        }) => {
          const memory = rt.security?.approvalMemory;
          if (!memory || !input || typeof input.sessionId !== 'string') return { ok: false };
          const revoked = input.kind === 'tool'
            ? memory.revokeTool(input.sessionId, String(input.toolName ?? ''), String(input.resourceKey ?? ''))
            : memory.revokeShell(input.sessionId);
          if (revoked) {
            try {
              await rt.audit.append({
                actor: rt.subject.userId,
                action: 'approval.session-grant-revoked',
                resource: 'approval',
                sessionId: input.sessionId,
                decision: 'approved',
                payloadSummary: input.kind === 'tool' ? `tool:${String(input.toolName ?? '')}` : 'shell',
              });
            } catch { /* 撤销已生效；审计失败不回滚授权状态 */ }
          }
          return { ok: true, revoked };
        });
    },
    'sparkii:revokeAllSessionApprovals': () => {
      ipcMain.handle('sparkii:revokeAllSessionApprovals', async (_e, sessionId: string) => {
          const memory = rt.security?.approvalMemory;
          if (!memory || typeof sessionId !== 'string') return { ok: false };
          const before = memory.list().filter((grant) => grant.sessionId === sessionId).length;
          memory.clearSession(sessionId);
          try {
            await rt.audit.append({
              actor: rt.subject.userId,
              action: 'approval.session-grant-revoked',
              resource: 'approval',
              sessionId,
              decision: 'approved',
              payloadSummary: `all:${before}`,
            });
          } catch { /* best effort */ }
          return { ok: true, revoked: before };
        });
    },
    'sparkii:auditApprovalUiAction': () => {
      ipcMain.handle('sparkii:auditApprovalUiAction', async (_e, action: unknown) => {
          const allowed = action === 'pause-auto-popup' || action === 'resume-auto-popup' || action === 'dismiss-drawer';
          if (!allowed) return { ok: false };
          try {
            await rt.audit.append({
              actor: rt.subject.userId,
              action: `approval.ui-${action}`,
              resource: 'approval',
              decision: 'approved',
              payloadSummary: String(action),
            });
          } catch { /* 本地 UI 状态不因审计失败回滚 */ }
          return { ok: true };
        });
    },
    'sparkii:queryAudit': () => {
      ipcMain.handle('sparkii:queryAudit', async (_e, rawFilter: unknown) => {
          const filter = (rawFilter && typeof rawFilter === 'object' ? rawFilter : {}) as AuditQueryFilter;
          const storeFilter = auditStoreFilter(filter);
          // 审计表里没有 agent 列（不改表结构）：按 sessionId → 会话 profileId 解析成会话集合，
          // 再把「智能体」维度作为 session_id 谓词下推。必须用**原始** id（`profileBindings`），
          // 不能用会脱敏的 `list()`。会话库读不到时只是缺智能体维度，绝不因此让审计页整体失败。
          const agentsBySession = new Map<string, { id: string; name: string }>();
          let bindings: Array<{ id: string; profileId: string }> = [];
          try {
            bindings = rt.chatSessions.profileBindings();
            for (const binding of bindings) {
              const name = rt.profiles.get(binding.profileId)?.profile.manifest.displayName ?? binding.profileId;
              agentsBySession.set(binding.id, { id: binding.profileId, name });
            }
          } catch {
            agentsBySession.clear();
            bindings = [];
          }
          const semanticQuery = {
            ...storeFilter,
            ...(filter.eventType && filter.eventType !== 'all' ? { eventType: filter.eventType } : {}),
            ...(filter.result === 'executed' || filter.result === 'not-executed' ? { result: filter.result } : {}),
            ...resolveAgentScope(typeof filter.agent === 'string' ? filter.agent : undefined, bindings),
          };
          if (filter.limit === undefined && filter.cursor === undefined) {
            // 无分页导出路径同样走服务端语义筛选，但保持 raw 行契约（不带派生 agentId/agentName）。
            return await rt.audit.query(semanticQuery) as AuditQueryRow[];
          }
          const limit = clampAuditLimit(filter.limit);
          const page = await rt.audit.queryPage({ ...semanticQuery, limit, cursor: filter.cursor });
          // 分面：一次 SQL 聚合（真机 962 组），不在 JS 里遍历整表。
          const counts = await rt.audit.facetCounts();
          // 无筛选时总数就是分面的总数，省掉一次 count(*)；带筛选才走 SQL 计数。
          const total = Object.keys(semanticQuery).length > 0 ? await rt.audit.count(semanticQuery) : counts.total;
          const withOwner = (row: AuditQueryRow): AuditQueryRow => {
            const owner = row.sessionId ? agentsBySession.get(row.sessionId) : undefined;
            return owner ? { ...row, agentId: owner.id, agentName: owner.name } : row;
          };
          return {
            rows: page.rows.map(withOwner),
            nextCursor: page.nextCursor,
            hasMore: page.hasMore,
            total,
            facets: auditFacetsFromCounts(counts, agentsBySession),
            attributionAvailable: agentsBySession.size > 0,
          };
        });
    },
    'sparkii:diagnostics': () => {
      ipcMain.handle('sparkii:diagnostics', async () => ({
          logs: await logger.export(),
          audit: await rt.audit.exportJsonl(),
          runtime: getCachedRuntimeVerification(process.env),
          platform: rt.platform.diagnostics(),
          knowledgeScrub: rt.knowledgeScrub?.diagnostics(),
        }));
    },
    'sparkii:listErrors': () => {
      ipcMain.handle('sparkii:listErrors', () => rt.errors.list());
    },
    'sparkii:listErrorsPage': () => {
      ipcMain.handle('sparkii:listErrorsPage', (_e, opts?: { limit?: number; cursor?: number | string; offset?: number }) => rt.errors.listPage(opts));
    },
    'sparkii:listErrorPage': () => {
      ipcMain.handle('sparkii:listErrorPage', (_e, opts?: { limit?: number; cursor?: number | string; offset?: number }) => rt.errors.listPage(opts));
    },
    'sparkii:appendError': () => {
      ipcMain.handle('sparkii:appendError', (_e, raw: unknown) => {
          // 字段白名单：renderer 不能伪造 fingerprint/read/messageTemplate 等主进程权威字段。
          const rec = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
          const input = {
            ...(typeof rec.id === 'string' && rec.id ? { id: rec.id } : {}),
            message: typeof rec.message === 'string' ? rec.message : String(rec.message ?? ''),
            source: typeof rec.source === 'string' && rec.source ? rec.source : '通用智能体',
            ...(typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? { createdAt: rec.createdAt } : {}),
            ...(typeof rec.component === 'string' && rec.component ? { component: rec.component } : {}),
            ...(typeof rec.errorCode === 'string' && rec.errorCode ? { errorCode: rec.errorCode } : {}),
            ...(typeof rec.traceId === 'string' && rec.traceId ? { traceId: rec.traceId } : {}),
            ...(typeof rec.sessionId === 'string' && rec.sessionId ? { sessionId: rec.sessionId } : {}),
          };
          return recordErrorSafe(rt.errors, input).record;
        });
    },
    'sparkii:clearError': () => {
      ipcMain.handle('sparkii:clearError', (_e, id: string) => { rt.errors.clearOne(id); return { ok: true }; });
    },
    'sparkii:clearErrors': () => {
      ipcMain.handle('sparkii:clearErrors', () => { rt.errors.clear(); return { ok: true }; });
    },
    'sparkii:markAllErrorsRead': () => {
      ipcMain.handle('sparkii:markAllErrorsRead', () => { rt.errors.markAllRead(); return { ok: true }; });
    },
    'sparkii:windowMinimize': () => {
      ipcMain.handle('sparkii:windowMinimize', () => {
          getWindow()?.minimize();
          return true;
        });
    },
    'sparkii:windowToggleMaximize': () => {
      ipcMain.handle('sparkii:windowToggleMaximize', () => {
          const window = getWindow();
          if (!window) return false;
          if (window.isMaximized()) window.unmaximize();
          else window.maximize();
          return window.isMaximized();
        });
    },
    'sparkii:windowClose': () => {
      ipcMain.handle('sparkii:windowClose', () => {
          getWindow()?.close();
          return true;
        });
    },
    'sparkii:windowIsMaximized': () => {
      ipcMain.handle('sparkii:windowIsMaximized', () => getWindow()?.isMaximized() ?? false);
    },
    'sparkii:getAppVersion': () => {
      ipcMain.handle('sparkii:getAppVersion', withUpdateService(app.getVersion?.() ?? '', (s) => s.getAppVersion()));
    },
    'sparkii:getUpdateState': () => {
      ipcMain.handle('sparkii:getUpdateState', withUpdateService(UPDATE_DISABLED_STATE, (s) => s.getState()));
    },
    'sparkii:checkForUpdate': () => {
      ipcMain.handle('sparkii:checkForUpdate', (_e, force?: boolean) =>
          withUpdateService<UpdateActionResult>(UPDATE_DISABLED, (s) => s.checkForUpdate(force))());
    },
    'sparkii:downloadUpdate': () => {
      ipcMain.handle('sparkii:downloadUpdate', (_e, opts: unknown) => {
          const parsed = versionOpts(opts);
          if (!parsed) return { ok: false, reason: 'POINTER_INVALID' };
          return withUpdateService<UpdateActionResult>(UPDATE_DISABLED, (s) => s.downloadUpdate(parsed))();
        });
    },
    'sparkii:cancelDownload': () => {
      ipcMain.handle('sparkii:cancelDownload', withUpdateService(UPDATE_DISABLED, (s) => s.cancelDownload()));
    },
    'sparkii:installUpdate': () => {
      ipcMain.handle('sparkii:installUpdate', (_e, opts: unknown) => {
          const parsed = versionOpts(opts);
          if (!parsed) return { ok: false, reason: 'POINTER_INVALID' };
          return withUpdateService<UpdateActionResult>(UPDATE_DISABLED, (s) => s.installUpdate(parsed))();
        });
    },
    'sparkii:clearDownloaded': () => {
      ipcMain.handle('sparkii:clearDownloaded', (_e, opts: unknown) => {
          const parsed = versionOpts(opts);
          if (!parsed) return { ok: false, reason: 'POINTER_INVALID' };
          return withUpdateService<UpdateActionResult>(UPDATE_DISABLED, (s) => s.clearDownloaded(parsed))();
        });
    },
    'sparkii:deferUpdate': () => {
      ipcMain.handle('sparkii:deferUpdate', withUpdateService(UPDATE_DISABLED, (s) => s.deferUpdate()));
    },
    'sparkii:skipUpdate': () => {
      ipcMain.handle('sparkii:skipUpdate', (_e, opts: unknown) => {
          const parsed = versionOpts(opts);
          if (!parsed) return { ok: false, reason: 'POINTER_INVALID' };
          return withUpdateService<UpdateActionResult>(UPDATE_DISABLED, (s) => s.skipUpdate(parsed))();
        });
    },
    'sparkii:getUpdateSettings': () => {
      ipcMain.handle('sparkii:getUpdateSettings', withUpdateService(UPDATE_DISABLED_SETTINGS, (s) => s.getSettings()));
    },
    'sparkii:resetInstallId': () => {
      ipcMain.handle('sparkii:resetInstallId', withUpdateService(UPDATE_DISABLED, (s) => s.resetInstallId()));
    },
    'sparkii:saveUpdateSettings': () => {
      ipcMain.handle('sparkii:saveUpdateSettings', (_e, partial: unknown) => {
          // baseUrl 校验与二次确认由 UpdateService 负责；G5 只透传结构化数据（不回传 URL 供加载）。
          const patch: UpdateSettingsPatch = partial && typeof partial === 'object' && !Array.isArray(partial)
            ? partial as UpdateSettingsPatch
            : {};
          return withUpdateService<UpdateActionResult>(UPDATE_DISABLED, (s) => s.saveSettings(patch))();
        });
    },
  };
}
