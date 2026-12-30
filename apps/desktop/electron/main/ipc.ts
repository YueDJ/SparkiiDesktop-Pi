import { ipcMain, dialog, app, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { listPiSessions, readPiSessionEntries, appendPiSessionName, connectorWriteProposal, writeToolPresentation, safePresentationLine, type PiProviderInfo, type SessionSaddle, type ConnectorReadRequest, type ConnectorReadResult, type PiRuntimeRequestContext } from '@sparkii/agent-host';
import { knowledgeConnector, sparkiiOntoConnector, SparkiiRagClient, type DocumentStructure } from '@sparkii/connectors';
import { applyThinkingLevel, createBroker, modelTargetKey, resolveModelTarget, resolveSessionModel, resolveThinkingLevel, runWorkflow, selectModel, sendPromptForSession, createWorkflowRouteAction, type WorkflowRunHooks } from './workflow.js';
import { documentReadAuditSummary, executeDocumentRead } from './document-read.js';
import { executeOntologyTool, ontologyAuditSummary } from './ontology-tools.js';
import { getDocumentParseSupervisor } from './document-parse-supervisor.js';
import {
  DOCUMENT_PARSE_NOT_READY,
  ensureDocumentParse,
  needsDocumentParse,
} from './document-parse-layout.js';
import { scrubKnowledgeSessionFile, scrubSessionFileBestEffort } from './knowledge-scrub.js';
import { recordError, recordErrorSafe } from './error-store.js';
import { platformKnowledgeFailure as mapPlatformKnowledgeFailure } from './platform-session.js';
import { registerContractReviewIpc, type ContractParseDocumentResult, type ContractReviewRuntime } from './contract-review/contract-ipc.js';
import { rebuildContractStructure } from './contract-review/structure-rebuild.js';
import { runContractOrchestrator } from './contract-review/orchestrator.js';
import { retrieveContractKnowledge } from './contract-review/knowledge-retrieve.js';
import { resolveLawLibrary } from './contract-review/law-library-client.js';
import { createContractRunRegistry } from './contract-review/run-registry.js';
import {
  LOCAL_REVIEW_SCOPE,
  readReviewMeta,
  scanReviewOwners,
} from './contract-review/review-store.js';
import { backfillContractReviewSessionTitles } from './contract-review/session-title-backfill.js';
import {
  deleteSessionTitleFallback,
  readSessionTitleFallback,
  writeSessionTitleFallback,
} from './contract-review/session-title-meta.js';
import {
  deleteContractSessionOwnerRecord,
  writeContractSessionOwnerRecord,
} from './contract-review/session-owner-meta.js';
import {
  normalizeContractOwnerPayload,
  resolveContractSessionOwnerFromStores,
  type ContractSessionOwner,
} from './contract-review/session-owner.js';
import { createSessionDocumentAccess } from './session-document-access.js';
import { CONTRACT_REVIEW_PROGRESS_EVENT, type ContractReviewRunArgs } from '../../shared/contract-review/runtime-types.js';
import { ContractExportService, verifyContractExportWorkspaceTarget } from './contract-review/export-service.js';
import { explainModelCompatibility, findCompatibleModels, type ModelCapability } from '@sparkii/model-router';
import { sortAgents } from './agent-catalog.js';
import { resolveExportPath } from './export-path.js';
import { auditFacetsFromCounts, auditStoreFilter, clampAuditLimit, resolveAgentScope, type AuditQueryFilter, type AuditQueryRow } from '../../src/audit/audit-query.js';
import { loadSettings, updateSettings, type AppSettings } from './settings.js';
import { getUpdateService, hasUpdateService } from './update/service.js';
import { isSafeVersionSegment } from './update/dirs.js';
import type { UpdateActionResult, UpdateSettingsPatch, UpdateSettingsPublic, UpdateState } from '../preload/api-types.js';
import { knowledgeFromManifest, patchRagSettings, ragFromSettings, type KnowledgeSelection } from './rag-settings.js';
import {
  checkKnowledgeBaseUrl,
  isKnowledgeBackendId,
  knowledgeBackendSettings,
  patchKnowledgeSettings,
  remoteKnowledgeBackend,
  resolveKnowledgeConnection,
  type KnowledgeBackendId,
  type KnowledgeSettingsPartial,
} from './knowledge-settings.js';
import {
  invalidBackendProbeResult,
  probeKnowledgeBackend,
  type KnowledgeProbeOverride,
  type KnowledgeProbeResult,
} from './knowledge-probe.js';
import { documentParseFromSettings, saveDocumentParseSettings } from './document-parse-settings.js';
import {
  DOWNLOAD_UNREACHABLE,
  downloadDocumentParseModule,
  importDocumentParseModule,
  listDocumentParseModules,
} from './document-parse-modules.js';
import { profilePoolMeta } from './pool-meta.js';
import { knowledgeClientFor, runMainKnowledgeSearch, searchAuditSummary, SESSION_DATASET_GONE } from './rag-search.js';
import { fetchAndCacheDocument } from './rag-open.js';
import {
  KNOWLEDGE_TURN,
  knowledgeTurnPayload,
  markSearchResult,
  resetTurn,
  sealTurn,
  shouldAbortGeneration,
  type GroundingTurn,
} from './rag-grounding.js';
import { buildProviderList, findReservedProviderConflict, isReservedKnowledgeProviderId, type ProviderApi } from './provider-catalog.js';
import { LOCAL_FALLBACK_DISABLED_MESSAGE, PLATFORM_CONFIG_UNAVAILABLE_MESSAGE, PLATFORM_PROVIDER_ID } from './platform-llm.js';
import { doneSentinelSourceForProvider, stripDoneSentinelsForProvider, stripTrailingDoneSentinels } from '@sparkii/ui/trailing-sentinel';
import { allocateAutoWorkspace, assertAgentId, ensureWorkspaceDir } from './workspace.js';
import { relocateWorkspace, type RelocateResult } from './workspace-relocation.js';
import { buildAgentSaddle } from './saddle.js';
import { ExtractionScheduler, IdleConsolidator, executeMemoryToolAction } from './memory/index.js';
import { buildAttachmentPrompt, stageAttachments } from './attachments.js';
import { resizeImageForAttachment } from './image-resize.js';
import { writePiModelsConfig } from './pi-model-config.js';
import { probeProviderModels } from './provider-probe.js';
import { getCachedRuntimeVerification } from './runtime-provision.js';
import { mutateQueues, type QueueMutation, type QueueSnapshot } from './queue-mutation.js';
import type { Runtime } from './runtime.js';
import type { Logger } from './logger.js';
import type {
  AgentDataFileRef, ChatAttachment, ChooseDocumentOptions,
  ConnectorRequest, ConnectorSaveConfig, DraftPromptContext,
} from '../preload/api-types.js';
import type { AgentDataPrincipal } from './agent-data-service.js';
import { promptContextPrefix, stageContextFiles, type ContextFileBytes, type StagedContextFiles } from './context-files.js';
import { buildImportedContextPrefix, sanitizeContextPromptPrefix } from './context-prefix.js';
import { redactChatEventForRenderer } from './chat-event-redaction.js';
import {
  BID_IMPORT_ACTION,
  BID_IMPORT_AGENT,
  BID_IMPORT_SERVICE,
  IMPORT_INFLIGHT_FILE,
  createBidImportCommand,
  findOrphanImportWorkspaces,
  type BidImportCommitInput,
  type BidImportHost,
  type BidImportPartial,
  type BidImportResult,
  type StagedHandoff,
} from './bid-import.js';
import {
  importTenderHandoff,
  readTenderHandoff,
  relativeToWorkspace,
  type TenderHandoff,
  type TenderHandoffApi,
} from '../../shared/bid-project/tender-handoff.js';
import { projectScopeIdForAccount } from './tender-radar-account.js';
import {
  DEFAULT_CHOOSE_EXTENSIONS,
  getDocumentGrantSource,
  grantDocumentPath,
  grantDocumentPathFromDrop,
  readGrantedDocumentBytes,
} from './document-bytes.js';
import { documentErrorMessage, documentPreflightError, type DocumentReadFailure } from '../../shared/contract-review/document-errors.js';
import { isTrustedAttachmentSender, writeAttachmentForOpen } from './open-attachment.js';
import {
  importUserSkill,
  listUserSkills,
  previewUserSkill,
  uninstallUserSkill,
} from './skill-library.js';
import type { AgentRuntime } from './agent-registry.js';
import {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  GateError,
  hashPayload,
  isAbsolutePath,
  isIndividualOnlyProposal,
  isSameOrDescendantPath,
  relativePath,
  resolveSinglePath,
  type Proposal,
  type SecurityAction,
  type TaskGrant,
  type PolicyOutcome,
  type ConnectorActionExecutor,
  type ConnectorExecutionStatePort,
  type MainAdmissionToken,
  type ResourceRef,
} from '@sparkii/approval';
import { createTaskGrant } from './security/task-grant-factory.js';
import type { TaskAdmissionToken, TaskOwner } from './security/task-lifecycle.js';
import {
  createWorkspaceFileService,
  createWorkspaceFileFence,
  type WorkspaceFileOp,
  type WorkspaceTargetPolicy,
} from './security/workspace-file-service.js';
import { createArtifactService } from './artifacts/service.js';
import { versionOf } from './artifacts/version.js';
import { createFigurePipeline, stagingStampPath, type FigurePipeline } from './artifacts/pipeline.js';
import { createProjectTitleResolver } from './chat-session-titles.js';
import { effectiveAccountId, snapshotFromTender } from '../../shared/bid-project/project-store.js';
import {
  claimProjects,
  precheckProjectClaim,
  type ProjectClaimExisting,
  type ProjectClaimHost,
  type ProjectClaimRequestItem,
} from './project-claim.js';
import { createRenderDiagramService } from './security/render-diagram-service.js';
import { createElectronSvgRenderer } from './security/electron-svg-renderer.js';
import { compileDocx, type CompileResult } from './security/docx-compile-service.js';
import { measureDocxPages } from './security/docx-page-measure.js';
import type { TocPageTarget } from '../../shared/manuscript/toc-pages.js';
import { resolveCompileProfile } from './security/docx-compile-profile.js';
import { preparePendingFigures, type PendingChapter } from '../../shared/figures/pending-figures.js';
import type { FigureKind } from '../../shared/figure-size.js';
import { figureBaseNameOf, figureKindOf } from '../../shared/manuscript/figure-kind.js';
import { createRuntimeActionRouter, type ApprovalResolution } from './security/runtime-action-router.js';
import { createMemoryActionGateway } from './security/memory-action-gateway.js';
import { recordToolAuditEvent } from './security/tool-audit.js';
import { buildApprovalPreview, buildOldFileSummaryLines } from './security/approval-preview.js';
import { createConnectorExportAudit } from './security/action-audit.js';
import { createConnectorActionExecutor, buildBusinessAction, toMainAdmissionToken, toTaskAdmissionToken, mapConnectorExportOutcome } from './security/connector-action-executor.js';
import { createContractExportProposeContext } from './contract-review/propose-context.js';
import { createExportBindSavePath } from './security/export-bind.js';
import { validateApproval } from './security/approval-settlement.js';

/** 按后端探活：读该后端自己的配置块与凭据，再交给 `knowledge-probe`。 */
async function probeKnowledgeConnection(
  rt: Runtime,
  backend: KnowledgeBackendId,
  override?: KnowledgeProbeOverride,
): Promise<KnowledgeProbeResult> {
  const settings = await loadSettings(rt.dataDir);
  const local = knowledgeBackendSettings(backend, settings);
  const localCredential = await rt.knowledgeToken(backend);
  const route = resolveKnowledgeConnection({
    backend,
    managedByPlatform: () => rt.platform.managedByPlatform(),
    knowledgeConnection: () => rt.platform.knowledgeConnection(),
    localBaseUrl: local.baseUrl,
    localCredential,
  });
  if (!route.ok) {
    return {
      ok: false,
      backend,
      error: { code: route.code, message: route.message, reason: 'invalid_config' },
    };
  }
  return probeKnowledgeBackend(backend, {
    baseUrl: route.baseUrl,
    credential: route.credential,
    // 托管态不接未保存的旧地址/旧 Key（界面本来也没有输入框，防的是旧 IPC 调用）。
    ...(!route.platform && override ? { override } : {}),
  });
}

/** 旧 IPC 的薄封装（renderer 兼容）：只改实现，不改返回形状与文案。 */
async function probeRag(
  rt: Runtime,
  apiKeyOverride?: string | null,
): Promise<{ ok: boolean; datasets?: Array<{ id: string; name: string }>; error?: string }> {
  const result = await probeKnowledgeConnection(
    rt,
    'sparkiirag',
    apiKeyOverride ? { apiKey: apiKeyOverride } : undefined,
  );
  return result.ok
    ? { ok: true, datasets: result.datasets ?? [] }
    : { ok: false, error: result.error?.message ?? '连接失败' };
}

function fallbackContractStructure(text: string): DocumentStructure {
  const blocks: NonNullable<DocumentStructure['blocks']> = [];
  let offset = 0;
  let paragraph = 0;
  for (const line of text.split('\n')) {
    const start = offset;
    const end = start + line.length;
    if (line.trim().length > 0) {
      blocks.push({
        id: `b-${paragraph}`,
        kind: paragraph === 0 ? 'heading' : 'paragraph',
        paragraph,
        charStart: start,
        charEnd: end,
        text: line,
      });
    }
    paragraph++;
    offset = end + 1;
  }
  return { parserVersion: 'text-fallback-v1', text, blocks };
}

function parseSessionInputs(raw: string | null | undefined): { path: string; name?: string; missing?: boolean }[] | undefined {
  if (!raw) return undefined;
  try {
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return undefined;
    return arr.map((item) => {
      if (typeof item === 'string') return { path: item };
      const rec = (item ?? {}) as Record<string, unknown>;
      return {
        path: String(rec.path ?? ''),
        ...(typeof rec.name === 'string' ? { name: rec.name } : {}),
        missing: !existsSync(String(rec.path ?? '')),
      };
    });
  } catch {
    return undefined;
  }
}

function assistantText(message: unknown): string {
  const rec = (message ?? {}) as Record<string, unknown>;
  const content = rec.content;
  const provider = typeof rec.provider === 'string' ? rec.provider : undefined;
  if (typeof content === 'string') return stripDoneSentinelsForProvider(content, provider);
  if (Array.isArray(content)) {
    const text = content
      .map((block) => {
        const b = (block ?? {}) as Record<string, unknown>;
        return b.type === 'text' ? String(b.text ?? '') : '';
      })
      .join('');
    return stripDoneSentinelsForProvider(text, provider);
  }
  return typeof rec.text === 'string' ? stripDoneSentinelsForProvider(rec.text, provider) : '';
}

function lastAssistantOfBranch(entries: unknown[]): unknown | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = (entries[i] ?? {}) as Record<string, unknown>;
    if (String(entry.type) !== 'message') continue;
    const message = (entry.message ?? {}) as Record<string, unknown>;
    if (message.role === 'assistant') return message;
  }
  return null;
}

function lastAssistantOfMessages(messages: unknown[]): unknown | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = (messages[i] ?? {}) as Record<string, unknown>;
    if (message.role === 'assistant') return message;
  }
  return null;
}

/**
 * `message_end` 先清空 `streamingMessage`，之后才 `appendMessage`。夹在中间打开会两边都没有
 * 这一句，此时它只在 `get_messages` 里。仅在这条微缝上补一次，不把 `get_messages` 当时间线。
 */
async function recoverInFlightAssistant(
  client: { send: (command: { type: 'get_messages' }) => Promise<{ success: boolean; data?: unknown }> },
  branch: unknown[],
): Promise<unknown | null> {
  const resp = await client.send({ type: 'get_messages' });
  if (!resp.success) return null;
  const candidate = lastAssistantOfMessages(Array.isArray(resp.data) ? resp.data : []);
  if (!candidate) return null;
  const committed = lastAssistantOfBranch(branch);
  if (committed && assistantText(committed) === assistantText(candidate)) return null;
  return candidate;
}

function approvedProposalForExecution(
  rt: Runtime,
  id: string,
  expected: Proposal,
): Proposal | undefined {
  const current = rt.gate.get(id);
  if (
    !current
    || current.status !== 'approved'
    || current.privacyRedacted
    || current.id !== expected.id
    || current.requestId !== expected.requestId
    || current.profileId !== expected.profileId
    || current.sessionId !== expected.sessionId
    || current.toolName !== expected.toolName
    || current.targetSystem !== expected.targetSystem
    || current.executionMode !== expected.executionMode
    || current.risk !== expected.risk
    || current.createdAt !== expected.createdAt
    || current.payloadHash !== expected.payloadHash
    || current.payloadHash !== hashPayload(current.payload)
  ) return undefined;
  return current;
}

function proposalMatchesConnectorAction(proposal: Proposal, action: SecurityAction): boolean {
  return proposal.id === action.id
    && action.capability === 'connector.invoke'
    && proposal.decisionBy === action.subjectId
    && proposal.sessionId === action.sessionId
    && proposal.profileId === action.profileId
    && proposal.toolName === action.toolName
    && proposal.risk === action.risk
    && proposal.payloadHash === action.payloadHash
    && proposal.payloadHash === hashPayload(proposal.payload)
    && proposal.executionMode !== 'caller';
}

function proposalMatchesAction(proposal: Proposal, action: SecurityAction): boolean {
  return proposal.requestId === action.id
    && proposal.decisionBy === action.subjectId
    && proposal.sessionId === action.sessionId
    && proposal.profileId === action.profileId
    && proposal.toolName === action.toolName
    && proposal.targetSystem === `platform:${action.capability}`
    && proposal.risk === action.risk
    && proposal.payloadHash === action.payloadHash
    && proposal.payloadHash === hashPayload(proposal.payload)
    && proposal.executionMode === 'caller';
}

function canonicalActionForApproval(action: SecurityAction, proposal: Proposal): SecurityAction {
  return {
    ...action,
    id: proposal.requestId,
    subjectId: proposal.decisionBy ?? action.subjectId,
    sessionId: proposal.sessionId,
    profileId: proposal.profileId,
    toolName: proposal.toolName,
    payload: proposal.payload,
    payloadHash: proposal.payloadHash,
    risk: proposal.risk,
    reason: proposal.summary,
  };
}

function userLibraryAgent(rt: Runtime): AgentRuntime | null {
  return [...rt.agents.values()]
    .filter((agent) => agent.manifest.skillLibrary === 'user')
    .sort((a, b) => (a.manifest.sortOrder ?? 0) - (b.manifest.sortOrder ?? 0))[0] ?? null;
}

function rejectLegacyProposalEnvelope(toolName: string): {
  approved: false; status: 'denied'; code: 'TOOL_ROUTE_MIGRATED'; ruleId: 'platform.tool-route-migrated'; reason: string;
} {
  return { approved: false, status: 'denied', code: 'TOOL_ROUTE_MIGRATED', ruleId: 'platform.tool-route-migrated', reason: `${toolName} must use RuntimeActionRequest` };
}

export function registerIpc(rt: Runtime, getWindow: () => BrowserWindow | null, logger: Logger) {
  const broker = createBroker(rt, getWindow);
  const platformModelTarget = () => rt.platformLlm?.activeModelTarget?.() ?? null;
  const platformBlocksLocal = () => rt.platformLlm?.blocksLocalFallback?.() ?? false;
  const platformRoutingBlocked = (): boolean => !platformModelTarget() && platformBlocksLocal();
  const platformRoutingBlockedMessage = (): string => (
    rt.platformLlm?.view?.()?.state === 'unavailable' && rt.platformLlm?.localFallback?.() === 'on'
      ? PLATFORM_CONFIG_UNAVAILABLE_MESSAGE
      : LOCAL_FALLBACK_DISABLED_MESSAGE
  );
  const platformContextHidden = (): boolean => {
    if (!rt.platformLlm?.activeModelTarget?.()) return false;
    return (rt.platformLlm.view?.()?.contextWindow ?? 0) <= 0;
  };
  // 测试桩可能没有 app.getVersion；版本只用于请求头，缺省不应阻断知识链路。
  const clientVersion = (): string => rt.appVersion
    ?? (typeof app.getVersion === 'function' ? app.getVersion() : '0.0.0');
  const pendingContextPrefixes = new Map<string, string>();
  const importInFlightSessions = new Set<string>();
  const sessionDocumentAccess = createSessionDocumentAccess();
  const subscriptionOwners = new Map<string, { owner: string; senderId?: number }>();
  const senderId = (event: IpcMainInvokeEvent | null | undefined): number | undefined => event?.sender?.id;
  /**
   * 仅接受主窗口顶层 app 页面的 IPC：防止 iframe/其他 webContents 伪造拖拽 File 授权请求。
   * 主窗口导航守卫（main/index.ts）只允许 appIndexUrl；这里再校验 sender/mainFrame 与 URL。
   */
  const isTrustedAppInvoke = (event: unknown): boolean => {
    const win = getWindow();
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return false;
    const wc = win.webContents as unknown as {
      id?: number;
      getURL?: () => string;
      mainFrame?: { url?: string; processId?: number; routingId?: number; parent?: unknown };
    };
    const ev = event as {
      sender?: { id?: number };
      senderFrame?: { url?: string; processId?: number; routingId?: number; parent?: unknown };
    } | null | undefined;
    if (!ev || !wc || !ev.sender || !ev.senderFrame) return false;
    if (wc.id !== undefined && ev.sender.id !== undefined && ev.sender.id !== wc.id) return false;
    const frame = ev.senderFrame;
    const mainFrame = wc.mainFrame;
    if (!mainFrame) return false;
    if (frame !== mainFrame) {
      const sameIdentity = typeof frame.processId === 'number' && typeof mainFrame.processId === 'number'
        && frame.processId === mainFrame.processId
        && typeof frame.routingId === 'number' && frame.routingId === mainFrame.routingId;
      if (!sameIdentity) return false;
    }
    if (frame.parent) return false;
    const url = typeof frame.url === 'string' && frame.url ? frame.url : (typeof wc.getURL === 'function' ? wc.getURL() : '');
    const devUrl = process.env.VITE_DEV_SERVER_URL;
    try {
      const parsed = new URL(url);
      if (devUrl) {
        const dev = new URL(devUrl);
        if (parsed.origin !== dev.origin) return false;
        const basePath = dev.pathname.replace(/\/+$/, '');
        return basePath === '' || parsed.pathname === basePath || parsed.pathname.startsWith(`${basePath}/`);
      }
      if (parsed.protocol !== 'file:') return false;
      const pathname = decodeURIComponent(parsed.pathname).replace(/\\/g, '/').toLowerCase();
      return pathname.endsWith('/dist/index.html');
    } catch {
      return false;
    }
  };
  const principalFor = (event: IpcMainInvokeEvent | null | undefined, sessionId?: unknown): AgentDataPrincipal | undefined => {
    if (sessionId !== undefined && sessionId !== null) {
      if (typeof sessionId !== 'string' || !rt.agentDataSessions) return undefined;
      const id = senderId(event);
      return rt.agentDataSessions.principalForSession(sessionId, id);
    }
    return rt.agentDataSessions?.currentDesktop(rt.subject.userId);
  };
  const registerPrincipal = (sessionId: string, event: IpcMainInvokeEvent | null | undefined): void => {
    rt.agentDataSessions?.register(sessionId, rt.subject.userId, senderId(event));
  };
  const initializeSessionAdmission = async (sessionId: string, event: IpcMainInvokeEvent | null | undefined): Promise<{ ok: true } | { ok: false; error: { code: string; message: string } }> => {
    registerPrincipal(sessionId, event);
    if (!rt.sessionCreated) return { ok: true };
    const profileId = rt.chatSessions.get(sessionId)?.profileId;
    return profileId ? rt.sessionCreated(sessionId, profileId) : { ok: false, error: { code: 'SESSION_NOT_FOUND', message: '会话不存在' } };
  };
  const ownerFor = (principal: AgentDataPrincipal): string => principal.sessionId
    ? `session:${principal.sessionId}`
    : `desktop:${principal.principalId}`;
  const unavailable = () => ({ ok: false as const, error: { code: 'UNAVAILABLE', message: 'platform service is unavailable' } });
  const rendererReservedPathError = async (principal: AgentDataPrincipal, path: unknown) => {
    const normalized = typeof path === 'string' ? path.replace(/\\/g, '/').replace(/^\.\//, '') : '';
    const parts = normalized.split('/').filter((part) => part && part !== '.');
    const first = parts[0]?.toLowerCase();
    const reserved = first === 'privacy'
      || (first === 'personal' && (parts.length === 1 || parts.slice(1).join('/').toLowerCase() === 'store.json'));
    if (!reserved) return null;
    await rt.audit.append({
      actor: principal.principalId,
      action: 'agent-data.reserved_denied',
      resource: `agent-data:${normalized}`,
      decision: 'denied',
      ...(principal.sessionId ? { sessionId: principal.sessionId } : {}),
    }).catch(() => undefined);
    return { ok: false as const, error: { code: 'RESERVED_PATH', message: 'privacy metadata is main-owned' } };
  };

  // P-TR1/P-TR3: renderer supplies no principal. Main resolves a registered
  // session sender or the trusted desktop user; every service still fails closed.
  ipcMain.handle('sparkii:agentDataRead', async (event, agentId: string, path: string, sessionId?: string) => {
    const principal = principalFor(event, sessionId);
    if (!principal || !rt.agentData) return unavailable();
    const reserved = await rendererReservedPathError(principal, path);
    return reserved ?? rt.agentData.read(agentId, path, principal);
  });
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
  ipcMain.handle('sparkii:agentDataList', async (event, agentId: string, path: string, sessionId?: string) => {
    const principal = principalFor(event, sessionId);
    if (!principal || !rt.agentData) return unavailable();
    const reserved = await rendererReservedPathError(principal, path);
    return reserved ?? rt.agentData.list(agentId, path, principal);
  });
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
  ipcMain.handle('sparkii:agentDataSeal', async (event, agentId: string, value: string, sessionId?: string) => {
    const principal = principalFor(event, sessionId);
    return principal && rt.agentData ? rt.agentData.seal(agentId, value, principal) : unavailable();
  });
  ipcMain.handle('sparkii:agentDataUnseal', async (event, agentId: string, ref: string, sessionId?: string) => {
    const principal = principalFor(event, sessionId);
    return principal && rt.agentData ? rt.agentData.unseal(agentId, ref, principal) : unavailable();
  });
  ipcMain.handle('sparkii:agentDataDeleteSealed', async (event, agentId: string, ref: string, sessionId?: string) => {
    const principal = principalFor(event, sessionId);
    return principal && rt.agentData ? rt.agentData.deleteSealed(agentId, ref, principal) : unavailable();
  });
  ipcMain.handle('sparkii:connectorGetConfig', async (event, service: string, sessionId?: string) => {
    const principal = principalFor(event, sessionId);
    if (!principal || !rt.externalServices) return unavailable();
    try { return rt.externalServices.getConfig(service); }
    catch { return { ok: false, error: { code: 'UNKNOWN_SERVICE', message: 'unknown external service' } }; }
  });
  ipcMain.handle('sparkii:connectorSaveConfig', async (event, service: string, config: ConnectorSaveConfig, sessionId?: string) => {
    const principal = principalFor(event, sessionId);
    return principal && rt.externalServices ? rt.externalServices.saveConfig(ownerFor(principal), service, config) : unavailable();
  });
  ipcMain.handle('sparkii:connectorDeleteCredential', async (event, service: string, sessionId?: string) => {
    const principal = principalFor(event, sessionId);
    return principal && rt.externalServices ? rt.externalServices.deleteCredential(ownerFor(principal), service) : unavailable();
  });
  ipcMain.handle('sparkii:connectorRequest', async (event, service: string, request: ConnectorRequest, sessionId?: string) => {
    const principal = principalFor(event, sessionId);
    return principal && rt.externalServices ? rt.externalServices.request(ownerFor(principal), service, request, request?.signalId) : unavailable();
  });
  ipcMain.handle('sparkii:connectorCancel', async (event, service: string, operationId: string, sessionId?: string) => {
    const principal = principalFor(event, sessionId);
    return principal && rt.externalServices ? rt.externalServices.cancel(ownerFor(principal), service, operationId) : unavailable();
  });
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
  ipcMain.handle('sparkii:connectorValidateTarget', async (event, service: string, targetTenderId: string, action = 'button', sessionId?: string) => {
    const principal = principalFor(event, sessionId);
    return principal && rt.externalServices ? rt.externalServices.validateTarget(ownerFor(principal), service, targetTenderId, action) : unavailable();
  });
  ipcMain.handle('sparkii:connectorLocalAction', async (event, service: string, action: string, args: Record<string, unknown>, sessionId?: string) => {
    const principal = principalFor(event, sessionId);
    return principal && rt.externalServices ? rt.externalServices.invokeLocalAction(ownerFor(principal), service, action, args) : unavailable();
  });

  rt.memory?.setEmitter((type, payload) => {
    getWindow()?.webContents.send('sparkii:event:memory-event', { type, ...payload });
  });
  /**
   * 提炼与整合共用的模型目标与内部槽位：模型走用户已配置的大模型（同路由/同 key），
   * 槽位自借 idle 的，拿不到就顺延——绝不挤占交互队列。
   */
  const memoryTarget = async () => {
    const settings = await loadSettings(rt.dataDir);
    const platformTarget = platformModelTarget();
    const target = resolveModelTarget(settings, 'memory', platformTarget, platformBlocksLocal()) ?? resolveModelTarget(settings, 'default', platformTarget, platformBlocksLocal());
    if (target?.provider === PLATFORM_PROVIDER_ID) await rt.syncPiModelConfig?.();
    return target;
  };
  const acquireMemorySlot = async (
    target: { provider: string; modelId: string },
    label = '内部记忆整理',
  ) => {
    const key = `memory:${randomUUID()}`;
    const slot = await rt.pool.acquireIfIdle(key, {
      meta: { profileId: 'internal', profileName: label, label, internal: true },
    });
    if (!slot) return null;
    await injectProbeKey(slot.client, target.provider);
    return {
      release: async () => { await rt.pool.release(key); },
      complete: async (text: string, modelTarget: { provider: string; modelId: string }) => {
        const resp = await slot.client.send({
          type: 'complete',
          provider: modelTarget.provider,
          modelId: modelTarget.modelId,
          text,
        });
        if (!resp.success) throw new Error(resp.error ?? 'memory complete failed');
        return stripDoneSentinelsForProvider(String(resp.data ?? ''), modelTarget.provider).trim();
      },
    };
  };
  const memoryExtraction = rt.memory ? new ExtractionScheduler({
    service: rt.memory,
    errors: rt.errors,
    logger,
    contextOf: (sessionId) => {
      const rec = rt.chatSessions.get(sessionId);
      if (!rec || !memoryEnabledFor(rec.profileId)) return null;
      return {
        sessionId,
        profileId: rec.profileId,
        workspacePath: rec.workspacePath ?? undefined,
        workspaceKind: rec.workspaceKind === 'user' ? 'user' : 'auto',
        piSessionFile: rec.piSessionFile ?? undefined,
      };
    },
    target: memoryTarget,
    acquireInternalSlot: (target) => acquireMemorySlot(target),
    complete: async () => { throw new Error('memory extraction requires an internal slot'); },
  }) : null;
  /** 空闲整合：与提炼同一个内部槽位入口，同样绝不排队。 */
  const memoryConsolidation = rt.memory ? new IdleConsolidator({
    service: rt.memory,
    errors: rt.errors,
    logger,
    isBusy: () => rt.pool.snapshot().slots.some((slot) => slot.status === 'streaming'),
    target: memoryTarget,
    acquireInternalSlot: (target) => acquireMemorySlot(target, '内部记忆整合'),
    complete: async () => { throw new Error('memory consolidation requires an internal slot'); },
  }) : null;
  if (memoryConsolidation) {
    memoryConsolidation.start();
    app.once('will-quit', () => memoryConsolidation.stop());
  }
  const transientPromptCancels = new Map<string, Array<{ lease: number; admission?: TaskAdmissionToken; cancel: () => void }>>();
  const memoryEnabledFor = (profileId: string): boolean => {
    try { return rt.agentOf(profileId).manifest.memory?.enabled !== false; } catch { return false; }
  };
  const memoryToolsEnabledFor = (profileId: string): boolean => memoryEnabledFor(profileId) && rt.memory?.getSettings().enabled === true;
  const declaredToolsForProfile = (profileId: string): ReadonlySet<string> => new Set([
    ...rt.agentOf(profileId).tools.map((tool) => tool.toLowerCase()),
    ...(memoryToolsEnabledFor(profileId) ? ['memory_remember', 'memory_search', 'memory_forget'] : []),
  ]);
  const memoryCallbacksForGateway = () => ({
    resolveMemoryForgetTargets: (query: string) => rt.memory
      ? rt.memory.store.search(query, { limit: 5, includeHistory: true }).filter((hit) => hit.kind === 'memory')
      : [],
    redactMemoryPreview: (text: string) => (typeof rt.audit.redactText === 'function' ? rt.audit.redactText(text) : text),
    containsValue: (value: unknown) => (typeof rt.audit.containsValue === 'function' ? rt.audit.containsValue(value) : false),
    recordPreviewDrop: (info: { toolName: 'memory_forget'; droppedCount: number; reason: 'secret-after-redaction' }) => {
      try {
        recordError(rt.errors, { message: JSON.stringify(info), source: 'memory-preview', component: 'memory', errorCode: 'MEMORY_PREVIEW_DROPPED' });
      } catch { /* best effort */ }
    },
  });
  let memoryGateway: ReturnType<typeof createMemoryActionGateway> | undefined;
  const resolveMemoryGateway = () => {
    if (!memoryGateway) {
      memoryGateway = createMemoryActionGateway({
        memoryEnabledFor,
        profilePolicyOf: (id) => rt.security?.profilePolicies.get(id) ?? { requireApproval: [], timeoutMs: 300_000 },
        profileOf: (id) => ({ tools: rt.agentOf(id).tools }),
        memory: rt.memory!, audit: rt.audit as any, broker, subject: rt.subject,
        ...memoryCallbacksForGateway(),
        ownerAssert: () => { throw new Error('owner assert must be provided per request'); },
        getProposal: (id) => rt.gate.get(id),
      });
    }
    return memoryGateway;
  };
  const executionStatePort: ConnectorExecutionStatePort = {
    assertExecutable: (p) => rt.gate.isApprovedExecutable(p),
    completeExecution: (p) => rt.gate.completeApprovedExecution(p),
    failExecution: (p, r) => rt.gate.failApprovedExecution(p, r),
  };
  const isCurrentAdmissionToken = (sessionId: string, token: MainAdmissionToken): boolean => {
    try {
      const taskToken = toTaskAdmissionToken(token);
      const owner = rt.security?.taskLifecycle.owner(sessionId);
      if (!owner || owner.admission !== taskToken) return false;
      rt.security!.taskLifecycle.assertCurrentAdmission(sessionId, taskToken);
      return true;
    } catch { return false; }
  };
  const auditContainsValue = (value: unknown): boolean => (typeof rt.audit.containsValue === 'function' ? rt.audit.containsValue(value) : false);
  const exportAudit = createConnectorExportAudit({ audit: rt.audit, actor: () => rt.subject?.userId ?? 'agent', containsValue: auditContainsValue, platformName: process.platform, sandboxVersion: rt.security?.hostShellReport.version });
  const buildOldFileLines = async (canonicalPath: string, classified: ResourceRef) => buildOldFileSummaryLines(canonicalPath, classified);
  async function handleConnectorReadForUnified(
    req: ConnectorReadRequest, profileId: string, sessionId: string, assertOwner: () => void,
  ): Promise<{ ok: boolean; data?: unknown; error?: { code: string; message: string } }> {
    assertOwner();
    if (req.toolName === 'knowledge.search' || req.toolName === 'knowledge.fetch_document') {
      const owner = captureTaskOwner(sessionId);
      if (!owner) return { ok: false, error: { code: 'TASK_REVOKED', message: 'task inactive' } };
      try {
        const binding = captureRuntimeBinding(sessionId);
        return handleConnectorRead(req, profileId, sessionId, binding, owner, assertOwner, true);
      } catch {
        return { ok: false, error: { code: 'TASK_REVOKED', message: 'runtime binding unavailable' } };
      }
    }
    const service = rt.externalServices?.serviceForTool(req.toolName);
    if (!service || !rt.externalServices) return { ok: false, error: { code: 'CONNECTOR_DENIED', message: 'external service unavailable' } };
    const result = await rt.externalServices.invokeTool(service.id, req.toolName, req.args, `session:${sessionId}`);
    assertOwner();
    return result.ok ? { ok: true, data: result.data } : { ok: false, error: { code: 'CONNECTOR_DENIED', message: result.error?.message ?? 'external read denied' } };
  }
  const requestApproval = async (action: SecurityAction, _grant: TaskGrant, outcome: PolicyOutcome): Promise<ApprovalResolution> => {
    const toolPres = writeToolPresentation(action.toolName, action.payload, action.presentation);
    const rawSummary = safePresentationLine(action.presentation?.summary, 240)
      ?? safePresentationLine(toolPres.summary, 240)
      ?? action.reason;
    const approvalPreviewLines = await buildApprovalPreview(action).catch(() => []);
    const impactLine = approvalPreviewLines.find((line) => line.startsWith('可能影响'));
    // N12 兼容分支：无 presentation 的本地 fs.write 保留既有中文标签（写入/编辑/删除/移动），
    // presentation 工具仍以 rawSummary 为准。
    const labels: Record<string, string> = { write: '写入', edit: '编辑', delete: '删除', move: '移动' };
    let summary: string = rawSummary;
    if (action.capability === 'fs.write' && impactLine) {
      summary = action.presentation ? `${impactLine}：${rawSummary}` : `${impactLine}：${labels[action.toolName] ?? rawSummary}`;
    }
    const previewLines: string[] = [];
    const pushRaw = (line: unknown) => {
      const s = typeof line === 'string' ? line.trim() : '';
      if (s && !previewLines.includes(s)) previewLines.push(s.length > 300 ? `${s.slice(0, 300)}…` : s);
    };
    const pushSanitized = (line: unknown) => {
      const safe = safePresentationLine(line, 300);
      if (safe) pushRaw(safe);
    };
    for (const line of action.presentation?.previewLines ?? []) pushSanitized(line);
    for (const line of action.presentation?.details ?? []) pushSanitized(line);
    for (const line of toolPres.preview?.lines ?? []) pushSanitized(line);
    for (const line of approvalPreviewLines) pushRaw(line);
    const owner = action.taskId ? rt.security?.taskLifecycle.owner(action.sessionId) : undefined;
    const admission = owner && owner.taskId === action.taskId ? owner.admission : undefined;
    const decision = await broker.request({
      requestId: action.id, toolName: action.toolName, targetSystem: `platform:${action.capability}`,
      summary, preview: { kind: 'text', lines: previewLines.slice(0, 100) },
      payload: action.payload, risk: outcome.risk ?? action.risk, executionMode: 'caller', auditMode: 'engine-action',
      capability: action.capability, resourceKind: action.resources[0]?.kind,
      memoryEligible: outcome.memoryEligible ?? null,
      highRiskCategory: action.resources.find((r) => r.highRiskReason)?.highRiskReason,
      ruleId: outcome.ruleId,
      reason: outcome.reason,
      individualOnly: outcome.individualOnly === true || outcome.risk === 'high-risk' || outcome.ruleId === 'profile.require-approval',
    }, {
      sessionId: action.sessionId, profileId: action.profileId,
      ...(action.taskId ? { taskId: action.taskId, proposalTaskId: action.taskId } : {}),
      ...(admission ? { admission } : {}),
    });
    if (!decision.approved) {
      return {
        choice: 'deny' as const,
        ...(decision.code ? { code: decision.code } : {}),
        ...(decision.ruleId ? { ruleId: decision.ruleId } : {}),
        reason: decision.reason ?? (decision.cancelReason === 'timeout' || decision.status === 'expired' ? 'approval expired' : 'request denied'),
      };
    }
    const pid = decision.proposalId;
    if (typeof pid !== 'string' || pid.length === 0) {
      return { choice: 'deny' as const, code: decision.code ?? 'APPROVAL_INVALIDATED', ruleId: decision.ruleId ?? 'approval.invalidated', reason: decision.reason ?? 'approval proposal id missing' };
    }
    const proposal = rt.gate.get(pid);
    if (!proposal) return { choice: 'deny' as const, code: 'APPROVAL_INVALIDATED', ruleId: 'approval.invalidated', reason: 'approval proposal missing' };
    const choice = decision.approvalScope === 'session' ? 'session' as const : decision.approvalScope === 'trust-dir' ? 'trust-dir' as const : 'once' as const;
    return { choice, proposalId: proposal.id };
  };
  const mainBindSavePath = rt.security
    ? createExportBindSavePath({
      auditMode: 'engine-action',
      resolvePath: () => resolveExportPath(getWindow, process.env, (win, opts) => dialog.showSaveDialog(win as BrowserWindow, opts)),
      authorizeTarget: (target, grant) => rt.security!.actionNormalizer.authorizeTarget(target, grant),
      pathProbe: rt.security.pathProbe,
      buildOldFileSummaryLines: buildOldFileLines,
      broker,
      gate: rt.gate,
      audit: exportAudit,
      isCurrentAdmission: isCurrentAdmissionToken,
      now: Date.now,
    })
    : undefined;
  const failClosedBusinessBindSavePath: import('@sparkii/approval').ConnectorExportRequest['bindSavePath'] = async () => ({
    ok: false, error: { code: 'TASK_REVOKED', message: 'security unavailable', ruleId: 'platform.security-unavailable' }, kind: 'task-revoked', audited: false,
  });
  const requestExportBindSavePath = rt.security
    ? createExportBindSavePath({
      auditMode: 'business-proposal',
      resolvePath: () => resolveExportPath(getWindow, process.env, (win, opts) => dialog.showSaveDialog(win as BrowserWindow, opts)),
      authorizeTarget: (target, grant) => rt.security!.actionNormalizer.authorizeTarget(target, grant),
      pathProbe: rt.security.pathProbe,
      buildOldFileSummaryLines: buildOldFileLines,
      broker, gate: rt.gate, audit: exportAudit, isCurrentAdmission: isCurrentAdmissionToken,
    })
    : failClosedBusinessBindSavePath;
  const connectorActionExecutor: (ConnectorActionExecutor & {
    executeConnectorAction: (action: SecurityAction, grant: TaskGrant, auth: import('@sparkii/approval').ExecutionAuthorization, audit: import('@sparkii/approval').ConnectorExportAudit, hooks: { assertOwner: () => void; hints?: import('@sparkii/agent-host').RuntimeActionHints }) => Promise<import('./security/connector-action-executor.js').ConnectorExecutionOutcome>;
    executeConnectorRead: (action: SecurityAction, grant: TaskGrant, auth: import('@sparkii/approval').ExecutionAuthorization, audit: import('@sparkii/approval').ConnectorExportAudit, hooks: { assertOwner: () => void; hints?: import('@sparkii/agent-host').RuntimeActionHints }) => Promise<import('./security/connector-action-executor.js').ConnectorExecutionOutcome>;
  }) | undefined = rt.security
    ? createConnectorActionExecutor({
      broker, gate: rt.gate, audit: exportAudit, isCurrentAdmission: isCurrentAdmissionToken,
      pathProbe: rt.security.pathProbe, buildOldFileSummaryLines: buildOldFileLines,
      authorizeTarget: (target, grant) => rt.security!.actionNormalizer.authorizeTarget(target, grant),
      dataDir: rt.dataDir, capabilityGateway: rt.security.capabilityGateway,
      errorStore: rt.errors,
      resolveExportPath: () => resolveExportPath(getWindow, process.env, (win, opts) => dialog.showSaveDialog(win as BrowserWindow, opts)),
      external: {
        sessionPromptGuard: rt.sessionPromptGuard,
        invokeTool: async (action, grant, assertOwner) => {
          const service = rt.externalServices?.serviceForTool(action.toolName);
          if (!service || !rt.externalServices) return { ok: false, error: { code: 'CONNECTOR_DENIED', message: 'service unavailable' } };
          try {
            assertOwner();
            const result = await rt.externalServices.invokeTool(service.id, action.toolName, (action.payload ?? {}) as Record<string, unknown>, `session:${action.sessionId}`);
            assertOwner();
            return result;
          } catch {
            return { ok: false, error: { code: 'TASK_REVOKED', message: 'task-grant.revoked' } };
          }
        },
        validateProposalTarget: async (action) => {
          const service = rt.externalServices?.serviceForTool(action.toolName);
          if (!service || !rt.externalServices) return { ok: true as const };
          const checked = await rt.externalServices.validateProposalTarget(`session:${action.sessionId}`, service.id, action.toolName, action.payload);
          return checked.ok ? { ok: true as const } : { ok: false as const, error: { code: checked.error.code ?? 'TARGET_DENIED', message: checked.error.message } };
        },
      },
      document: { executeDocumentRead: (args, ctx) => executeDocumentRead(args, ctx as Parameters<typeof executeDocumentRead>[1]), agentDisplayName: (profileId) => rt.profileOf(profileId)?.profile?.manifest?.displayName ?? profileId },
      knowledge: {
        runSearch: async (action, _grant, assertOwner) => handleConnectorReadForUnified({ requestId: action.id, toolName: 'knowledge.search', args: action.payload as Record<string, unknown> }, action.profileId, action.sessionId, assertOwner),
        fetchDocument: async (action, _grant, assertOwner) => handleConnectorReadForUnified({ requestId: action.id, toolName: 'knowledge.fetch_document', args: action.payload as Record<string, unknown> }, action.profileId, action.sessionId, assertOwner),
      },
    })
    : undefined;
  const actionRouter = rt.security
    ? createRuntimeActionRouter({
      lifecycle: rt.security.taskLifecycle,
      normalizer: rt.security.actionNormalizer,
      allowShellExecution: () => rt.security?.hostShell.canRun() === true,
      approvalMemory: rt.security.approvalMemory,
      declaredToolsOf: declaredToolsForProfile,
      proposalOfApproval: (id) => rt.gate.get(id),
      profilePolicyOf: (profileId) =>
        rt.security?.profilePolicies.get(profileId)
        ?? {
          // Unknown profiles fail closed via platformReady.
          requireApproval: [],
          timeoutMs: 300_000,
        },
      platformReady: (action) =>
        Boolean(
          rt.security
          && rt.security.profilePolicies.has(action.profileId)
          && rt.security.platformReadyFor(action)
          && (action.capability !== 'connector.invoke' || Boolean(rt.externalServices))
          && ((action.capability !== 'memory.read' && action.capability !== 'memory.write') || memoryToolsEnabledFor(action.profileId)),
        ),
      async execute(action, grant, auth, context) {
        if (!rt.security) throw new Error('platform security unavailable');
        if (action.capability === 'fs.write') {
          return {
            result: await rt.security.workspaceExecutor.execute(action, grant, auth),
          };
        }
        if (action.capability === 'fs.read' && ['read', 'ls', 'grep', 'find'].includes(action.toolName)) {
          const target = action.resources.find((resource) => resource.kind === 'path');
          return {
            result: {
              authorized: true,
              canonicalPath: target?.value,
            },
          };
        }
        if (action.toolName === 'document.read') {
          if (!context || !connectorActionExecutor) return { failure: { decision: 'failed', code: 'OWNER_UNAVAILABLE', message: 'execute context or security unavailable', ruleId: 'action.execution-failed', audited: false } };
          return connectorActionExecutor.executeConnectorRead(action, grant, auth, exportAudit, { assertOwner: context.assertOwner, hints: context.executionHints });
        }
        if (action.capability === 'process.exec') {
          const payload = (action.payload ?? {}) as { command?: unknown; timeout?: unknown };
          const command = String(payload.command ?? '');
          if (!command.trim()) {
            throw new Error('empty shell command');
          }
          await rt.security.workspaceExecutor.ensureWorkspace(grant);
          const requested = Number(payload.timeout ?? 60_000);
          const timeoutMs = Number.isFinite(requested)
            ? Math.max(1_000, Math.min(300_000, Math.floor(requested)))
            : 60_000;
          const result = await rt.security.hostShell.run({
            taskId: grant.taskId,
            workspaceRoot: grant.workspaceRoot,
            scratchRoot: grant.scratchRoot,
            command,
            timeoutMs,
          });
          return {
            result: {
              exitCode: result.exitCode,
              output: `${result.stdout}${result.stderr}`,
              timedOut: result.timedOut,
              // The host runs the command; Workspace is only the working directory.
              executionBoundary: 'host',
              backend: rt.security.hostShellReport.backend,
              truncated: result.truncated,
            },
          };
        }
        if (action.capability === 'connector.invoke' && action.toolName === 'report.export') {
          if (!context?.admission) return { failure: { decision: 'denied', code: 'TASK_REVOKED', message: 'missing admission', ruleId: 'task-grant.revoked', audited: false } };
          if (!context.proposal) return { failure: { decision: 'denied', code: 'TARGET_DENIED', message: 'missing proposal', ruleId: 'approval.invalidated', audited: false } };
          if (!connectorActionExecutor || !mainBindSavePath) return { failure: { decision: 'failed', code: 'OWNER_UNAVAILABLE', message: 'security executor unavailable', ruleId: 'action.execution-failed', audited: false } };
          const result = await connectorActionExecutor.executeApprovedExport({
            proposal: context.proposal, action, grant, admission: toMainAdmissionToken(context.admission),
            auditMode: 'engine-action', audit: exportAudit, state: executionStatePort,
            assertOwner: context.assertOwner, bindSavePath: mainBindSavePath,
          });
          return mapConnectorExportOutcome(result);
        }
        if (action.capability === 'connector.invoke') {
          if (!context || !connectorActionExecutor) return { failure: { decision: 'failed', code: 'OWNER_UNAVAILABLE', message: 'execute context or security unavailable', ruleId: 'action.execution-failed', audited: false } };
          return action.approvalClass === 'auto' || action.risk === 'read'
            ? connectorActionExecutor.executeConnectorRead(action, grant, auth, exportAudit, { assertOwner: context.assertOwner, hints: context.executionHints })
            : connectorActionExecutor.executeConnectorAction(action, grant, auth, exportAudit, { assertOwner: context.assertOwner, hints: context.executionHints });
        }
        if (action.capability === 'memory.read' || action.capability === 'memory.write') {
          if (!context) return { failure: { decision: 'failed', code: 'OWNER_UNAVAILABLE', message: 'execute context missing', ruleId: 'action.execution-failed', audited: false } };
          if (!rt.memory) return { failure: { decision: 'denied', code: 'MEMORY_DISABLED', message: 'memory unavailable', ruleId: 'memory.disabled', audited: false } };
          const rec = rt.chatSessions.get(action.sessionId);
          return executeMemoryToolAction(action, {
            service: rt.memory, audit: rt.audit, actor: rt.subject.userId, sessionId: action.sessionId,
            profileId: action.profileId, workspacePath: rec?.workspacePath,
            workspaceKind: rec?.workspaceKind === 'user' ? 'user' : 'auto', assertOwner: context.assertOwner,
          });
        }
        throw new Error(`execution backend unavailable for ${action.capability}`);
      },
      requestApproval,
      trustDirectory: async (action, grant) => {
        if (!rt.security) return { ok: false as const, code: 'UNAVAILABLE', message: '平台安全层不可用' };
        if (action.capability !== 'fs.write' || action.resources.length === 0
          || !action.resources.every((resource) => resource.kind === 'path' && resource.scope === 'external')) {
          return { ok: false as const, code: 'UNAVAILABLE', message: '信任目录仅用于外部路径写入' };
        }
        const paths = action.resources.filter((resource) => resource.kind === 'path');
        const target = action.toolName === 'move'
          ? paths[paths.length - 1] ?? paths[0]
          : paths[0];
        if (!target) return { ok: false as const, code: 'NO_TARGET', message: '动作没有路径目标' };
        const dir = dirname(target.value);
        const added = await rt.security.trustedDirs.add(dir, 'approval-card', { workspaceRoot: grant.workspaceRoot });
        if (!added.ok) {
          return { ok: false as const, code: added.error.code, message: added.error.message };
        }
        return {
          ok: true as const,
          rollback: async () => { await rt.security?.trustedDirs.remove(dir); },
        };
      },
      validateApproval(action, approval) {
        if (approval.choice === 'deny') return null;
        if (approval.choice === 'trust-dir' && !(action.capability === 'fs.write'
          && action.resources.length > 0
          && action.resources.every((resource) => resource.kind === 'path' && resource.scope === 'external'))) return null;
        const p1 = rt.gate.get(approval.proposalId);
        if (!p1) return null;
        const result = validateApproval({
          kind: 'engine-initial', proposal: p1, action,
          expectedRisk: p1.risk, expectedPayloadHash: p1.payloadHash,
          decision: { approvalScope: approval.choice },
          allowedScopes: ['once', 'session', 'trust-dir'],
          audit: { containsValue: (value) => auditContainsValue(value) },
        });
        if (!result.ok) return null;
        return {
          action: {
            ...action, id: action.id, payload: p1.payload, payloadHash: p1.payloadHash, risk: p1.risk,
            subjectId: p1.decisionBy ?? action.subjectId, reason: p1.summary,
            ...(action.presentation ? { presentation: action.presentation } : {}),
          },
          canonicalProposal: p1,
        };
      },
      async revalidate(action, grant) {
        if (!rt.security) return false;
        try {
          for (const resource of action.resources) {
            if (resource.kind !== 'path') continue;
            const inspected = await rt.security.pathProbe.inspect(resource.value);
            if (resource.identity && inspected.identity !== resource.identity) {
              return false;
            }
            if (resource.parentIdentity) {
              const parent = await rt.security.pathProbe.inspect(
                dirname(inspected.canonicalPath),
              );
              if (parent.identity !== resource.parentIdentity) return false;
            }
          }
          const root = await rt.security.pathProbe.inspect(grant.workspaceRoot);
          const liveTask = rt.security.taskLifecycle.assertActive(
            grant.sessionId,
            grant.taskId,
          );
          const expectedIdentity = rt.security.workspaceExecutor
            .liveWorkspaceIdentity(grant.taskId)
            ?? liveTask.workspaceIdentity;
          return root.identity === expectedIdentity
            || root.exists === false;
        } catch {
          return false;
        }
      },
      audit: rt.audit,
      actor: () => rt.subject?.userId ?? 'agent',
      platformName: process.platform,
      sandboxVersion: rt.security?.hostShellReport.version,
    })
    : null;

  const captureTaskOwner = (sessionId: string): TaskOwner | undefined => {
    const lifecycle = rt.security?.taskLifecycle;
    if (lifecycle && typeof lifecycle.owner === 'function') return lifecycle.owner(sessionId);
    const taskId = lifecycle?.active(sessionId)?.taskId;
    return taskId ? { taskId, admission: lifecycle?.currentAdmission?.(sessionId) } : undefined;
  };
  const assertTaskOwner = (
    sessionId: string,
    expected: TaskOwner | undefined,
    kind: 'action' | 'proposal',
  ): void => {
    const lifecycle = rt.security?.taskLifecycle;
    if (lifecycle && typeof lifecycle.owner === 'function') {
      try {
        lifecycle.assertOwner(sessionId, expected);
      } catch {
        throw new Error(`session ${sessionId} ${kind} owner is no longer active`);
      }
      return;
    }
    if (expected?.taskId && lifecycle?.active(sessionId)?.taskId !== expected.taskId) {
      throw new Error(`session ${sessionId} ${kind} task is no longer active`);
    }
    if (expected?.admission && lifecycle?.currentAdmission?.(sessionId) !== expected.admission) {
      throw new Error(`session ${sessionId} ${kind} admission is no longer current`);
    }
  };

  const bindRuntimeActions = (
    slot: Awaited<ReturnType<typeof rt.pool.acquire>>,
    sessionId: string,
    captured = captureRuntimeBinding(sessionId),
  ): void => {
    if (typeof slot.supervisor.onAction !== 'function') return;
    slot.supervisor.onAction(async (request, context) => {
      assertRuntimeRequest(context, captured);
      const owner = resolveRuntimeOrigin(sessionId, context.originToken, captured.client, captured.lease);
      if (!owner) {
        return {
          requestId: request.requestId,
          status: 'denied' as const,
          decision: { decision: 'deny' as const, ruleId: 'runtime-origin.invalid', reason: 'Runtime request has no current prompt-turn origin' },
          error: { code: 'ORIGIN_REQUIRED', message: 'Runtime request origin is missing, stale, or superseded' },
        };
      }
      const taskId = owner.taskId;
      const admission = owner.admission;
      const assertOwner = (): void => {
        assertRuntimeRequest(context, captured);
        const live = resolveRuntimeOrigin(sessionId, context.originToken, captured.client, captured.lease);
        if (!live || live.taskId !== owner.taskId || live.admission !== owner.admission) {
          throw new Error('runtime origin owner inactive');
        }
        assertTaskOwner(sessionId, owner, 'action');
      };
      if (!actionRouter) {
        if (rt.memory && typeof request.toolName === 'string' && request.toolName.startsWith('memory_')) {
          const rec = rt.chatSessions.get(sessionId);
          return resolveMemoryGateway().route(request, {
            sessionId, profileId: rec?.profileId ?? '', ownerAssert: assertOwner,
            ...(rec?.workspacePath !== undefined ? { workspacePath: rec.workspacePath } : {}),
            workspaceKind: rec?.workspaceKind === 'user' ? 'user' : 'auto',
          });
        }
        return {
          requestId: request.requestId,
          status: 'denied' as const,
          decision: {
            decision: 'deny' as const,
            ruleId: 'platform.security-unavailable',
            reason: 'Main security layer is unavailable',
          },
        };
      }
      assertOwner();
      const result = await actionRouter.route(request, sessionId, admission, assertOwner);
      assertOwner();
      assertRuntimeRequest(context, captured);
      return result;
    });
    if (typeof slot.supervisor.onProposal === 'function') {
      slot.supervisor.onProposal(async (request) => {
        void rt.audit.append({
          actor: rt.subject?.userId ?? 'agent', action: 'tool.local.unaccounted', resource: request.toolName,
          sessionId, decision: 'denied', payloadSummary: 'legacy proposal envelope rejected: TOOL_ROUTE_MIGRATED',
        }).catch(() => {});
        return rejectLegacyProposalEnvelope(request.toolName);
      });
    }
    // Local guard rejections and post-authorization local failures are emitted
    // by the utility process; record them in Main's audit store and log without
    // recording file contents or secrets.
    if (typeof slot.supervisor.onToolAudit === 'function') {
      slot.supervisor.onToolAudit((event, context) => {
        try {
          assertRuntimeRequest(context, captured);
        } catch {
          return;
        }
        const rec = rt.chatSessions.get(sessionId);
        void recordToolAuditEvent({
          event,
          sessionId,
          actor: rt.subject?.userId ?? 'agent',
          workspaceRoot: rec?.workspacePath,
          profileId: rec?.profileId,
          audit: rt.audit,
        });
      });
    }
    if (typeof slot.supervisor.onContentPolicyError === 'function') {
      slot.supervisor.onContentPolicyError((error, context) => {
        try {
          assertRuntimeRequest(context, captured);
        } catch {
          return;
        }
        recordErrorSafe(rt.errors, {
          message: `会话内容处理失败：${error.message}`,
          source: 'session-content-policy',
          component: 'agent-host',
          errorCode: error.code === 'serialize-error' ? 'SESSION_SERIALIZE_INTERNAL' : (error.code || 'SESSION_CONTENT_ERROR'),
          sessionId,
        });
      });
    }
    if (typeof slot.supervisor.onContentPolicyDiagnostic === 'function') {
      slot.supervisor.onContentPolicyDiagnostic((diagnostic, context) => {
        try {
          assertRuntimeRequest(context, captured);
        } catch {
          return;
        }
        // 结构化诊断只记日志（聚合/debug 级），绝不写入 errors.db 或通知中心。
        void logger.log({
          level: diagnostic.severity === 'warn' ? 'warn' : 'info',
          msg: 'session content policy diagnostic',
          ctx: { sessionId, code: diagnostic.code, severity: diagnostic.severity, count: diagnostic.count ?? 1 },
        });
      });
    }
  };

  const startSessionTask = async (
    sessionId: string,
    profileId: string,
    replace: boolean,
    assertBinding?: () => void,
  ): Promise<StartedSessionTask> => {
    assertBinding?.();
    const security = rt.security;
    if (!security) return {};
    const currentOwner = captureTaskOwner(sessionId);
    if (!replace) {
      if (currentOwner) return { admission: currentOwner.admission };
      if (typeof security.taskLifecycle.owner === 'function'
        && security.taskLifecycle.currentAdmission?.(sessionId) !== undefined) {
        throw new Error(`session ${sessionId} task replacement is pending`);
      }
    }
    const rec = rt.chatSessions.get(sessionId);
    if (!rec) throw new Error('session not found');
    const workspacePath = rec?.workspacePath;
    if (!workspacePath) throw new Error('session workspace missing');
    const policy = security.profilePolicies.get(profileId);
    if (!policy) throw new Error(`no security policy for profile ${profileId}`);
    const rawInputs = rec?.inputs;
    const inputs = (parseSessionInputs(rawInputs ?? undefined) ?? []).flatMap((input) => {
      const path = input?.path;
      return typeof path === 'string' && path.length > 0 ? [path] : [];
    });
    let admission: TaskAdmissionToken | undefined;
    const grant = await security.taskLifecycle.start(async () => {
      assertBinding?.();
      return createTaskGrant({
      sessionId,
      agentId: profileId,
      profileId,
      actorId: rt.subject.userId,
      unattended: false,
      planMode: 'execute',
      permissionMode: 'ask',
      workspacePath,
      scratchParent: security.scratchParent,
      inputRoots: inputs,
      protectedRoots: security.protectedRoots,
      probe: security.pathProbe,
      });
    }, (token) => {
      admission = token;
      try {
        assertBinding?.();
        security.taskLifecycle.assertCurrentAdmission?.(sessionId, token);
      } catch (error) {
        throw new Error(`session ${sessionId} admission cancelled: ${error instanceof Error ? error.message : String(error)}`);
      }
    }, (startedGrant) => {
      security.taskLifecycle.registerCancellation(
        startedGrant.taskId,
        'host-shell',
        async () => {
          await security.hostShell.terminate(startedGrant.taskId);
          await rm(startedGrant.scratchRoot, { recursive: true, force: true }).catch(() => {});
        },
      );
      security.taskLifecycle.registerCancellation(
        startedGrant.taskId,
        'capability-gateway',
        async () => { security.capabilityGateway.revokeTask(startedGrant.taskId); },
      );
      security.taskLifecycle.registerCancellation(
        startedGrant.taskId,
        'pending-approval',
        () => broker.cancelTask(startedGrant.taskId, 'task-revoked'),
      );
    }, sessionId);
    try {
      assertBinding?.();
      if (admission) security.taskLifecycle.assertCurrentAdmission?.(sessionId, admission);
      if (typeof security.taskLifecycle.assertOwner === 'function') {
        security.taskLifecycle.assertOwner(sessionId, { taskId: grant.taskId, admission });
      }
    } catch (error) {
      await security.taskLifecycle.revokeTask(grant.taskId, 'runtime-released', admission);
      throw error;
    }
    return { grant, admission };
  };

  // ── P1: generic workspace file IPC ────────────────────────────────────────
  // Platform capability, no business/agent specifics. Every operation is
  // fenced by Workspace Admission, audited and fails closed (product §14 P1,
  // hard condition R1). This is a distinct path from readDocumentBytes
  // (restricted preview bytes) and requestExportReport (approval-broker export)
  // — none of those handlers are modified here.
  const workspaceFiles = createWorkspaceFileService({
    chatSessions: rt.chatSessions,
    audit: rt.audit,
    security: rt.security,
    subjectUserId: rt.subject?.userId ?? 'agent',
  });
  const contractExportFence = createWorkspaceFileFence(rt.security);
  const contractBindSavePath = rt.security
    ? createExportBindSavePath({
      auditMode: 'business-proposal',
      resolvePath: async (context) => {
        const raw = context && context.proposal.payload && typeof context.proposal.payload === 'object'
          ? (context.proposal.payload as Record<string, unknown>).path : undefined;
        return typeof raw === 'string' && raw.trim() ? raw : undefined;
      },
      authorizeTarget: (target, grant) => rt.security!.actionNormalizer.authorizeTarget(target, grant),
      pathProbe: rt.security.pathProbe,
      buildOldFileSummaryLines: buildOldFileLines,
      broker, gate: rt.gate, audit: exportAudit, isCurrentAdmission: isCurrentAdmissionToken,
      verifyTarget: async ({ context }) => {
        const current = rt.chatSessions.get(context.proposal.sessionId);
        const checked = await verifyContractExportWorkspaceTarget({ payload: context.proposal.payload, currentWorkspacePath: current?.workspacePath, fence: contractExportFence });
        if (!checked.ok) return { ok: false, error: { code: 'TARGET_DENIED', message: checked.message, ruleId: 'contract-export.target' } };
        return { ok: true };
      },
    })
    : failClosedBusinessBindSavePath;
  // 会话列表的 project.json 标题回退：按工作区去重 + 4 路并发 + mtime 缓存。
  // 内容仍走 fenced 服务（按 sessionId），缓存只按 workspacePath 记结果。
  const resolveProjectTitles = createProjectTitleResolver({
    readProjectFile: (sessionId) => workspaceFiles.execute('read', { sessionId, path: 'project.json' }),
  });
  /** P1-6 账号解析：测试 runtime 桩没有 resolveAccount 时按未登录 local 处理（与旧测试兼容）。 */
  const resolveProjectAccount = (): { state: 'confirmed' | 'unconfirmed' | 'local'; accountKey?: string } => {
    const resolved = (rt.platform as { resolveAccount?: () => { state: 'confirmed' | 'unconfirmed' | 'local'; accountKey?: string } } | undefined)?.resolveAccount?.();
    if (resolved) return resolved;
    return { state: 'local', accountKey: 'local' };
  };
  const currentProjectAccountKey = (): string | undefined => {
    const resolved = resolveProjectAccount();
    return resolved.state === 'unconfirmed' ? undefined : (resolved.accountKey ?? 'local');
  };
  const emitProjectChanged = (payload: Record<string, unknown>): void => {
    resolveProjectTitles.clearCache();
    const win = getWindow();
    const destroyed = typeof (win as { isDestroyed?: unknown } | null)?.isDestroyed === 'function'
      ? (win as unknown as { isDestroyed(): boolean }).isDestroyed()
      : false;
    if (win && !destroyed) win.webContents.send('sparkii:event:project-changed', payload);
  };
  /** 读工作区文本（读不到 / 不是文本 → undefined）：导出时读 `input/requirements.json` 用。 */
  const readWorkspaceText = async (sessionId: string, path: string): Promise<string | undefined> => {
    const result = await workspaceFiles.execute('read', { sessionId, path });
    return result.ok && typeof result.content === 'string' ? result.content : undefined;
  };
  // ── P1-6 BLOCK 1/4: project.json 的账号归属由主进程权威读写 ─────────────────
  // 渲染层可见的 project.json 只带不透明 scopeId（当前账号）/ 'local'（未归属）/ 无（其他账号剥离），
  // 永不返回平台 userId 原文；渲染层写回时主进程按磁盘现有归属还原真实 accountId，拒绝覆盖 foreign。
  const isProjectJsonPath = (path: unknown): boolean => {
    const normalized = String(path ?? '').replace(/\\/g, '/').replace(/^\.\/+/, '').toLowerCase();
    return normalized === 'project.json';
  };
  /**
   * 把所有 workspace IPC 的路径收敛到解析后的工作区相对路径：
   * - 相对别名（././、x/../）按段折叠，逃出工作区（.. 越过根）拒绝；
   * - 工作区内绝对路径按会话工作区换算为相对路径，工作区外绝对路径拒绝；
   * - 拒绝 Windows 尾点/空格段、冒号段（ADS）与空/NUL 路径。
   * 判定 project.json 只看这个 canonical 相对路径（不看原始 req.path）。
   */
  const canonicalizeWorkspacePath = (
    sessionId: string,
    rawPath: unknown,
  ): { ok: true; path: string } | { ok: false; code: 'INVALID' | 'DENIED'; reason: string } => {
    const raw = String(rawPath ?? '');
    if (!raw || raw.includes('\0')) return { ok: false, code: 'INVALID', reason: 'invalid path' };
    let relInput = raw;
    const looksAbsolute = isAbsolutePath(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith('/') || raw.startsWith('\\\\');
    if (looksAbsolute) {
      const record = rt.chatSessions.get(sessionId) as { workspacePath?: string | null } | null;
      const workspaceRoot = typeof record?.workspacePath === 'string' ? record.workspacePath.trim() : '';
      if (!workspaceRoot) return { ok: false, code: 'INVALID', reason: 'invalid path' };
      const rootAbs = resolveSinglePath(workspaceRoot);
      const targetAbs = resolveSinglePath(raw);
      if (!isSameOrDescendantPath(rootAbs, targetAbs)) {
        return { ok: false, code: 'DENIED', reason: 'target escaped the workspace' };
      }
      relInput = relativePath(rootAbs, targetAbs);
    }
    const parts: string[] = [];
    for (const part of relInput.replace(/\\/g, '/').split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (parts.length === 0) return { ok: false, code: 'DENIED', reason: 'target escaped the workspace' };
        parts.pop();
        continue;
      }
      if (/[ .]$/.test(part) || part.includes(':')) {
        return { ok: false, code: 'INVALID', reason: 'invalid path segment' };
      }
      parts.push(part);
    }
    if (parts.length === 0) return { ok: true, path: '.' };
    return { ok: true, path: parts.join('/') };
  };
  const projectSourceRecord = (record: Record<string, unknown>): Record<string, unknown> | null => {
    const source = record.source;
    return source && typeof source === 'object' && !Array.isArray(source) ? source as Record<string, unknown> : null;
  };
  const sanitizeProjectJsonForRenderer = (content: string): string => {
    try {
      const parsed = JSON.parse(content) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return content;
      const record = parsed as Record<string, unknown>;
      const source = projectSourceRecord(record);
      if (!source || source.kind !== 'tender-radar') return content;
      const rawOwner = typeof source.accountId === 'string' ? source.accountId.trim() : '';
      if (!rawOwner || rawOwner === 'local') return content;
      const resolved = resolveProjectAccount();
      const nextSource = { ...source };
      if (resolved.state === 'confirmed' && resolved.accountKey) {
        const scopeId = projectScopeIdForAccount(resolved.accountKey);
        if (rawOwner === resolved.accountKey) nextSource.accountId = scopeId;
        else if (rawOwner === scopeId) nextSource.accountId = scopeId;
        else delete nextSource.accountId;
      } else {
        // local / unconfirmed: never expose a raw userId from another account.
        delete nextSource.accountId;
      }
      return JSON.stringify({ ...record, source: nextSource });
    } catch {
      return content;
    }
  };
  const guardProjectJsonWrite = async (
    sessionId: string,
    incomingText: string,
  ): Promise<{ ok: true; content: string } | { ok: false; code: 'INVALID' | 'DENIED' | 'NO_SESSION' | 'NO_WORKSPACE' | 'IO_FAILED'; reason: string }> => {
    let incomingParsed: unknown;
    try {
      incomingParsed = JSON.parse(incomingText);
    } catch {
      return { ok: false, code: 'INVALID', reason: 'project.json 不是有效 JSON' };
    }
    if (!incomingParsed || typeof incomingParsed !== 'object' || Array.isArray(incomingParsed)) {
      return { ok: false, code: 'INVALID', reason: 'project.json 不是对象' };
    }
    const incomingRecord = incomingParsed as Record<string, unknown>;
    const incomingSource = projectSourceRecord(incomingRecord);
    const incomingIsRadar = incomingSource?.kind === 'tender-radar';
    const existingRead = await workspaceFiles.execute('read', { sessionId, path: 'project.json' });
    let existingRecord: Record<string, unknown> | null = null;
    if (existingRead.ok) {
      if (typeof existingRead.content !== 'string') return { ok: false, code: 'INVALID', reason: 'project.json 读取结果无效' };
      try {
        const parsed = JSON.parse(existingRead.content) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { ok: false, code: 'INVALID', reason: '现有 project.json 不是对象' };
        }
        existingRecord = parsed as Record<string, unknown>;
      } catch {
        return { ok: false, code: 'INVALID', reason: '现有 project.json 无法解析' };
      }
    } else {
      const missing = existingRead.code === 'INVALID' && /does not exist/i.test(String(existingRead.reason ?? ''));
      if (!missing) return { ok: false, code: existingRead.code, reason: existingRead.reason };
    }
    const existingSource = existingRecord ? projectSourceRecord(existingRecord) : null;
    const existingIsRadar = existingSource?.kind === 'tender-radar';
    if (existingRecord && existingIsRadar !== incomingIsRadar) {
      return { ok: false, code: 'INVALID', reason: '禁止通过写入修改项目来源/归属类型' };
    }
    const resolved = resolveProjectAccount();
    if (!existingRecord) {
      if (!incomingIsRadar) return { ok: true, content: incomingText };
      if (resolved.state === 'unconfirmed') {
        return { ok: false, code: 'DENIED', reason: '当前账号尚未确认，请联网后重试' };
      }
      const canonical = resolved.state === 'confirmed' ? (resolved.accountKey ?? 'local') : 'local';
      return {
        ok: true,
        content: JSON.stringify({ ...incomingRecord, source: { ...incomingSource!, accountId: canonical } }, null, 2),
      };
    }
    if (!existingIsRadar) {
      // 手动/历史项目（无 source）保持原样；上面的 kind 一致性已确保不会新增雷达来源。
      return { ok: true, content: incomingText };
    }
    if (resolved.state === 'unconfirmed') {
      return { ok: false, code: 'DENIED', reason: '当前账号尚未确认，请联网后重试' };
    }
    const rawExistingOwner = typeof existingSource!.accountId === 'string' ? existingSource!.accountId.trim() : '';
    const existingOwner = rawExistingOwner || 'local';
    let canonicalOwner: string;
    if (resolved.state === 'local') {
      if (existingOwner !== 'local') {
        return { ok: false, code: 'DENIED', reason: '不能写入其他账号的项目' };
      }
      canonicalOwner = 'local';
    } else {
      const accountKey = resolved.accountKey ?? 'local';
      const scopeId = projectScopeIdForAccount(accountKey);
      if (existingOwner === accountKey) canonicalOwner = accountKey;
      else if (rawExistingOwner === scopeId) canonicalOwner = accountKey; // recover previously corrupted scope_* on disk
      else if (existingOwner === 'local') canonicalOwner = 'local'; // preserve local ownership (claim is separate)
      else return { ok: false, code: 'DENIED', reason: '不能覆盖其他账号的项目归属' };
    }
    return {
      ok: true,
      content: JSON.stringify({ ...incomingRecord, source: { ...incomingSource!, accountId: canonicalOwner } }, null, 2),
    };
  };
  /**
   * 所有 renderer workspace IPC 的真实目标策略（基于 verifyTarget/realpath 的
   * canonicalRelative，而不是原始路径字符串）：解 Windows 8.3 短名、大小写别名与符号别名。
   */
  const workspaceProjectPolicy: WorkspaceTargetPolicy = async (info) => {
    const rel = info.canonicalRelative.replace(/\\/g, '/').replace(/^\.\/+/g, '');
    const isProject = rel.toLowerCase() === 'project.json';
    if (!isProject) return { action: 'allow' };
    if (info.op === 'read' || info.op === 'readBytes') {
      return { action: 'allow', transformText: sanitizeProjectJsonForRenderer };
    }
    if (info.op === 'write' || info.op === 'writeBytes') {
      // 大小写/别名不一致时不能写到另一个大小写文件名（POSIX 写偏）；Windows 上 realpath 会归一为实际 project.json。
      if (rel !== 'project.json') {
        return { action: 'deny', code: 'DENIED', reason: 'project.json 大小写/别名不一致，拒绝写入' };
      }
      let text = '';
      if (info.op === 'write') {
        if (typeof info.content !== 'string') return { action: 'allow' };
        text = info.content;
      } else {
        if (typeof info.bytesBase64 !== 'string') return { action: 'allow' };
        text = Buffer.from(info.bytesBase64, 'base64').toString('utf8');
      }
      const guarded = await guardProjectJsonWrite(info.sessionId, text);
      if (!guarded.ok) return { action: 'deny', code: guarded.code, reason: guarded.reason };
      return { action: 'allow', content: guarded.content };
    }
    if (info.op === 'mkdir') {
      return { action: 'deny', code: 'DENIED', reason: 'project.json 不能通过 mkdir 创建' };
    }
    if (info.op === 'delete' || info.op === 'rename' || info.op === 'move') {
      return { action: 'deny', code: 'DENIED', reason: 'project.json 不能通过此操作删除/改名/移动' };
    }
    return { action: 'allow' };
  };
  const workspaceFileHandler = (op: WorkspaceFileOp) =>
    async (_e: unknown, req: { sessionId: string; path: string; content?: string; bytesBase64?: string; to?: string }) => {
      const sessionId = String(req?.sessionId ?? '');
      const canonical = canonicalizeWorkspacePath(sessionId, req?.path);
      if (!canonical.ok) return canonical;
      const request = {
        sessionId,
        path: canonical.path,
        ...(typeof req?.content === 'string' ? { content: req.content } : {}),
        ...(typeof req?.bytesBase64 === 'string' ? { bytesBase64: req.bytesBase64 } : {}),
        ...(typeof req?.to === 'string' ? { to: req.to } : {}),
      };
      return workspaceFiles.execute(op, request, workspaceProjectPolicy);
    };
  const workspaceMutationHandler = (op: 'delete' | 'rename' | 'move') =>
    async (_e: unknown, req: { sessionId: string; path: string; to?: string }) => {
      const sessionId = String(req?.sessionId ?? '');
      const canonical = canonicalizeWorkspacePath(sessionId, req?.path);
      if (!canonical.ok) return canonical;
      if (isProjectJsonPath(canonical.path)) {
        return { ok: false as const, code: 'DENIED' as const, reason: 'project.json 不能通过此操作删除/改名/移动' };
      }
      let toPath: string | undefined;
      if (op !== 'delete') {
        const target = canonicalizeWorkspacePath(sessionId, req?.to);
        if (!target.ok) return target;
        if (isProjectJsonPath(target.path)) {
          return { ok: false as const, code: 'DENIED' as const, reason: 'project.json 不能作为改名/移动目标' };
        }
        toPath = target.path;
      }
      return workspaceFiles.execute(op, {
        sessionId,
        path: canonical.path,
        ...(toPath !== undefined ? { to: toPath } : {}),
      }, workspaceProjectPolicy);
    };
  const projectJsonWriteHandler = (op: 'write' | 'writeBytes') => workspaceFileHandler(op);
  ipcMain.handle('sparkii:workspaceRead', workspaceFileHandler('read'));
  ipcMain.handle('sparkii:workspaceReadBytes', workspaceFileHandler('readBytes'));
  ipcMain.handle('sparkii:workspaceWrite', projectJsonWriteHandler('write'));
  ipcMain.handle('sparkii:workspaceWriteBytes', projectJsonWriteHandler('writeBytes'));
  ipcMain.handle('sparkii:workspaceList', workspaceFileHandler('list'));
  ipcMain.handle('sparkii:workspaceMkdir', workspaceFileHandler('mkdir'));
  ipcMain.handle('sparkii:workspaceDelete', workspaceMutationHandler('delete'));
  ipcMain.handle('sparkii:workspaceRename', workspaceMutationHandler('rename'));
  ipcMain.handle('sparkii:workspaceMove', workspaceMutationHandler('move'));

  // ── P0 产物观测底座（只读；设计 §4.1）──────────────────────────────────
  // 版本 = 内容 sha256，读一律走上面这个 fenced 服务（admission + 审计），
  // 绝不按 workspacePath 裸读；`fs.watch` 只当提示。事件走 preload 既有通用通道
  // `sparkii:event:artifact`（`api.on('artifact')`），不动 chat-event。
  // 渲染器提前建：P1 图管线要用同一份「离屏 Chromium + 出图口径」。
  const diagramRenderer = createRenderDiagramService(createElectronSvgRenderer());
  const pipelineFence = createWorkspaceFileFence(rt.security);
  const emitArtifactEvent = (payload: unknown) => {
    const window = getWindow();
    if (!window || window.isDestroyed()) return;
    window.webContents.send('sparkii:event:artifact', payload);
  };
  /**
   * P1 图管线。这里用「先建 artifact 服务、再建管线」的 holder：artifact 服务的
   * `register/changes` 钩子只是把事件转给管线，不会在构造期触发。
   */
  let figurePipeline: FigurePipeline | null = null;
  const artifacts = createArtifactService({
    chatSessions: rt.chatSessions,
    security: rt.security,
    workspaceFiles: { execute: (op, req) => workspaceFiles.execute(op, req, workspaceProjectPolicy) },
    emit: (payload) => emitArtifactEvent(payload),
    pipeline: {
      register: (input) => figurePipeline?.register(input),
      changes: (input) => figurePipeline?.handleChanges(input),
    },
  });
  figurePipeline = createFigurePipeline({
    chatSessions: rt.chatSessions,
    fence: pipelineFence,
    audit: rt.audit,
    // 渲染与出图口径只有一处：同一个 diagramRenderer（Chromium 离屏 + 300ppi 目标宽）。
    render: async (request) => {
      const rendered = await diagramRenderer.render({
        html: request.html,
        width: request.width,
        height: request.height,
        scale: request.scale,
        ...(request.sourceXml ? { sourceXml: request.sourceXml } : {}),
        provenance: request.provenance,
      });
      if (!rendered.ok || !rendered.png) return { ok: false, ...(rendered.error ? { error: rendered.error } : {}) };
      return { ok: true, png: rendered.png };
    },
    emit: (payload) => emitArtifactEvent(payload),
    nextSeq: () => artifacts.nextSeq(),
  });
  app.once?.('will-quit', () => {
    figurePipeline?.dispose();
    artifacts.dispose();
  });
  ipcMain.handle('sparkii:artifactsVersions', async (_e, req: { sessionId?: unknown; paths?: unknown }) => {
    const sessionId = String(req?.sessionId ?? '');
    const paths = Array.isArray(req?.paths) ? req.paths.map((path) => String(path ?? '')) : [];
    if (!sessionId) return {};
    return artifacts.versions(sessionId, paths);
  });
  // 统一快照（设计 §5「缓存键 = 版本」）：列表页读没打开的项目只走这一条，
  // 一读同时拿到版本与文本，失效判据是版本（内容哈希）而不是 project.updatedAt。
  ipcMain.handle('sparkii:artifactsSnapshot', async (_e, req: { sessionId?: unknown; paths?: unknown }) => {
    const sessionId = String(req?.sessionId ?? '');
    const paths = Array.isArray(req?.paths) ? req.paths.map((path) => String(path ?? '')) : [];
    if (!sessionId) return {};
    const snapshot = await artifacts.snapshot(sessionId, paths);
    for (const [path, entry] of Object.entries(snapshot)) {
      if (!isProjectJsonPath(path) || typeof entry.text !== 'string') continue;
      const sanitized = sanitizeProjectJsonForRenderer(entry.text);
      if (sanitized !== entry.text) snapshot[path] = { text: sanitized, version: versionOf(sanitized) };
    }
    return snapshot;
  });
  ipcMain.handle('sparkii:artifactsResolveWorkspace', async (_e, req: { sessionId?: unknown }) => {
    const sessionId = String(req?.sessionId ?? '');
    if (!sessionId) return null;
    return artifacts.resolveWorkspace(sessionId);
  });
  // ── P1b 图位出口（渲染层三个按钮的主进程入口）─────────────────────────
  // 只接受 sessionId + 图名；workspaceId 由主进程自己解析，渲染层不持有内部身份。
  const pipelineAction = async (
    req: { sessionId?: unknown; name?: unknown; token?: unknown },
    run: (input: { workspaceId: string; name: string; token: string }) => Promise<{ ok: boolean; reason?: string }>,
    fallback: string,
  ) => {
    const sessionId = String(req?.sessionId ?? '');
    const name = String(req?.name ?? '').trim();
    if (!sessionId || !name) return { ok: false, reason: '缺少会话或图名' };
    if (!figurePipeline) return { ok: false, reason: '图管线未就绪' };
    const resolved = await artifacts.resolveWorkspace(sessionId);
    if (!resolved?.workspaceId) return { ok: false, reason: '工作区未就绪' };
    try {
      return await run({
        workspaceId: resolved.workspaceId,
        name,
        token: String(req?.token ?? ''),
      });
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : fallback };
    }
  };
  ipcMain.handle('sparkii:figureRetry', async (_e, req: { sessionId?: unknown; name?: unknown }) =>
    pipelineAction(req, (input) => figurePipeline!.retry({ workspaceId: input.workspaceId, name: input.name }), '重试失败'));
  ipcMain.handle('sparkii:figureKeepManual', async (_e, req: { sessionId?: unknown; name?: unknown }) =>
    pipelineAction(req, (input) => figurePipeline!.keepManual({ workspaceId: input.workspaceId, name: input.name }), '保留人工图失败'));
  ipcMain.handle('sparkii:figureRedraw', async (_e, req: { sessionId?: unknown; name?: unknown; token?: unknown }) =>
    pipelineAction(req, (input) => figurePipeline!.acceptRedraw(input), '重绘失败'));
  // 「重新检查并补齐」= 向管线投递一次 reconcile（**不是**第二个渲染入口）：
  // 删掉/改过图源后点一下，就是对账立刻重跑一遍；结果里带本次对账后的图快照，
  // 渲染层据此用「与导出闸门同一判据」列出还缺什么。
  ipcMain.handle('sparkii:figureReconcile', async (_e, req: { sessionId?: unknown }) => {
    const sessionId = String(req?.sessionId ?? '');
    if (!sessionId) return { ok: false, reason: '缺少会话' };
    if (!figurePipeline) return { ok: false, reason: '图管线未就绪' };
    const resolved = await artifacts.resolveWorkspace(sessionId);
    if (!resolved?.workspaceId) return { ok: false, reason: '工作区未就绪' };
    try {
      await figurePipeline.reconcile(resolved.workspaceId);
      return { ok: true, figures: figurePipeline.snapshot(resolved.workspaceId) };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : '重新检查失败' };
    }
  });


  // ── 记忆模块（平台能力；文件为真相源，SQLite 为派生索引） ────────────────
  const memoryService = () => {
    if (!rt.memory) throw new Error('记忆模块未就绪');
    return rt.memory;
  };
  ipcMain.handle('sparkii:listMemories', () => memoryService().list());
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
  ipcMain.handle('sparkii:updateMemory', (_e, id: string, patch: { text?: string; pinned?: boolean; status?: 'active' | 'superseded' }) =>
    memoryService().updateMemory(String(id), patch ?? {}));
  ipcMain.handle('sparkii:deleteMemory', async (_e, id: string, opts?: { mode?: 'normal' | 'privacy'; includeHistory?: boolean }) => {
    const memory = memoryService();
    if (opts?.mode !== 'privacy') return memory.deleteMemory(String(id), opts ?? {});
    const sessionId = memory.privacySourceSessionFor(String(id));
    const result = await withSessionDeletion(sessionId, () => memory.deleteMemory(String(id), opts ?? {}), () => memory.privacyDeletePending(sessionId));
    return result ?? { ok: true, removed: [] };
  });
  ipcMain.handle('sparkii:resolvePending', (_e, id: string, decision: 'approve' | 'reject') =>
    memoryService().resolvePending(String(id), decision === 'approve' ? 'approve' : 'reject'));
  ipcMain.handle('sparkii:archiveProject', (_e, workspacePath: string, archived: boolean) =>
    memoryService().archiveProject(String(workspacePath), archived !== false));
  ipcMain.handle('sparkii:getMemorySettings', () => memoryService().getSettings());
  ipcMain.handle('sparkii:saveMemorySettings', (_e, partial: Record<string, unknown>) =>
    memoryService().saveSettings(partial as never));
  ipcMain.handle('sparkii:rebuildMemoryIndex', () => memoryService().rebuildIndex());
  ipcMain.handle('sparkii:repairProjectMemory', (_e, workspacePath: string, mode: 'empty' | 'replace', content?: string) =>
    memoryService().repairProjectMemory(String(workspacePath), mode === 'replace' ? 'replace' : 'empty', content));
  ipcMain.handle('sparkii:searchMemory', (_e, query: string, opts?: { limit?: number; includeHistory?: boolean }) =>
    memoryService().searchMemory(String(query ?? ''), opts ?? {}));
  // ── end P1 ────────────────────────────────────────────────────────────────

  // ── P7: generic SVG → PNG render (platform capability, no business semantics) ──
  // Renders in-process via bundled Electron Chromium, then writes the PNG back
  // through the same fenced P1 writeBytes path (Workspace Admission + audit).
  // 注：渲染器在 P0 产物底座一节已创建（P1 图管线复用同一份）。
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
  // ── end P7 ────────────────────────────────────────────────────────────────

  // ── P1 (export): generic MD + images → DOCX compile ────────────────────────
  // User-initiated export pre-authorizes the identical target/payload; the
  // compiled file is written inside the fixed workspace through the fenced P1
  // writeBytes path (Workspace Admission + audit). No Approval Proposal.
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
  // ── end export ────────────────────────────────────────────────────────────

  const win = getWindow();
  if (win) {
    // 必须在注册时捕获 id：'closed' 触发时 webContents 已销毁，
    // 回调里再读 win.webContents 会抛 "Object has been destroyed"。
    const senderId = win.webContents.id;
    const closeSenderSubscriptions = (): void => {
      for (const [subscriptionId, registration] of subscriptionOwners) {
        if (registration.senderId === senderId) {
          rt.externalServices?.unsubscribe(registration.owner, subscriptionId);
          subscriptionOwners.delete(subscriptionId);
        }
      }
    };
    const closeWindowServices = (): void => {
      rt.agentDataSessions?.closeSender(senderId);
      rt.externalServices?.closeOwner(`desktop:${rt.subject.userId}`);
      closeSenderSubscriptions();
    };
    // Renderer reload/navigation leaves no window-close event: drop that sender's subscriptions so
    // long-lived SSE streams do not leak in main across page reloads.
    const closeSenderOnNavigation = (_event: unknown, _url?: unknown, _inPlace?: unknown, isMainFrame?: boolean): void => {
      if (isMainFrame === false) return;
      closeSenderSubscriptions();
    };
    const closeSenderOnLoad = (): void => { closeSenderSubscriptions(); };
    win.on('closed', closeWindowServices);
    win.webContents.on?.('render-process-gone', closeWindowServices);
    win.webContents.on?.('did-start-navigation', closeSenderOnNavigation);
    win.webContents.on?.('did-start-loading', closeSenderOnLoad);
    win.on('maximize', () => {
      if (!win.isDestroyed()) win.webContents.send('sparkii:event:window-maximized', true);
    });
    win.on('unmaximize', () => {
      if (!win.isDestroyed()) win.webContents.send('sparkii:event:window-maximized', false);
    });
  }
  rt.pool.subscribe?.((snapshot) => {
    getWindow()?.webContents.send('sparkii:event:runtime-pool', snapshot);
  });
  const documentParseSupervisor = getDocumentParseSupervisor();
  documentParseSupervisor.subscribe((snap) => {
    getWindow()?.webContents.send('sparkii:event:document-parse', snap);
  });
  documentParseSupervisor.setErrorReporter((message) => {
    const rec = recordErrorSafe(rt.errors, {
      message, source: '文档解析', component: 'document-parse', errorCode: 'DOCUMENT_PARSE_FAILED',
    });
    getWindow()?.webContents.send('sparkii:event:chat-event', {
      type: 'runtime_error', message, errorId: rec.errorId, problemCode: rec.problemCode,
      fingerprint: rec.fingerprint, traceId: rec.traceId, error: rec.record, source: '文档解析',
    });
  });
  documentParseSupervisor.setDiagnosticLogger?.((entry) => {
    const level = entry.phase === 'fail' || entry.phase === 'timeout' || entry.phase === 'exit' || entry.phase === 'spawn_failed'
      ? 'warn' : 'info';
    void logger.log({ level, msg: 'document parse diagnostic', ctx: { ...entry } });
  });
  void loadSettings(rt.dataDir).then((prev) => {
    const dp = documentParseFromSettings(prev);
    documentParseSupervisor.setIdleMinutes(dp.idleMinutes);
    documentParseSupervisor.setKeepResident(dp.keepResident);
  }).catch(() => {});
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
  const openSessions = new Map<string, OpenSession>();
  const sessionOpenPromises = new Map<string, Promise<OpenSession>>();
  const sessionOpenEpochs = new Map<string, number>();
  const stoppingSessions = new Set<string>();
  const deletionTombstones = new Set<string>();
  const deletionPromises = new Map<string, Promise<unknown>>();
  const sessionStopPromises = new Map<string, Promise<boolean>>();
  /** 一根进程一根管子；键是 client（进程稳），不是每次 acquire 的新包装对象。 */
  const processPipes = new WeakMap<object, () => void>();
  const appliedModelBySession = new Map<string, { provider: string; modelId: string }>();
  const sessionKnowledgeSelections = new Map<string, KnowledgeSelection>();
  const sessionKnowledgeScrubs = new Map<string, Promise<void>>();
  function normalizeKnowledgeSelection(selection: KnowledgeSelection): KnowledgeSelection {
    return selection.mode === 'ids'
      ? { mode: 'ids', datasetIds: [...selection.datasetIds] }
      : { mode: 'all' };
  }
  function storedKnowledgeSelection(sessionId: string): KnowledgeSelection | null {
    if (!sessionId || sessionId.startsWith('draft:')) return null;
    try {
      const store = rt.chatSessions as unknown as { knowledgeSelection?: (id: string) => KnowledgeSelection | null };
      return typeof store.knowledgeSelection === 'function' ? store.knowledgeSelection(sessionId) : null;
    } catch {
      return null;
    }
  }
  function persistKnowledgeSelection(sessionId: string, selection: KnowledgeSelection | null): void {
    if (!sessionId || sessionId.startsWith('draft:')) return;
    try {
      const store = rt.chatSessions as unknown as {
        setKnowledgeSelection?: (id: string, sel: KnowledgeSelection | null) => void;
        get?: (id: string) => unknown;
      };
      if (typeof store.setKnowledgeSelection !== 'function') return;
      if (typeof store.get === 'function' && !store.get(sessionId)) return;
      store.setKnowledgeSelection(sessionId, selection);
    } catch {
      // 持久化失败不阻断本次选库；内存 Map 仍生效，下次保存再试
    }
  }
  function sessionKnowledgeSelection(sessionId: string): KnowledgeSelection | null {
    return sessionKnowledgeSelections.get(sessionId) ?? storedKnowledgeSelection(sessionId);
  }
  const groundingTurns = new Map<string, GroundingTurn>();
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const inFlightWorkflowRuns = new Map<string, number>();

  function hasCurrentWorkflowRun(sessionId: string): boolean {
    const lease = rt.pool.getBinding(sessionId)?.lease;
    return lease !== undefined && inFlightWorkflowRuns.get(sessionId) === lease;
  }
  /**
   * Prompt turns are serialized because the Pi protocol's agent_settled event has
   * no turn id. A replacement prompt cannot start until the prior turn's terminal
   * event has been observed and its admission cleanup has completed.
   */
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
  const promptTurnsBySession = new Map<string, PromptTurn>();
  const promptQueueTailsBySession = new Map<string, Promise<void>>();
  const runtimeOrigins = new Map<string, {
    sessionId: string;
    client: OpenSession['slot']['client'];
    lease: number;
    taskId?: string;
    admission?: TaskAdmissionToken;
  }>();
  const createPromptTurn = (
    queued: Promise<void>,
    releaseQueued: () => void,
    client: OpenSession['slot']['client'],
    lease: number,
    retainTask = false,
  ): PromptTurn => {
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => { resolveSettled = resolve; });
    return {
      promptId: randomUUID(), originToken: randomUUID(), client, lease, retainTask,
      readyForSettled: false, terminal: false, started: false,
      settled, resolveSettled, queued, releaseQueued,
    };
  };
  const completePromptQueue = (sessionId: string, queued: Promise<void>, release: () => void): void => {
    release();
    if (promptQueueTailsBySession.get(sessionId) === queued) promptQueueTailsBySession.delete(sessionId);
  };
  const completePromptTurn = (sessionId: string, turn: PromptTurn): void => {
    if (promptTurnsBySession.get(sessionId) === turn) promptTurnsBySession.delete(sessionId);
    runtimeOrigins.delete(turn.originToken);
    turn.resolveSettled();
    completePromptQueue(sessionId, turn.queued, turn.releaseQueued);
  };
  const completePromptTurnForBinding = (
    sessionId: string,
    client: OpenSession['slot']['client'],
    lease: number,
    admission?: TaskAdmissionToken,
  ): void => {
    const turn = promptTurnsBySession.get(sessionId);
    if (turn?.client !== client || turn.lease !== lease) return;
    if (admission !== undefined && turn.admission !== admission) return;
    completePromptTurn(sessionId, turn);
  };
  const completePromptTurnWithoutBinding = (sessionId: string): void => {
    if (rt.pool.getBinding(sessionId)) return;
    const turn = promptTurnsBySession.get(sessionId);
    if (turn) completePromptTurn(sessionId, turn);
  };
  const resolveRuntimeOrigin = (
    sessionId: string,
    originToken: unknown,
    client: OpenSession['slot']['client'],
    lease: number | undefined,
  ): TaskOwner | undefined => {
    if (typeof originToken !== 'string' || !originToken.trim()) return undefined;
    const origin = runtimeOrigins.get(originToken);
    if (!origin || origin.sessionId !== sessionId || !sameRuntimeClient(origin.client, client) || origin.lease !== lease) return undefined;
    const lifecycle = rt.security?.taskLifecycle;
    if (origin.admission) {
      if (!lifecycle || typeof lifecycle.ownerForAdmission !== 'function') return undefined;
      return lifecycle.ownerForAdmission(sessionId, origin.admission);
    }
    // Security is mandatory in production. Connector-only hosts without a Task
    // registry still require the exact live origin, but have no Task owner.
    return Object.freeze({ taskId: origin.taskId ?? '' });
  };
  rt.resolveRuntimeOrigin = resolveRuntimeOrigin;
  // P9 — 保持槽位 + 更激进 idle 释放（15s），与 B1 的 end 修复协同：
  // setup 阶段的 new_session settled 在槽位建立时就消化掉，不在首条 prompt
  // 建立 Grant 之后迟到触发误撤销。
  const sessionIdleReleaseMs = 15_000;

  const anchorDir = (sessionId: string) => join(rt.dataDir, 'sessions', sessionId);

  function cancelIdleRelease(sessionId: string): void {
    const timer = idleTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      idleTimers.delete(sessionId);
    }
  }

  function scheduleIdleRelease(sessionId: string): void {
    cancelIdleRelease(sessionId);
    const lease = rt.pool.getBinding(sessionId)?.lease;
    if (lease === undefined) return;
    const timer = setTimeout(() => {
      idleTimers.delete(sessionId);
      if (rt.pool.getBinding(sessionId)?.lease !== lease) return;
      // 导入中/解析渲染任务活跃时 idle 回收不杀解析：延迟重排，显式停止/释放仍走 failSession。
      if (importInFlightSessions.has(sessionId) || documentParseSupervisor.hasActiveJobForSession?.(sessionId)) {
        scheduleIdleRelease(sessionId);
        return;
      }
      void releaseSessionSlotInternal(sessionId).catch(() => {});
    }, sessionIdleReleaseMs);
    idleTimers.set(sessionId, timer);
  }

  const memoryBlockFor = (profileId: string, input: Parameters<NonNullable<typeof rt.memory>['buildBlock']>[0]) =>
    memoryEnabledFor(profileId) ? rt.memory?.buildBlock(input) : undefined;

  function buildSaddle(profileId: string, sessionId: string): SessionSaddle {
    const rec = rt.chatSessions.get(sessionId);
    return buildAgentSaddle(
      rt.agentOf(profileId),
      anchorDir(sessionId),
      rec?.workspacePath,
      undefined,
      undefined,
      memoryBlockFor(profileId, {
        sessionId,
        profileId,
        workspacePath: rec?.workspacePath ?? undefined,
        workspaceKind: rec?.workspaceKind,
      }),
      memoryEnabledFor(profileId) && rt.memory?.getSettings().enabled === true,
      rt.externalServices?.definitions(),
    );
  }

  async function withProbeSlot<T>(fn: (client: Awaited<ReturnType<typeof rt.pool.acquire>>['client']) => Promise<T>): Promise<T> {
    const key = `probe:${randomUUID()}`;
    const slot = await rt.pool.acquire(key, {
      meta: { profileId: 'internal', profileName: '内部探测', label: '内部探测', internal: true },
    });
    try {
      return await fn(slot.client);
    } finally {
      await rt.pool.release(key);
    }
  }

  async function injectProbeKey(client: Awaited<ReturnType<typeof rt.pool.acquire>>['client'], providerId: string): Promise<void> {
    const key = await rt.keyFor(providerId);
    if (key) await client.send({ type: 'set_api_key', provider: providerId, apiKey: key });
  }

  /**
   * 探测目标。第三个参数是**可选**的临时配置覆盖：设置页的「测试连接/拉模型」
   * 要打用户刚填、还没保存的地址，否则新地址永远是 fetch failed。
   * 不传时行为与之前完全一致（自定义服务商读 settings，内置读运行时目录）。
   */
  async function providerProbeTarget(
    providerId: string,
    apiKeyOverride?: string | null,
    override?: { baseUrl?: string; api?: ProviderApi },
  ) {
    const settings = await loadSettings(rt.dataDir);
    const custom = (settings.providers ?? []).find((p) => p.id === providerId);
    const apiKey = apiKeyOverride ?? (await rt.keyFor(providerId));
    const baseUrlOverride = typeof override?.baseUrl === 'string' && override.baseUrl.trim()
      ? override.baseUrl.trim()
      : undefined;
    const apiOverride: ProviderApi | undefined =
      override?.api === 'openai-completions' || override?.api === 'anthropic-messages' ? override.api : undefined;
    if (custom) return { baseUrl: baseUrlOverride ?? custom.baseUrl, api: apiOverride ?? custom.api, apiKey };
    // 还没保存过的自定义服务商：只有带上了表单地址才能探。
    if (baseUrlOverride) return { baseUrl: baseUrlOverride, api: apiOverride, apiKey };
    const runtimeProviders = await withProbeSlot(async (client) => {
      const resp = await client.send({ type: 'list_providers' });
      if (!resp.success) throw new Error(resp.error ?? 'list_providers failed');
      return (resp.data ?? []) as PiProviderInfo[];
    });
    const base = runtimeProviders.find((p) => p.id === providerId);
    if (!base) throw new Error(`unknown provider ${providerId}`);
    return { baseUrl: base.baseUrl, api: apiOverride, apiKey };
  }

// 模型能力表：只登记有依据的事实，来源是 Pi 自己的模型目录
// （node_modules/@earendil-works/pi-ai/dist/providers/data/deepseek.json）。
// 例如 DeepSeek V4.1 Flash（deepseek-flash）那里写着 reasoning: true、
// thinkingLevelMap low/high/max、contextWindow 1000000、input ["text","image"]，
// 所以它同时具备 reasoning / thinking / longContext / vision，不能只记 chat+toolCall：
// 漏登一项就会被当成「不支持」，弹出假的兼容性警告。
const MODEL_CAPABILITY_DEFAULTS: Record<string, ModelCapability[]> = {
  'deepseek-flash': ['chat', 'reasoning', 'longContext', 'vision', 'fast', 'toolCall', 'thinking'],
  'deepseek-v4-pro': ['chat', 'reasoning', 'longContext', 'toolCall', 'thinking'],
  // 同一个 Flash 模型的旧 ID（旧会话里可能还存着）。图片支持不在这里登记：
  // 它由 list_models 的当次回报决定，不确定的不替模型表态。
  'deepseek-v4-flash': ['chat', 'reasoning', 'longContext', 'fast', 'toolCall'],
  'deepseek-vision': ['chat', 'vision'],
};

  const chatStateData = (data: unknown): {
    isStreaming?: boolean;
    streaming?: boolean;
    isCompacting?: boolean;
    contextUsage?: { tokens?: number | null; contextWindow?: number; percent?: number | null } | null;
    sessionFile?: string;
    steering?: string[];
    followUp?: string[];
    streamingMessage?: unknown;
  } => (data ?? {}) as {
    isStreaming?: boolean;
    streaming?: boolean;
    isCompacting?: boolean;
    contextUsage?: { tokens?: number | null; contextWindow?: number; percent?: number | null } | null;
    sessionFile?: string;
    steering?: string[];
    followUp?: string[];
    streamingMessage?: unknown;
  };

  function cancelTransientWaiters(
    sessionId: string,
    lease?: number,
    admission?: TaskAdmissionToken,
  ): void {
    const waiters = transientPromptCancels.get(sessionId);
    if (!waiters) return;
    const matches = (waiter: { lease: number; admission?: TaskAdmissionToken }): boolean =>
      lease !== undefined && waiter.lease < lease
      || (lease === undefined || waiter.lease === lease) && (admission === undefined || waiter.admission === admission);
    for (const waiter of waiters) {
      if (matches(waiter)) waiter.cancel();
    }
    const remaining = waiters.filter((waiter) => !matches(waiter));
    if (remaining.length) transientPromptCancels.set(sessionId, remaining);
    else transientPromptCancels.delete(sessionId);
  }

  function removeTransientWaiter(sessionId: string, waiter: { lease: number; admission?: TaskAdmissionToken; cancel: () => void }): void {
    const waiters = transientPromptCancels.get(sessionId);
    if (!waiters) return;
    const remaining = waiters.filter((candidate) => candidate !== waiter);
    if (remaining.length) transientPromptCancels.set(sessionId, remaining);
    else transientPromptCancels.delete(sessionId);
  }

  function assertOpenBinding(sessionId: string, open: OpenSession): void {
    const binding = rt.pool.getBinding(sessionId);
    if (open.slot.getSessionId() !== sessionId
      || rt.pool.get(sessionId) !== open.slot.client
      || binding?.client !== open.slot.client
      || binding.lease !== open.lease) {
      throw new Error(`session ${sessionId} is no longer bound`);
    }
  }

  function assertCapturedBinding(
    sessionId: string,
    open: OpenSession | undefined,
    client: OpenSession['slot']['client'] | undefined,
    lease: number | undefined,
  ): void {
    if (open) {
      if (openSessions.get(sessionId) !== open) throw new Error(`session ${sessionId} is no longer bound`);
      assertOpenBinding(sessionId, open);
      return;
    }
    const binding = rt.pool.getBinding(sessionId);
    if (client === undefined) {
      if (binding !== undefined) {
        throw new Error(`session ${sessionId} is no longer bound`);
      }
      return;
    }
    if (binding?.client !== client || binding.lease !== lease || rt.pool.get(sessionId) !== client) {
      throw new Error(`session ${sessionId} is no longer bound`);
    }
  }

  function sameRuntimeClient(a: { origin?: unknown } | undefined, b: { origin?: unknown } | undefined): boolean {
    if (!a || !b) return false;
    if (a === b) return true;
    return typeof a.origin === 'string' && a.origin.length > 0 && a.origin === b.origin;
  }

  function captureRuntimeBinding(sessionId: string): RuntimeRequestBinding {
    const open = openSessions.get(sessionId);
    const binding = rt.pool.getBinding(sessionId);
    const client = open?.slot.client ?? binding?.client;
    const lease = open?.lease ?? binding?.lease;
    const assertBinding = (): void => assertCapturedBinding(sessionId, open, client, lease);
    assertBinding();
    return { sessionId, client: client!, lease, open, assertBinding };
  }

  function assertRuntimeRequest(context: PiRuntimeRequestContext, binding: RuntimeRequestBinding): void {
    if (!sameRuntimeClient(context.client, binding.client) || context.sessionGeneration !== binding.client.sessionGeneration()) {
      throw new Error(`session ${binding.sessionId} runtime request is stale`);
    }
    binding.assertBinding();
  }

  /**
   * Read-only variant: the client identity and the live binding are hard requirements,
   * but the child/main generation counters may legitimately skew (they advance on
   * new_session/switch_session and are recorded from responses on either side).
   * Stale-turn protection for reads comes from the origin token, which
   * resolveRuntimeOrigin validates against the current admission.
   */
  const generationSkewLogged = new Set<string>();
  const facadeIdentityLogged = new Set<string>();
  function assertReadRuntimeRequest(context: PiRuntimeRequestContext, binding: RuntimeRequestBinding): void {
    if (!sameRuntimeClient(context.client, binding.client)) throw new Error(`session ${binding.sessionId} runtime client changed`);
    binding.assertBinding();
    if (context.client !== binding.client && !facadeIdentityLogged.has(binding.sessionId)) {
      facadeIdentityLogged.add(binding.sessionId);
      void logger.log({ level: 'info', msg: 'connector read client identity differs but origin matches (pool facade)', ctx: { sessionId: binding.sessionId } });
    }
    const live = binding.client.sessionGeneration();
    if (context.sessionGeneration !== live && !generationSkewLogged.has(binding.sessionId)) {
      generationSkewLogged.add(binding.sessionId);
      void logger.log({ level: 'warn', msg: 'connector read generation skew (accepted; origin still enforced)', ctx: { sessionId: binding.sessionId, child: context.sessionGeneration, main: live } });
    }
  }

  function ensureOpenSession(sessionId: string): Promise<OpenSession> {
    const existing = sessionOpenPromises.get(sessionId);
    if (existing) return existing;
    const opening = ensureOpenSessionOwned(sessionId).then(
      (open) => {
        if (sessionOpenPromises.get(sessionId) === opening) sessionOpenPromises.delete(sessionId);
        return open;
      },
      (error: unknown) => {
        if (sessionOpenPromises.get(sessionId) === opening) sessionOpenPromises.delete(sessionId);
        throw error;
      },
    );
    sessionOpenPromises.set(sessionId, opening);
    return opening;
  }

  async function ensureOpenSessionOwned(sessionId: string): Promise<OpenSession> {
    if (stoppingSessions.has(sessionId) || deletionTombstones.has(sessionId)) throw new Error(`session ${sessionId} is being deleted`);
    const epoch = sessionOpenEpochs.get(sessionId) ?? 0;
    const assertOpeningCurrent = (): void => {
      if (deletionTombstones.has(sessionId) || stoppingSessions.has(sessionId) || (sessionOpenEpochs.get(sessionId) ?? 0) !== epoch) {
        throw new Error(`session ${sessionId} opening was cancelled`);
      }
    };
    let open = openSessions.get(sessionId);
    if (open) {
      try {
        assertOpenBinding(sessionId, open);
        return open;
      } catch {
        openSessions.delete(sessionId);
      }
    }

    const rec = rt.chatSessions.get(sessionId);
    if (!rec) throw new Error('session not found');
    let resumeSessionFile: string | undefined;
    try { resumeSessionFile = rt.chatSessions.rawPiSessionFile(sessionId); } catch { resumeSessionFile = undefined; }
    await scrubSessionFileBeforeOpen(resumeSessionFile, sessionId);
    assertOpeningCurrent();
    let named: string | undefined;
    try {
      named = (await listPiSessions(join(rt.piAgentDir, 'sessions'))).find((s) => s.id === sessionId)?.name?.trim() || undefined;
    } catch {
      named = undefined;
    }
    assertOpeningCurrent();
    const slot = await rt.pool.acquire(sessionId, {
      saddle: buildSaddle(rec.profileId, sessionId),
      resumeSessionFile,
      meta: profilePoolMeta(rt, rec.profileId, named),
    });
    const acquiredLease = slot.lease;
    let binding: ReturnType<typeof rt.pool.getBinding>;
    try {
      assertOpeningCurrent();
      binding = rt.pool.getBinding(sessionId);
      if (!binding || binding.lease !== acquiredLease) throw new Error(`unknown session ${sessionId}`);
      open = { slot, profileId: rec.profileId, lease: acquiredLease };
      assertOpenBinding(sessionId, open);
      assertOpeningCurrent();
    } catch (error) {
      const current = rt.pool.getBinding(sessionId);
      if (current?.lease === acquiredLease) {
        await rt.pool.release(sessionId, acquiredLease);
      }
      throw error;
    }
    openSessions.set(sessionId, open);
    // Every open/continuation rebinds the read bridge with the real profile. The pool
    // acquire hook can only bind once, and for a brand-new session the slot is still
    // bound to its temp key at that moment — leaving every main-host read tool replying
    // with UNHANDLED_READ ("unhandled") for the rest of the session.
    bindConnectorRead(open.slot, rec.profileId);
    return open;
  }

  /**
   * 每个子进程只订一次事件与退出。出门时当场读池子里的活 `slot.sessionId` 盖章：牌子为空就不送窗口，
   * 进程借给下一条会话时同一根管子自动改盖新 id。
   */
  function ensureProcessPipe(slot: Awaited<ReturnType<typeof rt.pool.acquire>>): void {
    if (processPipes.has(slot.client)) return;
    const off = slot.client.onEvent((ev) => {
      const sessionId = slot.getSessionId();
      if (!sessionId) return;
      let outEvent: any = ev;
      if ((ev.type === 'runtime_error' || ev.type === 'prompt_error') && typeof (ev as any).errorId !== 'string') {
        const rec = recordErrorSafe(rt.errors, {
          message: typeof (ev as any).message === 'string' ? (ev as any).message : '运行时会话错误',
          source: rt.chatSessions.get(sessionId)?.profileId ?? '通用智能体',
          component: 'agent-host',
          errorCode: typeof (ev as any).errorCode === 'string'
            ? (ev as any).errorCode
            : ev.type === 'prompt_error' ? 'PROMPT_ERROR' : 'RUNTIME_ERROR',
          sessionId,
        });
        outEvent = {
          ...ev,
          errorId: rec.errorId,
          problemCode: rec.problemCode,
          fingerprint: rec.fingerprint,
          traceId: rec.traceId,
          error: rec.record,
        };
      }
      getWindow()?.webContents.send('sparkii:event:chat-event', redactChatEventForRenderer({ ...outEvent, sessionId }));
      if (ev.type === 'agent_start' || ev.type === 'turn_start') {
        const turn = promptTurnsBySession.get(sessionId);
        if (turn?.readyForSettled) turn.started = true;
      }
      if (ev.type === 'prompt_error') {
        const turn = promptTurnsBySession.get(sessionId);
        const binding = rt.pool.getBinding(sessionId);
        // Unlike agent_settled, this terminal event carries the admission turn id.
        // Require every ownership dimension; generic runtime_error never reaches here.
        if (!turn || !turn.readyForSettled || turn.client !== slot.client
          || binding?.client !== slot.client || binding.lease !== turn.lease
          || ev.command !== 'prompt' || ev.terminal !== true
          || typeof ev.promptId !== 'string' || ev.promptId !== turn.promptId) return;
        const lifecycle = rt.security?.taskLifecycle;
        let ownsPrompt = !lifecycle;
        if (lifecycle && turn.taskId) {
          if (typeof lifecycle.assertOwner === 'function') {
            try {
              lifecycle.assertOwner(sessionId, { taskId: turn.taskId, admission: turn.admission });
              ownsPrompt = true;
            } catch {
              ownsPrompt = false;
            }
          } else {
            ownsPrompt = lifecycle.active(sessionId)?.taskId === turn.taskId
              && (!turn.admission || lifecycle.currentAdmission?.(sessionId) === turn.admission);
          }
        }
        const cancelled = Boolean(turn.admission && lifecycle
          && typeof lifecycle.isCurrentAdmission === 'function'
          && !lifecycle.isCurrentAdmission(sessionId, turn.admission));
        if (ownsPrompt || cancelled) {
          turn.terminal = true;
          void (async () => {
            try {
              if (ownsPrompt && !turn.retainTask) await lifecycle?.end(sessionId, 'session-ended', turn.admission);
            } finally {
              completePromptTurn(sessionId, turn);
            }
          })();
        }
      }
      if (ev.type === 'agent_settled') {
        memoryConsolidation?.noteActivity();
        const turn = promptTurnsBySession.get(sessionId);
        const turnTaskId = turn?.taskId;
        if (turn?.readyForSettled && (turnTaskId || !rt.security?.taskLifecycle)) {
          const lifecycle = rt.security?.taskLifecycle;
          let ownsSettled = false;
          if (lifecycle && turnTaskId && typeof lifecycle.assertOwner === 'function') {
            try {
              lifecycle.assertOwner(sessionId, { taskId: turnTaskId, admission: turn.admission });
              ownsSettled = true;
            } catch {
              ownsSettled = false;
            }
          } else if (lifecycle) {
            ownsSettled = lifecycle.active(sessionId)?.taskId === turnTaskId
              && (!turn.admission || lifecycle.currentAdmission?.(sessionId) === turn.admission);
          } else {
            ownsSettled = true;
          }
          const cancelled = Boolean(
            (turn.admission && lifecycle && typeof lifecycle.isCurrentAdmission === 'function'
              && !lifecycle.isCurrentAdmission(sessionId, turn.admission))
            || ev.aborted === true,
          );
          // A replacement is armed before its first runtime start event. A
          // duplicate settled from the prior turn can arrive in that window;
          // without a turn id it must not consume the not-yet-started replacement.
          if ((ownsSettled && turn.started) || cancelled) {
            void (async () => {
              try {
                // A cancelled/aborted turn may no longer own a grant. Its observed
                // terminal event still releases the serialization barrier, but it
                // must never end a different task's grant. An unexplained owner
                // mismatch may be a late event from an older session, so it does
                // not consume the armed turn.
                if (ownsSettled && !turn.retainTask) await lifecycle?.end(sessionId, 'session-ended', turn.admission);
              } finally {
                completePromptTurn(sessionId, turn);
              }
            })();
          }
        }
        // 本轮 knowledge_turn 落盘与磁盘兜底清扫串行；下一次 promptSession 前会 await
        // 同一个 promise，保证 Pi 子进程不会在 scrub 的 read→write 窗口追加会话行。
        void startSessionKnowledgeScrub(sessionId);
        memoryExtraction?.noteSettled(sessionId);
        // 迟到的 settled 不属于本轮，仍可调度 idle 释放空闲槽位，但绝不碰 Grant。
        if (!hasCurrentWorkflowRun(sessionId)) {
          scheduleIdleRelease(sessionId);
        }
      }
    });
    // 退出跟管子同一套去重：订多次会让一次崩溃打 N 行日志、卸 N 次。
    const offExit = slot.supervisor.onExit((code) => {
      const sessionId = slot.getSessionId();
      void logger.log({ level: 'error', msg: 'pi runtime exited', ctx: { sessionId, code } });
      if (!sessionId) return;
      const intentional = stoppingSessions.has(sessionId) || deletionTombstones.has(sessionId);
      const hadActiveWork = openSessions.has(sessionId) || promptTurnsBySession.has(sessionId);
      if (!intentional && hadActiveWork) {
        const rec = recordErrorSafe(rt.errors, {
          message: `会话运行时进程中断（exit=${String(code ?? 'unknown')}）`,
          source: rt.chatSessions.get(sessionId)?.profileId ?? '通用智能体',
          component: 'agent-host',
          errorCode: 'RUNTIME_EXIT',
          sessionId,
        });
        getWindow()?.webContents.send('sparkii:event:chat-event', redactChatEventForRenderer({
          type: 'runtime_error',
          sessionId,
          message: `会话运行时进程中断（exit=${String(code ?? 'unknown')}），本轮回答未完成，可重试。`,
          errorId: rec.errorId,
          problemCode: rec.problemCode,
          fingerprint: rec.fingerprint,
          traceId: rec.traceId,
          error: rec.record,
        }));
      }
      const binding = rt.pool.getBinding(sessionId);
      const admission = rt.security?.taskLifecycle.currentAdmission?.(sessionId);
      void (async () => {
        try {
          await rt.security?.taskLifecycle.end(sessionId, 'runtime-released', admission);
        } finally {
          // 子进程没了就问不到 sessionFile，也不去抢救 streamingMessage：JSONL 是唯一的账。
          cancelIdleRelease(sessionId);
          openSessions.delete(sessionId);
          appliedModelBySession.delete(sessionId);
          await unbindAndRelease(sessionId, binding?.lease, admission);
        }
      })().catch(() => {});
    });
    processPipes.set(slot.client, () => { off(); offExit(); });
    bindConnectorRead(slot);
  }

  function bindConnectorRead(slot: Awaited<ReturnType<typeof rt.pool.acquire>>, knownProfileId?: string): void {
    const sessionId = slot.getSessionId();
    if (!sessionId) return;
    const captured = captureRuntimeBinding(sessionId);
    const profileId = knownProfileId ?? openSessions.get(sessionId)?.profileId ?? rt.chatSessions.get(sessionId)?.profileId;
    if (!profileId) {
      void logger.log({ level: 'warn', msg: 'connector read bridge skipped: profile unknown', ctx: { sessionId } });
      return;
    }
    void logger.log({ level: 'info', msg: 'connector read bridge bound', ctx: { sessionId, profileId } });
    (slot.supervisor as any).onConnectorRead?.(async (req: ConnectorReadRequest, context: any): Promise<ConnectorReadResult> => {
      try {
        assertReadRuntimeRequest(context, captured);
        const owner = resolveRuntimeOrigin(sessionId, context.originToken, captured.client, captured.lease);
        if (!owner) return { ok: false, error: { code: 'ORIGIN_REQUIRED', message: 'Connector read origin is missing, stale, or superseded' } };
        const assertOrigin = (): void => {
          assertReadRuntimeRequest(context, captured);
          assertTaskOwner(sessionId, owner, 'action');
        };
        assertOrigin();
        const result = await handleConnectorRead(req, profileId, sessionId, captured, owner, assertOrigin);
        assertOrigin();
        return result;
      } catch (error) {
        // Without this the supervisor collapses every throw into the opaque
        // "unhandled" reply and nothing lands in the audit log.
        const message = error instanceof Error ? error.message : String(error);
        void logger.log({ level: 'error', msg: 'connector read bridge failed', ctx: { sessionId, profileId, tool: req.toolName, error: message } });
        void rt.audit.append({ actor: rt.subject.userId, action: 'tool.read.failed', resource: req.toolName, sessionId, decision: 'denied', payloadSummary: message.slice(0, 200) }).catch(() => undefined);
        return { ok: false, error: { code: 'CONNECTOR_DENIED', message: `connector read failed: ${message}` } };
      }
    });
  }

  async function appendKnowledgeTurn(sessionId: string, data: ReturnType<typeof knowledgeTurnPayload>): Promise<void> {
    const open = openSessions.get(sessionId);
    if (!open) return;
    await open.slot.client.send({ type: 'append_workflow_entry', customType: KNOWLEDGE_TURN, data });
  }

  /**
   * 把该会话 jsonl 里残留的知识正文剥掉（两路：我们写的 knowledge_turn + Pi 写的 tool result）。
   * 清扫失败不静默：结构化日志 + error-store（设置 → 诊断可见）。
   */
  function startSessionKnowledgeScrub(sessionId: string): Promise<void> {
    const previous = sessionKnowledgeScrubs.get(sessionId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(async () => {
      try { await persistHitTurn(sessionId); } catch { /* 元数据落盘失败不影响兜底清扫 */ }
      await scrubSessionKnowledge(sessionId);
    });
    sessionKnowledgeScrubs.set(sessionId, run);
    void run.finally(() => {
      if (sessionKnowledgeScrubs.get(sessionId) === run) sessionKnowledgeScrubs.delete(sessionId);
    }).catch(() => undefined);
    return run;
  }

  async function waitForSessionKnowledgeScrub(sessionId: string): Promise<void> {
    const pending = sessionKnowledgeScrubs.get(sessionId);
    if (pending) await pending.catch(() => undefined);
  }

  async function scrubSessionFileBeforeOpen(file: string | undefined, sessionId?: string): Promise<void> {
    if (!file) return;
    await scrubSessionFileBestEffort(file, {
      log: (level, msg, ctx) => { void logger.log({ level, msg, ctx }); },
      registerError: (rec) => {
        recordError(rt.errors, {
          message: rec.message,
          source: rec.source,
          ...(rec.component ? { component: rec.component } : {}),
          ...(rec.errorCode ? { errorCode: rec.errorCode } : {}),
          ...(sessionId ? { sessionId } : {}),
        });
      },
    });
  }

  async function scrubSessionKnowledge(sessionId: string): Promise<void> {
    let file = rt.chatSessions.rawPiSessionFile(sessionId);
    if (!file) {
      const open = openSessions.get(sessionId);
      if (open) {
        const state = await open.slot.client.send({ type: 'get_state' }).catch(() => undefined);
        const next = (state?.data as { sessionFile?: string } | undefined)?.sessionFile;
        if (next) file = next;
      }
    }
    if (!file) return;
    const result = await scrubKnowledgeSessionFile(file);
    if (result.ok) return;
    void logger.log({ level: 'warn', msg: 'knowledge session scrub failed', ctx: { sessionId, error: result.error } });
    recordError(rt.errors, {
      message: `会话知识正文清扫失败：${result.error ?? 'unknown'}`,
      source: 'knowledge-scrub.session',
      component: 'knowledge-scrub',
      errorCode: 'SCRUB_SESSION_FAILED',
      sessionId,
    });
  }

  async function persistHitTurn(sessionId: string): Promise<void> {
    const open = openSessions.get(sessionId);
    if (!open) return;
    const knowledge = knowledgeFromManifest(rt.profileOf(open.profileId).profile.manifest);
    // `bm25` 是本地语料，没有出处可写；两个远端后端都要写。
    if (knowledge.backend === 'bm25') return;
    const turn = groundingTurns.get(sessionId);
    if (!turn?.searchCalled || turn.miss || turn.sealed) return;
    groundingTurns.set(sessionId, sealTurn(turn));
    await appendKnowledgeTurn(sessionId, knowledgeTurnPayload(turn));
  }

  async function refuseEmptySearch(binding: RuntimeRequestBinding, payload: ReturnType<typeof knowledgeTurnPayload>): Promise<void> {
    binding.assertBinding();
    const appended = await binding.client.send({ type: 'append_workflow_entry', customType: KNOWLEDGE_TURN, data: payload });
    binding.assertBinding();
    if (!appended.success) throw new Error(appended.error ?? 'append_workflow_entry failed');
    groundingTurns.set(binding.sessionId, sealTurn(groundingTurns.get(binding.sessionId) ?? resetTurn()));
    binding.assertBinding();
    const aborted = await binding.client.send({ type: 'abort' });
    binding.assertBinding();
    if (!aborted.success) throw new Error(aborted.error ?? 'abort failed');
  }

  /** 默认域写入必须落在该后端自己的配置块里（否则 Onto 会话会把域 id 写进 rag.bindings）。 */
  async function persistDefaultDataset(profileId: string, backend: KnowledgeBackendId, datasetId: string, assertBinding: () => void): Promise<void> {
    assertBinding();
    const current = knowledgeBackendSettings(backend, await loadSettings(rt.dataDir));
    assertBinding();
    const bindings = current.bindings.filter((b) => b.agentId !== profileId);
    bindings.push({ agentId: profileId, defaultDatasetId: datasetId });
    assertBinding();
    await patchKnowledgeSettings(rt.dataDir, backend, { bindings });
    assertBinding();
  }

  /** 原文落盘：按后端取该后端的地址/凭据/客户端（`knowledge.fetch_document` 与"打开原文"共用）。 */
  async function cacheRagFile(
    args: { datasetId: string; documentId: string; fileName?: string },
    backend: KnowledgeBackendId,
    assertBinding: () => void = () => {},
  ): Promise<{ ok: true; path: string } | { ok: false; error: { code: string; message: string } }> {
    assertBinding();
    const settingsRag = knowledgeBackendSettings(backend, await loadSettings(rt.dataDir));
    const localCredential = await rt.knowledgeToken(backend);
    const route = resolveKnowledgeConnection({
      backend,
      managedByPlatform: () => rt.platform.managedByPlatform(),
      knowledgeConnection: () => rt.platform.knowledgeConnection(),
      localBaseUrl: settingsRag.baseUrl,
      localCredential,
    });
    if (!route.ok) return { ok: false, error: { code: route.code, message: route.message } };
    const rag = { ...settingsRag, baseUrl: route.baseUrl };
    assertBinding();
    const credential = route.credential;
    const client = knowledgeClientFor(backend, rag, credential, clientVersion());
    if (!client) {
      const label = backend === 'sparkiionto' ? 'API Token' : 'API Key';
      return { ok: false, error: { code: 'CONNECTOR_DENIED', message: `未配置 ${label}` } };
    }
    try {
      const cached = await fetchAndCacheDocument({
        client,
        cacheDir: join(rt.dataDir, 'rag-cache'),
        backend,
        datasetId: args.datasetId,
        documentId: args.documentId,
        fileName: args.fileName,
      });
      assertBinding();
      return { ok: true, path: cached.path };
    } catch (e) {
      const mapped = platformKnowledgeFailure(e);
      if (mapped) return { ok: false, error: mapped };
      return { ok: false, error: { code: 'CONNECTOR_IO', message: 'rag-cache 路径非法或写入失败' } };
    }
  }

  async function handleConnectorRead(
    req: ConnectorReadRequest,
    profileId: string,
    sessionId: string,
    binding: RuntimeRequestBinding,
    owner: TaskOwner,
    assertOrigin: () => void,
    suppressToolReadAudit = false,
  ): Promise<ConnectorReadResult> {
    const assertBinding = (): void => {
      binding.assertBinding();
      assertOrigin();
    };
    assertBinding();
    const externalTool = rt.externalServices?.definitions().find((tool) => tool.name === req.toolName);
    if (externalTool) {
      const service = rt.externalServices!.serviceForTool(req.toolName)!;
      if (externalTool.host !== 'main' || externalTool.sideEffect !== 'read'
        || !rt.agentOf(profileId).tools.includes(req.toolName)) {
        await rt.audit.append({ actor: rt.subject.userId, action: 'tool.read.denied', resource: req.toolName, sessionId, decision: 'denied' });
        return { ok: false, error: { code: 'CONNECTOR_DENIED', message: 'external tool is not a declared main read' } };
      }
      if (rt.sessionPromptGuard) {
        const admission = await rt.sessionPromptGuard(sessionId, profileId);
        if (!admission.ok) return { ok: false, error: { code: 'CONNECTOR_DENIED', message: admission.error.message } };
      }
      const result = await rt.externalServices!.invokeTool(service.id, req.toolName, req.args, `session:${sessionId}`);
      assertBinding();
      if (rt.sessionPromptGuard) {
        const admission = await rt.sessionPromptGuard(sessionId, profileId);
        if (!admission.ok) return { ok: false, error: { code: 'CONNECTOR_DENIED', message: admission.error.message } };
      }
      return result.ok
        ? { ok: true, data: result.data }
        : { ok: false, error: { code: 'CONNECTOR_DENIED', message: result.error?.message ?? 'external read denied' } };
    }
    if (req.toolName === 'knowledge.fetch_document') {
      const datasetId = String(req.args.datasetId ?? '');
      const documentId = String(req.args.documentId ?? '');
      const fileName = typeof req.args.fileName === 'string' ? req.args.fileName : undefined;
      // 模型自己取原文时同样按 manifest 的后端路由（`bm25` 沿既有 RAG 行为）。
      const fetchBackend = remoteKnowledgeBackend(
        knowledgeFromManifest(rt.profileOf(profileId).profile.manifest).backend,
      );
      const cached = await cacheRagFile({ datasetId, documentId, fileName }, fetchBackend, assertBinding);
      if (!cached.ok) return { ok: false, error: cached.error };
      return { ok: true, data: { path: cached.path } };
    }
    if (req.toolName === 'document.read') {
      return { ok: false, error: { code: 'CONNECTOR_DENIED', message: 'document.read must route through RuntimeActionRouter' } };
    }
    if (req.toolName.startsWith('ontology.')) {
      const ontoTool = sparkiiOntoConnector.tools.find((t) => t.name === req.toolName);
      if (!ontoTool) {
        return { ok: false, error: { code: 'CONNECTOR_DENIED', message: 'unhandled' } };
      }
      // 托管态必须明确失败，不能走到一半才报「未配置」（原实现静默放行）。
      if (rt.platform.managedByPlatform()) {
        return { ok: false, error: { code: 'PLATFORM_BACKEND_UNSUPPORTED', message: MANAGED_ONTOLOGY_MESSAGE } };
      }
      const settings = await loadSettings(rt.dataDir);
      assertBinding();
      const credential = await rt.knowledgeToken('sparkiionto');
      assertBinding();
      const result = await executeOntologyTool({
        toolName: req.toolName,
        args: req.args,
        profileId,
        settings,
        credential,
      });
      assertBinding();
      await rt.audit.append({
        actor: rt.subject.userId,
        action: 'tool.read',
        resource: req.toolName,
        sessionId,
        payloadSummary: ontologyAuditSummary(req.toolName, req.args, result),
      });
      assertBinding();
      return result;
    }
    if (req.toolName !== 'knowledge.search') {
      return { ok: false, error: { code: 'CONNECTOR_DENIED', message: 'unhandled' } };
    }
    const knowledge = knowledgeFromManifest(rt.profileOf(profileId).profile.manifest);
    const backend = remoteKnowledgeBackend(knowledge.backend);
    const settingsRag = knowledgeBackendSettings(backend, await loadSettings(rt.dataDir));
    let rag = settingsRag;
    let apiKey: string | null = null;
    // `bm25` 是本机语料，平台态下也照常工作（本地能力不被云端掉线拖死）。
    if (knowledge.backend !== 'bm25') {
      const route = resolveKnowledgeConnection({
        backend,
        managedByPlatform: () => rt.platform.managedByPlatform(),
        knowledgeConnection: () => rt.platform.knowledgeConnection(),
        localBaseUrl: settingsRag.baseUrl,
        localCredential: await rt.knowledgeToken(backend),
      });
      if (!route.ok) return { ok: false, error: { code: route.code, message: route.message } };
      rag = { ...settingsRag, baseUrl: route.baseUrl };
      apiKey = route.credential;
    }
    assertBinding();
    const searchTool = knowledgeConnector.tools.find((t) => t.name === 'knowledge.search')!;
    const out = await runMainKnowledgeSearch({
      args: req.args,
      profileId,
      sessionId,
      backend: knowledge.backend,
      selection: sessionKnowledgeSelection(sessionId),
      knowledge,
      rag,
      apiKey,
      bm25: async (query, topK) => {
        assertBinding();
        const result = await searchTool.handler({ query, topK }, {
          profileId,
          sessionId,
          actor: rt.subject.userId,
          requestId: req.requestId,
        });
        assertBinding();
        if (!result.ok) throw new Error(result.error?.message ?? 'bm25 failed');
        return result.data;
      },
      persistDefault: (id) => persistDefaultDataset(profileId, backend, id, assertBinding),
      clientVersion: clientVersion(),
    });
    assertBinding();
    if (!out.ok) {
      const mapped = platformKnowledgeFailure(out.error);
      if (mapped) return { ok: false, error: mapped };
    }
    if (!suppressToolReadAudit) {
      await rt.audit.append({
        actor: rt.subject.userId,
        action: 'tool.read',
        resource: 'knowledge.search',
        sessionId,
        payloadSummary: searchAuditSummary(String(req.args.query ?? ''), out.data),
      });
    }
    assertBinding();
    if (out.ok && knowledge.backend !== 'bm25') {
      const data = (out.data ?? {}) as { chunks?: unknown[]; documents?: GroundingTurn['documents'] };
      const next = markSearchResult(groundingTurns.get(sessionId) ?? resetTurn(), {
        chunks: Array.isArray(data.chunks) ? data.chunks : [],
        documents: data.documents,
      });
      groundingTurns.set(sessionId, next);
      if (shouldAbortGeneration(next)) {
        const payload = knowledgeTurnPayload(next);
        queueMicrotask(() => {
          void refuseEmptySearch(binding, payload).catch(() => {});
        });
      }
    } else if (!out.ok && knowledge.backend !== 'bm25' && out.error?.message === SESSION_DATASET_GONE) {
      queueMicrotask(() => {
        void refuseEmptySearch(binding, { refused: true, text: SESSION_DATASET_GONE, documents: [], citations: [] }).catch(() => {});
      });
    }
    return out;
  }

  /** 托管态下本机本体的统一拒绝文案（与 resolveKnowledgeConnection 逐字一致）。 */
  const MANAGED_ONTOLOGY_MESSAGE = '平台模式下只提供 SparkiiRAG 数据集，本机本体连接不可用';

  /**
   * 112/401 的动作序列由 platform-session 统一执行；这里只把工具结果换成
   * 一个模型可读、界面可展示的稳定错误码（会话继续，不打断本地任务）。
   */
  function platformKnowledgeFailure(error: unknown): { code: string; message: string } | null {
    return mapPlatformKnowledgeFailure(error, rt.platform);
  }

  /** 会话前探活：按该 profile 的后端取配置与凭据（`bm25` 不需要探活）。 */
  async function assertKnowledgeReady(profileId: string): Promise<{ ok: true } | { ok: false; code: string; error: string }> {
    const knowledge = knowledgeFromManifest(rt.profileOf(profileId).profile.manifest);
    if (knowledge.backend === 'bm25') return { ok: true };
    const backend = remoteKnowledgeBackend(knowledge.backend);
    const local = knowledgeBackendSettings(backend, await loadSettings(rt.dataDir));
    const route = resolveKnowledgeConnection({
      backend,
      managedByPlatform: () => rt.platform.managedByPlatform(),
      knowledgeConnection: () => rt.platform.knowledgeConnection(),
      localBaseUrl: local.baseUrl,
      localCredential: await rt.knowledgeToken(backend),
    });
    if (!route.ok) return { ok: false, code: route.code, error: route.message };
    if (route.platform) {
      // 托管态只剩 SparkiiRAG（本机本体由 resolveKnowledgeConnection 显式拒绝）。
      try {
        const datasets = await new SparkiiRagClient({ baseUrl: route.baseUrl, apiKey: route.credential!, clientVersion: clientVersion() }).listDatasets();
        if (datasets.length === 0) return { ok: false, code: 'PLATFORM_UNREACHABLE', error: '平台没有可用的数据集' };
        return { ok: true };
      } catch (e) {
        const mapped = platformKnowledgeFailure(e);
        return { ok: false, code: mapped?.code ?? 'PLATFORM_UNREACHABLE', error: mapped?.message ?? '无法连接平台，请稍后重试' };
      }
    }
    const rag = { ...local, baseUrl: route.baseUrl };
    const credential = route.credential;
    if (backend === 'sparkiirag') {
      if (!rag.baseUrl || !credential) {
        return { ok: false, code: 'CONNECTOR_DENIED', error: '请先在设置 → 知识与数据配置 SparkiiRAG' };
      }
      try {
        const datasets = await new SparkiiRagClient({ baseUrl: rag.baseUrl, apiKey: credential, clientVersion: clientVersion() }).listDatasets();
        if (datasets.length === 0) {
          return { ok: false, code: 'CONNECTOR_DENIED', error: '请先在 SparkiiRAG 建库' };
        }
      } catch (e) {
        return { ok: false, code: 'CONNECTOR_IO', error: e instanceof Error ? e.message : String(e) };
      }
      return { ok: true };
    }
    if (!credential) {
      return { ok: false, code: 'CONNECTOR_DENIED', error: '请先在设置 → 知识与数据配置 SparkiiOnto' };
    }
    try {
      const client = knowledgeClientFor(backend, rag, credential, clientVersion());
      const datasets = await client!.listDatasets();
      if (datasets.length === 0) {
        return { ok: false, code: 'CONNECTOR_DENIED', error: '请先在 SparkiiOnto 建域' };
      }
    } catch (e) {
      return { ok: false, code: 'CONNECTOR_IO', error: e instanceof Error ? e.message : String(e) };
    }
    return { ok: true };
  }

  /** 解绑：先让窗口停转圈，再卸牌子（池子内部先 `sessionId = null` 才 `new_session`）。 */
  async function unbindAndRelease(sessionId: string, expectedLease?: number, admission?: TaskAdmissionToken): Promise<void> {
    const current = rt.pool.getBinding(sessionId);
    if (!current) {
      completePromptTurnWithoutBinding(sessionId);
      return;
    }
    const lease = current.lease;
    if (expectedLease !== undefined && expectedLease !== lease) return;
    cancelTransientWaiters(sessionId, lease, admission);
    getWindow()?.webContents.send('sparkii:event:chat-event', { type: 'session_unbound', sessionId });
    await rt.pool.release(sessionId, lease);
    const remaining = rt.pool.getBinding(sessionId);
    if (!remaining || remaining.client !== current.client || remaining.lease !== lease) {
      completePromptTurnForBinding(sessionId, current.client, lease, admission);
    }
  }

  async function readQueues(entry: { slot: Awaited<ReturnType<typeof rt.pool.acquire>> }): Promise<QueueSnapshot> {
    const state = await entry.slot.client.send({ type: 'get_state' });
    if (!state.success) throw new Error(state.error ?? 'get_state failed');
    const data = chatStateData(state.data);
    return {
      steering: Array.isArray(data.steering) ? data.steering : [],
      followUp: Array.isArray(data.followUp) ? data.followUp : [],
    };
  }

  async function rebuildQueues(
    client: Awaited<ReturnType<typeof rt.pool.acquire>>['client'],
    snapshot: QueueSnapshot,
    assertBinding: () => void,
    originToken?: string,
    promptId?: string,
  ): Promise<void> {
    if (!originToken) throw new Error('session has no current prompt-turn origin');
    for (const message of snapshot.steering) {
      assertBinding();
      await client.send({ type: 'steer', message, originToken });
      assertBinding();
    }
    for (const message of snapshot.followUp) {
      assertBinding();
      await client.send({ type: 'follow_up', message, originToken, promptId });
      assertBinding();
    }
  }

  async function waitForIdle(
    client: Awaited<ReturnType<typeof rt.pool.acquire>>['client'],
    timeoutMs = 30_000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const state = await client.send({ type: 'get_state' });
      if (!state.success) throw new Error(state.error ?? 'get_state failed');
      const data = chatStateData(state.data);
      const streaming = data.isStreaming ?? data.streaming ?? false;
      if (!streaming) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('stop timeout');
  }

  /** R6：新建 contract-review 会话时立即写 owner（不依赖 startReview 才写）。 */
  const contractOwnerKeysNow = (): { userKey: string; scopeKey: string } => {
    const userKey = rt.platform.contractUserKey();
    const scopeKey = rt.platform.ticket() ? userKey : LOCAL_REVIEW_SCOPE;
    return { userKey, scopeKey };
  };

  async function writeContractSessionOwner(
    client: { send: (command: any) => Promise<{ success?: boolean; error?: string } | undefined> },
    sessionId: string,
    ownsCurrent: () => boolean,
  ): Promise<void> {
    const owner = contractOwnerKeysNow();
    const createdAt = new Date().toISOString();
    if (!ownsCurrent()) throw new Error(`session ${sessionId} is no longer bound`);
    // 主进程自有持久存储先行：Pi 的 append_workflow_entry 在首条消息前只存内存，
    // 不能作为 createSession 返回后立刻 open/list 的唯一 owner 来源。
    await writeContractSessionOwnerRecord(rt.dataDir, {
      sessionId,
      userKey: owner.userKey,
      scopeKey: owner.scopeKey,
      createdAt,
    });
    if (!ownsCurrent()) throw new Error(`session ${sessionId} is no longer bound`);
    const resp = await client.send({
      type: 'append_workflow_entry',
      customType: 'contract_owner',
      data: {
        sessionId,
        userKey: owner.userKey,
        scopeKey: owner.scopeKey,
        createdAt,
      },
    });
    if (!ownsCurrent()) throw new Error(`session ${sessionId} is no longer bound`);
    if (!resp?.success) throw new Error(resp?.error ?? 'append_workflow_entry failed');
  }

  /**
   * 合同审核会话的工作区目录创建必须过安全围栏：不许对 renderer 传入/存储的路径裸 mkdir。
   * 走与工作区文件服务同一套 admitWorkspace + verifyTarget（protectedRoots / 重解析点 / 相对路径
   * 全部 fail-closed）；非 Windows 宿主没有 security 层时也 fail-closed，不退回裸 mkdir。
   */
  const ensureContractWorkspaceDir = async (sessionId: string): Promise<{ created: boolean }> => {
    const rec = rt.chatSessions.get(sessionId);
    const target = typeof rec?.workspacePath === 'string' ? rec.workspacePath.trim() : '';
    if (!target || !isAbsolutePath(target)) throw new Error('合同审核工作区路径无效');
    if (!rt.security) throw new Error('合同审核工作区安全围栏不可用');
    // 先记录工作区目录是否早已存在：只有原本不存在的目录才算本次创建，失败回滚时也只清理由本次
    // 创建的空目录（避免随机 key 碰撞/旧残留时把已有目录与内容一起删掉）。
    const before = await rt.security.pathProbe.inspect(target).catch(() => null);
    if (!before) throw new Error('合同审核工作区不可用');
    const preexisted = before.exists === true;
    // 通过统一 workspaceFiles 服务执行 mkdir：同一套 admitWorkspace + verifyTarget 围栏 + workspaceProjectPolicy，
    // 并且写入 workspace-file.mkdir 审计事件（allowed/failed）。
    const result = await workspaceFiles.execute('mkdir', { sessionId, path: '.' }, workspaceProjectPolicy);
    if (!result.ok) throw new Error('合同审核工作区不可用');
    return { created: !preexisted };
  };

  async function openOrCreateSession(
    sessionId: string | null,
    context: DraftPromptContext,
  ): Promise<{ open: Awaited<ReturnType<typeof ensureOpenSession>>; sessionId: string; workspacePath: string | undefined }> {
    // local_fallback=off 的 B/D：不得创建/打开会话后回落到本地 provider。
    if (platformRoutingBlocked()) throw new Error(platformRoutingBlockedMessage());
    if (sessionId) {
      cancelIdleRelease(sessionId);
      const open = await ensureOpenSession(sessionId);
      assertOpenBinding(sessionId, open);
      ensureProcessPipe(open.slot);
      bindRuntimeActions(open.slot, sessionId);
      bindConnectorRead(open.slot, open.profileId);
      const rec = rt.chatSessions.get(sessionId);
      // 合同审核的导出/工作区文件操作都要求会话工作区目录真实存在；旧会话（或上一版未建目录的会话）
      // 重新打开时补齐目录，避免后续报 WORKSPACE_MISSING/保存位置不可用。
      if (rec?.profileId === 'contract-review' && typeof rec.workspacePath === 'string' && rec.workspacePath.trim()) {
        await ensureContractWorkspaceDir(sessionId);
      }
      const settings = await loadSettings(rt.dataDir);
      assertOpenBinding(sessionId, open);
      const platformTarget = platformModelTarget();
      const target = rec?.model
        ? resolveSessionModel(settings, rec, platformTarget, platformBlocksLocal())
        : resolveSessionModel(settings, null, platformTarget, platformBlocksLocal());
      if (target) {
        const applied = appliedModelBySession.get(sessionId);
        if (!applied || applied.provider !== target.provider || applied.modelId !== target.modelId) {
          await selectModel(rt, 'chat', sessionId, `${target.provider}/${target.modelId}`, () => assertOpenBinding(sessionId, open));
          assertOpenBinding(sessionId, open);
          appliedModelBySession.set(sessionId, target);
        }
        const latestSettings = await loadSettings(rt.dataDir);
        assertOpenBinding(sessionId, open);
        await applyThinkingLevel(open.slot.client, resolveThinkingLevel(latestSettings, rec, target));
        assertOpenBinding(sessionId, open);
      }
      assertOpenBinding(sessionId, open);
      return { open, sessionId, workspacePath: rec?.workspacePath };
    }

    const profileId = context.profileId;
    if (!profileId) throw new Error('profileId is required');
    const requestedPath = context.workspacePath?.trim();
    const workspacePath = requestedPath
      || allocateAutoWorkspace(app.getPath('documents'), profileId).workspacePath;
    const autoAllocated = !requestedPath;
    const workspaceKind = requestedPath
      ? (context.workspaceKind === 'user' ? 'user' : 'auto')
      : 'auto';
    const settings = await loadSettings(rt.dataDir);
    const rawMaxAgents = Number(settings.maxAgents ?? process.env.SPARKII_MAX_AGENTS ?? 4);
    const maxAgents = Number.isFinite(rawMaxAgents) && rawMaxAgents > 0 ? Math.floor(rawMaxAgents) : 4;
    rt.pool.setMaxAgents?.(maxAgents);
    if (rt.pool.activeCount() >= maxAgents && settings.queueEnabled === false) {
      throw new Error(`已达到最大并发会话数 ${maxAgents}，请先释放一个线程`);
    }

    const platformTarget = platformModelTarget();
    const target = context.model
      ? resolveSessionModel(settings, { model: context.model }, platformTarget, platformBlocksLocal())
      : resolveSessionModel(settings, null, platformTarget, platformBlocksLocal());
    if (!target && platformRoutingBlocked()) throw new Error(platformRoutingBlockedMessage());
    if (target?.provider === PLATFORM_PROVIDER_ID) await rt.syncPiModelConfig?.();
    const thinkingLevel = context.thinkingLevel ?? resolveThinkingLevel(settings, null, target);
    const tempKey = `new:${randomUUID()}`;
    const slot = await rt.pool.acquire(tempKey, {
      saddle: buildAgentSaddle(
        rt.agentOf(profileId), anchorDir(tempKey), workspacePath, target ?? undefined, thinkingLevel,
        memoryBlockFor(profileId, { profileId, workspacePath, workspaceKind }),
        memoryEnabledFor(profileId) && rt.memory?.getSettings().enabled === true,
        rt.externalServices?.definitions(),
      ),
      meta: profilePoolMeta(rt, profileId),
    });

    let createdSessionId: string | undefined;
    let createdLease: number | undefined;
    let tempLease: number | undefined;
    let entry: OpenSession | undefined;
    let createdRecord = false;
    let contractWorkspaceOwnedByThisCall = false;
    try {
      tempLease = rt.pool.getBinding(tempKey)?.lease;
      if (tempLease === undefined) throw new Error(`unknown session ${tempKey}`);
      const ownsTemp = (): boolean => {
        const current = rt.pool.getBinding(tempKey);
        return slot.getSessionId() === tempKey && current?.client === slot.client && current.lease === tempLease;
      };
      const freshResp = await slot.client.send({ type: 'new_session' });
      if (!ownsTemp()) throw new Error(`session ${tempKey} is no longer bound`);
      if (!freshResp.success) throw new Error(freshResp.error ?? 'new_session failed');
      const state = await slot.client.send({ type: 'get_state' });
      if (!ownsTemp()) throw new Error(`session ${tempKey} is no longer bound`);
      if (!state.success) throw new Error(state.error ?? 'get_state failed');
      createdSessionId = (state.data as { sessionId?: string } | undefined)?.sessionId;
      const sessionFile = (state.data as { sessionFile?: string } | undefined)?.sessionFile;
      if (!createdSessionId) throw new Error('runtime did not provide a session id');
      rt.pool.renameSession(tempKey, createdSessionId);
      createdLease = rt.pool.getBinding(createdSessionId)?.lease;
      if (createdLease === undefined) throw new Error(`unknown session ${createdSessionId}`);
      const lease = createdLease;
      entry = { slot, profileId, lease };
      const ownsCreated = (): boolean => {
        const current = rt.pool.getBinding(createdSessionId!);
        return slot.getSessionId() === createdSessionId
          && current?.client === slot.client && current.lease === lease;
      };
      await mkdir(anchorDir(createdSessionId), { recursive: true });
      if (!ownsCreated()) throw new Error(`session ${createdSessionId} is no longer bound`);
      rt.chatSessions.create({
        id: createdSessionId,
        profileId,
        workspaceKind,
        workspacePath,
        model: target ? modelTargetKey(target) : null,
        thinkingLevel: context.thinkingLevel ?? null,
        piSessionFile: sessionFile ?? null,
        permissionMode: 'ask',
      });
      createdRecord = true;
      // 合同审核会话自动分配/指定的工作区必须落盘为真实目录（createSession 其它 agent 仍保持
      // 不自动建目录的既有约定，避免影响 bid-writing 的零残留/骨架测试）。
      if (profileId === 'contract-review') {
        const ensured = await ensureContractWorkspaceDir(createdSessionId);
        contractWorkspaceOwnedByThisCall = ensured.created;
      }
      rt.memory?.ensureProject(workspacePath, workspaceKind);
      if (target) {
        const apiKey = await rt.keyFor(target.provider);
        if (!ownsCreated()) throw new Error(`session ${createdSessionId} is no longer bound`);
        if (apiKey) {
          const keyResp = await slot.client.send({ type: 'set_api_key', provider: target.provider, apiKey });
          if (!ownsCreated()) throw new Error(`session ${createdSessionId} is no longer bound`);
          if (!keyResp.success) throw new Error(keyResp.error ?? 'set_api_key failed');
        }
      }
      if (!ownsCreated()) throw new Error(`session ${createdSessionId} is no longer bound`);
      openSessions.set(createdSessionId, entry);
      ensureProcessPipe(slot);
      bindRuntimeActions(slot, createdSessionId!);
      bindConnectorRead(slot, profileId);
      if (profileId === 'contract-review') {
        await writeContractSessionOwner(slot.client, createdSessionId, ownsCreated);
      }
      return { open: entry, sessionId: createdSessionId, workspacePath };
    } catch (e) {
      let ownsCreatedBinding = false;
      if (createdSessionId && createdLease !== undefined) {
        const current = rt.pool.getBinding(createdSessionId);
        ownsCreatedBinding = current?.client === slot.client && current.lease === createdLease
          && slot.getSessionId() === createdSessionId;
        if (entry && openSessions.get(createdSessionId) === entry) openSessions.delete(createdSessionId);
        if (ownsCreatedBinding) {
          if (createdRecord) rt.chatSessions.delete(createdSessionId);
          if (createdRecord) rt.security?.approvalMemory.clearSession(createdSessionId);
          await rt.pool.release(createdSessionId, createdLease);
        }
        if (createdRecord && profileId === 'contract-review') {
          await deleteContractSessionOwnerRecord(rt.dataDir, createdSessionId).catch(() => undefined);
          await deleteSessionTitleFallback(rt.dataDir, createdSessionId).catch(() => undefined);
        }
      } else {
        await rt.pool.release(tempKey, tempLease);
      }
      // 仅当同时满足：绑定仍归本次创建、工作区是自动分配、且目录确实是本次新建（原本不存在）时，
      // 才清理空目录；用非递归 rmdir 失败即保留（目录非空/有哨兵文件时绝不误删）。
      if (createdRecord && ownsCreatedBinding && contractWorkspaceOwnedByThisCall && autoAllocated && workspacePath) {
        await rmdir(workspacePath).catch(() => undefined);
      }
      throw e;
    }
  }

  async function preparePendingContext(
    sessionId: string,
    workspacePath: string | undefined,
    context: DraftPromptContext,
    externalFiles: readonly ContextFileBytes[] = [],
  ): Promise<StagedContextFiles | undefined> {
    const contextPrefix = promptContextPrefix(context.promptContext);
    // 交接单（handoff.json）只在真有 promptContext 或外部文件时才落盘：无附件时
    // 仍建目录 + 交接单，下游 agent 才有东西可接。
    if (!context.files?.length && !externalFiles.length && context.promptContext === undefined) {
      if (contextPrefix) pendingContextPrefixes.set(sessionId, contextPrefix);
      return undefined;
    }
    const principal = rt.agentDataSessions?.currentDesktop(rt.subject.userId);
    if (context.files?.length && !principal) throw new Error('trusted desktop principal is unavailable');
    const staged = await stageContextFiles(
      rt.agentData, workspacePath ?? '', context.files, principal, externalFiles, context.promptContext,
    );
    const prefix = [contextPrefix, staged.promptPrefix].filter(Boolean).join('\n\n');
    if (prefix) pendingContextPrefixes.set(sessionId, prefix);
    // 导入命令要拿交接目录（回滚时删 `context-*`）与暂存附件清单，所以把它交回去。
    return staged;
  }

  const notifyContextOpened = (agentId: string, sessionId: string): void => {
    getWindow()?.webContents.send('sparkii:event:agent-context-opened', { ok: true, agentId, sessionId });
  };

  // ── PR-2：招标雷达 → 标书写作 的**唯一**命令 ────────────────────────────────
  //
  // 这里实现 `bid-import.ts` 的 host（所有副作用），命令本身只管顺序/锁/码表/审计。
  // 两条入口（雷达按钮 `sparkii:bidImportTender` 与工具通道
  // `setBidImporter`）**调的是同一个实例**，所以单飞、幂等、审计都只有一份。

  const importInflightPath = (workspacePath: string): string => join(workspacePath, IMPORT_INFLIGHT_FILE);

  /**
   * 崩溃窗口第一层（plan §4.3-1）：分配工作区之后、写交接单之前落一个标记；
   * 提交成功或任何 `ok:false` 路径都会删它。启动扫描（下面）只看它做证据，不自动删。
   */
  const markImportInflight = async (workspacePath: string, info: { targetTenderId: string; sessionId: string }): Promise<void> => {
    await mkdir(workspacePath, { recursive: true });
    await writeFile(importInflightPath(workspacePath), JSON.stringify({ ...info, startedAt: Date.now() }), 'utf8');
  };

  /** 删掉崩溃标记（成功/失败都调；`rm force` 幂等，所以重调无害）。 */
  const clearImportInflight = async (workspacePath: string | undefined): Promise<void> => {
    if (!workspacePath) return;
    await rm(importInflightPath(workspacePath), { force: true }).catch(() => undefined);
  };

  /**
   * 主进程侧的 fenced 工作区端口（`writeProject` / `importTenderHandoff` 共用）。
   * 全部操作都按 `sessionId` 走 `workspaceFiles`（Workspace Admission + 审计 + 保留目录/重解析点拒绝），
   * **不**另开一条写盘路径（plan §6-C2 / PR-2 任务第 4 条）。会话必须在调用前已经存在。
   */
  const importWorkspaceApi = (sessionId: string): TenderHandoffApi => {
    const call = (op: WorkspaceFileOp) => async (req: { sessionId?: string; path: string; content?: string; bytesBase64?: string }) =>
      workspaceFiles.execute(op, {
        sessionId,
        path: req.path,
        ...(typeof req.content === 'string' ? { content: req.content } : {}),
        ...(typeof req.bytesBase64 === 'string' ? { bytesBase64: req.bytesBase64 } : {}),
      });
    return {
      workspaceRead: call('read'),
      workspaceReadBytes: call('readBytes'),
      workspaceWrite: call('write'),
      workspaceWriteBytes: call('writeBytes'),
      workspaceList: call('list'),
      workspaceMkdir: call('mkdir'),
      workspaceDelete: call('delete'),
      parseDocumentPreview: (path, scopedSessionId) => parseDocumentPreviewFor(path, scopedSessionId ?? sessionId),
      // 提交点之后才调，失败不能把已建好的项目报成失败（调用方已 try/catch）。
      setChatTitle: (id, title, source) => applyChatTitle(id, title, source),
    };
  };

  /**
   * 零残留（plan §4.2 九项）：一次导入失败必须做到什么都没留下。
   * 复用现成原语（`withSessionDeletion` / `chatSessions.delete` / Pi jsonl 删除），
   * **只在本次 auto 分配时**删工作区目录（用户指定路径一律不删）。
   * 清不掉的路径作为 `residue` 返回，不抛、不吞。
   */
  const rollbackImport = async (partial: BidImportPartial): Promise<string[]> => {
    const residue = new Set<string>();
    const { sessionId, workspacePath, autoAllocated, contextDir } = partial;
    if (sessionId) {
      cancelIdleRelease(sessionId);
      importInFlightSessions.delete(sessionId);
      try {
        await withSessionDeletion(sessionId, async () => {
          const rec = rt.chatSessions.get(sessionId);
          // 4：Pi jsonl 的文件名要在删行**之前**取（删完就查不到记录了）。
          let deletedFile: string | undefined;
          try { deletedFile = rt.chatSessions.rawPiSessionFile(sessionId); } catch { deletedFile = undefined; }
          // 7：内存来源索引；6：外部服务 / agentData 会话；5：上下文前缀。
          rt.memory?.markSourcesDeleted(sessionId, rec?.workspacePath ?? workspacePath);
          rt.externalServices?.closeSession(sessionId);
          rt.agentDataSessions?.closeSession(sessionId);
          pendingContextPrefixes.delete(sessionId);
          // 9：`context-*` 交接目录（会话行还在，所以能走 fenced delete）。
          if (contextDir && workspacePath && existsSync(join(workspacePath, contextDir))) {
            const removed = await workspaceFiles.execute('delete', { sessionId, path: contextDir });
            if (!removed.ok) residue.add(`${workspacePath}/${contextDir}`);
          }
          // 3：会话行。
          rt.chatSessions.delete(sessionId);
          appliedSessionTitles.delete(sessionId);
          sessionDocumentAccess.clear(sessionId);
          await deleteContractSessionOwnerRecord(rt.dataDir, sessionId).catch(() => undefined);
          await deleteSessionTitleFallback(rt.dataDir, sessionId).catch(() => undefined);
          rt.security?.approvalMemory.clearSession(sessionId);
          // 4：Pi jsonl（与 `deleteChatSession` 同口径：先记录里的文件名，再回落到扫目录）。
          try {
            if (deletedFile) await rm(deletedFile, { force: true });
            else {
              const found = (await listPiSessions(join(rt.piAgentDir, 'sessions'))).find((s) => s.id === sessionId);
              if (found) await rm(found.path, { force: true });
            }
          } catch {
            residue.add(`pi-session:${sessionId}`);
          }
        });
      } catch {
        // `withSessionDeletion` 自己的失败（会话在删除期间被重新绑定）：至少把行删了。
        try { rt.chatSessions.delete(sessionId); } catch { /* ignore */ }
        await deleteContractSessionOwnerRecord(rt.dataDir, sessionId).catch(() => undefined);
        await deleteSessionTitleFallback(rt.dataDir, sessionId).catch(() => undefined);
        rt.security?.approvalMemory.clearSession(sessionId);
        residue.add(`session:${sessionId}`);
      }
    }
    // 8：**只**删本次 auto 分配的工作区目录（里面已包含上面清掉的 context-*）。
    if (autoAllocated && workspacePath) {
      try {
        await rm(workspacePath, { recursive: true, force: true });
      } catch {
        residue.add(workspacePath);
      }
      if (existsSync(workspacePath)) residue.add(workspacePath);
    }
    // 崩溃标记：失败路径也要删（plan §4.3-1）。
    await clearImportInflight(workspacePath);
    return [...residue];
  };

  const bidImportHost: BidImportHost = {
    resolveTarget: ({ owner, serviceId, targetTenderId, action }) => rt.externalServices!.resolveImportTarget(owner, serviceId, targetTenderId, action),
    loadAttachments: ({ owner, serviceId, targetTenderId, target, action }) => rt.externalServices!.loadImportAttachments({
      owner, serviceId, targetTenderId, target, action,
    }),
    findExisting: async ({ agentId, targetTenderId }) => {
      // 与 `sparkii:bidImportLookup` 同一套扫描（按工作区去重 + mtime 缓存），不另写遍历器。
      const accountKey = currentProjectAccountKey();
      if (!accountKey) return null;
      const rows = rt.chatSessions.list()
        .filter((record) => record.profileId === agentId)
        .map((record) => ({ id: record.id, workspacePath: record.workspacePath }));
      const hit = await resolveProjectTitles.findLatestBySource(
        rows,
        (source) => source.kind === 'tender-radar'
          && source.targetTenderId === targetTenderId
          && effectiveAccountId({ accountId: source.accountId }) === accountKey,
      );
      if (!hit) return null;
      return {
        sessionId: hit.sessionId,
        ...(hit.projectId ? { projectId: hit.projectId } : {}),
        ...(hit.workspacePath ? { workspacePath: hit.workspacePath } : {}),
      };
    },
    openExisting: (sessionId) => { notifyContextOpened(BID_IMPORT_AGENT, sessionId); },
    createSession: async ({ agentId, promptContext, files }) => {
      // 先分配工作区（import 永远走 auto 分配），再建会话：fenced 写盘要求会话先存在。
      const allocation = allocateAutoWorkspace(app.getPath('documents'), agentId);
      const workspacePath = allocation.workspacePath;
      let sessionId = '';
      let contextDir = '';
      try {
        const opened = await openOrCreateSession(null, { profileId: agentId, workspacePath, workspaceKind: 'auto' });
        sessionId = opened.sessionId;
        importInFlightSessions.add(sessionId);
        const resolvedWorkspace = opened.workspacePath ?? workspacePath;
        // 崩溃窗口标记：分配工作区之后、写交接单之前。
        await markImportInflight(resolvedWorkspace, { targetTenderId: String(promptContext.targetTenderId ?? ''), sessionId });
        // 裸 return → 抛：admission 失败**必须**走同一条回滚（plan §4.4）。
        const admission = await initializeSessionAdmission(sessionId, null);
        if (!admission.ok) throw new Error(admission.error.message);
        const staged = await preparePendingContext(
          sessionId, resolvedWorkspace, { profileId: agentId, promptContext }, files,
        );
        const dirAbsolute = staged?.handoffPath
          ? dirname(staged.handoffPath)
          : (staged?.paths[0] ? dirname(staged.paths[0]) : '');
        contextDir = dirAbsolute ? relativeToWorkspace(resolvedWorkspace, dirAbsolute) ?? '' : '';
        const handoff: StagedHandoff = {
          sparkiiHandoff: 1,
          createdAt: Date.now(),
          promptContext: promptContext as StagedHandoff['promptContext'],
          files: (staged?.paths ?? []).map((path) => ({ name: basename(path), path })),
        };
        // 导入 commit（含解析）完成前不启动 15s idle 回收；由 finishImport 在提交成功后调度。
        return {
          ok: true as const,
          sessionId,
          workspacePath: resolvedWorkspace,
          autoAllocated: true,
          contextDir,
          handoff,
        };
      } catch (error) {
        if (sessionId) {
          cancelIdleRelease(sessionId);
          importInFlightSessions.delete(sessionId);
          pendingContextPrefixes.delete(sessionId);
        }
        return {
          ok: false as const,
          error: { code: 'WORKSPACE_FAILED', message: error instanceof Error ? error.message : 'workspace could not be prepared' },
          partial: { ...(sessionId ? { sessionId } : {}), workspacePath, autoAllocated: true, ...(contextDir ? { contextDir } : {}) },
        };
      }
    },
    commit: async (input: BidImportCommitInput) => {
      try {
        const resolved = resolveProjectAccount();
        if (resolved.state === 'unconfirmed') {
          return { ok: false as const, error: { code: 'IDENTITY_UNCONFIRMED', message: '当前账号尚未确认，请联网后重试' } };
        }
        const accountKey = resolved.accountKey ?? 'local';
        const tender = input.handoff.promptContext.tender as Record<string, unknown>;
        const snapshot = snapshotFromTender(tender, Date.now());
        const rawOpportunityId = input.handoff.promptContext.opportunityId;
        const opportunityId = typeof rawOpportunityId === 'string'
          && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(rawOpportunityId)
          && !/^[A-Za-z]:/.test(rawOpportunityId)
          && rawOpportunityId !== String(input.handoff.promptContext.targetTenderId ?? '')
          ? rawOpportunityId : undefined;
        const imported = await importTenderHandoff({
          api: importWorkspaceApi(input.sessionId),
          sessionId: input.sessionId,
          workspacePath: input.workspacePath,
          dir: input.contextDir,
          handoff: { ...input.handoff } as unknown as TenderHandoff,
        }, {
          accountId: accountKey,
          ...(opportunityId ? { opportunityId } : {}),
          ...(snapshot ? { snapshot } : {}),
        });
        // commit 成功后用实际保存名重建首条 prompt 前缀：只引用 input/<saved>，
        // 删除已删除 context 目录引用与 handoff.json 行。
        const tenderPrefix = promptContextPrefix(input.handoff.promptContext);
        const savedFiles = imported.savedFiles.length > 0
          ? imported.savedFiles
          : input.handoff.files.map((file, index) => ({
            name: file.name,
            saved: imported.saved[index] ?? basename(file.path),
          }));
        pendingContextPrefixes.set(
          input.sessionId,
          buildImportedContextPrefix(tenderPrefix, savedFiles),
        );
        return {
          ok: true as const,
          projectId: imported.project.id,
          importedMaterials: imported.saved.length,
          residue: imported.residue,
        };
      } catch {
        return { ok: false as const, error: { code: 'PROJECT_COMMIT_FAILED', message: 'project.json could not be written' } };
      }
    },
    rollback: rollbackImport,
    finishImport: ({ sessionId, outcome }) => {
      importInFlightSessions.delete(sessionId);
      if (outcome === 'committed') {
        scheduleIdleRelease(sessionId);
      } else {
        cancelIdleRelease(sessionId);
        pendingContextPrefixes.delete(sessionId);
      }
    },
    auditContext: async ({ owner, serviceId, event, action, targetTenderId }) => {
      await rt.externalServices?.recordContextEvent(owner, serviceId, event, { action, targetTenderId });
    },
    notifyOpened: (agentId, sessionId) => { notifyContextOpened(agentId, sessionId); },
    clearInflight: clearImportInflight,
  };

  const bidImporter = createBidImportCommand(bidImportHost);

  /**
   * 崩溃窗口第二层（plan §4.3-2）：启动扫一遍 `bid-writing/*`，只把「没有 project.json
   * **且** 会话表里没有该工作区行」的目录写进诊断日志 + `errors.db`，**不自动删**
   * （自动删会踩到用户手建的空目录）。
   */
  const reportImportOrphans = (): void => {
    try {
      const workspacesRoot = join(app.getPath('documents'), 'Sparkii', 'workspaces', BID_IMPORT_AGENT);
      const orphans = findOrphanImportWorkspaces({
        workspacesRoot,
        sessionWorkspacePaths: rt.chatSessions.list()
          .map((record) => record.workspacePath)
          .filter((path): path is string => typeof path === 'string' && path.trim() !== ''),
      });
      if (orphans.length === 0) return;
      const summary = orphans.map((entry) => `${entry.workspacePath}${entry.inflight ? '（有未完成标记）' : ''}`).join('；');
      void logger.log({
        level: 'warn',
        msg: 'bid import orphan workspaces',
        ctx: { count: String(orphans.length), workspaces: summary },
      });
      // id 稳定（同一批目录只留一行）：每次启动不复写同一条诊断（errors.db 按 id 去重）；
      // 只存目录名哈希，避免旧 workspace 名进入错误 id 隐私面。
      const names = orphans.map((entry) => basename(entry.workspacePath)).sort().join('|');
      const stableId = `bid-import-cleanup:${createHash('sha256').update(names, 'utf8').digest('hex').slice(0, 16)}`;
      if (rt.errors) recordError(rt.errors, {
        id: stableId,
        message: `待清理的标书导入目录 ${orphans.length} 个（未自动删除）：${summary}`,
        source: 'bid-import-cleanup',
        component: 'bid-import',
        errorCode: 'BID_IMPORT_CLEANUP',
      });
    } catch {
      /* 启动扫描不该影响启动 */
    }
  };
  reportImportOrphans();

  /**
   * 唯一命令入口（按钮路径）。工具路径走 `setBidImporter` 注入的同一个实例。
   * `source` 只用于审计/诊断，不改变语义。
   */
  const importIdentityUnconfirmed = () => {
    const resolved = rt.platform?.resolveAccount?.();
    return resolved?.state === 'unconfirmed'
      ? { ok: false as const, code: 'IDENTITY_UNCONFIRMED' as const, message: '当前账号尚未确认，请联网后重试', retryable: true }
      : undefined;
  };
  ipcMain.handle('sparkii:bidImportTender', async (event, request: {
    agentId?: string; targetTenderId?: string; source?: 'renderer' | 'tool'; force?: boolean; opportunityId?: string;
  }) => {
    const principal = principalFor(event);
    if (!principal || !rt.externalServices) {
      return { ok: false, code: 'PLATFORM_OFFLINE', message: '平台服务不可用。', retryable: true };
    }
    const identityBlocked = importIdentityUnconfirmed();
    if (identityBlocked) return identityBlocked;
    const rawTargetId = typeof request?.targetTenderId === 'string' ? request.targetTenderId.trim() : '';
    const rawOpportunityId = typeof request?.opportunityId === 'string' ? request.opportunityId.trim() : '';
    if (rawOpportunityId && ((rawOpportunityId === rawTargetId) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(rawOpportunityId))) {
      return { ok: false, code: 'INVALID_ARGS', message: '机会 id 不能作为公告 id 导入', retryable: false };
    }
    return bidImporter.importTender({
      agentId: typeof request?.agentId === 'string' ? request.agentId : BID_IMPORT_AGENT,
      targetTenderId: typeof request?.targetTenderId === 'string' ? request.targetTenderId : '',
      source: request?.source === 'tool' ? 'tool' : 'renderer',
      owner: ownerFor(principal),
      serviceId: BID_IMPORT_SERVICE,
      action: BID_IMPORT_ACTION,
      // P2 additive: opportunityId only (never used as targetTenderId).
      ...(rawOpportunityId ? { opportunityId: rawOpportunityId } : {}),
      // F4 的「新建一份」：显式新建第二份（判重只看最新一份，旧的不删）。
      ...(request?.force === true ? { force: true } : {}),
    });
  });

  // 工具通道：**同一个**导入命令（删掉了第二份建会话实现，plan §6-C4）。
  rt.externalServices?.setBidImporter(async ({ owner, serviceId, agentId, action, targetTenderId, source }) => {
    if (!rt.agents.has(agentId)) {
      return { ok: false, code: 'TARGET_DENIED', message: '目标智能体不可用。', retryable: false } as BidImportResult;
    }
    const identityBlocked = importIdentityUnconfirmed();
    if (identityBlocked) return identityBlocked as BidImportResult;
    return bidImporter.importTender({ agentId, targetTenderId, source, owner, serviceId, action });
  });


  const contractScopeKeyNow = (): string => (rt.platform.ticket() ? rt.platform.contractUserKey() : LOCAL_REVIEW_SCOPE);
  /** 无 owner/review 的旧合同会话负缓存（带 TTL，避免永久跳过后来才出现 owner 的会话）。 */
  const contractTitleBackfillSkipped = new Map<string, number>();
  const CONTRACT_TITLE_BACKFILL_SKIP_TTL_MS = 5 * 60 * 1000;
  const readContractOwnerCustomPayload = (file: string | undefined | null): Record<string, unknown> | null => {
    if (!file) return null;
    try {
      const entries = readPiSessionEntries(file) as unknown[];
      let data: Record<string, unknown> | null = null;
      for (const entry of entries) {
        const rec = entry && typeof entry === 'object' ? entry as Record<string, unknown> : null;
        if (!rec || rec.customType !== 'contract_owner') continue;
        const payload = rec.data ?? rec.payload;
        if (payload && typeof payload === 'object' && !Array.isArray(payload)) data = payload as Record<string, unknown>;
      }
      return data;
    } catch {
      return null;
    }
  };
  const readContractOwnerCustomEntry = (file: string | undefined | null): ContractSessionOwner | null =>
    normalizeContractOwnerPayload(readContractOwnerCustomPayload(file));
  const resolveContractSessionOwner = async (
    sessionId: string,
    piFile?: string | null,
    ownerMap?: Awaited<ReturnType<typeof scanReviewOwners>>,
  ): Promise<ContractSessionOwner | null> => {
    let file = piFile ?? undefined;
    if (!file) {
      try { file = rt.chatSessions.rawPiSessionFile(sessionId); } catch { file = undefined; }
    }
    return resolveContractSessionOwnerFromStores({
      dataDir: rt.dataDir,
      sessionId,
      piFile: file,
      ...(ownerMap ? { ownerMap } : {}),
      readPiOwner: () => readContractOwnerCustomPayload(file),
    });
  };
  const assertContractSessionVisible = async (sessionId: string, profileId?: string, piFile?: string | null): Promise<void> => {
    if (profileId !== 'contract-review') return;
    const scopeKey = contractScopeKeyNow();
    const owner = await resolveContractSessionOwner(sessionId, piFile);
    if (owner) {
      if (owner.scopeKey !== scopeKey) throw new Error('无权访问该会话');
      return;
    }
    // 无 owner 的 legacy v1 会话仅在本地/未登录范围显示。
    if (scopeKey !== 'local') throw new Error('无权访问该会话');
  };

  const inferContractProfileFromCwd = (cwd: unknown): string | undefined => {
    if (typeof cwd !== 'string' || !cwd) return undefined;
    const match = /[\\/]Sparkii[\\/]workspaces[\\/]([^\\/]+)[\\/][^\\/]+[\\/]?$/.exec(cwd);
    return match?.[1];
  };

  /** 仅识别合同审核会话专属 metadata（不误伤普通/其他 agent 的磁盘孤儿会话）。 */
  const hasContractSessionMetadata = (file: string | undefined | null): boolean => {
    if (!file) return false;
    try {
      const entries = readPiSessionEntries(file) as unknown[];
      return entries.some((entry) => {
        if (!entry || typeof entry !== 'object') return false;
        const customType = (entry as { customType?: unknown }).customType;
        return typeof customType === 'string' && customType.startsWith('contract_');
      });
    } catch {
      return false;
    }
  };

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

  /**
   * 收养孤儿 Pi 会话：磁盘上有会话文件、但 chat_sessions 表里没有记录
   * （历史版本/异常退出遗留）。这类会话此前会以 profileId=undefined 落到
   * 渲染层的「空白分组」下，且点击无法打开。自动工作区的路径形如
   * `<Documents>/Sparkii/workspaces/<agentId>/<key>`，可从中无歧义地反推
   * profileId —— 通用规则，不含任何业务分支。
   */
  async function adoptOrphanPiSession(s: { id: string; cwd: string }): Promise<string | undefined> {
    const existing = rt.chatSessions.get(s.id);
    if (existing) return existing.profileId;
    const match = /[\\/]Sparkii[\\/]workspaces[\\/]([^\\/]+)[\\/][^\\/]+[\\/]?$/.exec(s.cwd);
    const profileId = match?.[1];
    if (!profileId) return undefined;
    try {
      rt.chatSessions.create({ id: s.id, profileId, workspaceKind: 'auto', workspacePath: s.cwd });
    } catch { /* 竞态：另一窗口已收养，忽略 */ }
    return profileId;
  }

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
  ipcMain.handle('sparkii:getChatSession', async (_e, sessionId: string) => {
    const rec = rt.chatSessions.get(sessionId);
    if (!rec) return null;
    await assertContractSessionVisible(sessionId, rec.profileId);
    return rec;
  });

  /**
   * P9 — create an EMPTY session bound to a workspace, WITHOUT dispatching any
   * prompt. Generic capability (no agent/business branch): any custom surface
   * that must own a fixed workspace before the user is ready to talk to the
   * model — e.g. set up project files, then start writing on explicit confirm.
   *
   * openOrCreateSession(null, …) already creates the Pi session file + session
   * record (with workspacePath), which is what listChatSessions / the fenced
   * workspace-file IPC need. No `prompt` is sent, so no LLM turn is triggered.
   *
   * Idle slot (P9 — 折中策略，设计稿决策⑤): 保持已绑定的槽位，用更激进的
   * 15s idle 定时器回收。槽位内没有 prompt 就不会有 `agent_settled`，因此
   * 不能靠事件回收；但也不再「建完即解绑」——立即解绑会发出 new_session，
   * 其迟到的 agent_settled 曾在首条 prompt 建立 Grant 后被误判为任务结束
   * （B1）。保持槽位后，首次 promptSession(sessionId, …) 直接复用；若用户
   * 一直停在 setup，15s 后 idle 定时器走 releaseSessionSlotInternal 回收，
   * 不会长期占用 maxAgents。
   */
  const createSessionWithContext = async (
    event: IpcMainInvokeEvent | null | undefined,
    context: DraftPromptContext = {},
    externalFiles: readonly ContextFileBytes[] = [],
  ) => {
    const { sessionId, workspacePath } = await openOrCreateSession(null, context);
    // 本次是不是**命令自己分配**的工作区：回滚只删这种目录（用户指定路径一律不删）。
    const autoAllocated = !context.workspacePath?.trim();
    try {
      const admission = await initializeSessionAdmission(sessionId, event);
      if (!admission.ok) {
        // 裸 return → 统一清理：admission 失败也必须零残留（plan §4.4）。
        // 契约不变（调用方仍拿到 admission 的类型化结果），只是不再什么都不清。
        await rollbackImport({ sessionId, workspacePath, autoAllocated });
        return admission;
      }
      await preparePendingContext(sessionId, workspacePath, context, externalFiles);
      scheduleIdleRelease(sessionId);
      return { ok: true, sessionId, workspacePath };
    } catch (error) {
      // 同一条回滚：会话行 / Pi jsonl / context-* / 自动分配的工作区 / 内存索引。
      await rollbackImport({ sessionId, workspacePath, autoAllocated }).catch(() => undefined);
      throw error;
    }
  };
  ipcMain.handle('sparkii:createSession', createSessionWithContext);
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

  /**
   * 把一个**已经存在**的会话交回壳层（壳层收到 `agent-context-opened` 就切过去）。
   * 与 `openAgentWithContext` 的区别是它**不新建任何东西**：建会话/建工作区/取附件都不发生，
   * 所以「已导入 · 打开标书项目」重复点也只会切开一次界面，不会多出一份项目。
   * fail-closed：会话不在本进程会话表里，或归属不是这个 agent，一律拒绝。
   */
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

  /**
   * 只读判重：「这条商机是不是已经导入过一份项目了？」
   *
   * 为什么在主进程：跨导航幂等不可能活在渲染层的 `Map` 里——导入成功就切到标书写作，
   * 雷达 surface 卸载、`Map` 随之销毁，切回来再点同一商机就会建第二份项目 + 第二条会话
   * （真机实测，见 docs/verification/2026-12-13-bid-import-real-device.md §4）。
   * 判据只能是盘上的 `project.json.source.targetTenderId`。
   *
   * 扫描/缓存**完全复用** `chat-session-titles.ts` 那一套（按工作区去重、4 路并发、
   * mtime 缓存），不另写遍历器；同一个工作区只会被 fenced 读一次，两个读者共享。
   * 只读：不建会话、不建工作区、不写任何文件；读不到/被拒 → `null`（调用方回落到普通导入）。
   * 命中多份时取 `source.importedAt` 最新的那一份（plan §6-C3 的 supersede）。
   */
  ipcMain.handle('sparkii:bidImportLookup', async (_event, agentId: string, targetTenderId: string) => {
    if (typeof agentId !== 'string' || !agentId || !rt.agents.has(agentId)) return null;
    const target = typeof targetTenderId === 'string' ? targetTenderId.trim() : '';
    if (!target) return null;
    try {
      // 会话行来自会话表（`list()` 已脱敏）：id 与渲染层手里的那个一致，
      // `openAgentSession` / fenced 读都接受它；`profileId` 决定只看这个智能体的项目。
      const accountKey = currentProjectAccountKey();
      if (!accountKey) return null;
      const rows = rt.chatSessions.list()
        .filter((record) => record.profileId === agentId)
        .map((record) => ({ id: record.id, workspacePath: record.workspacePath }));
      const hit = await resolveProjectTitles.findLatestBySource(
        rows,
        (source) => source.kind === 'tender-radar'
          && source.targetTenderId === target
          && effectiveAccountId({ accountId: source.accountId }) === accountKey,
      );
      if (!hit) return null;
      const snapshot = hit.source?.snapshot;
      return {
        sessionId: hit.sessionId,
        ...(hit.name ? { projectName: hit.name } : {}),
        ...(hit.status ? { status: hit.status } : {}),
        ...(hit.importedAt ? { importedAt: hit.importedAt } : {}),
        ...(snapshot ? { snapshot } : {}),
      };
    } catch {
      return null;
    }
  });

  /**
   * 同一份扫描的**批量**读法（PR-4 的列表行）：一次 IPC 把整张列表要的
   * 「哪条商机已导入」全查完（`targetTenderId → 最新一份`）。
   *
   * 为什么必须是批量：列表一次最多加载 500 条，逐行调 `bidImportLookup` 就是 500 次 IPC，
   * 而它们跑的**是同一次**磁盘扫描 —— 那 500 次里 499 次只是在重复一次 mtime 比对。
   * 这里一次 `findLatestBySourceBatch` 就把整张表查完；`project.json` 那份缓存也还是同一份
   * （所以详情页的单条查询与列表的批量查询互为预热，不会出现两个口径）。
   * 只读：不建会话/工作区、不写文件；失败/未知名一律不在返回对象里（调用方按“没导入”处理）。
   */
  ipcMain.handle('sparkii:bidImportLookupBatch', async (_event, agentId: string, targetTenderIds: string[]) => {
    if (typeof agentId !== 'string' || !agentId || !rt.agents.has(agentId)) return {};
    if (!Array.isArray(targetTenderIds)) return {};
    const targets: string[] = [];
    for (const value of targetTenderIds) {
      const target = typeof value === 'string' ? value.trim() : '';
      if (target && !targets.includes(target)) targets.push(target);
      // 上限与列表的加载上限同量级：超出就截断（不扫 500 条以外的商机）。
      if (targets.length >= 500) break;
    }
    if (targets.length === 0) return {};
    try {
      const accountKey = currentProjectAccountKey();
      if (!accountKey) return {};
      const rows = rt.chatSessions.list()
        .filter((record) => record.profileId === agentId)
        .map((record) => ({ id: record.id, workspacePath: record.workspacePath }));
      const hits = await resolveProjectTitles.findLatestBySourceBatch(rows, targets, {
        accept: (source) => source.kind === 'tender-radar'
          && effectiveAccountId({ accountId: source.accountId }) === accountKey,
      });
      const result: Record<string, { sessionId: string; projectName?: string; status?: string; importedAt?: number; snapshot?: unknown }> = {};
      for (const [target, hit] of hits) {
        const snapshot = hit.source?.snapshot;
        result[target] = {
          sessionId: hit.sessionId,
          ...(hit.name ? { projectName: hit.name } : {}),
          ...(hit.status ? { status: hit.status } : {}),
          ...(hit.importedAt ? { importedAt: hit.importedAt } : {}),
          ...(snapshot ? { snapshot } : {}),
        };
      }
      return result;
    } catch {
      return {};
    }
  });

  // ── P1-6 标书项目归属：账号解析 + 旧 local 项目认领 ─────────────────────────
  ipcMain.handle('sparkii:projectAccount', () => {
    const resolved = resolveProjectAccount();
    if (resolved.state === 'unconfirmed') return { state: 'unconfirmed' };
    const email = (rt.platform as { status?: () => { email?: string } } | undefined)?.status?.()?.email;
    return {
      state: resolved.state,
      scopeId: projectScopeIdForAccount(resolved.accountKey ?? 'local'),
      ...(typeof email === 'string' && email ? { email } : {}),
    };
  });

  ipcMain.handle('sparkii:projectOwnership', async () => {
    const resolved = resolveProjectAccount();
    if (resolved.state === 'unconfirmed') return { state: 'unconfirmed', ownership: {} };
    const accountKey = resolved.accountKey ?? 'local';
    const scopeId = projectScopeIdForAccount(accountKey);
    const rows = rt.chatSessions.list()
      .filter((record) => record.profileId === BID_IMPORT_AGENT)
      .map((record) => ({ id: record.id, workspacePath: record.workspacePath }));
    const ownership = await resolveProjectTitles.classifyOwnership(rows, (source) => {
      if (!source || source.kind !== 'tender-radar') return 'manual';
      const owner = effectiveAccountId({ accountId: source.accountId });
      if (resolved.state === 'local') return owner === 'local' ? 'current' : 'foreign';
      if (owner === accountKey) return 'current';
      if (owner === 'local') return 'unclaimed';
      return 'foreign';
    });
    return { state: resolved.state, scopeId, ownership };
  });

  const claimItemsFromInput = (input: unknown): ProjectClaimRequestItem[] => {
    const source = Array.isArray(input)
      ? input
      : (input && typeof input === 'object'
        ? (Array.isArray((input as { items?: unknown }).items) ? (input as { items: unknown[] }).items : [input])
        : []);
    const items: ProjectClaimRequestItem[] = [];
    for (const raw of source) {
      if (!raw || typeof raw !== 'object') continue;
      const rec = raw as { sessionId?: unknown; projectId?: unknown };
      const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId.trim() : '';
      if (!sessionId) continue;
      items.push({
        sessionId,
        ...(typeof rec.projectId === 'string' && rec.projectId.trim() ? { projectId: rec.projectId.trim() } : {}),
      });
    }
    return items;
  };

  const findClaimExisting = async (accountKey: string, targetTenderIds: string[]): Promise<Map<string, ProjectClaimExisting>> => {
    const out = new Map<string, ProjectClaimExisting>();
    if (targetTenderIds.length === 0) return out;
    const rows = rt.chatSessions.list()
      .filter((record) => record.profileId === BID_IMPORT_AGENT)
      .map((record) => ({ id: record.id, workspacePath: record.workspacePath }));
    const hits = await resolveProjectTitles.findLatestBySourceBatch(rows, targetTenderIds, {
      accept: (source) => source.kind === 'tender-radar'
        && effectiveAccountId({ accountId: source.accountId }) === accountKey,
    });
    for (const [target, hit] of hits) {
      out.set(target, {
        sessionId: hit.sessionId,
        ...(hit.projectId ? { projectId: hit.projectId } : {}),
        ...(hit.name ? { name: hit.name } : {}),
      });
    }
    return out;
  };

  const projectClaimHost: ProjectClaimHost = {
    sessionProfileId: async (sessionId) => {
      const record = rt.chatSessions.get(sessionId) as { profileId?: string } | null;
      return record?.profileId;
    },
    resolveAccount: () => {
      const resolved = resolveProjectAccount();
      if (resolved.state === 'confirmed') return { state: 'confirmed', accountKey: resolved.accountKey ?? '' };
      if (resolved.state === 'unconfirmed') return { state: 'unconfirmed' };
      return { state: 'local', accountKey: 'local' };
    },
    readProject: async (sessionId) => {
      const read = await workspaceFiles.execute('read', { sessionId, path: 'project.json' });
      if (!read.ok || typeof read.content !== 'string') {
        return { ok: false, reason: read.ok ? 'empty project.json' : read.reason };
      }
      return { ok: true, content: read.content };
    },
    findExisting: findClaimExisting,
    atomicWrite: async ({ sessionId, content }) => {
      const written = await workspaceFiles.execute('claim', { sessionId, path: 'project.json', content });
      if (!written.ok) return { ok: false, code: 'CLAIM_FAILED', reason: written.reason };
      return { ok: true };
    },
    onClaimed: () => {
      emitProjectChanged({ reason: 'claimed' });
    },
  };

  let projectClaimQueue: Promise<unknown> = Promise.resolve();
  const serializedClaim = <T>(task: () => Promise<T>): Promise<T> => {
    const next = projectClaimQueue.then(task, task);
    projectClaimQueue = next.then(() => undefined, () => undefined);
    return next;
  };
  ipcMain.handle('sparkii:projectImportFromHandoff', async (_event, input: unknown) => {
    const rec = input && typeof input === 'object' ? input as { sessionId?: unknown } : {};
    const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId.trim() : '';
    if (!sessionId) {
      return { ok: false as const, code: 'INVALID_ARGS' as const, message: '缺少会话 id', retryable: false };
    }
    const resolved = resolveProjectAccount();
    if (resolved.state === 'unconfirmed') {
      return { ok: false as const, code: 'IDENTITY_UNCONFIRMED' as const, message: '当前账号尚未确认，请联网后重试', retryable: true };
    }
    const record = rt.chatSessions.get(sessionId) as { profileId?: string; workspacePath?: string | null } | null;
    const workspacePath = typeof record?.workspacePath === 'string' ? record.workspacePath.trim() : '';
    if (!record || record.profileId !== BID_IMPORT_AGENT || !workspacePath) {
      return { ok: false as const, code: 'NO_HANDOFF' as const, message: '没有可导入的招标交接单', retryable: false };
    }
    try {
      const api = importWorkspaceApi(sessionId);
      const found = await readTenderHandoff({ api: api as never, workspacePath }, sessionId);
      if (!found) {
        return { ok: false as const, code: 'NO_HANDOFF' as const, message: '没有可导入的招标交接单', retryable: false };
      }
      const accountKey = resolved.state === 'confirmed' ? resolved.accountKey : 'local';
      const tender = found.handoff.promptContext.tender as unknown as Record<string, unknown>;
      const snapshot = snapshotFromTender(tender, Date.now());
      const imported = await importTenderHandoff({
        api,
        sessionId,
        workspacePath,
        dir: found.dir,
        handoff: found.handoff,
      }, {
        accountId: accountKey,
        ...(snapshot ? { snapshot } : {}),
      });
      emitProjectChanged({ reason: 'handoff-imported' });
      return {
        ok: true as const,
        projectId: imported.project.id,
        name: imported.project.name,
        savedCount: imported.saved.length,
        residue: imported.residue,
      };
    } catch (error) {
      return {
        ok: false as const,
        code: 'PROJECT_COMMIT_FAILED' as const,
        message: error instanceof Error ? error.message : String(error),
        retryable: true,
      };
    }
  });

  ipcMain.handle('sparkii:projectClaimPrecheck', async (_event, input: unknown) => {
    const items = claimItemsFromInput(input);
    return serializedClaim(() => precheckProjectClaim(projectClaimHost, items));
  });
  ipcMain.handle('sparkii:projectClaim', async (_event, input: unknown) => {
    const items = claimItemsFromInput(input);
    return serializedClaim(() => claimProjects(projectClaimHost, items));
  });

  ipcMain.handle('sparkii:isolateSession', async (_event, sessionId: string) => {
    if (!rt.sessionIsolation) return { ok: false, error: { code: 'SESSION_ISOLATION_UNAVAILABLE', message: '会话隔离暂不可用' } };
    return rt.sessionIsolation(sessionId);
  });

  const promptSession = async (
    event: IpcMainInvokeEvent | null | undefined,
    sessionId: string | null,
    text: string,
    options?: { behavior?: 'steer' | 'followUp' | 'prompt' },
    attachments: ChatAttachment[] = [],
    context: DraftPromptContext = {},
    internal?: { expectedAdmission?: TaskAdmissionToken; retainTask?: boolean; onPromptSend?: () => void; onPromptId?: (promptId: string) => void; waitForSettled?: boolean },
  ) => {
    const profileIdForGate = sessionId
      ? rt.chatSessions.get(sessionId)?.profileId
      : context.profileId;
    // Callers that declare knowledge optional skip the preflight entirely: for
    // them RAG is an enhancement, and the knowledge tool already degrades to a
    // typed CONNECTOR_DENIED result when unconfigured. Running the probe anyway
    // would add a 30s-per-request network stall to every session creation/prompt
    // (product §15). Callers that omit the flag keep the strict gate and its
    // "configure RAG first" message (knowledge-qa etc.).
    if (profileIdForGate && context.allowDegradedKnowledge !== true) {
      const ragReady = await assertKnowledgeReady(profileIdForGate);
      if (!ragReady.ok) return ragReady;
    }

    // 同一会话上一轮的写后 scrub 必须先完成，再打开/追加下一轮（openOrCreateSession
    // 可能切换模型并写 model_change，Pi 随后还会追加 user 消息；不能与全量重写并发）。
    if (sessionId) await waitForSessionKnowledgeScrub(sessionId);
    const { open, sessionId: resolvedSessionId, workspacePath } = await openOrCreateSession(sessionId, context);
    registerPrincipal(resolvedSessionId, event);
    if (!sessionId) {
      const createdAdmission = await initializeSessionAdmission(resolvedSessionId, event);
      if (!createdAdmission.ok) return createdAdmission;
    }
    if (rt.sessionPromptGuard) {
      const admission = await rt.sessionPromptGuard(resolvedSessionId, open.profileId);
      if (!admission.ok) return admission;
    }
    const assertBinding = (): void => assertOpenBinding(resolvedSessionId, open);
    assertBinding();
    if (!sessionId) {
      const draftKey = `draft:${open.profileId}`;
      const draftSelection = sessionKnowledgeSelections.get(draftKey);
      if (draftSelection && !sessionKnowledgeSelections.has(resolvedSessionId)) {
        const carried = normalizeKnowledgeSelection(draftSelection);
        sessionKnowledgeSelections.set(resolvedSessionId, carried);
        persistKnowledgeSelection(resolvedSessionId, carried);
        sessionKnowledgeSelections.delete(draftKey);
      } else {
        sessionKnowledgeSelections.delete(draftKey);
      }
    }

    const list = attachments ?? [];
    const isImage = (a: ChatAttachment) => (a.type ?? '').toLowerCase().startsWith('image/')
      && (a.type ?? '').toLowerCase() !== 'image/svg+xml';
    const imageAtts = list.filter(isImage);
    const fileAtts = list.filter((a) => !isImage(a));

    if (fileAtts.length && !workspacePath) {
      throw new Error('会话缺少工作区，无法放置附件');
    }
    const staged = workspacePath ? await stageAttachments(workspacePath, fileAtts) : [];
    assertBinding();
    if (context.promptContext !== undefined || context.files?.length) {
      await preparePendingContext(resolvedSessionId, workspacePath, context);
      assertBinding();
    }
    const rawContextPrefix = pendingContextPrefixes.get(resolvedSessionId) ?? '';
    let contextPrefix = rawContextPrefix;
    if (rawContextPrefix && workspacePath) {
      const sanitized = sanitizeContextPromptPrefix(rawContextPrefix, workspacePath);
      if (sanitized !== rawContextPrefix) {
        contextPrefix = sanitized;
        if (sanitized) pendingContextPrefixes.set(resolvedSessionId, sanitized);
        else pendingContextPrefixes.delete(resolvedSessionId);
      }
    }
    const finalText = buildAttachmentPrompt(contextPrefix ? `${contextPrefix}\n\n${text}` : text, staged);

    const images = await Promise.all(imageAtts.map(async (att) => {
      const resized = resizeImageForAttachment(att.path, att.type ?? '');
      const buffer = resized ? resized.buffer : await readFile(att.path);
      return {
        type: 'image' as const,
        mimeType: resized ? resized.mimeType : (att.type || 'image/png'),
        data: buffer.toString('base64'),
      };
    }));

    assertBinding();
    const stateResp = await open.slot.client.send({ type: 'get_state' });
    assertBinding();
    if (!stateResp.success) throw new Error(stateResp.error ?? 'get_state failed');
    const state = chatStateData(stateResp.data);
    const isStreaming = state.isStreaming ?? state.streaming ?? false;
    const behavior: 'steer' | 'followUp' | 'prompt' = options?.behavior ?? (isStreaming ? 'followUp' : 'prompt');
    assertBinding();

    let turn: PromptTurn | undefined;
    let promptMayBeRunning = false;
    let queuedAdmission: TaskAdmissionToken | undefined;
    if (behavior === 'prompt') {
      // Pi's agent_settled event has no turn id. Reserve each queue position
      // synchronously so concurrent replacements cannot both arm after the same
      // terminal event; only one prompt may own a session at a time.
      const previousQueued = promptQueueTailsBySession.get(resolvedSessionId) ?? Promise.resolve();
      let releaseQueued!: () => void;
      const queued = new Promise<void>((resolve) => { releaseQueued = resolve; });
      promptQueueTailsBySession.set(resolvedSessionId, queued);
      try {
        await previousQueued;
        assertBinding();
        if (rt.sessionPromptGuard) {
          const admission = await rt.sessionPromptGuard(resolvedSessionId, open.profileId);
          if (!admission.ok) {
            completePromptQueue(resolvedSessionId, queued, releaseQueued);
            return admission;
          }
        }
        turn = createPromptTurn(queued, releaseQueued, open.slot.client, open.lease, internal?.retainTask === true);
        promptTurnsBySession.set(resolvedSessionId, turn);
        if (behavior === 'prompt') internal?.onPromptId?.(turn.promptId);
      } catch (error) {
        completePromptQueue(resolvedSessionId, queued, releaseQueued);
        throw error;
      }
    }

    try {
    if (behavior !== 'prompt') {
      const activeTurn = promptTurnsBySession.get(resolvedSessionId);
      if (!activeTurn || !activeTurn.readyForSettled
        || (!activeTurn.admission && rt.security?.taskLifecycle)
        || activeTurn.client !== open.slot.client || activeTurn.lease !== open.lease) {
        throw new Error(`session ${resolvedSessionId} has no current prompt turn`);
      }
      queuedAdmission = activeTurn.admission;
      assertBinding();
      if (queuedAdmission) rt.security?.taskLifecycle.assertCurrentAdmission?.(resolvedSessionId, queuedAdmission);
    }
    const startedTask = internal?.expectedAdmission
      ? { admission: internal.expectedAdmission, grant: rt.security?.taskLifecycle.active(resolvedSessionId) }
      : behavior === 'prompt'
        ? await startSessionTask(resolvedSessionId, open.profileId, true, assertBinding)
        : { admission: queuedAdmission, grant: queuedAdmission ? rt.security?.taskLifecycle.active(resolvedSessionId) : undefined };
    const promptAdmission = startedTask.admission;
    if (internal?.expectedAdmission && promptAdmission !== internal.expectedAdmission) {
      throw new Error(`session ${resolvedSessionId} workflow admission is no longer current`);
    }
    const promptTaskId = startedTask.grant?.taskId ?? captureTaskOwner(resolvedSessionId)?.taskId;
    const assertPromptOwnership = (): void => {
      assertBinding();
      // A correlated terminal may end this admission before the prompt command's
      // response/post-send state read resumes. That is this turn's own completion,
      // not a replacement; never apply the exception once the turn is removed.
      if (turn?.terminal && promptTurnsBySession.get(resolvedSessionId) === turn) return;
      if (promptAdmission) {
        rt.security?.taskLifecycle.assertCurrentAdmission?.(resolvedSessionId, promptAdmission);
      }
      if (promptTaskId && typeof rt.security?.taskLifecycle.assertOwner === 'function') {
        rt.security.taskLifecycle.assertOwner(resolvedSessionId, { taskId: promptTaskId, admission: promptAdmission });
      } else if (promptTaskId && rt.security?.taskLifecycle.active(resolvedSessionId)?.taskId !== promptTaskId) {
        throw new Error(`session ${resolvedSessionId} prompt task is no longer active`);
      }
    };
    assertPromptOwnership();

    if (turn) {
      turn.taskId = promptTaskId;
      turn.admission = promptAdmission;
      turn.readyForSettled = Boolean(promptTaskId) || !rt.security?.taskLifecycle;
      runtimeOrigins.set(turn.originToken, {
        sessionId: resolvedSessionId,
        client: open.slot.client,
        lease: open.lease,
        taskId: promptTaskId,
        admission: promptAdmission,
      });
    }

    if (rt.sessionPromptGuard) {
      const admission = await rt.sessionPromptGuard(resolvedSessionId, open.profileId);
      if (!admission.ok) {
        if (behavior === 'prompt' && promptAdmission) {
          await rt.security?.taskLifecycle.end(resolvedSessionId, 'privacy-denied', promptAdmission).catch(() => undefined);
        }
        if (turn) completePromptTurn(resolvedSessionId, turn);
        return admission;
      }
    }

    if (behavior === 'steer') {
      assertPromptOwnership();
      const resp = await open.slot.client.send(images.length
        ? { type: 'steer', message: finalText, images, originToken: promptTurnsBySession.get(resolvedSessionId)?.originToken }
        : { type: 'steer', message: finalText, originToken: promptTurnsBySession.get(resolvedSessionId)?.originToken });
      assertPromptOwnership();
      if (!resp.success) throw new Error(resp.error ?? 'steer failed');
    } else if (behavior === 'followUp') {
      assertPromptOwnership();
      const resp = await open.slot.client.send(images.length
        ? { type: 'follow_up', message: finalText, images, promptId: promptTurnsBySession.get(resolvedSessionId)?.promptId, originToken: promptTurnsBySession.get(resolvedSessionId)?.originToken }
        : { type: 'follow_up', message: finalText, promptId: promptTurnsBySession.get(resolvedSessionId)?.promptId, originToken: promptTurnsBySession.get(resolvedSessionId)?.originToken });
      assertPromptOwnership();
      if (!resp.success) throw new Error(resp.error ?? 'follow_up failed');
    } else {
      const knowledge = knowledgeFromManifest(rt.profileOf(open.profileId).profile.manifest);
      // 每轮开始重置该会话的接地状态：两个远端后端都要重置。
      if (knowledge.backend !== 'bm25') {
        assertPromptOwnership();
        groundingTurns.set(resolvedSessionId, resetTurn());
      }
      assertPromptOwnership();
      // Once the command is attempted, a transport rejection is ambiguous: the
      // runtime may already be running the turn even though no response arrived.
      promptMayBeRunning = true;
      internal?.onPromptSend?.();
      const resp = await open.slot.client.send(images.length
        ? { type: 'prompt', message: finalText, images, promptId: turn?.promptId, originToken: turn?.originToken }
        : { type: 'prompt', message: finalText, promptId: turn?.promptId, originToken: turn?.originToken });
      if (!resp.success) promptMayBeRunning = false;
      assertPromptOwnership();
      if (!resp.success) throw new Error(resp.error ?? 'prompt failed');
    }
    const after = await open.slot.client.send({ type: 'get_state' });
    assertPromptOwnership();
    if ((after.data as { sessionFile?: string } | undefined)?.sessionFile) {
      rt.chatSessions.update(resolvedSessionId, {
        piSessionFile: (after.data as { sessionFile: string }).sessionFile,
      });
    }
    assertPromptOwnership();
    if (behavior === 'prompt' && turn && internal?.waitForSettled) await turn.settled;
    pendingContextPrefixes.delete(resolvedSessionId);
    return { ok: true, sessionId: resolvedSessionId, behavior: behavior === 'prompt' ? 'prompt' : behavior, promptId: turn?.promptId };
    } catch (error) {
      // A post-send failure is not a terminal event. Keep the serialization
      // barrier until an owned/cancelled settled arrives, abort confirms idle,
      // or the runtime binding is retired. Releasing it here lets a late settled
      // from this turn be attributed to the replacement.
      if (turn && !promptMayBeRunning) completePromptTurn(resolvedSessionId, turn);
      throw error;
    }
  };
  ipcMain.handle('sparkii:promptSession', promptSession);
  rt.promptTurn = (input) => promptSession(
    null, input.sessionId, input.text, { behavior: input.behavior ?? 'prompt' }, [],
    { allowDegradedKnowledge: true }, input,
  );

  const abortChatSession = async (sessionId: string) => {
    let capturedOpen = openSessions.get(sessionId);
    if (capturedOpen) {
      try { assertOpenBinding(sessionId, capturedOpen); } catch { capturedOpen = undefined; }
    }
    const capturedBinding = rt.pool.getBinding(sessionId);
    const capturedClient = capturedOpen?.slot.client ?? capturedBinding?.client;
    const capturedLease = capturedOpen?.lease ?? capturedBinding?.lease;
    const admission = rt.security?.taskLifecycle.currentAdmission?.(sessionId);
    if (admission) await rt.security?.taskLifecycle.end(sessionId, 'user', admission);
    else await rt.security?.taskLifecycle.end(sessionId, 'user');
    const assertAbortCurrent = (target: OpenSession): void => {
      if (rt.security?.taskLifecycle.currentAdmission?.(sessionId) !== undefined) {
        throw new Error(`session ${sessionId} admission is no longer current`);
      }
      assertCapturedBinding(sessionId, target, capturedClient, capturedLease);
    };
    assertCapturedBinding(sessionId, capturedOpen, capturedClient, capturedLease);
    await getDocumentParseSupervisor().failSession(sessionId);
    assertCapturedBinding(sessionId, capturedOpen, capturedClient, capturedLease);
    const open = capturedOpen ?? await ensureOpenSession(sessionId);
    assertAbortCurrent(open);
    ensureProcessPipe(open.slot);
    const cleared = await readQueues(open);
    assertAbortCurrent(open);

    const clearResp = await open.slot.client.send({ type: 'clear_queue' });
    assertAbortCurrent(open);
    if (!clearResp.success) throw new Error(clearResp.error ?? 'clear_queue failed');
    const abortResp = await open.slot.client.send({ type: 'abort' });
    assertAbortCurrent(open);
    if (!abortResp.success) throw new Error(abortResp.error ?? 'abort failed');
    await waitForIdle(open.slot.client);
    assertAbortCurrent(open);
    if (capturedClient && capturedLease !== undefined) {
      completePromptTurnForBinding(sessionId, capturedClient, capturedLease, admission);
    }
    return { ok: true, cleared };
  };
  ipcMain.handle('sparkii:abortChat', async (_e, sessionId: string) => abortChatSession(sessionId));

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

  /**
   * 会话标题（`sparkii:setChatTitle` 与导入命令共用）。导入路径里它发生在**提交点之后**，
   * 所以调用方必须把它包在 try/catch（标题只是锦上添花，不能把已建好的项目报成失败）。
   */
  const appliedSessionTitles = new Map<string, string>();
  const applyChatTitleQueues = new Map<string, Promise<{ ok: boolean; reason?: 'locked' }>>();
  const applyChatTitleInner = async (
    sessionId: string, title: string, source?: 'user' | 'agent',
  ): Promise<{ ok: boolean; reason?: 'locked' }> => {
    const trimmed = String(title ?? '').trim();
    if (!trimmed) return { ok: false };
    if (stoppingSessions.has(sessionId)) return { ok: false };
    const origin = source === 'user' ? 'user' : 'agent';
    const rec = rt.chatSessions.get(sessionId);
    if (origin === 'agent' && rec?.titleLockedByUser) return { ok: false, reason: 'locked' };
    if (origin === 'user' && rec) {
      rt.chatSessions.update(sessionId, { titleLockedByUser: true });
    }
    const rememberContractTitle = async (): Promise<void> => {
      if (rec?.profileId !== 'contract-review') return;
      // 首条消息落盘前 Pi jsonl 可能还不存在：持久化轻量标题兜底，重启后列表仍能显示文件名。
      await writeSessionTitleFallback(rt.dataDir, sessionId, trimmed).catch(() => undefined);
    };
    // 同值去重：renderer 与主进程领域层可能先后发布同一标题，避免重复事件/重复写 Pi session_info。
    if (appliedSessionTitles.get(sessionId) === trimmed) {
      rt.pool.updateMeta(sessionId, { label: trimmed });
      await rememberContractTitle();
      return { ok: true };
    }
    appliedSessionTitles.set(sessionId, trimmed);
    await rememberContractTitle();
    getWindow()?.webContents.send('sparkii:event:chat-event', { type: 'session_title', sessionId, title: trimmed });
    rt.pool.updateMeta(sessionId, { label: trimmed });
    if (!rec) return { ok: true };
    try {
      const open = await ensureOpenSession(sessionId);
      if (stoppingSessions.has(sessionId)) return { ok: false };
      assertOpenBinding(sessionId, open);
      rt.pool.updateMeta(sessionId, { label: trimmed });
      await open.slot.client.send({ type: 'set_session_name', name: trimmed });
    } catch {
      return { ok: true };
    }
    return { ok: true };
  };
  // 按 sessionId 串行化标题更新，避免并发两次不同标题发布时事件/Pi 名称/fallback 乱序。
  const applyChatTitle = (
    sessionId: string, title: string, source?: 'user' | 'agent',
  ): Promise<{ ok: boolean; reason?: 'locked' }> => {
    const previous = applyChatTitleQueues.get(sessionId) ?? Promise.resolve({ ok: true });
    const next = previous.catch(() => ({ ok: false })).then(() => applyChatTitleInner(sessionId, title, source));
    const tracked: Promise<{ ok: boolean; reason?: 'locked' }> = next.finally(() => {
      if (applyChatTitleQueues.get(sessionId) === tracked) applyChatTitleQueues.delete(sessionId);
    });
    applyChatTitleQueues.set(sessionId, tracked);
    return next;
  };
  ipcMain.handle('sparkii:setChatTitle', async (_e, sessionId: string, title: string, source?: 'user' | 'agent') =>
    applyChatTitle(sessionId, title, source));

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
    const nextWorkspacePath = path ?? allocateAutoWorkspace(app.getPath('documents'), rec.profileId).workspacePath;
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

  // ── P10: generic workspace-root relocation (no bid-writing branch) ────────
  // Moves a session's fixed workspace to a user-chosen empty directory while
  // keeping sessionId stable (chat history, KB bindings and T1 index follow).
  // The ordered 12-step core lives in workspace-relocation.ts; this handler
  // wires platform facts (store/slots/security) and broadcasts the result.
  ipcMain.handle('sparkii:relocateWorkspace', async (
    _e,
    sessionId: string,
    newPath: string,
  ): Promise<RelocateResult> => {
    const security = rt.security;
    if (!security) {
      return { ok: false, code: 'ADMISSION_FAILED', reason: 'security layer unavailable' };
    }
    const capturedOpen = openSessions.get(sessionId);
    const capturedBinding = rt.pool.getBinding(sessionId);
    const capturedClient = capturedOpen?.slot.client ?? capturedBinding?.client;
    const capturedLease = capturedOpen?.lease ?? capturedBinding?.lease;
    const assertBinding = (): void => assertCapturedBinding(sessionId, capturedOpen, capturedClient, capturedLease);
    assertBinding();
    const result = await relocateWorkspace(
      { sessionId: String(sessionId ?? ''), newPath: String(newPath ?? ''), workspaceKind: 'user' },
      {
        getSession: (id) => rt.chatSessions.get(id),
        sessionsByWorkspace: (wp) => {
          assertBinding();
          return rt.chatSessions.list().filter((r) => r.workspacePath === wp)
            .map((r) => ({ id: r.id, profileId: r.profileId, open: openSessions.has(r.id) }));
        },
        updateWorkspacePathInTransaction: (oldPath, nextPath, kind) => {
          assertBinding();
          rt.chatSessions.updateWorkspacePathInTransaction(oldPath, nextPath, kind);
        },
        isIdle: (id) => security ? security.taskLifecycle.active(id) === undefined : true,
        configureSession: async (id, profileId) => {
          assertBinding();
          if (!capturedOpen) return;
          const resp = await capturedOpen.slot.client.send({
            type: 'configure_session',
            saddle: buildSaddle(profileId, id),
          });
          assertBinding();
          if (!resp.success) throw new Error(resp.error ?? 'configure_session failed');
        },
        pathProbe: security.pathProbe,
        protectedRoots: security.protectedRoots,
        audit: (event) => rt.audit.append(event as never),
        actor: rt.subject?.userId ?? 'agent',
      },
    );
    if (result.ok) {
      assertBinding();
      // 跨窗口状态同步：其他窗口的 activeProject.workspacePath 仍是旧值，
      // 需强制 refreshProjects，否则后续 writeProject 会把旧路径写回。
      getWindow()?.webContents.send('sparkii:event:workspace-relocated', {
        sessionId,
        workspacePath: result.workspacePath,
      });
    }
    return result;
  });

  ipcMain.handle('sparkii:updateWorkflowState', async (_e, sessionId: string, entry: Record<string, unknown>) => {
    const open = await ensureOpenSession(sessionId);
    const assertBinding = (): void => assertCapturedBinding(sessionId, open, open.slot.client, open.lease);
    assertBinding();
    ensureProcessPipe(open.slot);
    assertBinding();
    const resp = await open.slot.client.send({
      type: 'append_workflow_entry',
      customType: 'workflow_state',
      data: entry,
    });
    assertBinding();
    if (!resp.success) throw new Error(resp.error ?? 'append workflow_state failed');
    if (!hasCurrentWorkflowRun(sessionId)) scheduleIdleRelease(sessionId);
    return { ok: true };
  });

  ipcMain.handle('sparkii:requestExportReport', async (_e, sessionId: string, summary: Record<string, unknown>) => {
    const open = await ensureOpenSession(sessionId);
    assertOpenBinding(sessionId, open);
    ensureProcessPipe(open.slot);
    const safeSummary = { ...(summary ?? {}) };
    delete (safeSummary as Record<string, unknown>).path;
    const capturedForStart = (): void => assertCapturedBinding(sessionId, open, open.slot.client, open.lease);
    let grant: TaskGrant | undefined;
    let admission: TaskAdmissionToken | undefined;
    let revoked = false;
    const revokeOnce = async (): Promise<void> => {
      if (revoked || !grant) return;
      try { await rt.security?.taskLifecycle.revokeTask(grant.taskId, 'runtime-released', admission); revoked = true; }
      catch (e) {
        try { recordError(rt.errors, { message: `revokeTask failed: task=${grant.taskId} error=${String(e)} session=${sessionId}`, source: 'contract-export', component: 'contract-export', errorCode: 'CONTRACT_EXPORT_REVOKE_FAILED' }); } catch { /* best effort */ }
      }
    };
    const assertBinding = (): void => {
      capturedForStart();
      if (admission) rt.security?.taskLifecycle.assertCurrentAdmission(sessionId, admission);
      if (grant?.taskId) rt.security?.taskLifecycle.assertOwner(sessionId, { taskId: grant.taskId, ...(admission ? { admission } : {}) });
    };
    const emitError = (message: string, extra: Record<string, unknown> = {}) => {
      try { recordError(rt.errors, { message, source: 'contract-export', component: 'contract-export', errorCode: 'CONTRACT_EXPORT_FAILED', ...extra }); } catch { /* best effort */ }
    };
    const block = (proposalId: string, detail: string) => exportAudit.businessProvenance({ type: 'execution.blocked', proposalId, toolName: 'report.export', sessionId, detail }).catch(() => {});
    const fail = async (code: string, message: string, detail: string, proposalId = '') => {
      emitError(`${code}: ${message}`);
      await block(proposalId, detail);
      await revokeOnce();
      return { ok: false, approved: false, error: { code, message } };
    };
    try {
      let started: { grant?: TaskGrant; admission?: TaskAdmissionToken } = {};
      try {
        started = await startSessionTask(sessionId, open.profileId, true, capturedForStart);
      } catch {
        return await fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked');
      }
      grant = started.grant;
      admission = started.admission;
      const committed = Boolean(grant?.taskId && admission && isCurrentAdmissionToken(sessionId, toMainAdmissionToken(admission)));
      if (!committed) return await fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked');
      const toolPres = writeToolPresentation('report.export', safeSummary);
      const safeLines = (toolPres.preview?.lines ?? []).map((line) => safePresentationLine(line)).filter((line): line is string => Boolean(line));
      const summaryLine = safePresentationLine(toolPres.summary, 240) ?? '导出报告';
      const details = safeLines.length > 0 ? safeLines : [summaryLine];
      const presentation = { summary: summaryLine, details };
      const submission = {
        ...connectorWriteProposal('report.export', safeSummary, {
          requestId: randomUUID(), risk: 'write', memoryEligible: null, presentation,
        }),
        auditMode: 'business-proposal' as const,
      };
      const d = await broker.route(submission, {
        sessionId, profileId: open.profileId, taskId: grant!.taskId, proposalTaskId: grant!.taskId,
        admission,
      }, assertBinding);
      assertBinding();
      if (d.code === 'PRIVACY_REDACTED') return await fail('PRIVACY_REDACTED', 'privacy.redacted', 'privacy-redacted', typeof d.proposalId === 'string' ? d.proposalId : '');
      if (d.code === 'TASK_REVOKED') return await fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked', typeof d.proposalId === 'string' ? d.proposalId : '');
      if (!d.approved) {
        const code = d.status === 'expired' ? 'EXPORT_APPROVAL_EXPIRED' : 'EXPORT_DENIED';
        return await fail(code, d.status === 'expired' ? 'approval expired' : 'export denied', d.cancelReason ?? d.status, typeof d.proposalId === 'string' ? d.proposalId : '');
      }
      const pid = d.proposalId;
      if (typeof pid !== 'string' || pid.length === 0) return await fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'approval.invalidated');
      const proposal = rt.gate.get(pid);
      if (!proposal || !rt.gate.isApprovedExecutable(proposal)) return await fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'approval.invalidated', pid);
      if (!connectorActionExecutor) return await fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked', pid);
      const mainAdmission = toMainAdmissionToken(admission!);
      const result = await connectorActionExecutor.executeApprovedExport({
        proposal, action: buildBusinessAction(proposal, grant!), grant: grant!, admission: mainAdmission,
        auditMode: 'business-proposal', audit: exportAudit, state: executionStatePort,
        assertOwner: assertBinding, bindSavePath: requestExportBindSavePath,
      });
      if (!result.ok) {
        await revokeOnce();
        emitError(`report.export failed: ${result.error.code} proposal=${result.canonicalProposalId ?? ''}`);
        return { ok: false, approved: false, error: { code: result.error.code, message: result.error.message } };
      }
      try { assertBinding(); }
      catch (e) {
        emitError(`post-export binding inactive: session=${sessionId} error=${String(e)} proposal=${result.canonicalProposalId} path=${result.path}`);
      }
      try {
        const resp = await open.slot.client.send({
          type: 'append_workflow_entry', customType: 'workflow_state',
          data: { stepId: 'report', action: 'report_exported', at: new Date().toISOString(), ...safeSummary },
        });
        if (!resp.success) throw new Error(resp.error ?? 'append workflow_state failed');
      } catch (e) {
        try { recordError(rt.errors, { message: `append report_exported failed: session=${sessionId} error=${String(e)} proposal=${result.canonicalProposalId} path=${result.path}`, source: 'contract-export', component: 'contract-export', errorCode: 'CONTRACT_EXPORT_AUDIT_FAILED' }); } catch { /* best effort */ }
      }
      if (!hasCurrentWorkflowRun(sessionId)) scheduleIdleRelease(sessionId);
      return { ok: true, approved: true };
    } catch (error) {
      await revokeOnce();
      throw error;
    }
  });

  ipcMain.handle('sparkii:allocateAutoWorkspace', (_e, agentId: string) => {
    assertAgentId(agentId);
    if (!rt.agents.has(agentId) && !rt.profiles.has(agentId)) throw new Error('unknown agent');
    return { workspacePath: allocateAutoWorkspace(app.getPath('documents'), agentId).workspacePath };
  });

  ipcMain.handle('sparkii:chooseWorkspace', async (_e, opts?: { defaultPath?: string }) => {
    const defaultPath = String(opts?.defaultPath ?? '').trim();
    const dialogOpts: { properties: ['openDirectory']; defaultPath?: string } = { properties: ['openDirectory'] };
    const win = getWindow();
    if (!win) return {};
    if (defaultPath && isAbsolute(defaultPath)) {
      await ensureWorkspaceDir(defaultPath);
      dialogOpts.defaultPath = defaultPath;
    }
    const result = await dialog.showOpenDialog(win, dialogOpts);
    return result.canceled ? {} : { path: result.filePaths[0] };
  });

  ipcMain.handle('sparkii:openWorkspace', async (_e, path?: string) => {
    const target = String(path ?? '').trim();
    if (!target || !isAbsolute(target)) return { ok: false };
    await ensureWorkspaceDir(target);
    const error = await shell.openPath(target);
    return error ? { ok: false, error } : { ok: true };
  });

  ipcMain.handle('sparkii:listUserSkills', async () => {
    const agent = userLibraryAgent(rt);
    if (!agent) return { agent: null, skills: [] };
    return {
      agent: { id: agent.id, name: agent.manifest.displayName ?? agent.id },
      skills: await listUserSkills(agent.skillsDir),
    };
  });

  ipcMain.handle('sparkii:listAgentSkills', async (_e, agentId: string) => {
    const agent = rt.agents.get(String(agentId ?? ''));
    if (!agent) return { skills: [] };
    return { skills: await listUserSkills(agent.skillsDir) };
  });

  ipcMain.handle('sparkii:previewUserSkill', async (_e, sourceDir: string) => {
    return previewUserSkill(String(sourceDir ?? ''));
  });

  ipcMain.handle('sparkii:chooseSkillFolder', async () => {
    const e2e = process.env.SPARKII_E2E_SKILL_DIR;
    if (e2e) return { path: e2e };
    const win = getWindow();
    const result = win
      ? await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
      : { canceled: true, filePaths: [] as string[] };
    return result.canceled ? {} : { path: result.filePaths[0] };
  });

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

  async function withSessionDeletion<T>(sessionId: string, commit: () => T | Promise<T>, keepTombstoneOnFailure?: () => boolean): Promise<T | undefined> {
    const existing = deletionPromises.get(sessionId);
    if (existing) {
      await existing;
      return undefined;
    }
    deletionTombstones.add(sessionId);
    let retained = false;
    const deletion = (async () => {
      try {
        if (!await stopSessionRuntime(sessionId)) throw new Error('会话在删除期间被重新绑定');
        const result = await commit();
        // 所有实际删除/隐私擦除会话的统一出口：成功提交后清会话级审批记忆，并通知 renderer 清理该会话的本地错误条关闭状态。
        if (typeof sessionId === 'string' && sessionId) {
          rt.security?.approvalMemory?.clearSession?.(sessionId);
          const win = getWindow();
          const webContents = win?.webContents as { send?: (channel: string, payload: unknown) => void } | undefined;
          webContents?.send?.('sparkii:event:session-deleted', { sessionId });
        }
        return result;
      } catch (error) {
        retained = keepTombstoneOnFailure?.() === true;
        throw error;
      }
    })().finally(() => {
      if (deletionPromises.get(sessionId) === deletion) deletionPromises.delete(sessionId);
      if (!retained) deletionTombstones.delete(sessionId);
    });
    deletionPromises.set(sessionId, deletion);
    return deletion;
  }

  function stopSessionRuntime(sessionId: string): Promise<boolean> {
    const existing = sessionStopPromises.get(sessionId);
    if (existing) return existing;
    stoppingSessions.add(sessionId);
    sessionOpenEpochs.set(sessionId, (sessionOpenEpochs.get(sessionId) ?? 0) + 1);
    // Capture before cancellation: waitForAcquire must include a bind already in
    // flight, not only acquisitions queued behind the current binding.
    const acquisition = rt.pool.waitForAcquire(sessionId);
    rt.pool.cancelAcquire(sessionId);
    const stopping = stopSessionRuntimeOwned(sessionId, acquisition).finally(() => {
      if (sessionStopPromises.get(sessionId) === stopping) sessionStopPromises.delete(sessionId);
      stoppingSessions.delete(sessionId);
    });
    sessionStopPromises.set(sessionId, stopping);
    return stopping;
  }

  async function stopSessionRuntimeOwned(sessionId: string, acquisition?: Promise<void>): Promise<boolean> {
    // A cancelled opening may still be inside switch_session. Its pool promise
    // settles only after the child is reset or confirmed exited.
    await acquisition;
    const binding = rt.pool.getBinding(sessionId);
    const admission = rt.security?.taskLifecycle.currentAdmission?.(sessionId);
    const ownsBinding = (): boolean => {
      const current = rt.pool.getBinding(sessionId);
      return current?.client === binding?.client && current?.lease === binding?.lease;
    };
    const ownsStoppedTask = (): boolean => ownsBinding()
      && rt.security?.taskLifecycle.currentAdmission?.(sessionId) === undefined;
    const lostBinding = (): false => {
      memoryExtraction?.cancel(sessionId);
      return false;
    };
    cancelIdleRelease(sessionId);
    if (binding) {
      if (!ownsBinding()) return lostBinding();
      if (admission) await rt.security?.taskLifecycle.end(sessionId, 'session-ended', admission);
      else await rt.security?.taskLifecycle.end(sessionId, 'session-ended');
      if (!ownsStoppedTask()) return lostBinding();
      await getDocumentParseSupervisor().failSession(sessionId);
      if (!ownsStoppedTask()) return lostBinding();
      const open = openSessions.get(sessionId);
      if (open && open.lease === binding.lease && openSessions.get(sessionId) === open) {
        const state = await open.slot.client.send({ type: 'get_state' }).catch(() => undefined);
        if (!ownsStoppedTask()) return lostBinding();
        if (state?.success && (state.data as { sessionFile?: string } | undefined)?.sessionFile) {
          rt.chatSessions.update(sessionId, { piSessionFile: (state.data as { sessionFile: string }).sessionFile });
        }
      }
      await unbindAndRelease(sessionId, binding.lease, admission);
      if (open && openSessions.get(sessionId) === open && !rt.pool.getBinding(sessionId)) {
        openSessions.delete(sessionId);
        appliedModelBySession.delete(sessionId);
      }
    } else {
      if (admission) await rt.security?.taskLifecycle.end(sessionId, 'session-ended', admission);
      else await rt.security?.taskLifecycle.end(sessionId, 'session-ended');
      if (!ownsStoppedTask()) return lostBinding();
      await getDocumentParseSupervisor().failSession(sessionId);
      cancelTransientWaiters(sessionId);
      completePromptTurnWithoutBinding(sessionId);
    }
    memoryExtraction?.cancel(sessionId);
    rt.externalServices?.closeSession(sessionId);
    for (const [subscriptionId, registration] of subscriptionOwners) {
      if (registration.owner === `session:${sessionId}`) subscriptionOwners.delete(subscriptionId);
    }
    return !rt.pool.getBinding(sessionId);
  }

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

  async function ensureSessionRecord(sessionId: string, profileId?: string) {
    if (rt.chatSessions.get(sessionId)) return;
    if (!profileId) return;
    const found = (await listPiSessions(join(rt.piAgentDir, 'sessions'))).find((s) => s.id === sessionId);
    if (!found) return;
    rt.chatSessions.create({ id: sessionId, profileId, workspaceKind: 'auto', workspacePath: found.cwd });
  }

  ipcMain.handle('sparkii:setSessionPinned', async (_e, sessionId: string, pinned: boolean, profileId?: string) => {
    await ensureSessionRecord(sessionId, profileId);
    rt.chatSessions.update(sessionId, { pinned: !!pinned });
    return { ok: true };
  });

  ipcMain.handle('sparkii:setSessionArchived', async (_e, sessionId: string, archived: boolean, profileId?: string) => {
    await ensureSessionRecord(sessionId, profileId);
    rt.chatSessions.update(sessionId, { archived: !!archived });
    return { ok: true };
  });

  ipcMain.handle('sparkii:setSessionOrder', async (_e, sessionId: string, sortOrder: number | null, profileId?: string) => {
    await ensureSessionRecord(sessionId, profileId);
    if (!rt.chatSessions.get(sessionId)) return { ok: true };
    rt.chatSessions.update(sessionId, { sortOrder: sortOrder });
    return { ok: true };
  });

  ipcMain.handle('sparkii:getRuntimePool', () => rt.pool.snapshot());

  ipcMain.handle('sparkii:getDocumentParse', () => getDocumentParseSupervisor().snapshot());
  ipcMain.handle('sparkii:stopDocumentParse', () => getDocumentParseSupervisor().stopCurrent());
  ipcMain.handle('sparkii:releaseDocumentParse', () => getDocumentParseSupervisor().release());
  ipcMain.handle('sparkii:cancelDocumentParseLoad', () => getDocumentParseSupervisor().stopCurrent());
  ipcMain.handle('sparkii:saveDocumentParseSettings', async (_e, partial: { idleMinutes?: number; keepResident?: boolean } = {}) => {
    const next = await saveDocumentParseSettings(rt.dataDir, {
      idleMinutes: partial.idleMinutes,
      keepResident: partial.keepResident,
    });
    const supervisor = getDocumentParseSupervisor();
    supervisor.setIdleMinutes(next.idleMinutes);
    supervisor.setKeepResident(next.keepResident);
    supervisor.clearCircuit();
    return { ok: true };
  });
  ipcMain.handle('sparkii:retryDocumentParse', async () => {
    getDocumentParseSupervisor().clearCircuit();
    return { ok: true };
  });
  ipcMain.handle('sparkii:listDocumentParseModules', () => listDocumentParseModules({ resourcesPath: process.resourcesPath }));
  ipcMain.handle('sparkii:importDocumentParseModule', async (_e, path?: string) => {
    let filePath = typeof path === 'string' && path.trim() ? path : '';
    if (!filePath) {
      const win = getWindow();
      const result = win
        ? await dialog.showOpenDialog(win, { properties: ['openFile', 'openDirectory'] })
        : { canceled: true, filePaths: [] as string[] };
      if (result.canceled || !result.filePaths[0]) return { ok: false };
      filePath = result.filePaths[0];
    }
    try {
      await ensureDocumentParse(process.env, { resourcesPath: process.resourcesPath });
      if (needsDocumentParse(process.env)) throw new Error(DOCUMENT_PARSE_NOT_READY);
      await importDocumentParseModule(filePath, { resourcesPath: process.resourcesPath });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle('sparkii:downloadDocumentParseModule', async (_e, id: string) => {
    try {
      await ensureDocumentParse(process.env, { resourcesPath: process.resourcesPath });
      if (needsDocumentParse(process.env)) throw new Error(DOCUMENT_PARSE_NOT_READY);
      await downloadDocumentParseModule(String(id ?? ''), { resourcesPath: process.resourcesPath });
      return { ok: true };
    } catch {
      return { ok: false, error: DOWNLOAD_UNREACHABLE };
    }
  });

  ipcMain.handle('sparkii:cancelQueuedSession', (_e, queueId: string) => {
    if (!rt.pool.cancelPending(queueId)) throw new Error('queue item not found');
    return { ok: true };
  });

  async function releaseSessionSlotInternal(sessionId: string): Promise<void> {
    const binding = rt.pool.getBinding(sessionId);
    if (!binding) {
      cancelTransientWaiters(sessionId);
      completePromptTurnWithoutBinding(sessionId);
      throw new Error('session is not occupying a runtime slot');
    }
    const ownsBinding = (): boolean => {
      const current = rt.pool.getBinding(sessionId);
      return current?.client === binding.client && current.lease === binding.lease;
    };
    const open = openSessions.get(sessionId);
    const admission = rt.security?.taskLifecycle.currentAdmission?.(sessionId);
    const ownsTask = (): boolean => rt.security?.taskLifecycle.currentAdmission?.(sessionId) === undefined;
    cancelIdleRelease(sessionId);
    if (!ownsBinding()) throw new Error('session is not occupying a runtime slot');
    if (admission) await rt.security?.taskLifecycle.end(sessionId, 'runtime-released', admission);
    else await rt.security?.taskLifecycle.end(sessionId, 'runtime-released');
    if (!ownsBinding() || !ownsTask()) return;
    await getDocumentParseSupervisor().failSession(sessionId);
    if (!ownsBinding() || !ownsTask()) return;
    if (open && open.lease === binding.lease && openSessions.get(sessionId) === open) {
      const state = await open.slot.client.send({ type: 'get_state' }).catch(() => undefined);
      if (!ownsBinding() || !ownsTask()) return;
      if (state?.success && (state.data as { sessionFile?: string } | undefined)?.sessionFile) {
        rt.chatSessions.update(sessionId, {
          piSessionFile: (state.data as { sessionFile: string }).sessionFile,
        });
      }
    }
    await unbindAndRelease(sessionId, binding.lease, admission);
    if (open && openSessions.get(sessionId) === open) {
      openSessions.delete(sessionId);
      appliedModelBySession.delete(sessionId);
    }
  }

  ipcMain.handle('sparkii:releaseSessionSlot', async (_e, sessionId: string) => {
    await releaseSessionSlotInternal(sessionId);
    return { ok: true };
  });

  ipcMain.handle('sparkii:getLocalSubject', () => ({
    userId: rt.subject.userId,
    roles: rt.subject.roles,
  }));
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
  ipcMain.handle('sparkii:chooseDocument', async (_e, opts?: ChooseDocumentOptions) => {
    if (process.env.SPARKII_E2E_DOCUMENT) {
      grantDocumentPath(process.env.SPARKII_E2E_DOCUMENT, 'chooser');
      return { path: process.env.SPARKII_E2E_DOCUMENT };
    }
    const extensions = Array.isArray(opts?.extensions) && opts.extensions.length
      ? opts.extensions.map((ext) => ext.replace(/^\./, '').toLowerCase())
      : [...DEFAULT_CHOOSE_EXTENSIONS];
    const win = getWindow();
    const result = win
      ? await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: '文档', extensions }] })
      : { canceled: true, filePaths: [] as string[] };
    if (result.canceled || !result.filePaths[0]) return {};
    grantDocumentPath(result.filePaths[0], 'chooser');
    return { path: result.filePaths[0] };
  });
  /**
   * 拖拽文件授权（受控通道）：路径由 preload 在真实系统拖拽 File 上用 webUtils.getPathForFile 取得，
   * renderer 不能直接传任意路径；主进程再校验主窗口顶层 senderFrame、本地绝对路径/非 symlink/普通文件/扩展名。
   * 校验通过后才加入有 TTL 的 grant 表；未授权任意路径仍由 readGrantedDocumentBytes 的 fence 返回 denied。
   */
  ipcMain.handle('sparkii:grantDroppedDocument', async (event, rawPath: unknown) => {
    const path = typeof rawPath === 'string' ? rawPath : '';
    if (!isTrustedAppInvoke(event)) {
      try {
        void logger.log({
          level: 'warn',
          msg: 'document path grant failed',
          ctx: { code: 'DOCUMENT_DENIED', source: 'drop', errorCode: 'UNTRUSTED_SENDER' },
        });
      } catch { /* best-effort */ }
      return {
        ok: false,
        error: {
          code: 'DOCUMENT_DENIED',
          message: documentErrorMessage('DOCUMENT_DENIED') ?? '没有权限读取该合同文档',
        },
      };
    }
    const result = await grantDocumentPathFromDrop(path);
    if (result.ok) {
      try {
        const fileName = basename(result.path);
        void logger.log({
          level: 'info',
          msg: 'document path granted',
          ctx: { fileName, extension: extname(fileName).toLowerCase() || 'none', source: 'drop' },
        });
      } catch { /* best-effort */ }
    } else {
      try {
        const fileName = basename(path.trim()) || 'unknown';
        void logger.log({
          level: 'warn',
          msg: 'document path grant failed',
          ctx: {
            code: result.error.code,
            fileName,
            extension: extname(fileName).toLowerCase() || 'none',
            source: 'drop',
            ...(result.error.fsCode ? { errorCode: result.error.fsCode } : {}),
            ...(typeof result.error.errno === 'number' ? { errno: result.error.errno } : {}),
          },
        });
      } catch { /* best-effort */ }
    }
    return result;
  });
  function logDocumentReadFailure(path: string, failure: DocumentReadFailure, msg = 'document read failed'): void {
    try {
      const payload = documentPreflightError(failure);
      const fileName = basename(String(path ?? '')) || 'unknown';
      void logger.log({
        level: 'warn',
        msg,
        ctx: {
          code: payload.code,
          fileName,
          extension: extname(fileName).toLowerCase() || 'none',
          source: getDocumentGrantSource(String(path ?? '')) ?? 'session',
          ...(payload.fsCode ? { errorCode: payload.fsCode } : {}),
          ...(typeof payload.errno === 'number' ? { errno: payload.errno } : {}),
        },
      });
    } catch { /* best-effort */ }
  }
  ipcMain.handle('sparkii:readDocumentBytes', async (_e, path: string, sessionId?: string | null) => {
    const rec = sessionId ? rt.chatSessions.get(sessionId) : null;
    const access = {
      inputs: parseSessionInputs(rec?.inputs),
      workspacePath: rec?.workspacePath ?? null,
    };
    let result = await readGrantedDocumentBytes(String(path ?? ''), access);
    if ('error' in result && result.error === 'denied' && sessionId && rec?.profileId === 'contract-review'
      && sessionDocumentAccess.reauthorize(sessionId, String(path ?? ''))) {
      result = await readGrantedDocumentBytes(String(path ?? ''), access);
    }
    if ('error' in result) {
      logDocumentReadFailure(String(path ?? ''), result);
    } else if (sessionId) {
      sessionDocumentAccess.remember(sessionId, String(path ?? ''));
    }
    return result;
  });
  /**
   * 渲染层预览用文档解析（OCR/结构化）：与 agent 侧 `document.read` 走同一条
   * 解析管线（扫描版 PDF → structure 引擎 → OCR）。权限与 readDocumentBytes
   * 一致（已授权路径 / 会话输入 / 会话工作区），40MB 上限同源。
   */
  /**
   * 文档预览解析（`sparkii:parseDocumentPreview` 与导入命令共用）：导入时把附件
   * 解析出的正文写成 `.md`，所以主进程需要一个可直接调用的版本，不必绕 IPC。
   */
  async function parseDocumentPreviewFor(path: string, sessionId?: string | null, includeStructure = false) {
    const rec = sessionId ? rt.chatSessions.get(sessionId) : null;
    const access = {
      inputs: parseSessionInputs(rec?.inputs),
      workspacePath: rec?.workspacePath ?? null,
    };
    let granted = await readGrantedDocumentBytes(String(path ?? ''), access);
    if ('error' in granted && granted.error === 'denied' && sessionId && rec?.profileId === 'contract-review'
      && sessionDocumentAccess.reauthorize(sessionId, String(path ?? ''))) {
      granted = await readGrantedDocumentBytes(String(path ?? ''), access);
    }
    if ('error' in granted) {
      logDocumentReadFailure(String(path ?? ''), granted, 'document parse preview failed');
      // 预览调用方（legacy surface/前端）仍按短错误码兼容；元数据一并带出便于诊断。
      return granted;
    }
    if (sessionId) sessionDocumentAccess.remember(sessionId, String(path ?? ''));
    const result = await executeDocumentRead(
      {
        documents: [String(path ?? '')],
        ...(includeStructure ? { includeStructure: true } : {}),
      },
      {
        profileId: rec?.profileId ?? 'system',
        sessionId: sessionId ?? '',
        actor: rt.subject.userId,
        agentDisplayName: rec?.profileId ?? 'preview',
        // 导入/预览阶段只能使用解析文本（不向模型送图），页图仅在对话 document.read 使用。
        supportsVision: false,
      },
    );
    if (!result.ok) {
      const fileName = basename(String(path ?? ''));
      const code = result.error?.code ?? 'UNKNOWN';
      const message = result.error?.message ?? '文档解析失败';
      const fileKey = createHash('sha256').update(fileName, 'utf8').digest('hex').slice(0, 12);
      void logger.log({ level: 'warn', msg: 'document parse preview failed', ctx: { sessionId: sessionId ?? undefined, fileKey, code } });
      if (sessionId) {
        recordError(rt.errors, {
          id: `doc-parse-${sessionId}-${fileKey}`,
          message: `${fileName} 解析失败（${message}）`,
          source: '文档解析',
          component: 'document-parse',
          errorCode: 'DOCUMENT_PARSE_FAILED',
          sessionId,
        });
      }
      return { ok: false as const, error: message, code };
    }
    const data = result.data as {
      text?: string;
      engine?: string;
      meta?: Record<string, unknown>;
      structure?: DocumentStructure;
    };
    // parseDocumentPreview 只用于导入/预览，永不携带页图 images。
    return {
      ok: true as const,
      text: typeof data?.text === 'string' ? data.text : '',
      engine: typeof data?.engine === 'string' ? data.engine : undefined,
      meta: data?.meta ?? {},
      ...(includeStructure && data?.structure ? { structure: data.structure } : {}),
    };
  }
  ipcMain.handle(
    'sparkii:parseDocumentPreview',
    (_e, path: string, sessionId?: string | null, includeStructure?: boolean) =>
      parseDocumentPreviewFor(path, sessionId, includeStructure === true),
  );
  ipcMain.handle('sparkii:listTrustedDirs', () => rt.security?.trustedDirs.list() ?? []);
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
  ipcMain.handle('sparkii:removeTrustedDir', async (_e, path: string) => {
    if (!rt.security) return { ok: false };
    return rt.security.trustedDirs.remove(String(path ?? ''));
  });
  ipcMain.handle('sparkii:listPendingApprovals', () =>
    rt.gate.listPending().map((proposal) => ({
      ...proposal,
      timeoutMs: proposal.timeoutMs
        ?? rt.profiles.get(proposal.profileId)?.profile.security.approval.timeoutMs
        ?? DEFAULT_APPROVAL_TIMEOUT_MS,
    })));
  async function guardApprovedExternalTarget(proposal: Proposal): Promise<{ ok: true } | { ok: false; message: string }> {
    if (rt.sessionPromptGuard) {
      const admission = await rt.sessionPromptGuard(proposal.sessionId, proposal.profileId);
      if (!admission.ok) {
        await rt.audit.append({
          actor: rt.subject.userId, action: 'execution.blocked', resource: proposal.toolName,
          sessionId: proposal.sessionId, decision: 'denied', payloadSummary: admission.error.code,
          payloadHash: proposal.payloadHash,
        });
        return { ok: false, message: admission.error.message };
      }
    }
    const service = rt.externalServices?.serviceForTool(proposal.toolName);
    if (!service || !rt.externalServices) return { ok: true };
    const checked = await rt.externalServices.validateProposalTarget(
      `session:${proposal.sessionId}`, service.id, proposal.toolName, proposal.payload,
    );
    if (checked.ok) return { ok: true };
    await rt.audit.append({
      actor: rt.subject.userId, action: 'execution.blocked', resource: proposal.toolName,
      sessionId: proposal.sessionId, decision: 'denied', payloadSummary: checked.error.code,
      payloadHash: proposal.payloadHash,
    });
    return { ok: false, message: checked.error.message };
  }

  async function decideApprovalCore(
    id: string,
    approved: boolean,
    note?: string,
    approvalScope?: 'once' | 'session' | 'trust-dir',
  ): Promise<Proposal | undefined> {
    const expectedTaskId = broker.ownerTaskId(id);
    const pending = rt.gate.get(id);
    let subject = rt.subject;
    if (approved && pending && rt.approvalSubject) {
      try { subject = await rt.approvalSubject(pending.profileId, pending.sessionId, pending.toolName) ?? rt.subject; }
      catch { subject = { userId: rt.subject.userId, roles: [] }; }
    }
    let out = await rt.gate.decide(id, subject, approved, note, expectedTaskId);
    const decided = rt.gate.get(out.id);
    if (!decided || decided.privacyRedacted || (decided.status !== 'approved' && decided.status !== 'denied')) {
      broker.decide(out.id, { approved: false, status: 'denied' });
      return decided;
    }
    out = decided;
    if (out.status === 'approved') {
      try {
        broker.assertOwner(id);
      } catch (error) {
        let failed: Proposal | undefined;
        let gateAuditFailed = false;
        try {
          failed = await rt.gate.failApprovedExecution(out, 'task-revoked');
        } catch (e) {
          if (e instanceof GateError && e.code === 'AUDIT_FAILED') {
            gateAuditFailed = true;
            try { recordError(rt.errors, { message: `failApprovedExecution audit failed: proposal=${out.id} session=${out.sessionId} code=AUDIT_FAILED`, source: 'gate', component: 'approval-gate', errorCode: 'GATE_AUDIT_FAILED' }); } catch { /* best effort */ }
          } else throw e;
        }
        const message = error instanceof Error ? error.message : String(error);
        const next = failed ?? out;
        next.execution = { ok: false, error: message };
        broker.decide(out.id, {
          approved: false, status: 'denied', cancelReason: 'owner-inactive',
          code: gateAuditFailed ? 'AUDIT_FAILED' : 'TASK_REVOKED',
          ruleId: gateAuditFailed ? 'audit.failed' : 'task-grant.revoked',
          reason: gateAuditFailed ? 'audit failure after owner inactive' : 'owner inactive after approval',
        });
        return next;
      }
    }
    if (out.status === 'denied') {
      broker.decide(out.id, { approved: false, status: 'denied', cancelReason: 'user-denied', ...(approvalScope ? { approvalScope } : {}) });
      return out;
    }
    broker.decide(out.id, { approved: true, status: out.status, ...(approvalScope ? { approvalScope } : {}) });
    return out;
  }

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

  ipcMain.handle('sparkii:listSessionApprovals', () => {
    const memory = rt.security?.approvalMemory;
    if (!memory) return [];
    return memory.list().map((grant) => ({ ...grant }));
  });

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

  // 审计查询：`limit` / `cursor` 都不传时保持旧契约（完整数组，导出与旧调用方依赖它）。
  //
  // 带分页参数时，**所有维度都下推到 SQL**：筛选、事件类型、结果、会话归属、游标分页。
  // 改动前这里是「整表 SELECT * → 逐行脱敏 → 全量过 IPC → JS 里切页」：真机 84,510 行
  // 一次 11 秒，翻页 / 筛选 / 导出各再来一遍，而且全程同步阻塞主进程事件循环。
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
  ipcMain.handle('sparkii:getApiKey', (_e, providerId: string) => {
    if (isReservedKnowledgeProviderId(providerId)) return null;
    if (providerId === PLATFORM_PROVIDER_ID) return null;
    return rt.keyFor(providerId);
  });
  ipcMain.handle('sparkii:listProviders', async () => {
    const settings = await loadSettings(rt.dataDir);
    const runtimeProviders = await withProbeSlot(async (client) => {
      const resp = await client.send({ type: 'list_providers' });
      if (!resp.success) throw new Error(resp.error ?? 'list_providers failed');
      return (resp.data ?? []) as PiProviderInfo[];
    });
    return buildProviderList(runtimeProviders, (settings.providers ?? []).filter((p) => p?.id !== PLATFORM_PROVIDER_ID));
  });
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
  ipcMain.handle('sparkii:testRagConnection', async (_e, apiKey?: string | null) => {
    return probeRag(rt, apiKey);
  });
  ipcMain.handle('sparkii:listRagDatasets', async (_e, apiKey?: string | null) => {
    return probeRag(rt, apiKey);
  });
  ipcMain.handle('sparkii:testKnowledgeConnection', async (_e, backend: string, override?: KnowledgeProbeOverride) => {
    if (!isKnowledgeBackendId(backend)) return invalidBackendProbeResult(backend);
    return probeKnowledgeConnection(rt, backend, override);
  });
  ipcMain.handle('sparkii:listKnowledgeDatasets', async (_e, backend: string, override?: KnowledgeProbeOverride) => {
    if (!isKnowledgeBackendId(backend)) return invalidBackendProbeResult(backend);
    return probeKnowledgeConnection(rt, backend, override);
  });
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
  ipcMain.handle('sparkii:getSessionKnowledge', (_e, sessionId: string) => {
    try {
      if (typeof sessionId !== 'string' || !sessionId.trim()) return { ok: false, error: 'invalid session', selection: null };
      return { ok: true, selection: sessionKnowledgeSelection(sessionId) };
    } catch (e) {
      return { ok: false, error: (e as Error).message, selection: null };
    }
  });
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
  ipcMain.handle('sparkii:runWorkflow', async (_e, profileId: string, input: Record<string, unknown>) => {
    const requestedWorkspace = typeof input.workspacePath === 'string' && input.workspacePath.trim()
      ? input.workspacePath
      : undefined;
    const workspacePath = requestedWorkspace
      ?? allocateAutoWorkspace(app.getPath('documents'), profileId).workspacePath;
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
    }, app.getPath('documents'));
    return { ok: true, sessionId };
  });
  ipcMain.handle('sparkii:diagnostics', async () => ({
    logs: await logger.export(),
    audit: await rt.audit.exportJsonl(),
    runtime: getCachedRuntimeVerification(process.env),
    platform: rt.platform.diagnostics(),
    knowledgeScrub: rt.knowledgeScrub?.diagnostics(),
  }));

  // ── 平台登录门（设计 v1.2 §3.3 / §3.5）────────────────────────────────────
  // 只暴露派生视图：这里没有、也不许新增任何返回票面值或密码的 channel。
  rt.platform.subscribe((status) => {
    getWindow()?.webContents.send('sparkii:event:platform-status', status);
  });
  rt.radarLifecycle?.onCacheChanged((event) => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send('sparkii:event:radar-cache-changed', event);
  });
  ipcMain.handle('sparkii:platformStatus', () => rt.platform.status());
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
  ipcMain.handle('sparkii:platformLogout', (_e, input?: { clearManaged?: unknown }) =>
    rt.platform.logout({ clearManaged: input?.clearManaged === true }));
  ipcMain.handle('sparkii:platformRetry', () => rt.platform.retry());
  ipcMain.handle('sparkii:platformLlmRetry', async () => rt.platformLlm?.retry() ?? { ok: false });
  ipcMain.handle('sparkii:platformLlmUseLocal', async () => rt.platformLlm?.useLocalModel() ?? { ok: false });
  ipcMain.handle('sparkii:platformDismiss', () => rt.platform.dismissGate());
  ipcMain.handle('sparkii:platformProbe', async (_e, input?: { baseUrl?: unknown }) => {
    const baseUrl = typeof input?.baseUrl === 'string' && input.baseUrl.length <= 2048 ? input.baseUrl : undefined;
    const probe = await rt.platform.probePublicKey({ ...(baseUrl ? { baseUrl } : {}), force: true });
    return { kind: probe.kind };
  });
  ipcMain.handle('sparkii:platformRefreshKnowledge', () => rt.platform.refreshKnowledge());
  if (rt.contractConfig) {
    const contractConfigService = rt.contractConfig;
    const contractRunRegistry = createContractRunRegistry();
    const contractDocumentFailure = (granted: DocumentReadFailure) => {
      const payload = documentPreflightError(granted);
      return {
        ok: false as const,
        error: payload.message,
        code: payload.code,
        ...(payload.fsCode ? { fsCode: payload.fsCode } : {}),
        ...(typeof payload.errno === 'number' ? { errno: payload.errno } : {}),
      };
    };
    const contractReviewRuntime: ContractReviewRuntime = {
      getSession(sessionId: string) {
        const rec = rt.chatSessions.get(sessionId);
        return rec ? { id: rec.id, profileId: rec.profileId, workspacePath: rec.workspacePath } : null;
      },
      currentUserKey() {
        // 与 W1 configService.currentIdentity() 的 userKey 保持同源（离线/无票时同样取
        // contractAccount origin+用户标识；无任何身份时为 local unknown hash）。
        return rt.platform.contractUserKey();
      },
      scopeKey() {
        return contractScopeKeyNow();
      },
      async assertDocumentAccess(sessionId: string, documentPath: string) {
        const rec = rt.chatSessions.get(sessionId);
        const access = {
          inputs: parseSessionInputs(rec?.inputs),
          workspacePath: rec?.workspacePath ?? null,
        };
        let granted = await readGrantedDocumentBytes(String(documentPath ?? ''), access);
        if ('error' in granted && granted.error === 'denied'
          && sessionDocumentAccess.reauthorize(sessionId, String(documentPath ?? ''))) {
          granted = await readGrantedDocumentBytes(String(documentPath ?? ''), access);
        }
        if ('error' in granted) return contractDocumentFailure(granted);
        sessionDocumentAccess.remember(sessionId, String(documentPath ?? ''));
        return { ok: true as const, path: String(documentPath) };
      },
      authorizeReviewDocument(sessionId: string, documentPath: string) {
        const rec = rt.chatSessions.get(sessionId);
        if (!rec || rec.profileId !== 'contract-review') return;
        if (typeof documentPath !== 'string' || !documentPath.trim()) return;
        sessionDocumentAccess.remember(sessionId, documentPath);
        grantDocumentPath(documentPath, 'review');
      },
      async parseDocument(sessionId: string, documentPath: string): Promise<ContractParseDocumentResult> {
        const rec = rt.chatSessions.get(sessionId);
        const access = {
          inputs: parseSessionInputs(rec?.inputs),
          workspacePath: rec?.workspacePath ?? null,
        };
        let granted = await readGrantedDocumentBytes(String(documentPath ?? ''), access);
        if ('error' in granted && granted.error === 'denied'
          && sessionDocumentAccess.reauthorize(sessionId, String(documentPath ?? ''))) {
          granted = await readGrantedDocumentBytes(String(documentPath ?? ''), access);
        }
        if ('error' in granted) return contractDocumentFailure(granted);
        sessionDocumentAccess.remember(sessionId, String(documentPath ?? ''));
        const result = await executeDocumentRead(
          { documents: [String(documentPath)], includeStructure: true },
          {
            profileId: rec?.profileId ?? 'contract-review',
            sessionId,
            actor: rt.subject.userId,
            agentDisplayName: '合同审核',
            supportsVision: false,
          },
        );
        if (!result.ok) {
          return {
            ok: false,
            error: documentErrorMessage('DOCUMENT_PARSE_FAILED') ?? '合同文档解析失败，请确认文件未损坏后重试',
            code: 'DOCUMENT_PARSE_FAILED',
            parseCode: result.error?.code ?? 'PARSE_FAILED',
          };
        }
        const data = result.data as {
          text?: string;
          meta?: { fileName?: string; pageCount?: number };
          structure?: DocumentStructure;
        };
        const structure = data?.structure ?? fallbackContractStructure(data?.text ?? '');
        const fileName = data?.meta?.fileName ?? basename(String(documentPath ?? '')) ?? 'contract';
        const lower = fileName.toLowerCase();
        const kind: 'pdf' | 'docx' | 'txt' = lower.endsWith('.pdf') ? 'pdf' : lower.endsWith('.docx') ? 'docx' : 'txt';
        return {
          ok: true,
          structure,
          fileName,
          kind,
          ...(typeof data?.meta?.pageCount === 'number' ? { pageCount: data.meta.pageCount } : {}),
          parserVersion: structure.parserVersion ?? 'unknown',
        };
      },
      async runReview(args: ContractReviewRunArgs) {
        const rec = rt.chatSessions.get(args.sessionId);
        if (!rec) throw new Error('会话不存在');
        cancelIdleRelease(args.sessionId);
        const { open } = await openOrCreateSession(args.sessionId, {});
        const assertBinding = (): void => assertOpenBinding(args.sessionId, open);
        assertBinding();
        ensureProcessPipe(open.slot);
        bindRuntimeActions(open.slot, args.sessionId);
        bindConnectorRead(open.slot, open.profileId);
        const lease = open.lease;
        const startedTask = await startSessionTask(args.sessionId, open.profileId, true, assertBinding);
        const admission = startedTask.admission;
        const cleanup = async (): Promise<void> => {
          try {
            if (admission && rt.security?.taskLifecycle.currentAdmission?.(args.sessionId) === admission) {
              await rt.security?.taskLifecycle.end(args.sessionId, 'session-ended', admission);
            }
          } catch { /* ignore */ }
          try {
            if (openSessions.get(args.sessionId) === open) openSessions.delete(args.sessionId);
            if (rt.pool.getBinding(args.sessionId)?.lease === lease) {
              await rt.pool.release(args.sessionId, lease);
            }
          } catch { /* ignore */ }
        };
        try {
          const deps = {
            dataDir: rt.dataDir,
            readDocument: async (documentPath: string, sid: string) => {
              const parsed = await contractReviewRuntime.parseDocument(sid, documentPath);
              if (!parsed.ok) throw new Error(parsed.error);
              return {
                structure: parsed.structure,
                fileName: parsed.fileName,
                kind: parsed.kind,
                ...(parsed.pageCount !== undefined ? { pageCount: parsed.pageCount } : {}),
                parserVersion: parsed.parserVersion,
              };
            },
            sendPrompt: (text: string, task: 'extract') => sendPromptForSession(
              rt, text, task, args.sessionId, assertBinding, () => {}, admission,
            ),
            law: async ({ pointer, userKey }: { pointer: { id: string; version: string; checksum: string }; userKey: string }) => {
              // N4：复用 runtime 级 LawLibraryClient（保留 ETag，后续真实发 If-None-Match/304）。
              const result = rt.contractLaw
                ? await rt.contractLaw.resolve(pointer, userKey)
                : await resolveLawLibrary(pointer, {
                    baseUrl: rt.platform.knowledgeConnection()?.baseUrl ?? '',
                    token: rt.platform.knowledgeConnection()?.credential ?? '',
                    userKey,
                    dataDir: rt.dataDir,
                    maxAttempts: 1,
                    timeoutMs: 5000,
                    onAuthFailure: (reason) => {
                      void rt.platform.handleAuthFailure(reason === 'revoked' ? 'revoked' : 'expired');
                    },
                  });
              return {
                snapshot: result.snapshot,
                status: result.status,
                citationAllowed: result.citationAllowed,
                versionAligned: result.versionAligned,
              };
            },
            knowledge: (input: Parameters<NonNullable<Parameters<typeof runContractOrchestrator>[1]['knowledge']>>[0]) => retrieveContractKnowledge({
              knowledge: input.knowledge,
              groups: input.groups,
              contractText: input.contractText,
              clauses: input.clauses,
              contractType: input.contractType,
              platform: {
                managedByPlatform: () => rt.platform.managedByPlatform(),
                knowledgeConnection: () => rt.platform.knowledgeConnection(),
                ticket: () => rt.platform.ticket(),
              },
              ...(rt.appVersion ? { clientVersion: rt.appVersion } : {}),
            }),
            now: () => new Date().toISOString(),
            emitProgress: (progress: unknown) => {
              getWindow()?.webContents.send(CONTRACT_REVIEW_PROGRESS_EVENT, {
                reviewId: args.reviewId,
                sessionId: args.sessionId,
                progress,
              });
            },
            appendSessionEntry: async (customType: string, data: Record<string, unknown>) => {
              assertBinding();
              const resp = await open.slot.client.send({ type: 'append_workflow_entry', customType, data });
              assertBinding();
              if (!resp?.success) throw new Error(resp?.error ?? 'append_workflow_entry failed');
            },
            assertOwned: () => {
              assertBinding();
              if (admission && rt.security?.taskLifecycle.currentAdmission?.(args.sessionId) !== admission) {
                throw new Error(`session ${args.sessionId} admission is no longer current`);
              }
            },
            isCancelled: () => args.isCancelled?.() === true,
            logger: (level: 'info' | 'warn' | 'error', msg: string, ctxObj?: Record<string, unknown>) => {
              void logger.log({ level, msg, ctx: ctxObj });
            },
          };
          await runContractOrchestrator({
            reviewId: args.reviewId,
            sessionId: args.sessionId,
            userKey: args.userKey,
            documentPath: args.documentPath,
            input: args.input,
            snapshot: args.snapshot,
            resume: args.resume === true,
            ...(args.scopeKey ? { scopeKey: args.scopeKey } : {}),
            runId: args.runId,
          }, deps);
        } finally {
          await cleanup();
        }
      },
      async appendSessionEntry(sessionId: string, customType: string, data: Record<string, unknown>) {
        const open = await ensureOpenSession(sessionId);
        assertOpenBinding(sessionId, open);
        const resp = await open.slot.client.send({ type: 'append_workflow_entry', customType, data });
        if (!resp?.success) throw new Error(resp?.error ?? 'append_workflow_entry failed');
      },
      async cancelSession(sessionId: string) {
        try {
          await abortChatSession(sessionId);
        } catch {
          try {
            const binding = rt.pool.getBinding(sessionId);
            if (binding) await binding.client.send({ type: 'abort' });
          } catch { /* best-effort */ }
        }
      },
      async readSessionCustomEntry(sessionId: string, customType: string) {
        try {
          let file: string | undefined;
          try { file = rt.chatSessions.rawPiSessionFile(sessionId); } catch { file = undefined; }
          if (!file) {
            const found = (await listPiSessions(join(rt.piAgentDir, 'sessions'))).find((s) => s.id === sessionId);
            file = found?.path;
          }
          if (!file) return null;
          const entries = readPiSessionEntries(file) as unknown[];
          let data: Record<string, unknown> | null = null;
          for (const entry of entries) {
            const rec = entry && typeof entry === 'object' ? entry as Record<string, unknown> : null;
            if (!rec || rec.customType !== customType) continue;
            const payload = rec.data ?? rec.payload;
            if (payload && typeof payload === 'object' && !Array.isArray(payload)) data = payload as Record<string, unknown>;
          }
          return data;
        } catch {
          return null;
        }
      },
    };
    const failClosedConnectorExecutor: ConnectorActionExecutor = {
      async executeApprovedExport() {
        return { ok: false, error: { code: 'TASK_REVOKED', message: 'security executor unavailable', ruleId: 'platform.security-unavailable' }, kind: 'task-revoked', audited: false };
      },
    };
    const contractExportService = new ContractExportService({
      dataDir: rt.dataDir,
      resolveUserKey: () => rt.contractConfig!.getState().userKey,
      readSession: (sessionId) => {
        const rec = rt.chatSessions.get(sessionId);
        return rec ? { id: rec.id, profileId: rec.profileId, workspacePath: rec.workspacePath } : undefined;
      },
      fence: contractExportFence,
      connectorExecutor: connectorActionExecutor ?? failClosedConnectorExecutor,
      audit: exportAudit,
      bindSavePath: contractBindSavePath,
      loadStructure: async (meta) => {
        // 历史 review 无 structure.json 时才走这里：必须与审核同一 executeDocumentRead/OCR 链路重建。
        // 仅允许当前合同审核会话读取该 review meta 自己记录的文档路径（归属校验已由导出服务前置），
        // 不使用 pdfjs 原生解析（扫描 PDF 文本层为空 -> 0 blocks 空结构），并记录解析诊断元数据。
        const documentPath = typeof meta?.document?.path === 'string' ? meta.document.path : '';
        const sessionId = typeof meta?.sessionId === 'string' ? meta.sessionId : '';
        if (!documentPath || !sessionId) return null;
        const session = rt.chatSessions.get(sessionId);
        if (!session || session.profileId !== 'contract-review') return null;
        const fileName = typeof meta?.document?.fileName === 'string' ? meta.document.fileName : basename(documentPath);
        try {
          const structure = await rebuildContractStructure({
            documentPath,
            sessionId,
            actor: rt.subject.userId,
          });
          void logger.log({
            level: 'info',
            msg: 'contract structure rebuilt from document.read',
            ctx: {
              sessionId,
              reviewId: typeof meta?.reviewId === 'string' ? meta.reviewId : undefined,
              fileName,
              parserVersion: structure?.parserVersion,
              blocks: structure?.blocks?.length ?? 0,
            },
          });
          return structure;
        } catch (error) {
          void logger.log({
            level: 'warn',
            msg: 'contract structure rebuild failed',
            ctx: {
              sessionId,
              reviewId: typeof meta?.reviewId === 'string' ? meta.reviewId : undefined,
              fileName,
              error: error instanceof Error ? error.message : String(error),
            },
          });
          throw error;
        }
      },
      propose: createContractExportProposeContext({
        rt,
        broker,
        startSessionTask,
        captureRuntimeBinding,
        isCurrentAdmissionToken,
        toMainAdmissionToken,
        buildBusinessAction,
        executionStatePort,
      }),
      recordSessionEntry: async (sessionId, customType, data) => {
        try {
          const open = openSessions.get(sessionId);
          const client = open?.slot.client ?? rt.pool.get(sessionId);
          if (!client?.send) return;
          await client.send({ type: 'append_workflow_entry', customType, data });
        } catch {
          // best-effort session entry; export-log.json already records the attempt.
        }
      },
    });
    registerContractReviewIpc({
      configService: contractConfigService,
      platform: rt.platform,
      dataDir: rt.dataDir,
      reviewRuntime: contractReviewRuntime,
      contractRunRegistry,
      ...(rt.contractLaw
        ? {
            prepareLawSnapshot: async (pointer: { id: string; version: string; checksum: string }) => {
              await rt.contractLaw!.resolve(pointer);
            },
          }
        : {}),
      publishSessionTitle: (sessionId, title, source) => applyChatTitle(sessionId, title, source),
      logDiagnostic: (level, msg, ctx) => { void logger.log({ level, msg, ctx }); },
      getWindow: () => {
        const win = getWindow();
        return win ? {
          webContents: {
            send: (channel: string, payload: unknown) => win.webContents.send(channel, payload),
          },
        } : null;
      },
      exportService: contractExportService,
    });
  }
  if (typeof (rt.errors as { setNotifier?: unknown }).setNotifier === 'function') {
    rt.errors.setNotifier((event) => {
      getWindow()?.webContents.send('sparkii:event:error-updated', event);
    });
  }
  ipcMain.handle('sparkii:listErrors', () => rt.errors.list());
  ipcMain.handle('sparkii:listErrorsPage', (_e, opts?: { limit?: number; cursor?: number | string; offset?: number }) => rt.errors.listPage(opts));
  ipcMain.handle('sparkii:listErrorPage', (_e, opts?: { limit?: number; cursor?: number | string; offset?: number }) => rt.errors.listPage(opts));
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
  ipcMain.handle('sparkii:clearError', (_e, id: string) => { rt.errors.clearOne(id); return { ok: true }; });
  ipcMain.handle('sparkii:clearErrors', () => { rt.errors.clear(); return { ok: true }; });
  ipcMain.handle('sparkii:markAllErrorsRead', () => { rt.errors.markAllRead(); return { ok: true }; });

  ipcMain.handle('sparkii:windowMinimize', () => {
    getWindow()?.minimize();
    return true;
  });
  ipcMain.handle('sparkii:windowToggleMaximize', () => {
    const window = getWindow();
    if (!window) return false;
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
    return window.isMaximized();
  });
  ipcMain.handle('sparkii:windowClose', () => {
    getWindow()?.close();
    return true;
  });
  ipcMain.handle('sparkii:windowIsMaximized', () => getWindow()?.isMaximized() ?? false);

  // ── 自动更新 IPC（G5 / A 关）────────────────────────────────────────────
  // 只经 UpdateService 门面访问；downloadUpdate / installUpdate 的验签门禁由服务层实现，
  // 此处绝不绕过、不直接调 updater；所有通道只传结构化数据，不回传 URL 给 Renderer 加载。
  const UPDATE_DISABLED: UpdateActionResult = { ok: false, reason: 'DISABLED' };
  const UPDATE_DISABLED_STATE: UpdateState = {
    phase: 'disabled',
    currentVersion: '',
    baseUrl: null,
    autoCheck: false,
    lastCheckedAt: null,
    lastSuccessAt: null,
    remote: null,
    local: null,
    progress: null,
    choiceRequired: false,
    errorCode: 'DISABLED',
    stateTampered: false,
    httpWarning: false,
    pendingApprovals: 0,
    activeSessions: 0,
  };
  const UPDATE_DISABLED_SETTINGS: UpdateSettingsPublic = {
    baseUrl: '',
    autoCheck: false,
    checkIntervalHours: 24,
    checkOnStartup: false,
    startupDelaySeconds: 90,
    checkOnNetworkResume: false,
    checkOnSystemResume: false,
    remindIntervalHours: 24,
    requestTimeoutMs: 8000,
    autoDownload: false,
    isHttp: false,
  };
  /** 只依赖 UpdateService 门面的结构形态（契约 §4），不依赖 G3 额外导出的类型名。 */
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
  /** 服务未初始化时不抛错：返回结构化兜底，绝不触碰 updater；已初始化则等待后台扫描 ready 门。 */
  const withUpdateService = <T>(fallback: T, fn: (s: UpdateServiceLike, ...args: unknown[]) => Promise<T> | T) =>
    async (...args: unknown[]): Promise<T> => {
      if (!hasUpdateService()) return fallback;
      const s = getUpdateService();
      await s.whenReady();
      return fn(s, ...args);
    };
  /**
   * IPC 边界形态校验：与 `update/dirs.ts` 的 choke point 用**同一条**判据。
   * 这里原先是一条独立的宽正则 `^[0-9A-Za-z.+-]+$`，它允许 `..`，
   * 于是 `clearDownloaded({version:'..'})` 会把整棵 `updates/` 树删掉（含防降级状态）。
   */
  const validVersion = (v: unknown): v is string => isSafeVersionSegment(v);
  const versionOpts = (opts: unknown): { version: string } | null => {
    const version = (opts as { version?: unknown } | null | undefined)?.version;
    return validVersion(version) ? { version } : null;
  };

  ipcMain.handle('sparkii:getAppVersion', withUpdateService(app.getVersion?.() ?? '', (s) => s.getAppVersion()));
  ipcMain.handle('sparkii:getUpdateState', withUpdateService(UPDATE_DISABLED_STATE, (s) => s.getState()));
  ipcMain.handle('sparkii:checkForUpdate', (_e, force?: boolean) =>
    withUpdateService<UpdateActionResult>(UPDATE_DISABLED, (s) => s.checkForUpdate(force))());
  ipcMain.handle('sparkii:downloadUpdate', (_e, opts: unknown) => {
    const parsed = versionOpts(opts);
    if (!parsed) return { ok: false, reason: 'POINTER_INVALID' };
    return withUpdateService<UpdateActionResult>(UPDATE_DISABLED, (s) => s.downloadUpdate(parsed))();
  });
  ipcMain.handle('sparkii:cancelDownload', withUpdateService(UPDATE_DISABLED, (s) => s.cancelDownload()));
  ipcMain.handle('sparkii:installUpdate', (_e, opts: unknown) => {
    const parsed = versionOpts(opts);
    if (!parsed) return { ok: false, reason: 'POINTER_INVALID' };
    return withUpdateService<UpdateActionResult>(UPDATE_DISABLED, (s) => s.installUpdate(parsed))();
  });
  ipcMain.handle('sparkii:clearDownloaded', (_e, opts: unknown) => {
    const parsed = versionOpts(opts);
    if (!parsed) return { ok: false, reason: 'POINTER_INVALID' };
    return withUpdateService<UpdateActionResult>(UPDATE_DISABLED, (s) => s.clearDownloaded(parsed))();
  });
  ipcMain.handle('sparkii:deferUpdate', withUpdateService(UPDATE_DISABLED, (s) => s.deferUpdate()));
  ipcMain.handle('sparkii:skipUpdate', (_e, opts: unknown) => {
    const parsed = versionOpts(opts);
    if (!parsed) return { ok: false, reason: 'POINTER_INVALID' };
    return withUpdateService<UpdateActionResult>(UPDATE_DISABLED, (s) => s.skipUpdate(parsed))();
  });
  ipcMain.handle('sparkii:getUpdateSettings', withUpdateService(UPDATE_DISABLED_SETTINGS, (s) => s.getSettings()));
  // §6.6 设置页「重置 installId」：只改本地检查时间的散布，不碰版本判定、不出网。
  ipcMain.handle('sparkii:resetInstallId', withUpdateService(UPDATE_DISABLED, (s) => s.resetInstallId()));
  ipcMain.handle('sparkii:saveUpdateSettings', (_e, partial: unknown) => {
    // baseUrl 校验与二次确认由 UpdateService 负责；G5 只透传结构化数据（不回传 URL 供加载）。
    const patch: UpdateSettingsPatch = partial && typeof partial === 'object' && !Array.isArray(partial)
      ? partial as UpdateSettingsPatch
      : {};
    return withUpdateService<UpdateActionResult>(UPDATE_DISABLED, (s) => s.saveSettings(patch))();
  });
}
