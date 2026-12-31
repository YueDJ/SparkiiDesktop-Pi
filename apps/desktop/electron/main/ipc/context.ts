import { dialog, app, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { documentsDir } from '../documents-dir.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { listPiSessions, readPiSessionEntries, writeToolPresentation, safePresentationLine, type PiProviderInfo, type SessionSaddle, type ConnectorReadRequest, type ConnectorReadResult, type PiRuntimeRequestContext } from '@sparkii/agent-host';
import { knowledgeConnector, sparkiiOntoConnector, SparkiiRagClient, type DocumentStructure } from '@sparkii/connectors';
import { applyThinkingLevel, createBroker, modelTargetKey, resolveModelTarget, resolveSessionModel, resolveThinkingLevel, selectModel, sendPromptForSession } from '../workflow.js';
import { executeDocumentRead } from '../document-read.js';
import { executeOntologyTool, ontologyAuditSummary } from '../ontology-tools.js';
import { getDocumentParseSupervisor } from '../document-parse-supervisor.js';
import { scrubKnowledgeSessionFile, scrubSessionFileBestEffort } from '../knowledge-scrub.js';
import { recordError, recordErrorSafe } from '../error-store.js';
import { platformKnowledgeFailure as mapPlatformKnowledgeFailure } from '../platform-session.js';
import { registerContractReviewIpc, type ContractParseDocumentResult, type ContractReviewRuntime } from '../contract-review/contract-ipc.js';
import { rebuildContractStructure } from '../contract-review/structure-rebuild.js';
import { runContractOrchestrator } from '../contract-review/orchestrator.js';
import { retrieveContractKnowledge } from '../contract-review/knowledge-retrieve.js';
import { resolveLawLibrary } from '../contract-review/law-library-client.js';
import { createContractRunRegistry } from '../contract-review/run-registry.js';
import { LOCAL_REVIEW_SCOPE, scanReviewOwners } from '../contract-review/review-store.js';
import { deleteSessionTitleFallback, writeSessionTitleFallback } from '../contract-review/session-title-meta.js';
import { deleteContractSessionOwnerRecord, writeContractSessionOwnerRecord } from '../contract-review/session-owner-meta.js';
import { normalizeContractOwnerPayload, resolveContractSessionOwnerFromStores, type ContractSessionOwner } from '../contract-review/session-owner.js';
import { createSessionDocumentAccess } from '../session-document-access.js';
import { CONTRACT_REVIEW_PROGRESS_EVENT, type ContractReviewRunArgs } from '../../../shared/contract-review/runtime-types.js';
import { ContractExportService, verifyContractExportWorkspaceTarget } from '../contract-review/export-service.js';
import { type ModelCapability } from '@sparkii/model-router';
import { resolveExportPath } from '../export-path.js';
import { loadSettings } from '../settings.js';
import { getUpdateService, hasUpdateService } from '../update/service.js';
import { isSafeVersionSegment } from '../update/dirs.js';
import type { UpdateActionResult, UpdateSettingsPatch, UpdateSettingsPublic, UpdateState } from '../../preload/api-types.js';
import { knowledgeFromManifest, type KnowledgeSelection } from '../rag-settings.js';
import { knowledgeBackendSettings, patchKnowledgeSettings, remoteKnowledgeBackend, resolveKnowledgeConnection, type KnowledgeBackendId } from '../knowledge-settings.js';
import { probeKnowledgeBackend, type KnowledgeProbeOverride, type KnowledgeProbeResult } from '../knowledge-probe.js';
import { documentParseFromSettings } from '../document-parse-settings.js';
import { profilePoolMeta } from '../pool-meta.js';
import { knowledgeClientFor, runMainKnowledgeSearch, searchAuditSummary, SESSION_DATASET_GONE } from '../rag-search.js';
import { fetchAndCacheDocument } from '../rag-open.js';
import { KNOWLEDGE_TURN, knowledgeTurnPayload, markSearchResult, resetTurn, sealTurn, shouldAbortGeneration, type GroundingTurn } from '../rag-grounding.js';
import { type ProviderApi } from '../provider-catalog.js';
import { LOCAL_FALLBACK_DISABLED_MESSAGE, PLATFORM_CONFIG_UNAVAILABLE_MESSAGE, PLATFORM_PROVIDER_ID } from '../platform-llm.js';
import { stripDoneSentinelsForProvider } from '@sparkii/ui/trailing-sentinel';
import { allocateAutoWorkspace } from '../workspace.js';
import { buildAgentSaddle } from '../saddle.js';
import { ExtractionScheduler, IdleConsolidator, executeMemoryToolAction } from '../memory/index.js';
import { buildAttachmentPrompt, stageAttachments } from '../attachments.js';
import { resizeImageForAttachment } from '../image-resize.js';
import { type QueueSnapshot } from '../queue-mutation.js';
import type { Runtime } from '../runtime.js';
import type { Logger } from '../logger.js';
import type { ChatAttachment, DraftPromptContext } from '../../preload/api-types.js';
import type { AgentDataPrincipal } from '../agent-data-service.js';
import { promptContextPrefix, stageContextFiles, type ContextFileBytes, type StagedContextFiles } from '../context-files.js';
import { buildImportedContextPrefix, sanitizeContextPromptPrefix } from '../context-prefix.js';
import { redactChatEventForRenderer } from '../chat-event-redaction.js';
import { BID_IMPORT_AGENT, IMPORT_INFLIGHT_FILE, createBidImportCommand, findOrphanImportWorkspaces, type BidImportCommitInput, type BidImportHost, type BidImportPartial, type BidImportResult, type StagedHandoff } from '../bid-import.js';
import { importTenderHandoff, relativeToWorkspace, type TenderHandoff, type TenderHandoffApi } from '../../../shared/bid-project/tender-handoff.js';
import { projectScopeIdForAccount } from '../tender-radar-account.js';
import { getDocumentGrantSource, grantDocumentPath, readGrantedDocumentBytes } from '../document-bytes.js';
import { documentErrorMessage, documentPreflightError, type DocumentReadFailure } from '../../../shared/contract-review/document-errors.js';
import type { AgentRuntime } from '../agent-registry.js';
import { GateError, hashPayload, isAbsolutePath, isSameOrDescendantPath, relativePath, resolveSinglePath, type Proposal, type SecurityAction, type TaskGrant, type PolicyOutcome, type ConnectorActionExecutor, type ConnectorExecutionStatePort, type MainAdmissionToken, type ResourceRef } from '@sparkii/approval';
import { createTaskGrant } from '../security/task-grant-factory.js';
import type { TaskAdmissionToken, TaskOwner } from '../security/task-lifecycle.js';
import { createWorkspaceFileService, createWorkspaceFileFence, type WorkspaceFileOp, type WorkspaceTargetPolicy } from '../security/workspace-file-service.js';
import { createArtifactService } from '../artifacts/service.js';
import { createFigurePipeline, type FigurePipeline } from '../artifacts/pipeline.js';
import { createProjectTitleResolver } from '../chat-session-titles.js';
import { effectiveAccountId, snapshotFromTender } from '../../../shared/bid-project/project-store.js';
import { type ProjectClaimExisting, type ProjectClaimHost, type ProjectClaimRequestItem } from '../project-claim.js';
import { createRenderDiagramService } from '../security/render-diagram-service.js';
import { createElectronSvgRenderer } from '../security/electron-svg-renderer.js';
import { createRuntimeActionRouter, type ApprovalResolution } from '../security/runtime-action-router.js';
import { createMemoryActionGateway } from '../security/memory-action-gateway.js';
import { recordToolAuditEvent } from '../security/tool-audit.js';
import { buildApprovalPreview, buildOldFileSummaryLines } from '../security/approval-preview.js';
import { createConnectorExportAudit } from '../security/action-audit.js';
import { createConnectorActionExecutor, buildBusinessAction, toMainAdmissionToken, toTaskAdmissionToken, mapConnectorExportOutcome } from '../security/connector-action-executor.js';
import { createContractExportProposeContext } from '../contract-review/propose-context.js';
import { createExportBindSavePath } from '../security/export-bind.js';
import { validateApproval } from '../security/approval-settlement.js';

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

export function createIpcContext(rt: Runtime, getWindow: () => BrowserWindow | null, logger: Logger) {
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
const clientVersion = (): string => rt.appVersion
    ?? (typeof app.getVersion === 'function' ? app.getVersion() : '0.0.0');
const pendingContextPrefixes = new Map<string, string>();
const importInFlightSessions = new Set<string>();
const sessionDocumentAccess = createSessionDocumentAccess();
const subscriptionOwners = new Map<string, { owner: string; senderId?: number }>();
const senderId = (event: IpcMainInvokeEvent | null | undefined): number | undefined => event?.sender?.id;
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
rt.memory?.setEmitter((type, payload) => {
    getWindow()?.webContents.send('sparkii:event:memory-event', { type, ...payload });
  });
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
      resolvePath: () => resolveExportPath(getWindow, app.isPackaged ? {} : process.env, (win, opts) => dialog.showSaveDialog(win as BrowserWindow, opts)),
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
      resolvePath: () => resolveExportPath(getWindow, app.isPackaged ? {} : process.env, (win, opts) => dialog.showSaveDialog(win as BrowserWindow, opts)),
      authorizeTarget: (target, grant) => rt.security!.actionNormalizer.authorizeTarget(target, grant),
      pathProbe: rt.security.pathProbe,
      buildOldFileSummaryLines: buildOldFileLines,
      broker, gate: rt.gate, audit: exportAudit, isCurrentAdmission: isCurrentAdmissionToken,
    })
    : failClosedBusinessBindSavePath;
const connectorActionExecutor: (ConnectorActionExecutor & {
    executeConnectorAction: (action: SecurityAction, grant: TaskGrant, auth: import('@sparkii/approval').ExecutionAuthorization, audit: import('@sparkii/approval').ConnectorExportAudit, hooks: { assertOwner: () => void; hints?: import('@sparkii/agent-host').RuntimeActionHints }) => Promise<import('../security/connector-action-executor.js').ConnectorExecutionOutcome>;
    executeConnectorRead: (action: SecurityAction, grant: TaskGrant, auth: import('@sparkii/approval').ExecutionAuthorization, audit: import('@sparkii/approval').ConnectorExportAudit, hooks: { assertOwner: () => void; hints?: import('@sparkii/agent-host').RuntimeActionHints }) => Promise<import('../security/connector-action-executor.js').ConnectorExecutionOutcome>;
  }) | undefined = rt.security
    ? createConnectorActionExecutor({
      broker, gate: rt.gate, audit: exportAudit, isCurrentAdmission: isCurrentAdmissionToken,
      pathProbe: rt.security.pathProbe, buildOldFileSummaryLines: buildOldFileLines,
      authorizeTarget: (target, grant) => rt.security!.actionNormalizer.authorizeTarget(target, grant),
      dataDir: rt.dataDir, capabilityGateway: rt.security.capabilityGateway,
      errorStore: rt.errors,
      resolveExportPath: () => resolveExportPath(getWindow, app.isPackaged ? {} : process.env, (win, opts) => dialog.showSaveDialog(win as BrowserWindow, opts)),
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
const resolveProjectTitles = createProjectTitleResolver({
    readProjectFile: (sessionId) => workspaceFiles.execute('read', { sessionId, path: 'project.json' }),
  });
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
const readWorkspaceText = async (sessionId: string, path: string): Promise<string | undefined> => {
    const result = await workspaceFiles.execute('read', { sessionId, path });
    return result.ok && typeof result.content === 'string' ? result.content : undefined;
  };
const isProjectJsonPath = (path: unknown): boolean => {
    const normalized = String(path ?? '').replace(/\\/g, '/').replace(/^\.\/+/, '').toLowerCase();
    return normalized === 'project.json';
  };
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
const diagramRenderer = createRenderDiagramService(createElectronSvgRenderer());
const pipelineFence = createWorkspaceFileFence(rt.security);
const emitArtifactEvent = (payload: unknown) => {
    const window = getWindow();
    if (!window || window.isDestroyed()) return;
    window.webContents.send('sparkii:event:artifact', payload);
  };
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
const memoryService = () => {
    if (!rt.memory) throw new Error('记忆模块未就绪');
    return rt.memory;
  };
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
const MANAGED_ONTOLOGY_MESSAGE = '平台模式下只提供 SparkiiRAG 数据集，本机本体连接不可用';
function platformKnowledgeFailure(error: unknown): { code: string; message: string } | null {
    return mapPlatformKnowledgeFailure(error, rt.platform);
  }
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
      || allocateAutoWorkspace(documentsDir(), profileId).workspacePath;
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
const importInflightPath = (workspacePath: string): string => join(workspacePath, IMPORT_INFLIGHT_FILE);
const markImportInflight = async (workspacePath: string, info: { targetTenderId: string; sessionId: string }): Promise<void> => {
    await mkdir(workspacePath, { recursive: true });
    await writeFile(importInflightPath(workspacePath), JSON.stringify({ ...info, startedAt: Date.now() }), 'utf8');
  };
const clearImportInflight = async (workspacePath: string | undefined): Promise<void> => {
    if (!workspacePath) return;
    await rm(importInflightPath(workspacePath), { force: true }).catch(() => undefined);
  };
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
      const allocation = allocateAutoWorkspace(documentsDir(), agentId);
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
const reportImportOrphans = (): void => {
    try {
      const workspacesRoot = join(documentsDir(), 'Sparkii', 'workspaces', BID_IMPORT_AGENT);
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
const importIdentityUnconfirmed = () => {
    const resolved = rt.platform?.resolveAccount?.();
    return resolved?.state === 'unconfirmed'
      ? { ok: false as const, code: 'IDENTITY_UNCONFIRMED' as const, message: '当前账号尚未确认，请联网后重试', retryable: true }
      : undefined;
  };
rt.externalServices?.setBidImporter(async ({ owner, serviceId, agentId, action, targetTenderId, source }) => {
    if (!rt.agents.has(agentId)) {
      return { ok: false, code: 'TARGET_DENIED', message: '目标智能体不可用。', retryable: false } as BidImportResult;
    }
    const identityBlocked = importIdentityUnconfirmed();
    if (identityBlocked) return identityBlocked as BidImportResult;
    return bidImporter.importTender({ agentId, targetTenderId, source, owner, serviceId, action });
  });
const contractScopeKeyNow = (): string => (rt.platform.ticket() ? rt.platform.contractUserKey() : LOCAL_REVIEW_SCOPE);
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
async function ensureSessionRecord(sessionId: string, profileId?: string) {
    if (rt.chatSessions.get(sessionId)) return;
    if (!profileId) return;
    const found = (await listPiSessions(join(rt.piAgentDir, 'sessions'))).find((s) => s.id === sessionId);
    if (!found) return;
    rt.chatSessions.create({ id: sessionId, profileId, workspaceKind: 'auto', workspacePath: found.cwd });
  }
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
rt.platform.subscribe((status) => {
    getWindow()?.webContents.send('sparkii:event:platform-status', status);
  });
rt.radarLifecycle?.onCacheChanged((event) => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send('sparkii:event:radar-cache-changed', event);
  });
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
    authState: 'ok',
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
    source: 'none',
  };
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
const withUpdateService = <T>(fallback: T, fn: (s: UpdateServiceLike, ...args: unknown[]) => Promise<T> | T) =>
    async (...args: unknown[]): Promise<T> => {
      if (!hasUpdateService()) return fallback;
      const s = getUpdateService();
      await s.whenReady();
      return fn(s, ...args);
    };
const validVersion = (v: unknown): v is string => isSafeVersionSegment(v);
const versionOpts = (opts: unknown): { version: string } | null => {
    const version = (opts as { version?: unknown } | null | undefined)?.version;
    return validVersion(version) ? { version } : null;
  };

  return {
    rt,
    getWindow,
    logger,
    broker,
    platformModelTarget,
    platformBlocksLocal,
    platformRoutingBlocked,
    platformRoutingBlockedMessage,
    platformContextHidden,
    clientVersion,
    pendingContextPrefixes,
    importInFlightSessions,
    sessionDocumentAccess,
    subscriptionOwners,
    senderId,
    isTrustedAppInvoke,
    principalFor,
    registerPrincipal,
    initializeSessionAdmission,
    ownerFor,
    unavailable,
    rendererReservedPathError,
    memoryTarget,
    acquireMemorySlot,
    memoryExtraction,
    memoryConsolidation,
    transientPromptCancels,
    memoryEnabledFor,
    memoryToolsEnabledFor,
    declaredToolsForProfile,
    memoryCallbacksForGateway,
    memoryGateway,
    resolveMemoryGateway,
    executionStatePort,
    isCurrentAdmissionToken,
    auditContainsValue,
    exportAudit,
    buildOldFileLines,
    handleConnectorReadForUnified,
    requestApproval,
    mainBindSavePath,
    failClosedBusinessBindSavePath,
    requestExportBindSavePath,
    connectorActionExecutor,
    actionRouter,
    captureTaskOwner,
    assertTaskOwner,
    bindRuntimeActions,
    startSessionTask,
    workspaceFiles,
    contractExportFence,
    contractBindSavePath,
    resolveProjectTitles,
    resolveProjectAccount,
    currentProjectAccountKey,
    emitProjectChanged,
    readWorkspaceText,
    isProjectJsonPath,
    canonicalizeWorkspacePath,
    projectSourceRecord,
    sanitizeProjectJsonForRenderer,
    guardProjectJsonWrite,
    workspaceProjectPolicy,
    workspaceFileHandler,
    workspaceMutationHandler,
    projectJsonWriteHandler,
    diagramRenderer,
    pipelineFence,
    emitArtifactEvent,
    figurePipeline,
    artifacts,
    pipelineAction,
    memoryService,
    win,
    documentParseSupervisor,
    openSessions,
    sessionOpenPromises,
    sessionOpenEpochs,
    stoppingSessions,
    deletionTombstones,
    deletionPromises,
    sessionStopPromises,
    processPipes,
    appliedModelBySession,
    sessionKnowledgeSelections,
    sessionKnowledgeScrubs,
    normalizeKnowledgeSelection,
    storedKnowledgeSelection,
    persistKnowledgeSelection,
    sessionKnowledgeSelection,
    groundingTurns,
    idleTimers,
    inFlightWorkflowRuns,
    hasCurrentWorkflowRun,
    promptTurnsBySession,
    promptQueueTailsBySession,
    runtimeOrigins,
    createPromptTurn,
    completePromptQueue,
    completePromptTurn,
    completePromptTurnForBinding,
    completePromptTurnWithoutBinding,
    resolveRuntimeOrigin,
    sessionIdleReleaseMs,
    anchorDir,
    cancelIdleRelease,
    scheduleIdleRelease,
    memoryBlockFor,
    buildSaddle,
    withProbeSlot,
    injectProbeKey,
    providerProbeTarget,
    MODEL_CAPABILITY_DEFAULTS,
    chatStateData,
    cancelTransientWaiters,
    removeTransientWaiter,
    assertOpenBinding,
    assertCapturedBinding,
    sameRuntimeClient,
    captureRuntimeBinding,
    assertRuntimeRequest,
    generationSkewLogged,
    facadeIdentityLogged,
    assertReadRuntimeRequest,
    ensureOpenSession,
    ensureOpenSessionOwned,
    ensureProcessPipe,
    bindConnectorRead,
    appendKnowledgeTurn,
    startSessionKnowledgeScrub,
    waitForSessionKnowledgeScrub,
    scrubSessionFileBeforeOpen,
    scrubSessionKnowledge,
    persistHitTurn,
    refuseEmptySearch,
    persistDefaultDataset,
    cacheRagFile,
    handleConnectorRead,
    MANAGED_ONTOLOGY_MESSAGE,
    platformKnowledgeFailure,
    assertKnowledgeReady,
    unbindAndRelease,
    readQueues,
    rebuildQueues,
    waitForIdle,
    contractOwnerKeysNow,
    writeContractSessionOwner,
    ensureContractWorkspaceDir,
    openOrCreateSession,
    preparePendingContext,
    notifyContextOpened,
    importInflightPath,
    markImportInflight,
    clearImportInflight,
    importWorkspaceApi,
    rollbackImport,
    bidImportHost,
    bidImporter,
    reportImportOrphans,
    importIdentityUnconfirmed,
    contractScopeKeyNow,
    contractTitleBackfillSkipped,
    CONTRACT_TITLE_BACKFILL_SKIP_TTL_MS,
    readContractOwnerCustomPayload,
    readContractOwnerCustomEntry,
    resolveContractSessionOwner,
    assertContractSessionVisible,
    inferContractProfileFromCwd,
    hasContractSessionMetadata,
    adoptOrphanPiSession,
    createSessionWithContext,
    claimItemsFromInput,
    findClaimExisting,
    projectClaimHost,
    projectClaimQueue,
    serializedClaim,
    promptSession,
    abortChatSession,
    appliedSessionTitles,
    applyChatTitleQueues,
    applyChatTitleInner,
    applyChatTitle,
    withSessionDeletion,
    stopSessionRuntime,
    stopSessionRuntimeOwned,
    ensureSessionRecord,
    releaseSessionSlotInternal,
    logDocumentReadFailure,
    parseDocumentPreviewFor,
    guardApprovedExternalTarget,
    decideApprovalCore,
    UPDATE_DISABLED,
    UPDATE_DISABLED_STATE,
    UPDATE_DISABLED_SETTINGS,
    withUpdateService,
    validVersion,
    versionOpts,
    probeKnowledgeConnection,
    probeRag,
    fallbackContractStructure,
    parseSessionInputs,
    assistantText,
    lastAssistantOfBranch,
    lastAssistantOfMessages,
    recoverInFlightAssistant,
    approvedProposalForExecution,
    proposalMatchesConnectorAction,
    proposalMatchesAction,
    canonicalActionForApproval,
    userLibraryAgent,
    rejectLegacyProposalEnvelope,
  };
}

export type IpcContext = ReturnType<typeof createIpcContext>;
