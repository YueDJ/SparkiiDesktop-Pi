import { createHash } from "node:crypto";
import { delimiter, dirname, join } from "node:path";
import { safeStorage } from "electron";
import { existsSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { loadProfile } from "@sparkii/config";
import { ModelRouter, normalizeRouting } from "@sparkii/model-router";
import { Rbac, type Subject } from "@sparkii/identity";
import {
  ApprovalGate,
  CapabilityGateway,
  ConnectorExecutor,
  AuditStore,
  HOST_SHELL_BACKEND,
  HOST_SHELL_LIMITATIONS,
  HOST_SHELL_UNAVAILABLE,
  HOST_SHELL_VERSION,
  TaskGrantRegistry,
  type HostShellAdapter,
  type HostShellProbeReport,
  type PlatformProfilePolicy,
  type SecurityAction,
  type WorkspaceSandboxAdapter,
} from "@sparkii/approval";
import { PiRuntimePool, type PiRuntimeClient } from "@sparkii/agent-host";
import { knowledgeConnector } from "@sparkii/connectors";
import { createUtilityHostHandle, createForkHostHandle } from "../pi-runtime/transports.js";
import { registerConnectorHandlers } from "./connector-registry.js";
import { ChatSessionStore } from "./chat-session-store.js";
import { ErrorStore, recordError } from "./error-store.js";
import { MemoryService } from "./memory/service.js";
import { readWindowsReparseAttributes } from "./memory/truth-path.js";
import { Keyring } from "./keyring.js";
import { PlatformSession } from "./platform-session.js";
import { PlatformLlmController, PLATFORM_PROVIDER_ID } from "./platform-llm.js";
import { writePiModelsConfig } from "./pi-model-config.js";
import { RadarLifecycleService } from "./radar-lifecycle-service.js";
import { RadarCapabilityProbe, probeRadarCapabilitiesForAccount } from "./radar-capability-probe.js";
import { RadarSyncCoordinator } from "./radar-sync-coordinator.js";
import { TenderRadarAttachmentCache } from "./tender-radar-attachment-cache.js";
import { TenderRadarViewSnapshots } from "./tender-radar-view-snapshot.js";
import { handleRadarAccountChange } from "./tender-radar-account-change.js";
import { ContractConfigService } from "./contract-review/config-service.js";
import { ContractLawLibraryRuntime, bundledLawPointer, DEFAULT_LAW_LIBRARY_TIMEOUT_MS } from "./contract-review/law-library-runtime.js";
import type { KnowledgeScrubber } from "./knowledge-scrub.js";
import { AgentDataService, AgentDataSessionRegistry } from "./agent-data-service.js";
import { assembleExternalServices } from "./external-service-registry.js";
import { wireRadarLifecycleTransport } from "./radar-lifecycle-transport.js";
import type { ExternalServiceHub } from "./external-service.js";
import { resolveRuntimePaths, resolveRuntimeToolsDir } from "./runtime-layout.js";
import { loadAgentRuntimes, type AgentRuntime } from "./agent-registry.js";
import type { KnowledgeBackendId } from "./knowledge-settings.js";
import {
  DEFAULT_TOOL_DESCRIPTORS,
  PLATFORM_CONNECTOR_DESCRIPTORS,
  PLATFORM_MEMORY_DESCRIPTORS,
  createActionNormalizer,
  externalToolDescriptors,
  mergeToolDescriptors,
  type ActionNormalizer,
} from "./security/action-normalizer.js";
import {
  createWindowsPathProbe,
  windowsProtectedRoots,
} from "./security/windows-platform.js";
import {
  createWorkspaceExecutor,
  type WorkspaceExecutor,
} from "./security/workspace-executor.js";
import { normalizeProfilePolicy } from "./security/profile-policy.js";
import { TaskLifecycle } from "./security/task-lifecycle.js";
import { createWindowsSandboxAdapter } from "./security/windows-sandbox.js";
import { createHostShellAdapter, resolveHelperPath } from "./security/host-shell.js";
import { createTrustedDirStore, type TrustedDirStore } from './security/trusted-dirs.js';
import {
  bindApprovalMemoryToGrantRevocations,
  createSessionApprovalMemory,
  type SessionApprovalMemory,
} from './security/approval-memory.js';
import { loadSettings, loadApiKey, saveApiKey } from "./settings.js";
import type { Logger } from "./logger.js";
import type { TaskAdmissionToken, TaskOwner } from "./security/task-lifecycle.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Deterministic radar first-tick offset (60s..180s) derived from dataDir|version; never touches the network. */
export function radarInitialPeriodicDelayMs(dataDir: string, version: string): number {
  const digest = createHash('sha256').update(`${dataDir}|${version}`).digest();
  const min = 60_000;
  const max = 180_000;
  return min + (digest.readUInt32BE(0) % (max - min + 1));
}

export interface ProfileRuntime {
  profile: Awaited<ReturnType<typeof loadProfile>>;
  router: ModelRouter;
  rbac: Rbac;
  dir: string;
}

export interface Runtime {
  profiles: Map<string, ProfileRuntime>;
  /** 平台登录会话（票的唯一出口；renderer 只拿派生视图）。 */
  platform: PlatformSession;
  /** 平台模型状态机 A/B/C/D + 平台模型 Key（只进 keyring `platform.llmKey`）。 */
  platformLlm?: PlatformLlmController;
  /** 按当前平台模型状态重写 Pi models.json（含本地自定义 provider，不删本地配置）。 */
  syncPiModelConfig?: () => Promise<void>;
  /** 合同审核平台配置消费（W1；启动/登录/登出经 platform 回调接线）。 */
  contractConfig?: ContractConfigService;
  /** 合同审核法规库运行时（N4：复用 LawLibraryClient/ETag；连接 config pin 与审核链路）。 */
  contractLaw?: ContractLawLibraryRuntime;
  /** 启动清扫 + 诊断（会话 JSONL 的知识正文）。装配层在 index.ts 注入。 */
  knowledgeScrub?: KnowledgeScrubber;
  /** 应用版本：所有平台与雷达请求的 x-client-version。 */
  appVersion?: string;
  /** Main logger（明文 origin 等一次性事件需要可数的日志行）。 */
  logger?: Logger;
  agents: Map<string, AgentRuntime>;
  gate: ApprovalGate; executor: ConnectorExecutor; audit: AuditStore;
  pool: PiRuntimePool; subject: Subject;
  chatSessions: ChatSessionStore; errors: ErrorStore; dataDir: string; keyring: Keyring; piAgentDir: string;
  /** 可选：测试里的 Runtime 桩没有记忆层；生产 assemble 一定装配。 */
  memory?: MemoryService;
  profileOf(id: string): ProfileRuntime;
  agentOf(id: string): AgentRuntime;
  keyFor(providerId: string): Promise<string | null>;
  setKey(providerId: string, key: string): Promise<void>;
  knowledgeToken(backend: KnowledgeBackendId): Promise<string | null>;
  setKnowledgeToken(backend: KnowledgeBackendId, token: string): Promise<void>;
  security?: RuntimeSecurity;
  agentData?: AgentDataService;
  agentDataSessions?: AgentDataSessionRegistry;
  externalServices?: ExternalServiceHub;
  radarLifecycle?: RadarLifecycleService;
  radarCapabilities?: RadarCapabilityProbe;
  radarSyncCoordinator?: RadarSyncCoordinator;
  radarAttachments?: TenderRadarAttachmentCache;
  radarSnapshots?: TenderRadarViewSnapshots;
  /** Optional verified approver identity for a service-owned tool; local agents keep their existing subject. */
  approvalSubject?(profileId: string, sessionId: string, toolName: string): Promise<Subject | undefined>;
  /** Optional fail-closed session admission check shared by prompt, steer and follow-up. */
  sessionPromptGuard?: (sessionId: string, profileId: string) => Promise<{ ok: true } | { ok: false; error: { code: string; message: string } }>;
  /** Optional main-authoritative durable isolation hook for session privacy revocation. */
  sessionIsolation?: (sessionId: string) => Promise<{ ok: true } | { ok: false; error: { code: string; message: string } }>;
  /** Optional durable admission metadata initialized before a session can receive a prompt. */
  sessionCreated?: (sessionId: string, profileId: string) => Promise<{ ok: true } | { ok: false; error: { code: string; message: string } }>;
  /** Installed by IPC registration; workflow prompts use the same serialized turn lane. */
  promptTurn?: (input: {
    sessionId: string;
    text: string;
    behavior?: 'steer' | 'followUp' | 'prompt';
    expectedAdmission?: TaskAdmissionToken;
    retainTask?: boolean;
    onPromptSend?: () => void;
    onPromptId?: (promptId: string) => void;
    waitForSettled?: boolean;
  }) => Promise<unknown>;
  /** Exact Main-origin lookup shared by SDK action/proposal/connector dispatchers. */
  resolveRuntimeOrigin?: (
    sessionId: string,
    originToken: unknown,
    client: PiRuntimeClient,
    lease: number | undefined,
  ) => TaskOwner | undefined;
}

export interface RuntimeSecurity {
  pathProbe: ReturnType<typeof createWindowsPathProbe>;
  protectedRoots: ReturnType<typeof windowsProtectedRoots>;
  actionNormalizer: ActionNormalizer;
  workspaceExecutor: WorkspaceExecutor;
  taskGrants: TaskGrantRegistry;
  taskLifecycle: TaskLifecycle;
  profilePolicies: Map<string, PlatformProfilePolicy>;
  scratchParent: string;
  bashPath: string;
  /** Windows Shell main path: host Git Bash under a Job Object. Not a sandbox. */
  hostShell: HostShellAdapter;
  hostShellReport: HostShellProbeReport;
  trustedDirs: TrustedDirStore;
  approvalMemory: SessionApprovalMemory;
  /** AppContainer prototype kept for research only; the main path never runs it. */
  researchSandbox: WorkspaceSandboxAdapter;
  capabilityGateway: CapabilityGateway;
  platformReadyFor(action: SecurityAction): boolean;
}

export interface KeyStore {
  keyFor(providerId: string): Promise<string | null>;
  setKey(providerId: string, key: string): Promise<void>;
}

export interface KnowledgeSecretStore {
  knowledgeToken(backend: KnowledgeBackendId): Promise<string | null>;
  setKnowledgeToken(backend: KnowledgeBackendId, token: string): Promise<void>;
}

/** 知识后端凭据命名空间：与模型服务商的 `apiKey.<provider>` 完全隔离。
 *
 * 历史上用的是 `knowledge:<backend>`；冒号在 Windows 上是 ADS（见 keyring.ts），
 * 因此改成 `knowledge.<backend>`，旧名只读一次并迁移。
 */
export const KNOWLEDGE_SECRET_PREFIX = "knowledge.";
const LEGACY_KNOWLEDGE_SECRET_PREFIX = "knowledge:";

export function createKeyStore(keyring: Keyring): KeyStore {
  const keyCache = new Map<string, string>();
  return {
    async keyFor(providerId: string): Promise<string | null> {
      const cached = keyCache.get(providerId);
      if (cached !== undefined) return cached;
      const key = await loadApiKey(keyring, providerId);
      if (key !== null) keyCache.set(providerId, key);
      return key;
    },
    async setKey(providerId: string, key: string): Promise<void> {
      await saveApiKey(keyring, providerId, key);
      keyCache.set(providerId, key);
    },
  };
}

/**
 * 知识后端凭据访问器。
 * SparkiiRAG 沿用既有 `apiKey:sparkiirag`（不迁移、行为不变）；SparkiiOnto 走 `knowledge:sparkiionto`。
 */
export function createKnowledgeSecretStore(
  keyring: Keyring,
  apiKeys: KeyStore,
  blocked?: () => Promise<boolean>,
): KnowledgeSecretStore {
  const tokenCache = new Map<string, string>();
  return {
    async knowledgeToken(backend: KnowledgeBackendId): Promise<string | null> {
      // 来源闸门（设计 v1.2 §6.5）：平台登录存在或旧连接已 superseded 时，
      // 旧 Key 在任何路径（工具、探活、面板）都取不出来。
      if (blocked && await blocked()) return null;
      if (backend === "sparkiirag") return apiKeys.keyFor("sparkiirag");
      const cached = tokenCache.get(backend);
      if (cached !== undefined) return cached;
      const token = await keyring.get(`${KNOWLEDGE_SECRET_PREFIX}${backend}`);
      if (token !== null) { tokenCache.set(backend, token); return token; }
      const legacy = await keyring.getLegacy(`${LEGACY_KNOWLEDGE_SECRET_PREFIX}${backend}`);
      if (legacy === null) return null;
      await keyring.set(`${KNOWLEDGE_SECRET_PREFIX}${backend}`, legacy).catch(() => undefined);
      tokenCache.set(backend, legacy);
      return legacy;
    },
    async setKnowledgeToken(backend: KnowledgeBackendId, token: string): Promise<void> {
      if (backend === "sparkiirag") {
        await apiKeys.setKey("sparkiirag", token);
        return;
      }
      await keyring.set(`${KNOWLEDGE_SECRET_PREFIX}${backend}`, token);
      tokenCache.set(backend, token);
    },
  };
}

function resolvePiRuntimeEntry(): string {
  const explicit = process.env.SPARKII_PI_RUNTIME_ENTRY;
  if (explicit && existsSync(explicit)) return explicit;
  return join(__dirname, "../pi-runtime/utility-entry.js");
}

export async function assemble(opts: {
  profiles: Array<{ id: string; dir: string }>;
  dataDir: string; publicKey?: string; allowUnsigned?: boolean;
  logger?: Logger;
  /** 应用版本：登录 body 的 client_version，以及 115 的提前提示。 */
  version?: string;
  subjectId?: string;
}): Promise<Runtime> {
  const profiles = new Map<string, ProfileRuntime>();
  for (const { id, dir } of opts.profiles) {
    const profile = await loadProfile(dir, { publicKey: opts.publicKey, allowUnsigned: opts.allowUnsigned });
    profiles.set(id, {
      profile,
      router: new ModelRouter(normalizeRouting(profile.manifest.modelRouting.tasks)),
      rbac: new Rbac(profile.security.roles),
      dir,
    });
  }
  const agents = await loadAgentRuntimes([...profiles.entries()].map(([id, pr]) => {
    const manifest = pr.profile.manifest;
    const surface = manifest.surface ?? { type: 'chat' as const };
    return {
      id,
      dir: pr.dir,
      tools: pr.profile.agent.tools,
      systemPrompt: pr.profile.agent.prompts.system,
      manifest: {
        id,
        displayName: manifest.displayName,
        version: manifest.version,
        sortOrder: manifest.sortOrder,
        surface,
        capabilities: manifest.capabilities ?? { tools: [] },
        memory: manifest.memory,
        modelRequirements: manifest.modelRequirements,
        skillLibrary: manifest.skillLibrary,
      },
    };
  }), { dataDir: opts.dataDir });
  const audit = new AuditStore(join(opts.dataDir, "audit.db"));
  const gate = new ApprovalGate({ audit });
  const profilePolicies = new Map<string, PlatformProfilePolicy>();
  const executor = new ConnectorExecutor(audit);
  const installedTools = new Set([...agents.values()].flatMap((agent) => agent.tools));
  registerConnectorHandlers(executor, installedTools);
  const chatSessions = new ChatSessionStore(join(opts.dataDir, "sessions.db"));
  const errors = new ErrorStore(join(opts.dataDir, "errors.db"));
  const memory = new MemoryService({
    dataDir: opts.dataDir,
    errors,
    logger: opts.logger,
    audit,
    gate,
    sessionExists: (id) => Boolean(chatSessions.get(id)),
    sessionFileOf: (id) => chatSessions.rawPiSessionFile(id, true),
    workspacePathOf: (id) => chatSessions.get(id)?.workspacePath ?? undefined,
    workspacePathsOf: () => chatSessions.list().map((session) => session.workspacePath),
    projectWorkspacePathsOf: () => chatSessions.list()
      .filter((session) => session.workspaceKind === 'user')
      .map((session) => session.workspacePath),
    registerChatSessionRedactions: (texts) => chatSessions.registerRedactions(texts),
    deleteChatSession: (id, texts) => chatSessions.privacyDelete(id, texts),
    agents: () => [...agents.values()].map((a) => ({ id: a.manifest.id, name: a.manifest.displayName ?? a.manifest.id })),
  });
  const keyring = new Keyring(join(opts.dataDir, "keyring"));
  const agentDataSessions = new AgentDataSessionRegistry();
  const agentData = new AgentDataService({
    dataDir: opts.dataDir, audit, safeStorage,
    ...(process.platform === 'win32' ? { probeAttributes: readWindowsReparseAttributes } : {}),
  });
  const piAgentDir = join(opts.dataDir, "pi-agent");
  for (const [id, pr] of profiles) {
    if (pr.profile.agent.knowledge.length) {
      await knowledgeConnector.init({ corpus: pr.profile.agent.knowledge, profileId: id });
    }
  }
  const entry = resolvePiRuntimeEntry();
  const env = {
    PI_CODING_AGENT_DIR: piAgentDir,
    PATH: [resolveRuntimeToolsDir(), process.env.PATH].filter(Boolean).join(delimiter),
  };
  const settings = await loadSettings(opts.dataDir);
  const rawMaxAgents = Number(settings.maxAgents ?? process.env.SPARKII_MAX_AGENTS ?? 4);
  const maxAgents = Number.isFinite(rawMaxAgents) && rawMaxAgents > 0 ? Math.floor(rawMaxAgents) : 4;
  const pool = new PiRuntimePool({
    maxAgents,
    makeSupervisor: () =>
      process.env.SPARKII_PI_USE_FORK === "1"
        ? createForkHostHandle(entry, env)
        : createUtilityHostHandle(entry, env),
  });
  const keyStore = createKeyStore(keyring);
  // 平台票与 device-id 在 keyring；其余配置只在内存 read model（§3.3）。
  const runtimeRef: { current?: Runtime } = {};
  const contractConfigRef: { current?: ContractConfigService } = {};
  const contractLawRef: { current?: ContractLawLibraryRuntime } = {};
  const platformRef: { current?: PlatformSession } = {};
  const radarLifecycle = new RadarLifecycleService({
    dataDir: opts.dataDir,
    resolveAccount: () => platformRef.current?.resolveAccount() ?? { state: 'local', accountKey: 'local' },
    ...(opts.logger ? {
      onAttachmentCleanupError: (event) => {
        void opts.logger!.log({ level: 'warn', msg: 'radar_attachment_cleanup_error', ctx: { ...event } });
      },
    } : {}),
  });
  const radarCapabilities = new RadarCapabilityProbe({
    ...(opts.version ? { clientVersion: opts.version } : {}),
  });
  const radarAttachments = new TenderRadarAttachmentCache({
    agentData,
    lifecycle: radarLifecycle,
    resolveAccount: () => platformRef.current?.resolveAccount() ?? { state: 'local', accountKey: 'local' },
    ...(opts.logger ? {
      onLog: (entry) => {
        void opts.logger!.log({
          level: entry.failedCount > 0 ? 'warn' : 'info',
          msg: 'radar_attachment_cleanup',
          ctx: { ...entry },
        });
      },
    } : {}),
  });
  radarLifecycle.setAttachmentCleanupHook(async (accountKey, tenderId, reason) => {
    const current = runtimeRef.current;
    if (!current) return { ok: false, failedCount: 1 };
    const principal = agentDataSessions.currentDesktop(current.subject.userId);
    return tenderId === undefined
      ? radarAttachments.clearAccountAttachments(accountKey, principal, reason)
      : radarAttachments.clearTenderAttachments(accountKey, tenderId, principal, reason);
  });
  const radarSnapshots = new TenderRadarViewSnapshots();
  // eslint-disable-next-line prefer-const -- 先声明供同步配置闭包捕获，稍后装配控制器实例
  let platformLlmRef: PlatformLlmController | undefined;
  let modelConfigTail: Promise<void> = Promise.resolve();
  const syncPiModelConfig = (): Promise<void> => {
    modelConfigTail = modelConfigTail.then(async () => {
      const settings = await loadSettings(opts.dataDir);
      const platformProvider = await platformLlmRef?.proxyProvider() ?? null;
      await writePiModelsConfig(
        piAgentDir,
        settings.providers ?? [],
        platformProvider
          ? {
              id: platformProvider.id,
              baseUrl: platformProvider.baseUrl,
              model: platformProvider.model,
              contextWindow: platformProvider.contextWindow,
              capabilities: platformProvider.capabilities,
            }
          : null,
      );
    }).catch((error: unknown) => {
      opts.logger?.log?.({
        level: 'warn',
        msg: 'pi_model_config_sync_failed',
        ctx: { error: error instanceof Error ? error.message : String(error) },
      });
    });
    return modelConfigTail;
  };
  const platform = new PlatformSession({
    dataDir: opts.dataDir,
    secrets: keyring,
    clientVersion: opts.version ?? "0.0.0",
    ...(opts.logger ? { log: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => { void opts.logger!.log({ level, msg, ctx }); } } : {}),
    onAudit: (event) => {
      void audit.append({
        actor: opts.subjectId ?? process.env.USERNAME ?? 'desktop',
        action: event.action,
        resource: 'platform-session',
        decision: 'allowed',
        payloadSummary: Object.entries(event.detail).map(([key, value]) => key + '=' + value).join(';').slice(0, 500),
      }).catch(() => undefined);
    },
    registerError: (rec) => {
      recordError(errors, { message: rec.message, source: rec.source, createdAt: Date.now() });
    },
    disableLegacyServices: async () => { await runtimeRef.current?.externalServices?.supersedeLegacy(); },
    clearLegacyRuntimeRefs: () => { /* keyStore/knowledge caches are unreachable behind the source gate */ },
    purgeLegacySecrets: async () => {
      // 旧 Key 的历史名与新名都清；baseUrl / supersededAt / purgedAt 保留。
      for (const name of [
        'apiKey:sparkiirag', 'knowledge:sparkiionto',
        'apiKey.sparkiirag', 'knowledge.sparkiionto',
      ]) {
        await keyring.deleteLegacy(name).catch(() => false);
      }
      await runtimeRef.current?.externalServices?.purgeLegacyCredentials();
    },
    onBootstrapChanged: (slice, userKey) => {
      // 登录/换号/切设备首次及 bootstrap 更新：先消费 app_configs/partial，再强制刷新 §4；
      // 配置拿到后解析法规库快照（复用 runtime 级 LawLibraryClient，结果供 config pin/设置来源使用）。
      void contractConfigRef.current?.onBootstrapChanged(slice, userKey)
        .then(() => contractConfigRef.current?.ensureFresh({ forceAcl: true, reason: 'login' }))
        .then(async () => {
          const active = contractConfigRef.current?.getActiveConfig();
          const pointer = active?.lawLibrary?.id
            ? { id: active.lawLibrary.id, version: active.lawLibrary.version, checksum: active.lawLibrary.checksum }
            : bundledLawPointer();
          await contractLawRef.current?.resolve(pointer, userKey).catch(() => undefined);
        })
        .catch(() => undefined);
    },
    onAuthOrLogout: (prevUserKey) => {
      void contractConfigRef.current?.onAuthOrLogout(prevUserKey).catch(() => undefined);
    },
    onAccountChanged: async (change) => {
      const current = runtimeRef.current;
      if (!current) return;
      // 平台模型 Key 按账号代际绑定：换号/登出/失效必须先清旧 Key 与模型缓存。
      await current.platformLlm?.onAccountChanged(change).catch(() => undefined);
      // Abort in-flight external requests/ETag reuse immediately on account switch/logout/auth failure.
      current.externalServices?.abortAllOperations();
      current.externalServices?.clearRadarEtagCache();
      await handleRadarAccountChange({
        lifecycle: current.radarLifecycle,
        capabilities: current.radarCapabilities,
        syncCoordinator: current.radarSyncCoordinator,
        attachments: current.radarAttachments,
        snapshots: current.radarSnapshots,
        principal: current.agentDataSessions?.currentDesktop(current.subject.userId),
        ...(current.logger ? {
          log: (level, msg, ctx) => { void current.logger!.log({ level, msg, ctx }); },
        } : {}),
      }, change);
    },
    onAccountConfirmed: async (accountKey) => {
      const current = runtimeRef.current;
      if (!current) return;
      await probeRadarCapabilitiesForAccount(
        current.radarCapabilities,
        accountKey,
        current.platform.knowledgeConnection(),
      );
      // Startup/mount trigger: cache snapshot is served locally first, then delta kicks off.
      void current.radarSyncCoordinator?.sync('startup').catch(() => undefined);
    },
  });
  platformRef.current = platform;
  platformLlmRef = new PlatformLlmController({
    platform,
    secrets: keyring,
    clientVersion: opts.version ?? '0.0.0',
    onSecret: (secret: string) => {
      const result: { ok: boolean; pending: string[]; failed: string[]; blocked?: boolean } = { ok: true, pending: [], failed: [] };
      const anyBlocked = (): boolean => {
        try {
          const logger = opts.logger as unknown as { hasBlockingPrivacyCorruption?: () => boolean } | undefined;
          const auditAny = audit as unknown as { hasBlockingPrivacyCorruption?: () => boolean };
          const errorsAny = errors as unknown as { hasBlockingPrivacyCorruption?: () => boolean };
          return Boolean(logger?.hasBlockingPrivacyCorruption?.() || auditAny.hasBlockingPrivacyCorruption?.() || errorsAny.hasBlockingPrivacyCorruption?.());
        } catch { return true; }
      };
      const merge = (store: string, raw: unknown): void => {
        if (raw && typeof raw === 'object') {
          const value = raw as { ok?: unknown; pending?: unknown; failed?: unknown };
          if (Array.isArray(value.pending)) result.pending.push(...value.pending.filter((item): item is string => typeof item === 'string' && item.length > 0));
          if (Array.isArray(value.failed)) result.failed.push(...value.failed.filter((item): item is string => typeof item === 'string' && item.length > 0));
          if (value.ok === false && (!Array.isArray(value.failed) || value.failed.length === 0)) result.failed.push(store);
        } else if (raw === false) {
          result.failed.push(store);
        }
      };
      try {
        const logger = opts.logger as unknown as {
          registerSecretWithJournal?: (texts: string[]) => { ok: boolean; pending?: string[]; failed?: string[] };
          registerSecret?: (texts: string[]) => void;
        } | undefined;
        if (typeof logger?.registerSecretWithJournal === 'function') {
          merge('logger', logger.registerSecretWithJournal([secret]));
        } else if (typeof logger?.registerSecret === 'function') {
          logger.registerSecret([secret]);
        }
      } catch { result.failed.push('logger'); }
      try {
        const auditAny = audit as unknown as { registerAndBackfill?: (texts: string[]) => { ok: boolean; pending?: string[]; failed?: string[] } };
        if (typeof auditAny.registerAndBackfill === 'function') merge('audit', auditAny.registerAndBackfill([secret]));
        else audit.redactTexts([secret]);
      } catch { result.failed.push('audit'); }
      try {
        const errorsAny = errors as unknown as { registerAndBackfill?: (texts: string[]) => { ok: boolean; pending?: string[]; failed?: string[] } };
        if (typeof errorsAny.registerAndBackfill === 'function') merge('errors', errorsAny.registerAndBackfill([secret]));
        else errors.redactTexts([secret]);
      } catch { result.failed.push('errors'); }
      try { chatSessions.registerRedactions([secret]); } catch { result.failed.push('chatSessions'); }
      if (anyBlocked()) {
        result.blocked = true;
        if (!result.failed.length) result.failed.push('privacy');
      }
      result.ok = result.failed.length === 0 && !result.blocked;
      return result;
    },
    hasPendingPrivacyWork: () => {
      try {
        const logger = opts.logger as unknown as { hasPendingScrub?: () => boolean; hasPendingPrivacyWork?: () => boolean } | undefined;
        const auditAny = audit as unknown as { hasPendingBackfill?: () => boolean };
        const errorsAny = errors as unknown as { hasPendingScrub?: () => boolean };
        return Boolean(logger?.hasPendingScrub?.() || logger?.hasPendingPrivacyWork?.()
          || auditAny.hasPendingBackfill?.() || errorsAny.hasPendingScrub?.());
      } catch { return true; }
    },
    recoverPendingPrivacy: async () => {
      const result: { ok: boolean; pending?: string[]; failed?: string[]; blocked?: boolean } = { ok: true, pending: [], failed: [] };
      const pending = result.pending as string[];
      const failed = result.failed as string[];
      try {
        const loggerBlock = opts.logger as unknown as { hasBlockingPrivacyCorruption?: () => boolean } | undefined;
        const auditBlock = audit as unknown as { hasBlockingPrivacyCorruption?: () => boolean };
        const errorsBlock = errors as unknown as { hasBlockingPrivacyCorruption?: () => boolean };
        if (loggerBlock?.hasBlockingPrivacyCorruption?.() || auditBlock.hasBlockingPrivacyCorruption?.() || errorsBlock.hasBlockingPrivacyCorruption?.()) {
          result.blocked = true;
          result.ok = false;
          failed.push('privacy');
          return result;
        }
      } catch {
        result.blocked = true;
        result.ok = false;
        failed.push('privacy');
        return result;
      }
      const logger = opts.logger as unknown as {
        hasPendingScrub?: () => boolean; flushPendingScrub?: () => Promise<void>; recoverPendingScrub?: (opts?: { confirmCorrupt?: boolean }) => void;
      } | undefined;
      try {
        if (logger?.hasPendingScrub?.()) {
          if (typeof logger.flushPendingScrub === 'function') await logger.flushPendingScrub();
          else if (typeof logger.recoverPendingScrub === 'function') logger.recoverPendingScrub();
          if (logger.hasPendingScrub?.()) pending.push('logger');
        }
      } catch { failed.push('logger'); }
      try {
        const auditAny = audit as unknown as { hasPendingBackfill?: () => boolean; recoverPendingScrub?: (opts?: { confirmCorrupt?: boolean }) => Promise<void> };
        if (auditAny.hasPendingBackfill?.()) {
          if (typeof auditAny.recoverPendingScrub === 'function') await auditAny.recoverPendingScrub();
          if (auditAny.hasPendingBackfill?.()) pending.push('audit');
        }
      } catch { failed.push('audit'); }
      try {
        const errorsAny = errors as unknown as { hasPendingScrub?: () => boolean; recoverPendingScrub?: (opts?: { confirmCorrupt?: boolean }) => void };
        if (errorsAny.hasPendingScrub?.()) {
          if (typeof errorsAny.recoverPendingScrub === 'function') errorsAny.recoverPendingScrub();
          if (errorsAny.hasPendingScrub?.()) pending.push('errors');
        }
      } catch { failed.push('errors'); }
      result.ok = failed.length === 0 && !result.blocked;
      return result;
    },
    ...(opts.logger ? { log: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => { void opts.logger!.log({ level, msg, ctx }); } } : {}),
    onChange: (view) => {
      platform.setPlatformLlm(view);
      void syncPiModelConfig();
    },
  });
  const radarSyncCoordinator = new RadarSyncCoordinator({
    lifecycle: radarLifecycle,
    capabilities: radarCapabilities,
    initialPeriodicDelayMs: radarInitialPeriodicDelayMs(opts.dataDir, opts.version ?? '0.0.0'),
    resolveAccount: () => platformRef.current?.resolveAccount() ?? { state: 'local', accountKey: 'local' },
    request: async (input) => {
      const hub = runtimeRef.current?.externalServices;
      if (!hub) return { ok: false, error: { code: 'CONNECTOR_IO', message: 'radar sync transport unavailable' } };
      const result = await hub.requestSync('radar-sync:main', 'tender-radar', {
        method: input.method,
        path: input.path,
        ...(input.query ? { query: input.query } : {}),
        ...(input.headers ? { headers: input.headers } : {}),
      }, { ...(input.signal ? { signal: input.signal } : {}) });
      if (result.ok) {
        return { ok: true, status: result.status, headers: result.headers, data: result.data };
      }
      return {
        ok: false,
        ...(result.error.status !== undefined ? { status: result.error.status } : {}),
        error: {
          code: result.error.code,
          ...(result.error.message ? { message: result.error.message } : {}),
          ...(result.error.retryAfterMs !== undefined ? { retryAfterMs: result.error.retryAfterMs } : {}),
        },
      };
    },
    clearAccountAttachmentBytes: async (accountKey, reason) => {
      const current = runtimeRef.current;
      if (!current) return;
      const principal = agentDataSessions.currentDesktop(current.subject.userId);
      if (!principal) return;
      await radarAttachments.clearAccountAttachments(accountKey, principal, reason);
    },
    reprobeCapabilities: async (accountKey) => {
      const current = runtimeRef.current;
      if (!current) return;
      await probeRadarCapabilitiesForAccount(
        current.radarCapabilities,
        accountKey,
        current.platform.knowledgeConnection(),
      );
    },
    ...(opts.logger ? {
      log: (level, msg, ctx) => { void opts.logger!.log({ level, msg, ...(ctx ? { ctx } : {}) }); },
    } : {}),
  });
  const contractLaw = new ContractLawLibraryRuntime({
    dataDir: opts.dataDir,
    platform,
    timeoutMs: DEFAULT_LAW_LIBRARY_TIMEOUT_MS,
  });
  contractLawRef.current = contractLaw;
  const contractConfig = new ContractConfigService({
    dataDir: opts.dataDir,
    platform,
    clientVersion: opts.version ?? "0.0.0",
    resolveLawSnapshot: () => contractLaw.resolveSnapshot(),
    ...(opts.logger
      ? {
          log: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => {
            void opts.logger!.log({ level, msg, ctx });
          },
        }
      : {}),
  });
  contractConfigRef.current = contractConfig;
  const knowledgeSecrets = createKnowledgeSecretStore(keyring, keyStore, async () => {
    // 三个具名谓词之一：托管（含无票的 expired/revoked）或已 superseded。
    return platform.legacyKeyBlocked();
  });
  // Task 2 已把 PLATFORM_MEMORY_DESCRIPTORS 并入两处 normalizer；memory_forget 描述符
  // 要求四个回调齐备，否则 createActionNormalizer 构造期 fail closed 抛错，因此这里
  // 按 Task 7 同源延迟读取 runtimeRef.current 的方案提前接线（无 Router/gateway 逻辑改动）。
  const memoryNormalizerCallbacks = {
    resolveMemoryForgetTargets: (query: string) => {
      const rt = runtimeRef.current;
      return rt?.memory
        ? rt.memory.store.search(query, { limit: 5, includeHistory: true }).filter((hit) => hit.kind === 'memory')
        : [];
    },
    redactMemoryPreview: (text: string) => runtimeRef.current?.audit.redactText(text) ?? audit.redactText(text),
    containsValue: (value: unknown) => runtimeRef.current?.audit.containsValue(value) ?? audit.containsValue(value),
    recordPreviewDrop: (info: { toolName: 'memory_forget'; droppedCount: number; reason: 'secret-after-redaction' }) => {
      try {
        recordError(errors, { message: JSON.stringify(info), source: 'memory-preview', component: 'memory', errorCode: 'MEMORY_PREVIEW_DROPPED', createdAt: Date.now() });
      } catch { /* best effort */ }
    },
  };
  let security: RuntimeSecurity | undefined;
  if (process.platform === 'win32') {
    const home = homedir();
    const localAppData = process.env.LOCALAPPDATA
      ?? join(home, 'AppData', 'Local');
    const appData = process.env.APPDATA
      ?? join(home, 'AppData', 'Roaming');
    const volumes = [...new Set([
      process.env.SystemDrive ? `${process.env.SystemDrive}/` : 'C:/',
    ])];
    const options = {
      home,
      windowsDir: process.env.SystemRoot ?? 'C:/Windows',
      programFiles: process.env.ProgramFiles ?? 'C:/Program Files',
      programFilesX86: process.env['ProgramFiles(x86)'],
      programData: process.env.ProgramData ?? 'C:/ProgramData',
      appData,
      localAppData,
      dataDir: opts.dataDir,
      volumes,
      installDirs: [dirname(process.execPath), process.resourcesPath].filter(Boolean),
    };
    // 重解析点属性走常驻原生探针（SandboxProbe.exe reparse-daemon）。默认实现每次
    // inspect 启动一个 PowerShell（本机 ~0.7s），而一次工作区准入会 inspect ~87 次，
    // 之前把一次会话列表/工作区读放大到 25s 以上。
    const pathProbe = createWindowsPathProbe({
      ...options,
      readReparsePointAttribute: async (path) => readWindowsReparseAttributes([path])[0] ?? 0,
    });
    const protectedRoots = windowsProtectedRoots(options);
    const trustedDirs = createTrustedDirStore({
      dataDir: opts.dataDir,
      probe: pathProbe,
      protectedRoots,
      audit,
      actor: () => runtimeRef.current?.subject.userId ?? 'agent',
    });
    await trustedDirs.init();
    const approvalMemory = createSessionApprovalMemory();
    const taskGrants = new TaskGrantRegistry();
    bindApprovalMemoryToGrantRevocations(taskGrants, approvalMemory);
    const capabilityGateway = new CapabilityGateway();
    const runtimePaths = resolveRuntimePaths();
    const hostShell = createHostShellAdapter({
      bashPath: runtimePaths.bashPath,
      helperPath: resolveHelperPath({
        resourcesPath: process.resourcesPath,
        cwd: process.cwd(),
      }),
    });
    const hostShellReport = (): HostShellProbeReport => {
      const available = hostShell.canRun();
      return {
        backend: HOST_SHELL_BACKEND,
        status: available ? 'available' : 'unavailable',
        executionBoundary: 'host',
        version: HOST_SHELL_VERSION,
        limitations: available
          ? [...HOST_SHELL_LIMITATIONS]
          : [HOST_SHELL_UNAVAILABLE, ...HOST_SHELL_LIMITATIONS],
      };
    };
    security = {
      pathProbe,
      protectedRoots,
      actionNormalizer: createActionNormalizer({
        descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
        protectedRoots,
        probe: pathProbe,
        trustedDirs: () => trustedDirs.paths(),
        ...memoryNormalizerCallbacks,
      }),
      workspaceExecutor: createWorkspaceExecutor({
        probe: pathProbe,
        dataDir: opts.dataDir,
        trustedDirs: () => trustedDirs.paths(),
      }),
      taskGrants,
      taskLifecycle: new TaskLifecycle(taskGrants),
      capabilityGateway,
      profilePolicies,
      scratchParent: join(opts.dataDir, 'tasks'),
      bashPath: runtimePaths.bashPath,
      hostShell,
      get hostShellReport(): HostShellProbeReport {
        return hostShellReport();
      },
      trustedDirs,
      approvalMemory,
      // Research prototype only. Probing or running AppContainer is never a
      // prerequisite for process.exec any more.
      researchSandbox: createWindowsSandboxAdapter({
        runtimeRoot: runtimePaths.portableGitDir,
        resourcesPath: process.resourcesPath,
      }),
      platformReadyFor: (action) =>
        action.capability === 'fs.read'
        || action.capability === 'fs.write'
        || action.capability === 'connector.invoke'
        || action.capability === 'memory.read'
        || action.capability === 'memory.write'
        || (
          action.capability === 'process.exec'
          && hostShell.canRun()
        ),
    };
  }
  const runtime: Runtime = {
    profiles, agents, gate, executor, audit, pool,
    subject: { userId: userInfo().username, roles: ["admin", "reviewer"] },
    chatSessions, errors, memory, dataDir: opts.dataDir, keyring, piAgentDir,
    appVersion: opts.version,
    logger: opts.logger,
    agentData, agentDataSessions,
    profileOf: (id) => {
      const pr = profiles.get(id);
      if (!pr) throw new Error(`unknown profile ${id}`);
      return pr;
    },
    agentOf: (id) => {
      const agent = agents.get(id);
      if (!agent) throw new Error(`unknown agent ${id}`);
      return agent;
    },
    keyFor: async (providerId: string) => {
      // 平台网关只给 Pi 子进程 loopback 一次性 token，平台 Key 永不出 Main。
      if (providerId === PLATFORM_PROVIDER_ID) return platformLlmRef?.proxyToken() ?? null;
      return keyStore.keyFor(providerId);
    },
    setKey: async (providerId: string, key: string) => {
      if (providerId === PLATFORM_PROVIDER_ID) return;
      await keyStore.setKey(providerId, key);
    },
    knowledgeToken: knowledgeSecrets.knowledgeToken,
    setKnowledgeToken: knowledgeSecrets.setKnowledgeToken,
    platform,
    platformLlm: platformLlmRef,
    syncPiModelConfig,
    contractConfig,
    contractLaw,
    radarLifecycle,
    radarCapabilities,
    radarSyncCoordinator,
    radarAttachments,
    radarSnapshots,
    security,
  };
  runtimeRef.current = runtime;
  platformLlmRef.start();
  // Startup background idle attachment quota cleanup (design §7.2 trigger).
  radarAttachments.scheduleIdleCleanup(() => agentDataSessions.currentDesktop(runtime.subject.userId));
  runtime.externalServices = assembleExternalServices(runtime, safeStorage);
  wireRadarLifecycleTransport(runtime, runtime.externalServices);
  const toolDescriptors = mergeToolDescriptors(
    DEFAULT_TOOL_DESCRIPTORS,
    PLATFORM_CONNECTOR_DESCRIPTORS,
    PLATFORM_MEMORY_DESCRIPTORS,
    externalToolDescriptors(runtime.externalServices.definitions()),
  );
  if (security) {
    security.actionNormalizer = createActionNormalizer({
      descriptors: toolDescriptors,
      protectedRoots: security.protectedRoots,
      probe: security.pathProbe,
      trustedDirs: () => security!.trustedDirs.paths(),
      ...memoryNormalizerCallbacks,
    });
  }
  for (const [id, pr] of profiles) {
    gate.configureProfile(id, { policy: pr.profile.security.approval, rbac: pr.rbac });
    profilePolicies.set(
      id,
      normalizeProfilePolicy(pr.profile.security.approval, toolDescriptors),
    );
  }
  return runtime;
}

/**
 * P0-A 最小隐私恢复调度：首屏空闲后依次恢复各 store 的 pending journal 与旧 registry 一次性迁移；
 * 失败可见并保留 pending 供下次有界周期重试（单飞防重入）。P1-4 后替换为统一 MaintenanceScheduler。
 */
export function schedulePrivacyRecovery(
  deps: {
    logger?: unknown;
    audit?: unknown;
    errors?: unknown;
  },
  opts: { delayMs?: number; retryIntervalMs?: number } = {},
): () => void {
  let cancelled = false;
  let running = false;
  const report = (store: string, error: unknown): void => {
    try {
      const logger = deps.logger as { onWriteError?: (op: 'scrub', err: unknown) => void } | undefined;
      if (typeof logger?.onWriteError === 'function') {
        logger.onWriteError('scrub', new Error(`privacy_recovery_failed:${store}`));
      } else {
        process.stderr.write(`[privacy-recovery] ${store} failed: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    } catch { /* best effort */ }
  };
  const run = async (): Promise<void> => {
    if (cancelled || running) return;
    running = true;
    try {
      const logger = deps.logger as {
        hasPendingScrub?: () => boolean;
        flushPendingScrub?: () => Promise<void>;
      } | undefined;
      try {
        if (typeof logger?.flushPendingScrub === 'function'
          && (typeof logger.hasPendingScrub !== 'function' || logger.hasPendingScrub())) {
          await logger.flushPendingScrub();
        }
      } catch (error) { report('logger', error); }
      try {
        const audit = deps.audit as {
          recoverPendingScrub?: (opts?: { confirmCorrupt?: boolean }) => Promise<void> | void;
          hasPendingBackfill?: () => boolean;
        } | undefined;
        if (typeof audit?.recoverPendingScrub === 'function') {
          if (typeof audit.hasPendingBackfill !== 'function' || audit.hasPendingBackfill()) {
            await audit.recoverPendingScrub();
          }
        }
      } catch (error) { report('audit', error); }
      try {
        const errors = deps.errors as {
          recoverPendingScrub?: (opts?: { confirmCorrupt?: boolean }) => void;
          hasPendingScrub?: () => boolean;
        } | undefined;
        if (typeof errors?.recoverPendingScrub === 'function') {
          if (typeof errors.hasPendingScrub !== 'function' || errors.hasPendingScrub()) {
            errors.recoverPendingScrub();
          }
        }
      } catch (error) { report('errors', error); }
    } finally {
      running = false;
    }
  };
  const boot = setTimeout(() => { void run(); }, opts.delayMs ?? 0);
  boot.unref?.();
  const interval = setInterval(() => { void run(); }, opts.retryIntervalMs ?? 60_000);
  interval.unref?.();
  return () => {
    cancelled = true;
    clearTimeout(boot);
    clearInterval(interval);
  };
}
