import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type BeforeAgentStartEvent,
  type CreateAgentSessionRuntimeFactory,
  type ExtensionAPI,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  applySaddleSystemPrompt,
  promptWorkingDirectory,
  type SkillPromptMergeInput,
} from "./skill-prompt.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import type { ToolDef } from "@sparkii/connectors";
import { handleToolExecutionEnd, toolAuditEnvelope } from "./tool-audit.js";
import { resolveToolDefinitions } from "./tool-registry.js";
import { wrapSessionManagerPersistence, DOCUMENT_IMAGE_REDACTED_PLACEHOLDER } from "./knowledge-redaction.js";
import { normalizeHistoryMessagesForProvider } from "./session-content-policy.js";
import { contentPolicyDiagnosticsEnvelope, contentPolicyErrorsEnvelope } from "./pi-runtime-transport.js";
import {
  runtimeActionEnvelope,
  type ActionExecutionResult,
  type RuntimeActionRequest,
  type RuntimeOriginToken,
} from "./runtime-actions.js";
import type { SessionSaddle } from "./types.js";
import type {
  PiRuntimeChildTransport,
  PiRuntimeError,
  PiRuntimePromptOptions,
  PiRuntimeSession,
  PiRuntimeSessionHost,
} from "./pi-runtime.js";

const promptOriginStorage = new AsyncLocalStorage<RuntimeOriginToken>();

export function currentPromptOriginToken(): RuntimeOriginToken | undefined {
  return promptOriginStorage.getStore();
}

export function runWithPromptOrigin<T>(originToken: RuntimeOriginToken, run: () => T): T {
  if (!originToken.trim()) throw new Error("prompt originToken is required");
  return promptOriginStorage.run(originToken, run);
}

export interface PiSdkRuntimeOptions {
  transport: PiRuntimeChildTransport;
  tools?: ToolDef[];
  cwd?: string;
  skillsDir?: string;
  workspaceRoot?: string;
  agentDir?: string;
}

export function buildSkillLoaderOptions(skillsDir?: string): { additionalSkillPaths: string[] } {
  return { additionalSkillPaths: skillsDir ? [skillsDir] : [] };
}

export function resolveAgentDir(explicit?: string): string {
  return explicit ?? process.env.PI_CODING_AGENT_DIR ?? getAgentDir();
}

/**
 * Controlled, stable session cwd used by Pi only as a process/anchor directory.
 * It must never be the repo apps/desktop or the user-writable workspaceRoot.
 */
export function resolveRuntimeAnchorCwd(agentDir: string, explicitCwd?: string): string {
  const explicit = explicitCwd?.trim() || process.env.SPARKII_PI_CWD?.trim();
  if (explicit) return explicit;
  const anchor = join(agentDir, "runtime-anchor");
  mkdirSync(anchor, { recursive: true });
  return anchor;
}

/**
 * Pi 1.0 默认开启 prompt cache warming（`settings.cacheWarming` 缺省 `"streaming"`，见
 * `settings-manager.js` 的 `getCacheWarmingMode()`），1.5.1 起缺省改为 `"idle"`，都会在
 * 额外发一次计费请求，并往会话 JSONL 追加 `usage/cache_warm` 条目。
 * 本产品口径是「升级不改变既有行为」，因此在这里显式关闭（幂等，只在需要时落盘一次）。
 */
export function createPiSettingsManager(cwd: string, agentDir: string): SettingsManager {
  // Project files (workspaceRoot) are task data, not trusted instructions.
  // Never read cwd/.pi/settings.json or project resources from the session cwd.
  const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  if (settingsManager.getCacheWarmingMode() !== "off") settingsManager.setCacheWarmingMode("off");
  if (settingsManager.getImageAutoResize()) settingsManager.setImageAutoResize(false);
  return settingsManager;
}

export function projectSaddlePromptInput(
  event: Pick<BeforeAgentStartEvent, "systemPrompt" | "systemPromptOptions">,
  saddle: SessionSaddle | null,
): SkillPromptMergeInput {
  return {
    systemPrompt: event.systemPrompt,
    systemPromptOptions: {
      ...event.systemPromptOptions,
      cwd: promptWorkingDirectory(saddle, event.systemPromptOptions?.cwd),
      workspaceRoot: saddle?.workspaceRoot,
    },
  };
}

export function readQueueSnapshot(session: {
  getSteeringMessages?: () => readonly string[];
  getFollowUpMessages?: () => readonly string[];
}): { steering: string[]; followUp: string[] } {
  return {
    steering: [...(session.getSteeringMessages?.() ?? [])],
    followUp: [...(session.getFollowUpMessages?.() ?? [])],
  };
}

/**
 * Snapshot of one Pi session for `get_state`. `streamingMessage` is the not-yet-committed
 * assistant message (`agent.state.streamingMessage`); openers need it to paint the in-flight
 * bubble without reading the session tree or the jsonl file.
 */
export function sessionStateSnapshot(session: {
  isStreaming?: boolean;
  isCompacting?: boolean;
  sessionId?: string;
  sessionFile?: string;
  steeringMode?: string;
  followUpMode?: string;
  pendingMessageCount?: number;
  agent?: { state?: { streamingMessage?: unknown } };
  getContextUsage?: () => unknown;
  getSteeringMessages?: () => readonly string[];
  getFollowUpMessages?: () => readonly string[];
  getActiveToolNames?: () => readonly string[];
}): Record<string, unknown> {
  return {
    streaming: session.isStreaming,
    isStreaming: session.isStreaming,
    isCompacting: session.isCompacting,
    contextUsage: session.getContextUsage?.(),
    sessionId: session.sessionId,
    sessionFile: session.sessionFile,
    steeringMode: session.steeringMode,
    followUpMode: session.followUpMode,
    pendingMessageCount: session.pendingMessageCount,
    activeToolNames: [...(session.getActiveToolNames?.() ?? [])],
    streamingMessage: session.agent?.state?.streamingMessage ?? null,
    ...readQueueSnapshot(session),
  };
}

export function clearSessionQueue(session: {
  clearQueue?: () => { steering: readonly string[]; followUp: readonly string[] };
}): { steering: string[]; followUp: string[] } {
  const cleared = session.clearQueue?.();
  return {
    steering: cleared?.steering ? [...cleared.steering] : [],
    followUp: cleared?.followUp ? [...cleared.followUp] : [],
  };
}

/** 从 Pi assistant message_end 检测模型/流失败与空响应（Pi 不 reject prompt，只发失败消息）。 */
export function detectAssistantFailureEvent(event: any): { message: string; code: string } | null {
  if (!event || event.type !== "message_end") return null;
  const message = event.message;
  if (!message || message.role !== "assistant") return null;
  const stopReason = typeof message.stopReason === "string" ? message.stopReason : "";
  const rawError = typeof message.errorMessage === "string" ? message.errorMessage.trim() : "";
  const content = Array.isArray(message.content) ? message.content : [];
  const hasText = content.some((block: any) => block?.type === "text" && String(block.text ?? "").trim().length > 0);
  const hasThinking = content.some((block: any) => block?.type === "thinking" && String(block.thinking ?? "").trim().length > 0);
  const hasToolCall = content.some((block: any) => block?.type === "toolCall");
  if (stopReason === "aborted") {
    return { code: "STREAM_ABORTED", message: rawError || "模型输出已中断" };
  }
  if (stopReason === "error" || rawError) {
    return { code: "MODEL_REQUEST_FAILED", message: rawError || "模型请求失败（未返回详细原因）" };
  }
  if (!hasText && !hasThinking && !hasToolCall) {
    return { code: "EMPTY_ASSISTANT_RESPONSE", message: "模型返回了空响应（没有正文、思考或工具调用）" };
  }
  return null;
}

export interface AssistantFailure {
  message: string;
  code: string;
}

/**
 * 终态失败追踪器（Pi 默认自动重试 up to 3 次，且 agent_end(willRetry:false) 后仍可能做
 * context-overflow 自动压缩并 continue）：
 *  - message_end 的失败（error/空响应）只暂存，不在该时刻发 runtime_error；
 *  - agent_end / auto_retry_end / compaction_end(willRetry:true) 都不是终态：Pi 还会继续重试/压缩续写；
 *  - 后续成功 message_end / auto_retry_end(success=true) 清掉暂存失败，不告警；
 *  - 用户主动 aborted / compaction aborted / auto_retry_end(finalError=Retry cancelled) 清掉失败，不当错误；
 *  - 只有 agent_settled（且非 aborted）才把剩余失败 emit 一次。
 */
export function createAssistantFailureTracker(emit: (failure: AssistantFailure) => void): (event: any) => void {
  let pending: AssistantFailure | null = null;
  const flush = (): void => {
    if (!pending) return;
    const failure = pending;
    pending = null;
    emit(failure);
  };
  return (event: any): void => {
    if (!event || typeof event !== "object") return;
    if (event.type === "message_end" && event.message?.role === "assistant") {
      const failure = detectAssistantFailureEvent(event);
      if (!failure || failure.code === "STREAM_ABORTED") {
        // 成功响应或用户主动停止：清掉暂存失败，不报错误。
        pending = null;
        return;
      }
      pending = failure;
      return;
    }
    if (event.type === "auto_retry_start") {
      if (!pending && typeof event.errorMessage === "string" && event.errorMessage.trim()) {
        pending = { code: "MODEL_REQUEST_FAILED", message: event.errorMessage.trim() };
      }
      return;
    }
    if (event.type === "auto_retry_end") {
      if (event.success === true) {
        pending = null;
        return;
      }
      const finalError = typeof event.finalError === "string" ? event.finalError.trim() : "";
      if (/retry cancelled|abort/i.test(finalError)) {
        pending = null;
        return;
      }
      if (!pending && finalError) pending = { code: "MODEL_REQUEST_FAILED", message: finalError };
      // 重试耗尽后 Pi 仍需走完 post-run/settle；等 agent_settled 再 emit，避免在 compaction 等恢复路径提前报错。
      return;
    }
    if (event.type === "compaction_start") {
      return;
    }
    if (event.type === "compaction_end") {
      if (event.aborted === true) {
        pending = null;
        return;
      }
      if (event.willRetry === true) return; // 溢出压缩恢复中：后续成功会清掉 pending。
      if (typeof event.errorMessage === "string" && event.errorMessage.trim()) {
        pending = { code: "MODEL_REQUEST_FAILED", message: event.errorMessage.trim() };
      }
      return;
    }
    if (event.type === "agent_end") {
      // Pi 会在 agent_end(willRetry:false) 之后执行 overflow compaction 续写；不是终态。
      return;
    }
    if (event.type === "agent_settled") {
      if (event.aborted === true) {
        pending = null;
        return;
      }
      flush();
    }
  };
}

export function startPromptWithoutBlocking(
  session: { prompt: (text: string, options?: any) => Promise<unknown> },
  text: string,
  options?: PiRuntimePromptOptions,
  onError?: (error: PiRuntimeError, command?: string) => void,
): Promise<void> {
  const promptId = typeof options?.promptId === "string" && options.promptId.trim().length > 0
    ? options.promptId
    : undefined;
  void session.prompt(text, options).catch((error) => {
    const normalized = error instanceof Error ? error : new Error(String(error));
    onError?.({
      message: normalized.message,
      command: "prompt",
      stack: normalized.stack,
      ...(promptId ? { promptId, terminal: true } : {}),
    }, "prompt");
  });
  return Promise.resolve();
}

export function appendCustomEntryAndEmit(
  session: { sessionManager: { appendCustomEntry(type: string, data: unknown): string; getEntry(id: string): unknown }; _emit?(event: unknown): void },
  customType: string,
  data: unknown,
): void {
  const entryId = session.sessionManager.appendCustomEntry(customType, data);
  const entry = session.sessionManager.getEntry(entryId);
  if (entry) session._emit?.({ type: "entry_appended", entry });
}

function systemPromptExtensionFactory(
  getSystemPrompt: () => string | undefined,
  getSaddle: () => SessionSaddle | null,
  syncTools: (pi: ExtensionAPI) => void,
  onApi: (pi: ExtensionAPI) => void,
  onToolExecutionEnd: (event: unknown) => void,
) {
  return (pi: ExtensionAPI) => {
    onApi(pi);
    pi.on("before_agent_start", (event: BeforeAgentStartEvent) => {
      // Pi 1.0 的模型可见工具集由会话内部的「工具注册表 + loadout」推导：
      // 每次 prompt 前 `_preparePromptAndToolLoadout()` 会用注册表过滤一次并回写
      // `agent.state.tools`，所以鞍里的工具必须真的进注册表（0.84.x 可直接赋值 state.tools）。
      syncTools(pi);
      return applySaddleSystemPrompt(
        getSystemPrompt(),
        projectSaddlePromptInput(event, getSaddle()),
      );
    });
    pi.on("context", (event: any) => {
      const messages = Array.isArray(event?.messages) ? event.messages : undefined;
      if (!messages) return undefined;
      const normalized = normalizeHistoryMessagesForProvider(messages);
      return normalized === messages ? undefined : { ...event, messages: normalized };
    });
    pi.on("tool_execution_end", (event: any) => {
      onToolExecutionEnd(event);
    });
  };
}

export async function createPiSdkSessionHost(
  options: PiSdkRuntimeOptions,
): Promise<PiRuntimeSessionHost> {
  let pendingSaddle: SessionSaddle | null = null;
  let liveSession: any = null;
  const enteredToolCalls = new Set<string>();
  // 上一次真正写进 Pi 工具注册表的鞍对象；同一个鞍重复 prompt 不重复注册。
  let appliedSaddle: SessionSaddle | null = null;
  // 当前会话对应的 ExtensionAPI（会话每次重建都会由扩展工厂重新给出）。
  let extensionApi: ExtensionAPI | null = null;
  const pendingActions = new Map<
    string,
    { resolve: (result: ActionExecutionResult) => void; reject: (error: Error) => void; sessionGeneration: number }
  >();

  options.transport.onMessage((envelope) => {
    if (!("actionResult" in envelope)) return;
    const pending = pendingActions.get(envelope.requestId);
    if (!pending) return;
    pendingActions.delete(envelope.requestId);
    if (envelope.sessionGeneration !== pending.sessionGeneration) {
      pending.reject(new Error('action result belongs to a replaced session'));
      return;
    }
    pending.resolve(envelope.actionResult);
  });

  const agentDir = resolveAgentDir(options.agentDir);
  const fallbackCwd = resolveRuntimeAnchorCwd(agentDir, options.cwd);
  const fallbackWorkspaceRoot = options.workspaceRoot ?? process.env.SPARKII_WORKSPACE_ROOT ?? fallbackCwd;
  const sessionDir = join(agentDir, "sessions");

  const requireOrigin = (): RuntimeOriginToken => {
    const originToken = currentPromptOriginToken();
    if (!originToken) throw new Error("SDK tool request has no prompt-turn origin");
    return originToken;
  };

  const requestActionFromTool = (request: RuntimeActionRequest) =>
    new Promise<ActionExecutionResult>((resolve, reject) => {
      const originToken = requireOrigin();
      const sessionGeneration = options.transport.sessionGeneration ?? 0;
      pendingActions.set(request.requestId, { resolve, reject, sessionGeneration });
      options.transport.postMessage(runtimeActionEnvelope(request, sessionGeneration, originToken));
    });

  /**
   * 按鞍装配工具定义。Pi 1.0 起工具必须经会话注册表（`customTools` / 扩展 `registerTool`）进入，
   * 直接写 `session.agent.state.tools` 会在下一个 prompt 被 loadout 过滤掉。
   */
  const buildSaddleTools = (saddle: SessionSaddle): ToolDefinition[] => {
    const tools = resolveToolDefinitions(saddle.tools, {
      cwd: saddle.cwd ?? fallbackCwd,
      workspaceRoot: saddle.workspaceRoot ?? fallbackWorkspaceRoot,
      skillsDir: saddle.skillsDir,
      requestAction: requestActionFromTool,
      extraTools: saddle.extraTools,
      recordSessionEntry: (customType, data) => {
        if (liveSession) appendCustomEntryAndEmit(liveSession, customType, data);
      },
      reportToolOutcome: (event) => {
        options.transport.postMessage(toolAuditEnvelope(
          event,
          options.transport.sessionGeneration ?? 0,
          currentPromptOriginToken(),
        ));
      },
    });
    return tools.map((def) => {
      const original = def.execute.bind(def);
      return {
        ...def,
        execute: (toolCallId: string, ...rest: any[]) => {
          enteredToolCalls.add(toolCallId);
          return (original as any)(toolCallId, ...rest);
        },
      } as ToolDefinition;
    });
  };

  /**
   * 把一批工具定义写进当前会话的注册表，并把激活集合**精确**设成这批工具。
   * Pi 1.0 的 `ExtensionAPI.registerTool()` 内部会调用 `refreshTools()` 重建注册表，
   * 因此不需要触碰任何私有字段；`setActiveTools` 负责把旧鞍的工具从模型声明里撤下。
   */
  const registerSaddleTools = (
    pi: ExtensionAPI,
    saddle: SessionSaddle,
    definitions: ToolDefinition[],
  ): void => {
    for (const definition of definitions) pi.registerTool(definition);
    pi.setActiveTools(definitions.map((definition) => definition.name));
    appliedSaddle = saddle;
  };

  /**
   * prompt 路径上的兜底同步（`before_agent_start` 里调用）：换鞍时**立即**同步（不等第一个 prompt），
   * 这样 `get_state` 在 prompt 之前就能反映真实工具面，也不依赖 prompt 路径的时序。
   * 会话重建后 `extensionApi` 会被新的工厂实例替换；若此刻 API 已失效（会话被替换/重载），
   * 退回由下一次 `before_agent_start` 同步。
   *
   * fail closed：鞍里的工具名解析失败（`resolveToolDefinitions` 抛 unknown tool）时，
   * 先把激活集合清空再抛错，绝不把上一个 profile 的工具留在模型可见面上。
   */
  const syncSaddleToolsNow = (): void => {
    if (!extensionApi || !runtime) return;
    const saddle = pendingSaddle;
    if (!saddle) {
      appliedSaddle = null;
      clearExposedTools();
      return;
    }
    if (saddle === appliedSaddle) return;
    let definitions: ToolDefinition[];
    try {
      definitions = buildSaddleTools(saddle);
    } catch (error) {
      appliedSaddle = null;
      clearExposedTools();
      throw error;
    }
    try {
      registerSaddleTools(extensionApi, saddle, definitions);
    } catch (error) {
      // 装不上就必须响：宁可让 configure_session 失败（进程池会摘掉这个槽位），
      // 也不能让会话停在"配置成功但模型看不到工具/还留着上一条会话的工具"的状态。
      appliedSaddle = null;
      clearExposedTools();
      throw error;
    }
  };

  /** 尽力把模型可见工具清空；API 已失效时交给下一次 `before_agent_start` 重新同步。 */
  const clearExposedTools = (): void => {
    try {
      extensionApi?.setActiveTools([]);
    } catch {
      // stale API：下一次 before_agent_start 会重建
    }
  };

  /**
   * 会话被替换（newSession/switchSession/configureSaddle）后，重新把当前鞍的工具装进新会话。
   * 必须先清空 `appliedSaddle`：新会话的注册表是空的、激活集合为空，
   * 若沿用"同鞍跳过"的判断，第一个 prompt 就会带着零工具发出去。
   */
  const applySaddleToCurrentSession = (): void => {
    appliedSaddle = null;
    adaptSession();
    syncSaddleToolsNow();
  };

  /** prompt 前的最后一次核对（`before_agent_start`）：只在该鞍还没生效时才重装。 */
  const syncSaddleToolsOnPrompt = (pi: ExtensionAPI): void => {
    const saddle = pendingSaddle;
    if (!saddle || saddle === appliedSaddle) return;
    registerSaddleTools(pi, saddle, buildSaddleTools(saddle));
  };

  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
  });

  // 每次真正用模型前，让本进程重新读一次 models.json（不联网），
  // 使 baseUrl/服务商等 provider 配置变更能在下一条消息时热生效（与 key 的懒加载口径一致）。
  const syncModelConfig = async (provider: string): Promise<void> => {
    try {
      await modelRuntime.refresh({ providers: [provider], allowNetwork: false });
    } catch {
      // 配置刷新失败时沿用现有 provider 配置，不阻塞主流程
    }
  };

  const createRuntime: CreateAgentSessionRuntimeFactory = async ({
    cwd: effectiveCwd,
    sessionManager,
    sessionStartEvent,
  }) => {
    // 知识检索正文只在本轮内存上下文里；写会话 JSONL 前先剥成元数据。
    // 真错误批量/一次 flush 聚合一条 envelope（不再逐条 IPC 风暴）。
    const pendingPolicyErrors = new Map<string, { code: string; message: string; count: number }>();
    const pendingPolicyDiagnostics = new Map<string, { code: string; severity: "info" | "warn"; message: string; count: number }>();
    let policyFlushScheduled = false;
    const flushPolicyErrors = () => {
      policyFlushScheduled = false;
      if (pendingPolicyErrors.size > 0) {
        const list = [...pendingPolicyErrors.values()];
        pendingPolicyErrors.clear();
        options.transport.postMessage(contentPolicyErrorsEnvelope(
          list,
          options.transport.sessionGeneration ?? 0,
        ));
      }
      if (pendingPolicyDiagnostics.size > 0) {
        const list = [...pendingPolicyDiagnostics.values()];
        pendingPolicyDiagnostics.clear();
        options.transport.postMessage(contentPolicyDiagnosticsEnvelope(
          list,
          options.transport.sessionGeneration ?? 0,
        ));
      }
    };
    const schedulePolicyFlush = () => {
      if (policyFlushScheduled) return;
      policyFlushScheduled = true;
      queueMicrotask(flushPolicyErrors);
    };
    wrapSessionManagerPersistence(sessionManager as unknown as { appendMessage(message: unknown): unknown }, {
      onError: (error) => {
        const key = `${error.code}|${error.message}`;
        const existing = pendingPolicyErrors.get(key);
        if (existing) existing.count += 1;
        else pendingPolicyErrors.set(key, { code: error.code, message: error.message, count: 1 });
        schedulePolicyFlush();
      },
      onDiagnostic: (diagnostic) => {
        const severity = diagnostic.severity === "warn" ? "warn" : "info";
        const key = `${diagnostic.code}|${severity}|${diagnostic.message}`;
        const existing = pendingPolicyDiagnostics.get(key);
        if (existing) existing.count += 1;
        else pendingPolicyDiagnostics.set(key, { code: diagnostic.code, severity, message: diagnostic.message, count: 1 });
        schedulePolicyFlush();
      },
    });
    const saddle = pendingSaddle;
    // 1.0：鞍工具必须在会话创建期进注册表（customTools）。这里**不能**用 `tools` 限定集合：
    // `tools` 会在创建时冻结 `_allowedToolNames`（`agent-session.js` 构造后无更新点），
    // 而工具注册表按它过滤 ⇒ 换鞍时新增的工具名会被静默丢弃、甚至整盘为空。
    // `noTools: "builtin"` 才是正确口径：关掉默认内置工具（read/bash/edit/write）的自动激活，
    // 同时不设白名单，让扩展/自定义工具可注册，激活集合完全由 `setActiveTools()` 决定。
    const saddleTools = saddle ? buildSaddleTools(saddle) : [];
    const services = await createAgentSessionServices({
      cwd: effectiveCwd,
      agentDir,
      modelRuntime,
      settingsManager: createPiSettingsManager(effectiveCwd, agentDir),
      resourceLoaderOptions: {
        // Never load AGENTS.md/CLAUDE.md or project .pi resources from the
        // session cwd (old JSONL files may still carry cwd=apps/desktop).
        noContextFiles: true,
        additionalSkillPaths: saddle?.skillsDir ? [saddle.skillsDir] : options.skillsDir ? [options.skillsDir] : [],
        extensionFactories: [
          systemPromptExtensionFactory(
            () => pendingSaddle?.systemPrompt,
            () => pendingSaddle,
            syncSaddleToolsOnPrompt,
            (api) => {
              extensionApi = api;
            },
            (event) => {
              const auditEvent = handleToolExecutionEnd(event as any, enteredToolCalls);
              if (!auditEvent) return;
              options.transport.postMessage(toolAuditEnvelope(
                auditEvent,
                options.transport.sessionGeneration ?? 0,
                currentPromptOriginToken() ?? undefined,
              ));
            },
          ),
        ],
      },
    });
    let initialModel;
    if (saddle?.model) {
      await syncModelConfig(saddle.model.provider);
      initialModel = modelRuntime.getModel(saddle.model.provider, saddle.model.modelId);
      if (!initialModel) {
        throw new Error(`unknown model ${saddle.model.provider}/${saddle.model.modelId}`);
      }
    }
    const result = await createAgentSessionFromServices({
      services,
      sessionManager,
      sessionStartEvent,
      model: initialModel,
      thinkingLevel: saddle?.thinkingLevel as any,
      customTools: saddleTools,
      noTools: "builtin",
    });
    return {
      ...result,
      services,
      diagnostics: services.diagnostics,
    };
  };

  const runtime = await createAgentSessionRuntime(createRuntime, {
    cwd: fallbackCwd,
    agentDir,
    sessionManager: SessionManager.create(fallbackCwd, sessionDir),
  });

  const runtimeErrorListeners = new Set<(error: PiRuntimeError) => void>();
  let imageCollapseSession: any = null;
  let offImageCollapse: (() => void) | undefined;

  /**
   * 仅本轮：agent_settled 后给本轮 document.read 的页图 toolResult 追加 context_edit
   * 文本占位，使后续轮次/续聊的模型投影不再重发图片；需要时模型可重新调用 document.read。
   * 内存原始 message 与落盘都保留占位/元数据，不保留 base64。
   */
  function collapseDocumentImagesAfterTurn(session: any): void {
    const manager = session?.sessionManager;
    if (!manager || typeof manager.getEntries !== 'function' || typeof manager.appendContextEdit !== 'function') return;
    let entries: any[] = [];
    try { entries = manager.getEntries(); } catch { return; }
    let branchIds: Set<string> | null = null;
    try {
      const branch = typeof manager.getBranch === 'function' ? manager.getBranch() : entries;
      branchIds = new Set((Array.isArray(branch) ? branch : []).map((item: any) => item?.id).filter((id: unknown) => typeof id === 'string'));
    } catch {
      branchIds = null;
    }
    const alreadyEdited = new Set<string>();
    for (const entry of entries) {
      if (entry?.type === 'context_edit' && typeof entry.targetId === 'string') alreadyEdited.add(entry.targetId);
    }
    for (const entry of entries) {
      if (entry?.type !== 'message' || branchIds && !branchIds.has(entry.id)) continue;
      const message = entry.message;
      if (!message || message.role !== 'toolResult') continue;
      const toolName = typeof message.toolName === 'string' ? message.toolName.trim() : '';
      if (toolName !== 'document_read' && toolName !== 'document.read') continue;
      if (!Array.isArray(message.content) || !message.content.some((part: any) => part?.type === 'image')) continue;
      if (alreadyEdited.has(entry.id)) continue;
      try {
        manager.appendContextEdit(entry.id, {
          content: [{ type: 'text', text: DOCUMENT_IMAGE_REDACTED_PLACEHOLDER }],
        });
        alreadyEdited.add(entry.id);
      } catch {
        // Branch may have moved; the disk redaction layer still strips the image.
      }
    }
  }

  function ensureImageCollapseHook(session: any): void {
    if (imageCollapseSession === session) return;
    offImageCollapse?.();
    imageCollapseSession = session;
    offImageCollapse = undefined;
    if (typeof session?.subscribe !== 'function') return;
    try {
      offImageCollapse = session.subscribe((event: any) => {
        if (event?.type !== 'agent_settled') return;
        try { collapseDocumentImagesAfterTurn(session); } catch { /* never break session events */ }
      });
    } catch {
      offImageCollapse = undefined;
    }
  }

  function adaptSession(): PiRuntimeSession {
    const session: any = runtime.session;
    liveSession = session;
    ensureImageCollapseHook(session);
    return {
      prompt: (text, promptOptions) => {
        const originToken = promptOptions?.originToken;
        if (!originToken) return Promise.reject(new Error("prompt originToken is required"));
        return runWithPromptOrigin(originToken, () => startPromptWithoutBlocking(
          session,
          text,
          promptOptions,
          (error) => runtimeErrorListeners.forEach((listener) => listener(error)),
        ));
      },
      steer: (text, images) => session.steer(text, images),
      followUp: (text, images) => session.followUp(text, images),
      clearQueue: async () => clearSessionQueue(session),
      setSteeringMode: async (mode) => {
        session.setSteeringMode(mode);
      },
      setFollowUpMode: async (mode) => {
        session.setFollowUpMode(mode);
      },
      abort: () => session.abort(),
      setModel: async (provider, modelId) => {
        await syncModelConfig(provider);
        const model = modelRuntime.getModel(provider, modelId);
        if (!model) throw new Error(`unknown model ${provider}/${modelId}`);
        await session.setModel(model);
      },
      setAutoRetry: async () => {},
      setAutoCompaction: async () => {},
      setSessionName: async (name) => {
        session.setSessionName(name);
      },
      appendWorkflowEntry: async (customType, data) => {
        appendCustomEntryAndEmit(session, customType, data);
      },
      setApiKey: async (provider, apiKey) => {
        await modelRuntime.setRuntimeApiKey(provider, apiKey);
      },
      removeApiKey: async (provider) => {
        await modelRuntime.removeRuntimeApiKey(provider);
      },
      setThinkingLevel: (level) => {
        session.setThinkingLevel(level);
      },
      getThinkingLevel: () => session.thinkingLevel,
      getAvailableThinkingLevels: () => session.getAvailableThinkingLevels(),
      complete: async (provider, modelId, text, system) => {
        await syncModelConfig(provider);
        const model = modelRuntime.getModel(provider, modelId);
        if (!model) throw new Error(`unknown model ${provider}/${modelId}`);
        const out = await modelRuntime.completeSimple(model, {
          ...(system ? { systemPrompt: system } : {}),
          messages: [{ role: "user", content: text, timestamp: Date.now() }],
        });
        return out.content
          .filter((block): block is { type: "text"; text: string } => block.type === "text")
          .map((block) => block.text)
          .join("");
      },
      listModels: async (provider) => {
        if (provider) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 15_000);
          try {
            const result = await modelRuntime.refresh({
              providers: [provider],
              allowNetwork: true,
              force: true,
              signal: controller.signal,
            });
            if (result.aborted) throw new Error('模型拉取超时');
            const error = result.errors.get(provider);
            if (error) throw error;
          } finally {
            clearTimeout(timer);
          }
        }
        const models = modelRuntime.getModels(provider);
        return models.map((model) => ({
          provider: model.provider ?? provider ?? "",
          modelId: model.id,
          supportsImages: Array.isArray((model as any).input) && (model as any).input.includes('image'),
        }));
      },
      listProviders: async () =>
        modelRuntime.getProviders().map((p) => {
          const provider = p as unknown as { id: string; name: string; baseUrl?: string; auth?: { apiKey?: unknown; oauth?: unknown } };
          return {
            id: provider.id,
            name: provider.name,
            baseUrl: provider.baseUrl ?? '',
            apiKeyAuth: Boolean(provider.auth?.apiKey),
            oauthAuth: Boolean(provider.auth?.oauth),
          };
        }),
      subscribe: (callback) => {
        const onTerminalFailure = (failure: AssistantFailure): void => {
          callback({
            type: "runtime_error",
            message: failure.message,
            command: "prompt",
            code: failure.code,
            errorCode: failure.code,
          });
        };
        const trackFailure = createAssistantFailureTracker(onTerminalFailure);
        return session.subscribe((event: any) => {
          callback(event);
          trackFailure(event);
        });
      },
      onRuntimeError: (callback) => {
        runtimeErrorListeners.add(callback);
        return () => runtimeErrorListeners.delete(callback);
      },
      getMessages: () => session.messages,
      getSessionEntries: () => session.sessionManager.getBranch(),
      getState: () => sessionStateSnapshot(session),
      dispose: () => session.dispose(),
    };
  }

  return {
    current: () => adaptSession(),
    newSession: async () => {
      await runtime.newSession();
      applySaddleToCurrentSession();
    },
    switchSession: async (sessionPath: string) => {
      await runtime.switchSession(sessionPath);
      applySaddleToCurrentSession();
    },
    configureSaddle: async (saddle: SessionSaddle | null) => {
      pendingSaddle = saddle;
      // 换鞍后先做一次立即同步（旧鞍工具留在注册表但不再激活）；`before_agent_start` 还会再核一次。
      applySaddleToCurrentSession();
    },
  };
}
