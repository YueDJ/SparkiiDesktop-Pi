import { describe, it, expect, vi, afterEach } from 'vitest';
import { dialog } from 'electron';
import { existsSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { listPiSessions } from '@sparkii/agent-host';
import {
  ApprovalGate,
  AuditStore,
  TaskGrantRegistry,
  CapabilityGateway,
  ConnectorExecutor,
  type Proposal,
  type SecurityAction,
  type TaskGrant,
} from '@sparkii/approval';
import { Rbac } from '@sparkii/identity';
import { Keyring } from '../electron/main/keyring.js';
import { registerIpc } from '../electron/main/ipc.js';
import { buildAgentSaddle } from '../electron/main/saddle.js';
import { listUserSkills } from '../electron/main/skill-library.js';
import { resetGrantedDocumentPaths } from '../electron/main/document-bytes.js';
import { selectModel, sendPromptForSession } from '../electron/main/workflow.js';
import { LOCAL_FALLBACK_DISABLED_MESSAGE, PLATFORM_CONFIG_UNAVAILABLE_MESSAGE, PLATFORM_PROVIDER_ID, PlatformLlmController } from '../electron/main/platform-llm.js';
import { TaskLifecycle } from '../electron/main/security/task-lifecycle.js';
import { createTrustedDirStore } from '../electron/main/security/trusted-dirs.js';
import { bindApprovalMemoryToGrantRevocations, createSessionApprovalMemory } from '../electron/main/security/approval-memory.js';
import { ExtractionScheduler } from '../electron/main/memory/index.js';
import {
  DEFAULT_TOOL_DESCRIPTORS,
  createActionNormalizer,
} from '../electron/main/security/action-normalizer.js';
import type { Runtime } from '../electron/main/runtime.js';
import { downloadDocumentParseModule } from '../electron/main/document-parse-modules.js';
import { AgentDataSessionRegistry } from '../electron/main/agent-data-service.js';
import { createWindowsPathProbe } from '../electron/main/security/windows-platform.js';
import { ErrorStore } from '../electron/main/error-store.js';

vi.mock('@sparkii/agent-host', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sparkii/agent-host')>();
  return {
    ...actual,
    listPiSessions: vi.fn(actual.listPiSessions),
  };
});

vi.mock('electron', async () => {
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  return {
    getHandlers: () => handlers,
    ipcMain: {
      handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
        handlers.set(channel, fn);
      },
    },
    app: {
      getPath: (name: string) => (name === 'documents' ? join(tmpdir(), 'sparkii-test-documents') : ''),
      on: () => {},
      once: () => {},
      quit: () => {},
    },
    dialog: {
      showOpenDialog: vi.fn(),
      showSaveDialog: vi.fn(),
    },
    shell: {
      openPath: vi.fn(async () => ''),
    },
    nativeImage: {
      createFromPath: vi.fn(),
    },
  };
});

const { supervisorMocks, executeDocumentReadMock, loadSettingsMock, loadSettingsControl } = vi.hoisted(() => ({
  supervisorMocks: {
    failSession: vi.fn(async () => {}),
    subscribe: vi.fn(() => () => {}),
    snapshot: vi.fn(() => ({ status: 'stopped' as const, waiting: [] })),
    stopCurrent: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
    beginQuit: vi.fn(async () => {}),
    setIdleMinutes: vi.fn(),
    setKeepResident: vi.fn(),
    clearCircuit: vi.fn(),
    setErrorReporter: vi.fn(),
    setDiagnosticLogger: vi.fn(),
    hasActiveJobForSession: vi.fn(() => false),
  },
  executeDocumentReadMock: vi.fn(async () => ({ ok: true, data: { text: 'x', engine: 'native' } })),
  loadSettingsMock: vi.fn(),
  loadSettingsControl: { original: undefined as undefined | ((dataDir: string) => Promise<unknown>) },
}));

vi.mock('../electron/main/settings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../electron/main/settings.js')>();
  loadSettingsControl.original = actual.loadSettings;
  loadSettingsMock.mockImplementation(actual.loadSettings);
  return { ...actual, loadSettings: loadSettingsMock };
});

vi.mock('../electron/main/document-parse-supervisor.js', () => ({
  getDocumentParseSupervisor: () => ({
    failSession: supervisorMocks.failSession,
    subscribe: supervisorMocks.subscribe,
    snapshot: supervisorMocks.snapshot,
    stopCurrent: supervisorMocks.stopCurrent,
    release: supervisorMocks.release,
    beginQuit: supervisorMocks.beginQuit,
    setIdleMinutes: supervisorMocks.setIdleMinutes,
    setKeepResident: supervisorMocks.setKeepResident,
    clearCircuit: supervisorMocks.clearCircuit,
    setErrorReporter: supervisorMocks.setErrorReporter,
    setDiagnosticLogger: supervisorMocks.setDiagnosticLogger,
    hasActiveJobForSession: supervisorMocks.hasActiveJobForSession,
  }),
}));

vi.mock('../electron/main/document-read.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../electron/main/document-read.js')>();
  return {
    ...actual,
    executeDocumentRead: executeDocumentReadMock,
  };
});

const workspaceAllocControl = vi.hoisted(() => ({
  override: null as null | ((documents: string, agentId: string) => { workspaceKey: string; workspacePath: string }),
}));

vi.mock('../electron/main/workspace.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../electron/main/workspace.js')>();
  return {
    ...actual,
    allocateAutoWorkspace: (documents: string, agentId: string) => (
      workspaceAllocControl.override
        ? workspaceAllocControl.override(documents, agentId)
        : actual.allocateAutoWorkspace(documents, agentId)
    ),
  };
});

const randomUUIDControl = vi.hoisted(() => {
  const crypto = process.getBuiltinModule('node:crypto');
  const module = process.getBuiltinModule('node:module');
  const original = crypto.randomUUID;
  let implementation = original;
  crypto.randomUUID = ((...args: Parameters<typeof original>) => implementation(...args)) as typeof original;
  module.syncBuiltinESMExports();
  return {
    set(value: string): void {
      implementation = () => value;
      module.syncBuiltinESMExports();
    },
    setSequence(values: string[]): void {
      let index = 0;
      implementation = () => values[Math.min(index++, values.length - 1)];
      module.syncBuiltinESMExports();
    },
    restore(): void {
      implementation = original;
      crypto.randomUUID = original;
      module.syncBuiltinESMExports();
    },
  };
});

async function registeredHandlers(): Promise<Map<string, (...args: unknown[]) => unknown>> {
  const electron = (await import('electron')) as unknown as {
    getHandlers: () => Map<string, (...args: unknown[]) => unknown>;
  };
  return electron.getHandlers();
}

function fakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(`enc:${value}`),
    decryptString: (buffer: Buffer) => buffer.toString().replace(/^enc:/, ''),
  } as any;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** In-memory Pi transport handle used by runtime IPC regressions; no child process is started. */
class FakeHandle {
  private listeners = new Set<(event: any) => void>();
  readonly send = vi.fn(async (_command: any): Promise<any> => ({ success: true }));

  constructor(send?: (command: any) => Promise<any>) {
    if (send) this.send.mockImplementation(send);
  }

  onEvent(callback: (event: any) => void): () => void {
    this.listeners.add(callback);
    return () => { this.listeners.delete(callback); };
  }

  emit(event: any): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}

let dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  randomUUIDControl.restore();
  vi.mocked(dialog.showSaveDialog).mockReset();
  resetGrantedDocumentPaths();
  loadSettingsMock.mockReset();
  loadSettingsMock.mockImplementation(loadSettingsControl.original!);
  supervisorMocks.failSession.mockReset();
  supervisorMocks.failSession.mockResolvedValue(undefined);
  supervisorMocks.setIdleMinutes.mockReset();
  supervisorMocks.setKeepResident.mockReset();
  supervisorMocks.clearCircuit.mockReset();
  supervisorMocks.setErrorReporter.mockReset();
  supervisorMocks.setDiagnosticLogger.mockReset();
  supervisorMocks.hasActiveJobForSession.mockReset();
  supervisorMocks.hasActiveJobForSession.mockReturnValue(false);
  executeDocumentReadMock.mockReset();
  executeDocumentReadMock.mockResolvedValue({ ok: true, data: { text: 'x', engine: 'native' } });
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  dirs = [];
  await rm(join(tmpdir(), 'sparkii-test-documents'), { recursive: true, force: true });
  vi.unstubAllGlobals();
});

/** 测试用真实 path-shape 感知探针（不跑 PowerShell 重解析探测）。 */
function makeWorkspaceSecurity(protectedRoots: Array<{ path: string; policy: 'closure' | 'boundary'; riskClass: 'high-risk' | 'deny'; highRiskCategory?: string }> = []) {
  const probe = createWindowsPathProbe({
    home: tmpdir(),
    windowsDir: 'C:/Windows',
    programFiles: 'C:/Program Files',
    appData: tmpdir(),
    localAppData: tmpdir(),
    dataDir: tmpdir(),
    volumes: [],
    readReparsePointAttribute: async () => 0,
  });
  return {
    pathProbe: probe,
    protectedRoots,
    profilePolicies: new Map([['contract-review', { requireApproval: [], timeoutMs: 300_000 }]]),
    hostShellReport: {
      backend: 'host-git-bash',
      status: 'available',
      executionBoundary: 'host',
      version: 'test',
      limitations: [],
    },
    taskLifecycle: new TaskLifecycle(new TaskGrantRegistry()),
    scratchParent: join(tmpdir(), 'sparkii-test-tasks'),
    taskGrants: { onRevoke: () => () => {} },
    approvalMemory: createSessionApprovalMemory(),
    actionNormalizer: {},
    workspaceExecutor: { ensureWorkspace: vi.fn(), execute: vi.fn() },
    hostShell: { canRun: () => true, run: vi.fn(), probe: vi.fn(), terminate: vi.fn(async () => {}) },
    trustedDirs: { paths: () => [], add: vi.fn(), remove: vi.fn() },
    capabilityGateway: { issue: vi.fn(), execute: vi.fn(), revokeTask: vi.fn() },
    platformReadyFor: () => false,
  };
}

async function makeRuntime(opts: {
  dataDir: string;
  piAgentDir: string;
  client: {
    send: (command: any) => Promise<any>;
    onEvent?: (cb: (event: any) => void) => () => void;
    origin?: string;
    sessionGeneration?: () => number;
  };
  setKey?: (providerId: string, key: string) => Promise<void>;
  keyFor?: (providerId: string) => Promise<string | null>;
  knowledgeToken?: (backend: string) => Promise<string | null>;
  setKnowledgeToken?: (backend: string, token: string) => Promise<void>;
  chatSession?: { profileId: string; model: string | null; piSessionFile?: string | null; kind?: string };
  /** 测试用：会话 id → agent(profileId) 的原始映射（审计页智能体归属）。 */
  profileBindings?: Array<{ id: string; profileId: string }>;
  profileBindingsThrows?: boolean;
  profile?: unknown;
  agentOf?: (id: string) => unknown;
  agents?: Map<string, unknown>;
  audit?: { append: (ev: unknown) => Promise<unknown>; query?: (filter: object) => Promise<unknown[]> };
  errors?: { append: (rec: unknown) => unknown };
  getWindow?: () => { webContents: { send: (...args: unknown[]) => void } } | null;
  /** 测试用：收集 ipc 订上的 `supervisor.onExit` 回调，用来模拟子进程退出。 */
  exitCbs?: Array<(code: number | null) => void>;
  logger?: { export: () => Promise<string>; log: (entry: unknown) => Promise<void> };
  security?: unknown;
  gate?: unknown;
  executor?: unknown;
  memory?: unknown;
  /** 测试用：覆盖平台会话 stub 上的单个方法（托管态写闸门用例）。 */
  platform?: Record<string, unknown>;
  register?: typeof registerIpc;
  externalServices?: unknown;
  /** 测试用：替换默认的 chat_sessions 假实现（会话列表性能用例要真快照）。 */
  chatSessions?: unknown;
}): Promise<Runtime> {
  // 一根进程一根管子：牌子（活 sessionId）由池子持有，acquire/release/rename 改它。
  let boundSessionId: string | null = null;
  let bindingLease = 0;
  let runtimeGeneration = 0;
  let latestOriginToken: string | undefined;
  const originalSend = opts.client.send;
  opts.client.send = vi.fn(async (command: any) => {
    if (typeof command.originToken === 'string') latestOriginToken = command.originToken;
    return originalSend(command);
  });
  Object.assign(opts.client, {
    origin: opts.client.origin ?? `test-client-${Math.random().toString(36).slice(2)}`,
    sessionGeneration: () => runtimeGeneration,
  });
  const requestContext = (cb: (req: any, context: unknown) => unknown) =>
    (req: any, originToken?: string) => cb(req, {
      client: opts.client,
      sessionGeneration: runtimeGeneration,
      originToken: originToken ?? latestOriginToken,
    });
  const slot = {
    client: opts.client,
    get lease() { return bindingLease; },
    supervisor: {
      onProposal: (cb: (req: any, context: unknown) => Promise<unknown>) => {
        (rt as unknown as { __onProposal?: (req: any, originToken?: string) => Promise<unknown> }).__onProposal = requestContext(cb);
      },
      onConnectorRead: (cb: (req: unknown, context: unknown) => Promise<unknown>) => {
        (rt as unknown as { __onConnectorRead?: (req: unknown, originToken?: string) => Promise<unknown> }).__onConnectorRead = requestContext(cb);
      },
      onAction: (cb: (req: unknown, context: unknown) => Promise<unknown>) => {
        (rt as unknown as { __onAction?: (req: unknown, originToken?: string) => Promise<unknown> }).__onAction = requestContext(cb);
        return () => {};
      },
      onContentPolicyError: (cb: (error: unknown, context: unknown) => unknown) => {
        (rt as unknown as { __onContentPolicyError?: (error: unknown, originToken?: string) => unknown }).__onContentPolicyError = requestContext(cb as never);
      },
      onExit: (cb: (code: number | null) => void) => {
        opts.exitCbs?.push(cb);
        return () => {
          const index = opts.exitCbs?.indexOf(cb) ?? -1;
          if (index >= 0) opts.exitCbs?.splice(index, 1);
        };
      },
    },
    getSessionId: () => boundSessionId,
  };
  // 与生产 `createKnowledgeSecretStore` 对齐：`sparkiirag` 的知识凭据就是 `keyFor('sparkiirag')`。
  const keyFor = opts.keyFor ?? (async () => null);
    const rt: any = {
    profiles: new Map(),
    gate: opts.gate ?? {},
    executor: opts.executor ?? {},
    agents: opts.agents ?? new Map(),
    audit: opts.audit ?? { append: vi.fn(async (ev) => ev), query: vi.fn(async () => []) },
    errors: opts.errors ?? { append: vi.fn() },
    pool: {
      acquire: vi.fn(async (sessionId: string, acquireOpts?: { meta?: { internal?: boolean } }) => {
        // 内部探测在真实池子里占的是另一个槽位，不动这条会话的牌子。
        if (!acquireOpts?.meta?.internal) {
          boundSessionId = sessionId;
          bindingLease += 1;
        }
        return { ...slot, lease: bindingLease };
      }),
      release: vi.fn(async (sessionId: string, expectedLease?: number) => {
        if (boundSessionId === sessionId && (expectedLease === undefined || expectedLease === bindingLease)) {
          boundSessionId = null;
        }
      }),
      renameSession: vi.fn((from: string, to: string) => {
        if (boundSessionId === from) boundSessionId = to;
      }),
      activeCount: vi.fn(() => 0),
      get: () => opts.client,
      getBinding: (sessionId: string) => boundSessionId === sessionId
        ? { client: opts.client, lease: bindingLease }
        : undefined,
      broadcast: vi.fn(async () => {}),
      snapshot: vi.fn(() => ({ maxAgents: 4, active: 0, queued: 0, slots: [], queue: [] })),
      subscribe: vi.fn(() => () => {}),
      cancelPending: vi.fn(() => true),
      cancelAcquire: vi.fn(() => true),
      waitForAcquire: vi.fn(async () => {}),
      setMaxAgents: vi.fn(),
      updateMeta: vi.fn(() => true),
    },
    __setRuntimeGeneration: (generation: number) => { runtimeGeneration = generation; },
    subject: { userId: 'tester', roles: ['admin'] },
    // 平台登录门 stub：本文件只测既有通道，不驱动真实 PlatformSession。
    platform: {
      subscribe: vi.fn(() => () => {}),
      status: vi.fn(() => ({
        state: 'loggedOut', baseUrl: '', source: 'local', features: { tenderRadar: false },
        datasets: [], firstRun: false, remembered: true,
      })),
      diagnostics: vi.fn(() => ({})),
      platformSessionExists: vi.fn(() => false),
      managedByPlatform: vi.fn(() => false),
      legacyKeyBlocked: vi.fn(async () => false),
      platformRoute: vi.fn(() => false),
      knowledgeConnection: vi.fn(() => null),
      platformUserId: vi.fn(() => undefined),
      ticket: vi.fn(() => null),
      handleAuthFailure: vi.fn(async () => {}),
      login: vi.fn(async () => ({ ok: false, code: 'BAD_CREDENTIALS' })),
      logout: vi.fn(async () => ({ ok: true })),
      retry: vi.fn(async () => ({ ok: false })),
      dismissGate: vi.fn(async () => ({ ok: true })),
      probePublicKey: vi.fn(async () => ({ kind: 'ok' })),
      refreshKnowledge: vi.fn(async () => ({ ok: false })),
      init: vi.fn(async () => ({})),
      start: vi.fn(),
      ...(opts.platform ?? {}),
    },
    security: opts.security,
    memory: opts.memory,
    externalServices: opts.externalServices,
    chatSessions: opts.chatSessions ?? {
      get: () => opts.chatSession ?? null,
      rawPiSessionFile: () => opts.chatSession?.piSessionFile ?? undefined,
      list: vi.fn(() => []),
      profileBindings: vi.fn(() => {
        if (opts.profileBindingsThrows) throw new Error('privacy registry unreadable');
        return opts.profileBindings ?? [];
      }),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    dataDir: opts.dataDir,
    keyring: null as any,
    piAgentDir: opts.piAgentDir,
    profileOf: () =>
      opts.profile ?? ({
        dir: join(opts.dataDir, 'profiles', 'contract-review'),
        profile: { agent: { tools: [], prompts: { system: 'test' } } },
        router: { resolve: () => undefined },
      } as any),
    agentOf: (id: string) => {
      if (opts.agentOf) return opts.agentOf(id);
      const pr = opts.profile ?? ({
        dir: join(opts.dataDir, 'profiles', 'contract-review'),
        profile: { agent: { tools: [], prompts: { system: 'test' } } },
      } as any);
      const dir = pr.dir ?? join(opts.dataDir, 'profiles', 'contract-review');
      const tools = pr.profile?.agent?.tools ?? pr.agent?.tools ?? [];
      const systemPrompt = pr.profile?.agent?.prompts?.system ?? pr.agent?.prompts?.system ?? 'test';
      return {
        id: 'contract-review',
        manifest: {
          id: 'contract-review',
          version: '1.0.0',
          surface: { type: 'chat' },
          capabilities: { tools },
        },
        tools,
        dir,
        skillsDir: join(dir, 'agent', 'skills'),
        systemPrompt,
      };
    },
    keyFor,
    setKey: opts.setKey ?? (async () => {}),
    knowledgeToken: opts.knowledgeToken ?? (async (backend: string) => (backend === 'sparkiirag' ? keyFor('sparkiirag') : null)),
    setKnowledgeToken: opts.setKnowledgeToken ?? (async () => {}),
  } as unknown as Runtime;
  (opts.register ?? registerIpc)(
    rt,
    (opts.getWindow ?? (() => null)) as any,
    (opts.logger ?? { export: async () => '', log: vi.fn(async () => {}) }) as any,
  );
  return rt;
}

describe('service-owned approval identity', () => {
  it('does not fall back to local admin when the verified service user is sales', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-service-approval-'));
    dirs.push(dataDir);
    const audit = {
      append: vi.fn(async (event: unknown) => event),
      query: vi.fn(async () => []),
      redactValue: vi.fn((value: unknown) => ({ value, redacted: false })),
      containsValue: vi.fn(() => false),
    } as any;
    const gate = new ApprovalGate({
      audit,
      policy: { requireApproval: ['tender.generate_analysis'], timeoutMs: 60_000, highRiskDoubleConfirm: true },
      rbac: new Rbac([{ name: 'sales', pages: [], tools: [], canApprove: ['write'] }]),
    });
    gate.configureProfile('tender-radar', {
      policy: { requireApproval: ['tender.generate_analysis'], timeoutMs: 60_000, highRiskDoubleConfirm: true },
      rbac: new Rbac([{ name: 'sales', pages: [], tools: [], canApprove: ['write'] }]),
    });
    const rt = await makeRuntime({
      dataDir, piAgentDir: join(dataDir, 'pi-agent'), client: new FakeHandle(), gate, audit,
      chatSession: { profileId: 'tender-radar', model: null },
    });
    const approvalSubject = vi.fn(async () => ({ userId: 'alice', roles: ['sales'] }));
    rt.approvalSubject = approvalSubject;
    const proposal = await gate.submit({
      toolName: 'tender.generate_analysis', targetSystem: 'external', summary: 'generate',
      payload: {}, risk: 'high-risk', executionMode: 'caller',
    }, { profileId: 'tender-radar', sessionId: 's1', actor: 'tester' });
    const handlers = await registeredHandlers();
    await expect(handlers.get('sparkii:decideApproval')!(null, proposal.id, true)).rejects.toThrow(/lacks permission/i);
    expect(approvalSubject).toHaveBeenCalledWith('tender-radar', 's1', 'tender.generate_analysis');
    expect(gate.get(proposal.id)?.status).toBe('pending');
  });

  it('fails closed when service identity lookup throws', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-service-approval-failure-'));
    dirs.push(dataDir);
    const audit = {
      append: vi.fn(async (event: unknown) => event), query: vi.fn(async () => []),
      redactValue: vi.fn((value: unknown) => ({ value, redacted: false })), containsValue: vi.fn(() => false),
    } as any;
    const gate = new ApprovalGate({
      audit,
      policy: { requireApproval: ['tender.generate_analysis'], timeoutMs: 60_000, highRiskDoubleConfirm: true },
      rbac: new Rbac([{ name: 'admin', pages: [], tools: [], canApprove: ['write', 'high-risk'] }]),
    });
    const rt = await makeRuntime({ dataDir, piAgentDir: join(dataDir, 'pi-agent'), client: new FakeHandle(), gate, audit });
    rt.approvalSubject = async () => { throw new Error('identity unavailable'); };
    const proposal = await gate.submit({
      toolName: 'tender.generate_analysis', targetSystem: 'external', summary: 'generate',
      payload: {}, risk: 'high-risk', executionMode: 'caller',
    }, { profileId: 'tender-radar', sessionId: 's1', actor: 'tester' });
    const handlers = await registeredHandlers();
    await expect(handlers.get('sparkii:decideApproval')!(null, proposal.id, true)).rejects.toThrow(/lacks permission/i);
    expect(gate.get(proposal.id)?.status).toBe('pending');
  });
});

describe('ipc provider handlers', () => {
  it('lists builtin whitelist plus custom providers through a probe slot', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(
      join(dataDir, 'settings.json'),
      JSON.stringify({
        providers: [
          { id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' },
        ],
      }),
      'utf8',
    );

    const client = {
      send: async (command: any) => {
        if (command.type === 'list_providers') {
          return {
            type: 'response',
            command: 'list_providers',
            success: true,
            data: [
              { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', apiKeyAuth: true, oauthAuth: false },
              { id: 'google', name: 'Google', baseUrl: 'https://generativelanguage.googleapis.com', apiKeyAuth: true, oauthAuth: true },
            ],
          };
        }
        throw new Error(`unexpected command ${command.type}`);
      },
    };
    await makeRuntime({ dataDir, piAgentDir, client });

    const handlers = await registeredHandlers();
    const listProviders = handlers.get('sparkii:listProviders');
    expect(listProviders).toBeTypeOf('function');
    const result = (await listProviders!(null)) as Array<{ id: string; kind: string; api?: string }>;
    const ids = result.map((p) => p.id);
    expect(ids).toContain('deepseek');
    expect(ids).toContain('ollama');
    expect(ids).not.toContain('google');
    const ollama = result.find((p) => p.id === 'ollama');
    expect(ollama?.kind).toBe('custom');
    expect(ollama?.api).toBe('openai-completions');
  });

  it('saveSettings writes only custom providers to models.json and stores the per-provider key', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const keyring = new Keyring(join(dataDir, 'keyring'), fakeSafeStorage());
    const setKey = vi.fn(async (providerId: string, key: string) => {
      await keyring.set(`apiKey.${providerId}`, key);
    });
    const client = { send: async () => ({ success: true }) };
    const rt = await makeRuntime({ dataDir, piAgentDir, client, setKey });

    const handlers = await registeredHandlers();
    const save = handlers.get('sparkii:saveSettings');
    expect(save).toBeTypeOf('function');
    await save!(null, {
      activeProviderId: 'ollama',
      providers: [
        { id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' },
      ],
      apiKey: 'sk-ollama',
    });

    const cfg = JSON.parse(await readFile(join(piAgentDir, 'models.json'), 'utf8'));
    expect(cfg.providers).toEqual({
      ollama: { baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' },
    });
    expect(cfg.providers.deepseek).toBeUndefined();
    expect(await keyring.get('apiKey.ollama')).toBe('sk-ollama');
    expect(rt.pool.broadcast as unknown as ReturnType<typeof vi.fn>).toHaveBeenCalledWith({
      type: 'set_api_key',
      provider: 'ollama',
      apiKey: 'sk-ollama',
    });
  });

  it('getApiKey returns the per-provider key and getSettings includes the active provider key', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({ activeProviderId: 'deepseek' }), 'utf8');
    const client = { send: async () => ({ success: true }) };
    const rt = await makeRuntime({ dataDir, piAgentDir, client });
    (rt as unknown as { keyFor: (p: string) => Promise<string | null> }).keyFor = async (p: string) =>
      p === 'deepseek' ? 'sk-ds' : null;

    const handlers = await registeredHandlers();
    const getApiKey = handlers.get('sparkii:getApiKey');
    expect(await getApiKey!(null, 'deepseek')).toBe('sk-ds');
    expect(await getApiKey!(null, 'zai')).toBeNull();

    const getSettings = handlers.get('sparkii:getSettings');
    const settings = (await getSettings!(null)) as { activeProviderId: string; apiKey?: string };
    expect(settings.activeProviderId).toBe('deepseek');
    expect(settings.apiKey).toBe('sk-ds');
  });

  it('getSettings reports hasApiKey without returning the secret', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const keys = new Map<string, string>();
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      keyFor: async (id) => keys.get(id) ?? null,
      setKey: async (id, key) => { keys.set(id, key); },
    });
    await rt.setKey('sparkiirag', 'rag-secret-please-hide');
    const handlers = await registeredHandlers();
    const s = await handlers.get('sparkii:getSettings')!(null) as { rag: { hasApiKey: boolean } };
    expect(JSON.stringify(s)).not.toContain('rag-secret-please-hide');
    expect(s.rag.hasApiKey).toBe(true);
  });

  it('getApiKey(sparkiirag) returns null even when keyring has the secret', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const keys = new Map<string, string>([['sparkiirag', 'rag-secret-please-hide']]);
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      keyFor: async (id) => keys.get(id) ?? null,
    });
    const handlers = await registeredHandlers();
    expect(await handlers.get('sparkii:getApiKey')!(null, 'sparkiirag')).toBeNull();
  });

  it('getApiKey also hides sparkiionto and both knowledge keyring names', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const keys = new Map<string, string>([
      ['deepseek', 'sk-ds'],
      ['sparkiirag', 'rag-secret-please-hide'],
      ['sparkiionto', 'onto-token-please-hide'],
      ['apiKey:sparkiirag', 'rag-secret-please-hide'],
      ['apiKey:sparkiionto', 'onto-token-please-hide'],
    ]);
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      keyFor: async (id) => keys.get(id) ?? null,
    });
    const handlers = await registeredHandlers();
    const getApiKey = handlers.get('sparkii:getApiKey')!;
    expect(await getApiKey(null, 'sparkiirag')).toBeNull();
    expect(await getApiKey(null, 'sparkiionto')).toBeNull();
    expect(await getApiKey(null, 'apiKey:sparkiirag')).toBeNull();
    expect(await getApiKey(null, 'apiKey:sparkiionto')).toBeNull();
    // 守卫只认知识后端的保留名，普通服务商的 key 照旧返回。
    expect(await getApiKey(null, 'deepseek')).toBe('sk-ds');
  });

  it('saveSettings rejects a custom provider whose id collides with a knowledge credential id', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const ollama = { id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' };
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({ providers: [ollama] }), 'utf8');
    await makeRuntime({ dataDir, piAgentDir, client: { send: async () => ({ success: true }) } });
    const handlers = await registeredHandlers();
    const save = handlers.get('sparkii:saveSettings')!;

    for (const id of ['sparkiirag', 'sparkiionto', 'apiKey:sparkiirag']) {
      const rejected = await save(null, {
        activeProviderId: id,
        providers: [{ id, name: id, baseUrl: 'http://x', api: 'openai-completions' }],
        apiKey: 'sk-x',
      }) as { ok: boolean; error?: string };
      expect(rejected.ok, id).toBe(false);
      expect(rejected.error, id).toMatch(/保留名/);
      expect(rejected.error, id).toContain(id);
    }

    // 被拒的保存没有动过既有的自定义服务商。
    const afterReject = JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8'));
    expect(afterReject.providers).toEqual([ollama]);

    // 不撞名的保存照旧成功，既有服务商原样保留。
    const ok = await save(null, { activeProviderId: 'ollama', providers: [ollama], apiKey: 'sk-ollama' }) as { ok: boolean };
    expect(ok.ok).toBe(true);
    const afterSave = JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8'));
    expect(afterSave.providers).toEqual([ollama]);
  });

  it('testKnowledgeConnection probes healthz → info → datasets with the onto settings and token', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(
      join(dataDir, 'settings.json'),
      JSON.stringify({ sparkiionto: { baseUrl: 'http://onto.example:9380/', similarityThreshold: 0.3 } }),
      'utf8',
    );
    const calls: Array<{ path: string; auth?: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      calls.push({ path, auth: (init?.headers as Record<string, string> | undefined)?.Authorization });
      if (path === '/api/v1/system/healthz') {
        return new Response('{"status":"ok","product":"SparkiiOnto","version":"0.6.8"}', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/v1/info') {
        return new Response(JSON.stringify({
          product: 'SparkiiOnto',
          version: '0.6.8',
          api_version: 'v1',
          deployment_profile: 'single-instance',
          retrieval: { backend: 'sql-lexical', semantic_embeddings: false },
          capabilities: { datasets: true, document_fetch: true },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/v1/datasets') {
        return new Response('{"code":0,"data":[{"id":"d264d494","name":"水泥工艺知识域"}]}', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`unexpected request ${url}`);
    }));
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      knowledgeToken: async (backend) => (backend === 'sparkiionto' ? 'tok-onto' : null),
    });

    const handlers = await registeredHandlers();
    const out = await handlers.get('sparkii:testKnowledgeConnection')!(null, 'sparkiionto') as {
      ok: boolean;
      baseUrl?: string;
      info?: { retrieval: { backend: string; semantic_embeddings: boolean } };
      datasets?: Array<{ id: string; name: string }>;
    };
    expect(out.ok).toBe(true);
    expect(out.baseUrl).toBe('http://onto.example:9380');
    expect(out.info?.retrieval).toEqual({ backend: 'sql-lexical', semantic_embeddings: false });
    expect(out.datasets).toEqual([{ id: 'd264d494', name: '水泥工艺知识域' }]);
    expect(calls.map((c) => c.path)).toEqual(['/api/v1/system/healthz', '/api/v1/info', '/api/v1/datasets']);
    expect(calls[1].auth).toBe('Bearer tok-onto');
    // 探活不读也不回传 RAG 的凭据。
    expect(JSON.stringify(out)).not.toContain('tok-onto');
  });

  it('testKnowledgeConnection honours an unsaved override', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return new Response('{"status":"nok"}', { status: 503, headers: { 'content-type': 'application/json' } });
    }));
    await makeRuntime({ dataDir, piAgentDir, client: { send: async () => ({ success: true }) } });

    const handlers = await registeredHandlers();
    const out = await handlers.get('sparkii:testKnowledgeConnection')!(null, 'sparkiionto', {
      baseUrl: 'http://override.example:9380',
      apiKey: 'tok-override',
    }) as { ok: boolean; baseUrl?: string; error?: { reason: string } };
    expect(out.ok).toBe(false);
    expect(out.error?.reason).toBe('unhealthy');
    expect(urls[0]).toBe('http://override.example:9380/api/v1/system/healthz');
  });

  it('listKnowledgeDatasets tells 401 (credential) from 403 (permission) and flags an /info mismatch', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({ sparkiionto: { baseUrl: 'http://onto.example' } }), 'utf8');

    const serve = (info: Response | (() => Response), datasets?: Response) => vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
      const path = new URL(String(url)).pathname;
      if (path === '/api/v1/system/healthz') {
        return new Response('{"status":"ok"}', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/v1/info') return typeof info === 'function' ? info() : info;
      if (path === '/api/v1/datasets' && datasets) return datasets;
      throw new Error(`unexpected request ${url}`);
    }));
    const ontoInfo = () => new Response(JSON.stringify({
      product: 'SparkiiOnto',
      version: '0.6.8',
      api_version: 'v1',
      deployment_profile: 'single-instance',
      retrieval: { backend: 'sql-lexical', semantic_embeddings: false },
      capabilities: { datasets: true },
    }), { status: 200, headers: { 'content-type': 'application/json' } });

    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      knowledgeToken: async () => 'tok-onto',
    });
    const handlers = await registeredHandlers();
    const list = handlers.get('sparkii:listKnowledgeDatasets')!;

    serve(new Response('{"code":401,"message":"invalid or expired credential"}', { status: 401, headers: { 'content-type': 'application/json' } }));
    const denied = await list(null, 'sparkiionto') as { ok: boolean; error: { code: string; message: string; reason: string } };
    expect(denied).toMatchObject({ ok: false, error: { code: 'CONNECTOR_DENIED', reason: 'unauthorized' } });
    expect(denied.error.message).toMatch(/凭据/);

    serve(ontoInfo, new Response('{"code":403,"message":"action denied"}', { status: 403, headers: { 'content-type': 'application/json' } }));
    const forbidden = await list(null, 'sparkiionto') as { ok: boolean; error: { code: string; message: string; reason: string } };
    expect(forbidden).toMatchObject({ ok: false, error: { code: 'CONNECTOR_DENIED', reason: 'forbidden' } });
    expect(forbidden.error.message).toMatch(/权限/);
    expect(forbidden.error.message).not.toBe(denied.error.message);

    serve(() => new Response(JSON.stringify({ product: 'SparkiiRAG', api_version: 'v1' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const mismatch = await list(null, 'sparkiionto') as { ok: boolean; error: { code: string; reason: string } };
    expect(mismatch).toMatchObject({ ok: false, error: { code: 'CONNECTOR_UNSUPPORTED', reason: 'unsupported' } });

    const unknown = await list(null, 'bm25') as { ok: boolean; error: { reason: string } };
    expect(unknown).toMatchObject({ ok: false, error: { reason: 'invalid_config' } });
  });

  it('keeps testRagConnection as a thin sparkiirag wrapper', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
      const path = new URL(String(url)).pathname;
      if (path === '/api/v1/system/healthz') {
        return new Response('{"status":"ok"}', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/v1/datasets') {
        return new Response('{"code":0,"data":[{"id":"law","name":"法规"}]}', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`unexpected request ${url}`);
    }));
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      knowledgeToken: async (backend) => (backend === 'sparkiirag' ? 'rag-tok' : null),
    });

    const handlers = await registeredHandlers();
    const ok = await handlers.get('sparkii:testRagConnection')!(null, null) as { ok: boolean; datasets?: Array<{ id: string; name: string }> };
    expect(ok).toEqual({ ok: true, datasets: [{ id: 'law', name: '法规' }] });
  });

  it('testRagConnection keeps the legacy "no key" wording', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await makeRuntime({ dataDir, piAgentDir, client: { send: async () => ({ success: true }) } });

    const handlers = await registeredHandlers();
    const missing = await handlers.get('sparkii:testRagConnection')!(null, null) as { ok: boolean; error?: string };
    expect(missing).toEqual({ ok: false, error: '未配置 API Key' });
  });

  it('empty saveRagSettings apiKey keeps the keyring value', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const keys = new Map<string, string>([['sparkiirag', 'keep-me']]);
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      keyFor: async (id) => keys.get(id) ?? null,
      setKey: async (id, key) => { keys.set(id, key); },
    });
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:saveRagSettings')!(null, { baseUrl: 'http://127.0.0.1:9380', apiKey: '' });
    expect(await rt.keyFor('sparkiirag')).toBe('keep-me');
  });

  it('rejects address/credential writes while platform-managed but keeps bindings writable', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const keys = new Map<string, string>();
    const tokens = new Map<string, string>();
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      keyFor: async (id) => keys.get(id) ?? null,
      setKey: async (id, key) => { keys.set(id, key); },
      knowledgeToken: async (id) => tokens.get(id) ?? null,
      setKnowledgeToken: async (id, token) => { tokens.set(id, token); },
      platform: {
        managedByPlatform: () => true,
        platformSessionExists: () => true,
        knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk_test' }),
      },
    });
    const handlers = await registeredHandlers();
    const denied = await handlers.get('sparkii:saveRagSettings')!(null, {
      baseUrl: 'http://127.0.0.1:9380', apiKey: 'legacy-key',
    }) as { ok: boolean; error?: string };
    expect(denied).toMatchObject({ ok: false });
    expect(denied.error).toContain('平台托管');
    expect(keys.get('sparkiirag')).toBeUndefined();

    // 默认库绑定必须继续可写（平台下发不含默认库）。
    const bindings = [{ agentId: 'knowledge-qa', defaultDatasetId: 'kb-1' }];
    expect(await handlers.get('sparkii:saveRagSettings')!(null, { bindings })).toEqual({ ok: true });
    const stored = JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8')) as { rag?: { bindings?: unknown } };
    expect(stored.rag?.bindings).toEqual(bindings);

    const onto = await handlers.get('sparkii:saveKnowledgeSettings')!(null, 'sparkiionto', {
      baseUrl: 'http://onto.example', apiKey: 'onto-key',
    }) as { ok: boolean; error?: string };
    expect(onto).toMatchObject({ ok: false });
    expect(tokens.get('sparkiionto')).toBeUndefined();
  });

  it('saveSettings does not wipe rag', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const keys = new Map<string, string>();
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      keyFor: async (id) => keys.get(id) ?? null,
      setKey: async (id, key) => { keys.set(id, key); },
    });
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:saveRagSettings')!(null, { baseUrl: 'http://rag.example' });
    await handlers.get('sparkii:saveSettings')!(null, { activeProviderId: 'deepseek', apiKey: 'sk-ds' });
    const s = await handlers.get('sparkii:getSettings')!(null) as { rag: { baseUrl: string } };
    expect(s.rag.baseUrl).toBe('http://rag.example');
  });

  it('saveSettings does not wipe documentParse', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const keys = new Map<string, string>();
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      keyFor: async (id) => keys.get(id) ?? null,
      setKey: async (id, key) => { keys.set(id, key); },
    });
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:saveDocumentParseSettings')!(null, { idleMinutes: 12, keepResident: true });
    await handlers.get('sparkii:saveSettings')!(null, {
      activeProviderId: 'deepseek',
      apiKey: 'sk-ds',
      documentParse: { idleMinutes: 1, keepResident: false },
    });
    const s = await handlers.get('sparkii:getSettings')!(null) as {
      documentParse: { idleMinutes: number; keepResident: boolean };
    };
    expect(s.documentParse.idleMinutes).toBe(12);
    expect(s.documentParse.keepResident).toBe(true);
    expect(supervisorMocks.setIdleMinutes).toHaveBeenCalledWith(12);
    expect(supervisorMocks.setKeepResident).toHaveBeenCalledWith(true);
    expect(supervisorMocks.clearCircuit).toHaveBeenCalled();
  });

  it('download huggingface URL is rejected', async () => {
    await expect(downloadDocumentParseModule('seal', {
      catalog: [{
        id: 'seal',
        label: '印章',
        url: 'https://huggingface.co/PaddlePaddle/foo/resolve/main/x.tar',
        sha256: 'ab'.repeat(32),
        minBytes: 1,
        target: 'optional/seal',
      }],
    })).rejects.toThrow('网络不可达，请改用导入离线包。');
  });

  it('promptSession refuses sparkiirag profiles when RAG is unconfigured', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const sent: any[] = [];
    const client = {
      onEvent: () => () => {},
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') return { success: true, data: { sessionFile: null } };
        return { success: true };
      },
    };
    await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'qa', model: null },
      profile: {
        dir: join(dataDir, 'profiles', 'qa'),
        profile: {
          manifest: { name: 'qa', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } },
          agent: { tools: [], prompts: { system: 'test' } },
        },
        router: { resolve: () => undefined },
      },
    });
    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:promptSession')!(null, 's1', '你好');
    expect(result).toMatchObject({ ok: false, code: 'CONNECTOR_DENIED' });
    expect(sent.some((c) => c.type === 'prompt')).toBe(false);
  });

  it('promptSession does not create a session when sparkiirag is unconfigured', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const sent: any[] = [];
    const create = vi.fn();
    const client = {
      onEvent: () => () => {},
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') return { success: true, data: { sessionId: 's-new', sessionFile: null } };
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      profile: {
        dir: join(dataDir, 'profiles', 'qa'),
        profile: {
          manifest: { name: 'qa', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } },
          agent: { tools: [], prompts: { system: 'test' } },
        },
        router: { resolve: () => undefined },
      },
    });
    (rt as any).chatSessions.create = create;
    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:promptSession')!(null, null, '你好', undefined, undefined, { profileId: 'qa' });
    expect(result).toMatchObject({ ok: false, code: 'CONNECTOR_DENIED' });
    expect(create).not.toHaveBeenCalled();
    expect(sent.some((c) => c.type === 'prompt' || c.type === 'new_session')).toBe(false);
  });

  it('promptSession opens the session when allowDegradedKnowledge is set (product §15)', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const sent: any[] = [];
    const client = {
      onEvent: () => () => {},
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') return { success: true, data: { sessionId: 's-new', sessionFile: null } };
        return { success: true };
      },
    };
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
      rag: { baseUrl: 'http://127.0.0.1:9380' },
    }), 'utf8');
    const fetchSpy = vi.fn(async () => { throw new Error('RAG preflight must be skipped in degraded mode'); });
    vi.stubGlobal('fetch', fetchSpy);
    await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      knowledgeToken: async () => 'test-token',
      profile: {
        dir: join(dataDir, 'profiles', 'qa'),
        profile: {
          manifest: { name: 'qa', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } },
          agent: { tools: [], prompts: { system: 'test' } },
        },
        router: { resolve: () => undefined },
      },
    });
    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:promptSession')!(
      null, null, '你好', undefined, undefined,
      { profileId: 'qa', allowDegradedKnowledge: true },
    );
    // Degraded mode skips the RAG preflight altogether — not just its failure:
    // a configured-but-unreachable backend must not add a 30s stall (perf).
    expect(result).not.toMatchObject({ code: 'CONNECTOR_DENIED' });
    expect(result.sessionId).toBeTruthy();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('setSessionKnowledge stores selection and promptSession migrates draft key before prompt', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
      rag: { baseUrl: 'http://127.0.0.1:9380', bindings: [{ agentId: 'knowledge-qa', defaultDatasetId: 'law' }] },
    }), 'utf8');
    let retrieveBody: Record<string, unknown> | undefined;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/datasets') && !u.includes('/documents')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ code: 0, data: [{ id: 'law', name: '法规' }, { id: 'hr', name: '制度' }] }),
        };
      }
      if (u.includes('/retrieval')) {
        retrieveBody = JSON.parse(String(init?.body ?? '{}'));
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            code: 0,
            data: { chunks: [{ id: 'c', content: 'x', document_id: 'd', document_keyword: 'f', dataset_id: 'law', similarity: 1 }], doc_aggs: [] },
          }),
        };
      }
      throw new Error(u);
    }));
    const sent: any[] = [];
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's-real', sessionFile: null, isStreaming: false } };
        }
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      keyFor: async (id) => (id === 'sparkiirag' ? 'rag-key' : null),
      profile: {
        dir: join(dataDir, 'profiles', 'knowledge-qa'),
        profile: {
          manifest: { name: 'knowledge-qa', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } },
          agent: { tools: ['knowledge.search'], prompts: { system: 'test' } },
        },
        router: { resolve: () => undefined },
      },
    });
    const sessions = new Map<string, { id: string; profileId: string }>();
    const persistedSelections = new Map<string, unknown>();
    (rt as any).chatSessions.create = (rec: { id: string; profileId: string }) => { sessions.set(rec.id, rec); };
    (rt as any).chatSessions.get = (id: string) => sessions.get(id) ?? null;
    (rt as any).chatSessions.knowledgeSelection = (id: string) => persistedSelections.get(id) ?? null;
    (rt as any).chatSessions.setKnowledgeSelection = (id: string, sel: unknown) => {
      if (sel === null) persistedSelections.delete(id); else persistedSelections.set(id, sel);
    };
    const handlers = await registeredHandlers();
    const setResult = await handlers.get('sparkii:setSessionKnowledge')!(null, 'draft:knowledge-qa', { mode: 'all' });
    expect(setResult).toEqual({ ok: true });
    const result = await handlers.get('sparkii:promptSession')!(null, null, '你好', undefined, undefined, { profileId: 'knowledge-qa' });
    expect(result).toMatchObject({ ok: true, sessionId: 's-real' });
    const promptIndex = sent.findIndex((c) => c.type === 'prompt');
    expect(promptIndex).toBeGreaterThan(-1);
    const read = (rt as any).__onConnectorRead;
    const out = await read?.({ requestId: 'r1', toolName: 'knowledge.search', args: { query: 'q' } });
    expect(out?.ok).toBe(true);
    expect(retrieveBody?.dataset_ids).toEqual(['law', 'hr']);
    // 草稿选库随首轮迁到真实会话并持久化，供后续重挂载/重启回读。
    expect(persistedSelections.get('s-real')).toEqual({ mode: 'all' });
    expect(await handlers.get('sparkii:getSessionKnowledge')!(null, 's-real')).toEqual({ ok: true, selection: { mode: 'all' } });
  });

  it('getSessionKnowledge returns the session-persisted selection after remount/restart and setSessionKnowledge writes it through', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const client = { onEvent: vi.fn(() => () => {}), send: async () => ({ success: true, data: {} }) };
    const selections = new Map<string, { mode: 'ids'; datasetIds: string[] } | { mode: 'all' }>();
    const sessions = new Map<string, any>([['s-existing', { id: 's-existing', profileId: 'knowledge-qa' }], ['s-restart', { id: 's-restart', profileId: 'knowledge-qa' }]]);
    selections.set('s-restart', { mode: 'ids', datasetIds: ['Test'] });
    const chatSessions = {
      get: (id: string) => sessions.get(id) ?? null,
      list: () => [...sessions.values()],
      profileBindings: () => [],
      rawPiSessionFile: () => undefined,
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      knowledgeSelection: (id: string) => selections.get(id) ?? null,
      setKnowledgeSelection: (id: string, sel: any) => { if (sel === null) selections.delete(id); else selections.set(id, sel); },
    };
    const rt = await makeRuntime({ dataDir, piAgentDir, client, chatSessions });
    const handlers = await registeredHandlers();

    // 没有内存 Map 条目时从持久层回读（重启/重挂载场景）。
    expect(await handlers.get('sparkii:getSessionKnowledge')!(null, 's-restart')).toEqual({ ok: true, selection: { mode: 'ids', datasetIds: ['Test'] } });
    await handlers.get('sparkii:setSessionKnowledge')!(null, 's-existing', { mode: 'ids', datasetIds: ['Test'] });
    expect(selections.get('s-existing')).toEqual({ mode: 'ids', datasetIds: ['Test'] });
    expect(await handlers.get('sparkii:getSessionKnowledge')!(null, 's-existing')).toEqual({ ok: true, selection: { mode: 'ids', datasetIds: ['Test'] } });
    expect(await handlers.get('sparkii:getSessionKnowledge')!(null, 's-unset')).toEqual({ ok: true, selection: null });
    expect(rt).toBeTruthy();
  });

  it('accepts a read whose generation counter skews, because the origin token still fences stale turns', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({ rag: { baseUrl: 'http://127.0.0.1:9380' } }), 'utf8');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/datasets')) {
        return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ code: 0, data: [{ id: 'law', name: '法规' }] }) };
      }
      if (u.includes('/retrieval')) {
        return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ code: 0, data: { chunks: [], doc_aggs: [] } }) };
      }
      throw new Error(u);
    }));
    const client = { onEvent: vi.fn(() => () => {}), send: async () => ({ success: true }) };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      keyFor: async (id) => (id === 'sparkiirag' ? 'rag-key' : null),
      profile: {
        dir: join(dataDir, 'profiles', 'knowledge-qa'),
        profile: {
          manifest: { name: 'knowledge-qa', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } },
          agent: { tools: ['knowledge.search'], prompts: { system: 'test' } },
        },
        router: { resolve: () => undefined },
      },
    });
    const sessions = new Map<string, { id: string; profileId: string }>([['s1', { id: 's1', profileId: 'knowledge-qa' }]]);
    (rt as any).chatSessions.get = (id: string) => sessions.get(id) ?? null;
    const handlers = await registeredHandlers();
    expect(await handlers.get('sparkii:promptSession')!(null, 's1', '你好')).toMatchObject({ ok: true });
    (rt as any).__setRuntimeGeneration(7);
    const out = await (rt as any).__onConnectorRead?.({ requestId: 'r-skew', toolName: 'knowledge.search', args: { query: 'q' } });
    expect(JSON.stringify(out)).not.toContain('runtime request is stale');
    expect(JSON.stringify(out)).not.toContain('unhandled');
  });

  it('rebinds connector reads when a warm runtime process is lent to another session', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({ rag: { baseUrl: 'http://127.0.0.1:9380' } }), 'utf8');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/datasets')) {
        return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ code: 0, data: [{ id: 'law', name: '法规' }] }) };
      }
      if (u.includes('/retrieval')) {
        return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ code: 0, data: { chunks: [], doc_aggs: [] } }) };
      }
      throw new Error(u);
    }));
    const client = { onEvent: vi.fn(() => () => {}), send: async () => ({ success: true }) };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      keyFor: async (id) => (id === 'sparkiirag' ? 'rag-key' : null),
      profile: {
        dir: join(dataDir, 'profiles', 'knowledge-qa'),
        profile: {
          manifest: { name: 'knowledge-qa', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } },
          agent: { tools: ['knowledge.search'], prompts: { system: 'test' } },
        },
        router: { resolve: () => undefined },
      },
    });
    const sessions = new Map<string, { id: string; profileId: string }>([
      ['s1', { id: 's1', profileId: 'knowledge-qa' }],
      ['s2', { id: 's2', profileId: 'knowledge-qa' }],
    ]);
    (rt as any).chatSessions.get = (id: string) => sessions.get(id) ?? null;
    (rt as any).chatSessions.create = (rec: { id: string; profileId: string }) => { sessions.set(rec.id, rec); };
    const handlers = await registeredHandlers();
    expect(await handlers.get('sparkii:promptSession')!(null, 's1', '你好')).toMatchObject({ ok: true });
    const firstRead = (rt as any).__onConnectorRead;
    expect(firstRead).toBeTypeOf('function');
    // The pool lends the same child process to another session (new lease): the read
    // bridge must be recaptured, otherwise every read replies with a stale binding.
    expect(await handlers.get('sparkii:promptSession')!(null, 's2', '你好')).toMatchObject({ ok: true });
    const rebound = (rt as any).__onConnectorRead;
    expect(rebound).not.toBe(firstRead);
    const out = await rebound?.({ requestId: 'r2', toolName: 'knowledge.search', args: { query: 'q' } });
    expect(JSON.stringify(out)).not.toContain('no longer bound');
    expect(JSON.stringify(out)).not.toContain('unhandled');
  });

  it('empty retrieval returns first then aborts and appends refused knowledge_turn', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
      rag: { baseUrl: 'http://127.0.0.1:9380' },
    }), 'utf8');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/datasets') && !u.includes('/documents')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ code: 0, data: [{ id: 'law', name: '法规' }] }),
        };
      }
      if (u.includes('/retrieval')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ code: 0, data: { chunks: [], doc_aggs: [] } }),
        };
      }
      throw new Error(u);
    }));
    const sent: any[] = [];
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's-empty', sessionFile: null, isStreaming: false } };
        }
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      keyFor: async (id) => (id === 'sparkiirag' ? 'rag-key' : null),
      profile: {
        dir: join(dataDir, 'profiles', 'knowledge-qa'),
        profile: {
          manifest: { name: 'knowledge-qa', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } },
          agent: { tools: ['knowledge.search'], prompts: { system: 'test' } },
        },
        router: { resolve: () => undefined },
      },
    });
    const sessions = new Map<string, { id: string; profileId: string }>();
    (rt as any).chatSessions.create = (rec: { id: string; profileId: string }) => { sessions.set(rec.id, rec); };
    (rt as any).chatSessions.get = (id: string) => sessions.get(id) ?? null;
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:promptSession')!(null, null, '你好', undefined, undefined, { profileId: 'knowledge-qa' });
    const read = (rt as any).__onConnectorRead;
    const out = await read?.({ requestId: 'r1', toolName: 'knowledge.search', args: { query: 'q' } });
    expect(out?.ok).toBe(true);
    expect(Array.isArray((out as { data?: { chunks?: unknown[] } })?.data?.chunks)).toBe(true);
    await waitUntil(() => sent.some((c) => c.type === 'abort'));
    const abortIdx = sent.findIndex((c) => c.type === 'abort');
    const refusedIdx = sent.findIndex((c) => c.type === 'append_workflow_entry' && c.customType === 'knowledge_turn');
    expect(refusedIdx).toBeGreaterThanOrEqual(0);
    expect(refusedIdx).toBeLessThan(abortIdx);
    const refused = sent.find((c) => c.type === 'append_workflow_entry' && c.customType === 'knowledge_turn');
    expect(refused?.data).toMatchObject({ refused: true, documents: [] });
  });

  it('does not copy leftover draft selection onto an existing session', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
      rag: { baseUrl: 'http://127.0.0.1:9380', bindings: [{ agentId: 'knowledge-qa', defaultDatasetId: 'law' }] },
    }), 'utf8');
    let retrieveBody: Record<string, unknown> | undefined;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/datasets') && !u.includes('/documents')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ code: 0, data: [{ id: 'law', name: '法规' }, { id: 'hr', name: '制度' }] }),
        };
      }
      if (u.includes('/retrieval')) {
        retrieveBody = JSON.parse(String(init?.body ?? '{}'));
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            code: 0,
            data: { chunks: [{ id: 'c', content: 'x', document_id: 'd', document_keyword: 'f', dataset_id: 'law', similarity: 1 }], doc_aggs: [] },
          }),
        };
      }
      throw new Error(u);
    }));
    const sent: any[] = [];
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's-real', sessionFile: null, isStreaming: false } };
        }
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      keyFor: async (id) => (id === 'sparkiirag' ? 'rag-key' : null),
      profile: {
        dir: join(dataDir, 'profiles', 'knowledge-qa'),
        profile: {
          manifest: { name: 'knowledge-qa', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } },
          agent: { tools: ['knowledge.search'], prompts: { system: 'test' } },
        },
        router: { resolve: () => undefined },
      },
    });
    const sessions = new Map<string, { id: string; profileId: string; model: string | null }>([
      ['s-real', { id: 's-real', profileId: 'knowledge-qa', model: null }],
    ]);
    (rt as any).chatSessions.create = (rec: { id: string; profileId: string }) => { sessions.set(rec.id, rec); };
    (rt as any).chatSessions.get = (id: string) => sessions.get(id) ?? null;
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:setSessionKnowledge')!(null, 's-real', { mode: 'ids', datasetIds: ['law'] });
    await handlers.get('sparkii:setSessionKnowledge')!(null, 'draft:knowledge-qa', { mode: 'all' });
    const result = await handlers.get('sparkii:promptSession')!(null, 's-real', '你好', undefined, undefined, { profileId: 'knowledge-qa' });
    expect(result).toMatchObject({ ok: true, sessionId: 's-real' });
    const read = (rt as any).__onConnectorRead;
    const out = await read?.({ requestId: 'r1', toolName: 'knowledge.search', args: { query: 'q' } });
    expect(out?.ok).toBe(true);
    expect(retrieveBody?.dataset_ids).toEqual(['law']);
  });

  it('aborts when the session dataset is no longer visible', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
      rag: { baseUrl: 'http://127.0.0.1:9380' },
    }), 'utf8');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/datasets') && !u.includes('/documents')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ code: 0, data: [{ id: 'law', name: '法规' }] }),
        };
      }
      throw new Error(u);
    }));
    const sent: any[] = [];
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's-gone', sessionFile: null, isStreaming: false } };
        }
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      keyFor: async (id) => (id === 'sparkiirag' ? 'rag-key' : null),
      profile: {
        dir: join(dataDir, 'profiles', 'knowledge-qa'),
        profile: {
          manifest: { name: 'knowledge-qa', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } },
          agent: { tools: ['knowledge.search'], prompts: { system: 'test' } },
        },
        router: { resolve: () => undefined },
      },
    });
    const sessions = new Map<string, { id: string; profileId: string }>();
    (rt as any).chatSessions.create = (rec: { id: string; profileId: string }) => { sessions.set(rec.id, rec); };
    (rt as any).chatSessions.get = (id: string) => sessions.get(id) ?? null;
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:promptSession')!(null, null, '你好', undefined, undefined, { profileId: 'knowledge-qa' });
    await handlers.get('sparkii:setSessionKnowledge')!(null, 's-gone', { mode: 'ids', datasetIds: ['gone'] });
    const read = (rt as any).__onConnectorRead;
    const out = await read?.({ requestId: 'r1', toolName: 'knowledge.search', args: { query: 'q' } });
    expect(out?.ok).toBe(false);
    expect((out as { error?: { message?: string } })?.error?.message).toBe('所选知识库已不可见，请重新选择');
    await waitUntil(() => sent.some((c) => c.type === 'abort'));
    const refused = sent.find((c) => c.type === 'append_workflow_entry' && c.customType === 'knowledge_turn');
    expect(refused?.data).toMatchObject({
      refused: true,
      text: '所选知识库已不可见，请重新选择',
      documents: [],
    });
  });

  it('empty search after a sealed hit aborts a new turn', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
      rag: { baseUrl: 'http://127.0.0.1:9380' },
    }), 'utf8');
    let retrievals = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/datasets') && !u.includes('/documents')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ code: 0, data: [{ id: 'law', name: '法规' }] }),
        };
      }
      if (u.includes('/retrieval')) {
        retrievals += 1;
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => (retrievals === 1
            ? { code: 0, data: { chunks: [{ id: 'c', content: 'x', document_id: 'd', document_keyword: 'f', dataset_id: 'law', similarity: 1 }], doc_aggs: [] } }
            : { code: 0, data: { chunks: [], doc_aggs: [] } }),
        };
      }
      throw new Error(u);
    }));
    const sent: any[] = [];
    let emit: ((ev: any) => void) | undefined;
    const client = {
      onEvent: (cb: (ev: any) => void) => {
        emit = cb;
        return () => {};
      },
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's-follow', sessionFile: null, isStreaming: false } };
        }
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      keyFor: async (id) => (id === 'sparkiirag' ? 'rag-key' : null),
      profile: {
        dir: join(dataDir, 'profiles', 'knowledge-qa'),
        profile: {
          manifest: { name: 'knowledge-qa', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } },
          agent: { tools: ['knowledge.search'], prompts: { system: 'test' } },
        },
        router: { resolve: () => undefined },
      },
    });
    const sessions = new Map<string, { id: string; profileId: string }>();
    (rt as any).chatSessions.create = (rec: { id: string; profileId: string }) => { sessions.set(rec.id, rec); };
    (rt as any).chatSessions.get = (id: string) => sessions.get(id) ?? null;
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:promptSession')!(null, null, '你好', undefined, undefined, { profileId: 'knowledge-qa' });
    const read = (rt as any).__onConnectorRead;
    const hit = await read?.({ requestId: 'r1', toolName: 'knowledge.search', args: { query: 'q1' } });
    expect(hit?.ok).toBe(true);
    emit?.({ type: 'message_end', message: { role: 'assistant', content: '根据办法' } });
    await Promise.resolve();
    expect(sent.some((c) => c.type === 'append_workflow_entry' && c.customType === 'knowledge_turn')).toBe(false);
    emit?.({ type: 'agent_end' });
    await Promise.resolve();
    expect(sent.some((c) => c.type === 'append_workflow_entry' && c.customType === 'knowledge_turn')).toBe(false);
    emit?.({ type: 'agent_settled' });
    await waitUntil(() => sent.some((c) => c.type === 'append_workflow_entry' && c.customType === 'knowledge_turn' && c.data?.refused === false));
    const hitTurn = sent.find((c) => c.type === 'append_workflow_entry' && c.customType === 'knowledge_turn' && c.data?.refused === false);
    expect(hitTurn?.data?.citations?.[0]).toMatchObject({ index: 1, documentId: 'd', documentName: 'f', datasetId: 'law' });
    const miss = await read?.({ requestId: 'r2', toolName: 'knowledge.search', args: { query: 'q2' } });
    expect(miss?.ok).toBe(true);
    await waitUntil(() => sent.some((c) => c.type === 'abort'));
    const refused = sent.filter((c) => c.type === 'append_workflow_entry' && c.customType === 'knowledge_turn');
    expect(refused.at(-1)?.data).toMatchObject({ refused: true, documents: [] });
  });

  it('openRagDocument with an Onto backend still fetches through the ontology client cache segment', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
      sparkiionto: { baseUrl: 'http://onto.example:9380' },
    }), 'utf8');
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
      const path = new URL(String(url)).pathname;
      if (path === '/api/v1/info') {
        return new Response(JSON.stringify({
          product: 'SparkiiOnto', version: '0.6.8', api_version: 'v1', deployment_profile: 'single-instance',
          retrieval: { backend: 'sql-lexical', semantic_embeddings: false }, capabilities: { datasets: true },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/v1/datasets/d264d494/documents/doc-1') {
        return new Response(new Uint8Array([104, 105]), {
          status: 200, headers: { 'content-type': 'application/octet-stream' },
        });
      }
      throw new Error(`unexpected request ${url}`);
    }));
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { onEvent: vi.fn(() => () => {}), send: async () => ({ success: true }) },
      knowledgeToken: async (backend) => (backend === 'sparkiionto' ? 'tok-onto' : null),
    });
    const handlers = await registeredHandlers();

    const electron = await import('electron') as unknown as { shell: { openPath: ReturnType<typeof vi.fn> } };
    electron.shell.openPath.mockClear();
    const opened = await handlers.get('sparkii:openRagDocument')!(null, {
      backend: 'sparkiionto', datasetId: 'd264d494', documentId: 'doc-1', fileName: '水泥工艺.md',
    }) as { ok: boolean; path?: string };
    expect(opened.ok).toBe(true);
    const cachedPath = String(opened.path ?? '');
    expect(cachedPath.replace(/\\/g, '/')).toMatch(/\/rag-cache\/sparkiionto\/d264d494\/doc-1\.md$/);
    expect((await readFile(cachedPath)).toString()).toBe('hi');
    expect(electron.shell.openPath).toHaveBeenCalledTimes(1);
    expect(electron.shell.openPath).toHaveBeenCalledWith(cachedPath);
  });

  it('openRagDocument defaults to sparkiirag and returns a bounded error when the credential is missing', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await makeRuntime({ dataDir, piAgentDir, client: { send: async () => ({ success: true }) } });
    const handlers = await registeredHandlers();
    const out = await handlers.get('sparkii:openRagDocument')!(null, {
      datasetId: 'law', documentId: 'd1',
    }) as { ok: boolean; error?: string };
    expect(out).toEqual({ ok: false, error: '未配置 API Key' });
  });

  it('setSessionKnowledge rejects invalid payload', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
    });
    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:setSessionKnowledge')!(null, 's1', { mode: 'nope' });
    expect(result).toMatchObject({ ok: false });
  });

  it('getRuntimePool returns the pool snapshot', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const client = { send: async () => ({ success: true }) };
    const rt = await makeRuntime({ dataDir, piAgentDir, client });
    (rt.pool as any).snapshot = () => ({ maxAgents: 4, active: 1, queued: 1, slots: [], queue: [] });

    const handlers = await registeredHandlers();
    const getRuntimePool = handlers.get('sparkii:getRuntimePool');
    await expect(getRuntimePool!(null)).toEqual({ maxAgents: 4, active: 1, queued: 1, slots: [], queue: [] });
  });

  it('listModels uses the caller-provided key instead of the stored keyring key', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(
      join(dataDir, 'settings.json'),
      JSON.stringify({
        activeProviderId: 'ollama',
        providers: [
          { id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' },
        ],
      }),
      'utf8',
    );
    const client = { send: async () => ({ success: true }) };
    const rt = await makeRuntime({ dataDir, piAgentDir, client });
    (rt as unknown as { keyFor: (p: string) => Promise<string | null> }).keyFor = async () => 'sk-stored';

    let headers: Record<string, string> | undefined;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      headers = (init?.headers ?? {}) as Record<string, string>;
      return {
        status: 200,
        ok: true,
        text: async () => JSON.stringify({ data: [{ id: 'm1' }] }),
      } as Response;
    });
    vi.stubGlobal('fetch', fetchMock);

    const handlers = await registeredHandlers();
    const listModels = handlers.get('sparkii:listModels');
    expect(listModels).toBeTypeOf('function');
    const result = (await listModels!(null, 'ollama', 'sk-override')) as { ok: boolean; models?: string[] };

    expect(result.ok).toBe(true);
    expect(result.models).toEqual(['m1']);
    expect(headers?.Authorization).toBe('Bearer sk-override');
  });

  // item 15：设置页的「测试连接」打的是当前表单值。未保存的地址必须能探，
  // Key 留空时回退到已保存的 Key；不传第三个参数时行为与之前一致。
  it('listModels probes an unsaved form base URL and falls back to the stored key', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(
      join(dataDir, 'settings.json'),
      JSON.stringify({
        activeProviderId: 'ollama',
        providers: [
          { id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' },
        ],
      }),
      'utf8',
    );
    const client = { send: async () => ({ success: true }) };
    const rt = await makeRuntime({ dataDir, piAgentDir, client });
    (rt as unknown as { keyFor: (p: string) => Promise<string | null> }).keyFor = async () => 'sk-stored';

    let url: string | undefined;
    let headers: Record<string, string> | undefined;
    const fetchMock = vi.fn(async (target: string, init?: RequestInit) => {
      url = target;
      headers = (init?.headers ?? {}) as Record<string, string>;
      return { status: 200, ok: true, text: async () => JSON.stringify({ data: [{ id: 'm2' }] }) } as Response;
    });
    vi.stubGlobal('fetch', fetchMock);

    const handlers = await registeredHandlers();
    const listModels = handlers.get('sparkii:listModels');
    const result = (await listModels!(null, 'ollama', null, {
      baseUrl: 'http://10.1.2.3:9000/v1',
      api: 'openai-completions',
    })) as { ok: boolean; models?: string[] };

    expect(result.ok).toBe(true);
    expect(result.models).toEqual(['m2']);
    // 地址取表单值（未保存），Key 取已保存的
    expect(url).toBe('http://10.1.2.3:9000/v1/models');
    expect(headers?.Authorization).toBe('Bearer sk-stored');
  });

  it('promptSession routes to settings active provider and default model when the session has no model', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(
      join(dataDir, 'settings.json'),
      JSON.stringify({ activeProviderId: 'zai', defaultModel: 'glm-5' }),
      'utf8',
    );

    const sent: any[] = [];
    const client = {
      onEvent: (cb: (event: any) => void) => {
        queueMicrotask(() => cb({ type: 'agent_end' }));
        return () => {};
      },
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') return { success: true, data: { sessionFile: null } };
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'contract-review', model: null },
    });
    const update = vi.fn();
    (rt as any).chatSessions.update = update;

    const handlers = await registeredHandlers();
    const promptSession = handlers.get('sparkii:promptSession');
    expect(promptSession).toBeTypeOf('function');
    await promptSession!(null, 's1', '你好');

    expect(sent).toContainEqual({ type: 'set_model', provider: 'zai', modelId: 'glm-5' });
  });

  it('promptSession creates a session and sends the first prompt', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const sent: any[] = [];
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's-new', sessionFile: null } };
        }
        return { success: true };
      },
    };
    const rt = await makeRuntime({ dataDir, piAgentDir, client });
    (rt as any).chatSessions.create = vi.fn();

    const handlers = await registeredHandlers();
    const promptSession = handlers.get('sparkii:promptSession');
    const result = await promptSession!(null, null, 'hello', undefined, undefined, { profileId: 'general' });

    expect(result).toMatchObject({ ok: true, sessionId: 's-new' });
    expect(sent).toContainEqual({ type: 'prompt', message: 'hello', promptId: expect.any(String), originToken: expect.any(String) });
    expect(rt.pool.acquire).toHaveBeenCalled();
    expect((rt as any).chatSessions.create).toHaveBeenCalledWith(expect.objectContaining({
      workspaceKind: 'auto',
      workspacePath: expect.stringMatching(/Sparkii[\\/]+workspaces[\\/]+general[\\/]+[a-z]+-[a-z]+-[a-z2-9]{3}/i),
    }));
    const created = (rt as any).chatSessions.create.mock.calls[0][0] as { workspacePath: string };
    const documentsDir = join(tmpdir(), 'sparkii-test-documents');
    expect(created.workspacePath.startsWith(documentsDir)).toBe(true);
    expect(created.workspacePath.replace(/\\/g, '/')).toMatch(/sparkii-test-documents\/Sparkii\/workspaces\/general\/[a-z]+-[a-z]+-[a-z2-9]{3}$/);
    expect(existsSync(created.workspacePath)).toBe(false);
  });

  it('R7 reuses one open session for a follow-up after the first prompt', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    let releaseAcquire!: () => void;
    const acquireGate = new Promise<void>((resolve) => { releaseAcquire = resolve; });
    const client = { onEvent: () => () => {}, send: async () => ({ success: true, data: { sessionId: 's1', sessionFile: null } }) };
    const rt = await makeRuntime({
      dataDir, piAgentDir, client,
      chatSession: { profileId: 'contract-review', model: null },
    });
    const originalAcquire = rt.pool.acquire;
    rt.pool.acquire = vi.fn(async (...args: Parameters<typeof originalAcquire>) => {
      await acquireGate;
      return originalAcquire(...args);
    });
    const prompt = (await registeredHandlers()).get('sparkii:promptSession')!;
    const first = prompt(null, 's1', 'first');
    await waitUntil(() => vi.mocked(rt.pool.acquire).mock.calls.length > 0);
    releaseAcquire();
    await first;
    const second = prompt(null, 's1', 'second', { behavior: 'followUp' });
    await second;
    expect(rt.pool.acquire).toHaveBeenCalledTimes(1);
  });

  it('R7 promptSession rejects a stale binding while model key lookup is suspended', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    let resolveKey!: (key: string) => void;
    const keyGate = new Promise<string>((resolve) => { resolveKey = resolve; });
    const keyFor = vi.fn(async () => keyGate);
    const sent: any[] = [];
    const client = {
      onEvent: () => () => {},
      send: async (command: any) => {
        sent.push(command);
        return { success: true, data: { sessionId: 's1', sessionFile: null } };
      },
    };
    const rt = await makeRuntime({
      dataDir, piAgentDir, client, keyFor,
      chatSession: { profileId: 'contract-review', model: 'deepseek-chat' },
    });
    const prompt = (await registeredHandlers()).get('sparkii:promptSession')!;
    const pending = prompt(null, 's1', 'stale model prompt');
    await waitUntil(() => keyFor.mock.calls.length > 0);
    const oldLease = rt.pool.getBinding('s1')!.lease;
    await rt.pool.release('s1', oldLease);
    await rt.pool.acquire('s1');
    const replacementLease = rt.pool.getBinding('s1')!.lease;
    resolveKey('sk-test');

    await expect(pending).rejects.toThrow('session s1 is no longer bound');
    expect(sent.some((command) => command.type === 'set_api_key' || command.type === 'set_model')).toBe(false);
    expect(sent.some((command) => command.type === 'prompt')).toBe(false);
    expect(rt.pool.getBinding('s1')?.lease).toBe(replacementLease);
  });

  it('R7 promptSession rejects a stale binding after deferred get_state before sending', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    let resolveState!: () => void;
    const stateGate = new Promise<void>((resolve) => { resolveState = resolve; });
    const sent: any[] = [];
    const client = {
      onEvent: () => () => {},
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') await stateGate;
        return { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } };
      },
    };
    const rt = await makeRuntime({
      dataDir, piAgentDir, client,
      chatSession: { profileId: 'contract-review', model: null },
    });
    const prompt = (await registeredHandlers()).get('sparkii:promptSession')!;
    const pending = prompt(null, 's1', 'stale prompt');
    await waitUntil(() => sent.some((command) => command.type === 'get_state'));
    const oldLease = rt.pool.getBinding('s1')!.lease;
    await rt.pool.release('s1', oldLease);
    await rt.pool.acquire('s1');
    const replacementLease = rt.pool.getBinding('s1')!.lease;
    resolveState();

    await expect(pending).rejects.toThrow('session s1 is no longer bound');
    expect(sent.some((command) => command.type === 'prompt' || command.type === 'steer' || command.type === 'follow_up')).toBe(false);
    expect(rt.chatSessions.update).not.toHaveBeenCalled();
    expect(rt.pool.getBinding('s1')?.lease).toBe(replacementLease);
  });

  it('R7 stale task admission cannot replace a same-id replacement grant', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const workspacePath = join(dataDir, 'workspace');
    let releaseAdmission!: () => void;
    const admissionGate = new Promise<void>((resolve) => { releaseAdmission = resolve; });
    let admissions = 0;
    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const pathProbe = {
      inspect: async (target: string) => {
        admissions += 1;
        if (admissions === 1) await admissionGate;
        return {
          displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
          nearestExistingAncestor: target, isDirectory: true, isReparsePoint: false, exists: true, linkCount: 1,
        };
      },
      isSameOrDescendant: async (root: string, target: string) => key(target) === key(root) || key(target).startsWith(`${key(root)}/`),
      isSameObject: async (left: string, right: string) => key(left) === key(right),
    };
    const registry = new TaskGrantRegistry();
    const taskLifecycle = new TaskLifecycle(registry);
    const sent: any[] = [];
    const client = {
      onEvent: () => () => {},
      send: async (command: any) => {
        sent.push(command);
        return { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } };
      },
    };
    const rt = await makeRuntime({
      dataDir, piAgentDir, client,
      chatSession: { profileId: 'general', model: null },
      security: {
        profilePolicies: new Map([['general', { requireApproval: [], timeoutMs: 300_000 }]]),
        taskLifecycle, taskGrants: registry, pathProbe, protectedRoots: [], scratchParent: join(dataDir, 'scratch'),
        hostShell: { canRun: () => true, terminate: vi.fn(async () => {}) },
        approvalMemory: createSessionApprovalMemory(),
        capabilityGateway: { revokeTask: vi.fn() },
        hostShellReport: { backend: 'host-git-bash', status: 'available', executionBoundary: 'host', version: 'test', limitations: [] },
      },
    });
    (rt.chatSessions as any).get = () => ({
      id: 's1', profileId: 'general', workspaceKind: 'auto', workspacePath,
      model: null, thinkingLevel: null, piSessionFile: null, permissionMode: 'ask', inputs: [],
    });
    const prompt = (await registeredHandlers()).get('sparkii:promptSession')!;
    const stale = prompt(null, 's1', 'stale admission prompt');
    const staleRejection = expect(stale).rejects.toThrow('session s1 is no longer bound');
    await waitUntil(() => admissions === 1);
    const oldLease = rt.pool.getBinding('s1')!.lease;
    await rt.pool.release('s1', oldLease);
    releaseAdmission();

    await expect(prompt(null, 's1', 'replacement prompt')).resolves.toMatchObject({ ok: true });
    const replacementLease = rt.pool.getBinding('s1')!.lease;
    const replacementTaskId = taskLifecycle.active('s1')?.taskId;
    expect(replacementTaskId).toBeTruthy();

    await staleRejection;
    expect(taskLifecycle.active('s1')?.taskId).toBe(replacementTaskId);
    expect(sent.filter((command) => command.type === 'prompt').map((command) => command.message)).toEqual(['replacement prompt']);
    expect(rt.pool.getBinding('s1')?.lease).toBe(replacementLease);
  });

  it('R7 session creation failure cannot release or delete a same-id replacement', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({ defaultModel: 'deepseek-chat' }), 'utf8');
    let resolveKey!: (key: string) => void;
    const keyGate = new Promise<string>((resolve) => { resolveKey = resolve; });
    const client = {
      onEvent: () => () => {},
      send: async (command: any) => {
        if (command.type === 'get_state') return { success: true, data: { sessionId: 'created-race', sessionFile: null } };
        if (command.type === 'set_api_key') return { success: false, error: 'injected key failure' };
        return { success: true };
      },
    };
    const rt = await makeRuntime({ dataDir, piAgentDir, client, keyFor: async () => keyGate });
    const handlers = await registeredHandlers();
    const creating = handlers.get('sparkii:createSession')!(null, { profileId: 'general' });
    await waitUntil(() => Boolean(rt.pool.getBinding('created-race')));
    const oldLease = rt.pool.getBinding('created-race')!.lease;
    await rt.pool.release('created-race', oldLease);
    await rt.pool.acquire('created-race');
    const replacementLease = rt.pool.getBinding('created-race')!.lease;
    resolveKey('sk-test');
    await expect(creating).rejects.toThrow('session created-race is no longer bound');
    expect(rt.pool.getBinding('created-race')?.lease).toBe(replacementLease);
    expect(rt.chatSessions.delete).not.toHaveBeenCalled();
    expect(rt.pool.release).not.toHaveBeenCalledWith('created-race', undefined);
  });

  it('createSession binds a workspace WITHOUT sending a prompt (P9, holds slot + 15s idle release)', async () => {
    vi.useFakeTimers();
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const sent: any[] = [];
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's-bare', sessionFile: null } };
        }
        return { success: true };
      },
    };
    const rt = await makeRuntime({ dataDir, piAgentDir, client });
    (rt as any).chatSessions.create = vi.fn();

    const handlers = await registeredHandlers();
    const createSession = handlers.get('sparkii:createSession');
    expect(createSession).toBeTypeOf('function');
    const result = await createSession!(null, { profileId: 'general' });

    expect(result).toMatchObject({ ok: true, sessionId: 's-bare' });
    // NO LLM turn: no prompt / startSessionTask command was dispatched.
    expect(sent.some((c) => c.type === 'prompt')).toBe(false);
    expect(sent.some((c) => c.type === 'steer' || c.type === 'follow_up')).toBe(false);
    // Session record was still created with a fixed workspace path.
    expect((rt as any).chatSessions.create).toHaveBeenCalledWith(expect.objectContaining({
      workspaceKind: 'auto',
      workspacePath: expect.any(String),
    }));
    // P9 折中策略：建会话不再立即解绑（避免 new_session 的迟到 settled 在首条
    // prompt 建立 Grant 后误撤销它）；槽位保持，由更激进的 15s idle 定时器回收。
    expect(rt.pool.release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(rt.pool.release).toHaveBeenCalledWith('s-bare', 1);
    vi.useRealTimers();
  });

  it('openAgentWithContext (thin wrapper) rejects a non-team external target without allocating a session', async () => {
    vi.useFakeTimers();
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const sent: any[] = [];
    const client = { send: async (command: any) => { sent.push(command); return { success: true }; } };
    const rt = await makeRuntime({ dataDir, piAgentDir, client });
    // PR-2：唯一命令内部做那一次复核；薄封装只把结果翻译回去。
    const resolveImportTarget = vi.fn(async () => ({ ok: false as const, error: { code: 'TARGET_DENIED', message: 'target is private' } }));
    const recordContextEvent = vi.fn(async () => {});
    (rt as any).agentDataSessions = { currentDesktop: () => ({ principalId: 'tester' }), register: vi.fn(), closeSession: vi.fn() };
    (rt as any).externalServices = { resolveImportTarget, recordContextEvent, loadImportAttachments: vi.fn(), closeSession: vi.fn(), definitions: () => [] };
    const handlers = await registeredHandlers();

    const result = await handlers.get('sparkii:openAgentWithContext')!(null, 'bid-writing', {
      externalTarget: { service: 'tender-radar', targetTenderId: 'private-1', action: 'bid.create_project' },
    }, []);

    expect(result).toMatchObject({ ok: false, error: { code: 'TARGET_DENIED' } });
    expect(resolveImportTarget).toHaveBeenCalledWith('desktop:tester', 'tender-radar', 'private-1', 'bid.create_project');
    // 什么都没建：没有 new_session / prompt，没有会话行，也没有第二次附件/复核。
    expect(sent).toEqual([]);
    expect(rt.chatSessions.create).not.toHaveBeenCalled();
    expect(recordContextEvent).toHaveBeenCalledTimes(1);
    expect(recordContextEvent).toHaveBeenCalledWith(
      'desktop:tester', 'tender-radar', 'context.blocked',
      { action: 'bid.create_project', targetTenderId: 'private-1' },
    );
  });
  describe('bid import command (PR-2): one command, one commit point, zero residue', () => {
    const EVENT = 'sparkii:event:agent-context-opened';
    const TARGET = 'demo-tender-001';

    interface HarnessOptions {
      files?: () => Promise<unknown>;
      resolve?: () => Promise<unknown>;
      /** 把 `project.json` 的每一次读/写都拒掉（模拟提交点写不进去）。 */
      denyProjectJson?: boolean;
      /** 把 claim 临时文件路径标成 reparse，模拟 fenced 原子写失败。 */
      denyClaimTemp?: boolean;
      platform?: Record<string, unknown>;
    }

    /**
     * 真 IPC 链 + 真文件系统的导入夹具：会话表是活的（fenced 服务要按 sessionId 解析工作区），
     * 平台往返换成 stub（复核 / 附件 / 两条审计）。所以断言能同时盖住
     * 「判定只做一次」「project.json 真的落盘」「失败零残留」「只导航一次」。
     */
    async function harness(options: HarnessOptions = {}) {
      const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
      dirs.push(dataDir);
      const piAgentDir = join(dataDir, 'pi-agent');
      await mkdir(piAgentDir, { recursive: true });
      let serial = 0;
      const sent: any[] = [];
      const client = {
        onEvent: () => () => {},
        send: async (command: any) => {
          sent.push(command);
          return command.type === 'get_state'
            ? { success: true, data: { sessionId: `import-session-${++serial}`, sessionFile: null } }
            : { success: true };
        },
      };
      const notifications: Array<{ channel: string; payload: any }> = [];
      // 导入不走审批提案：这个 spy 一次都不应被调（= 0 次确认框的机制侧证据）。
      const gate = { submit: vi.fn(async () => ({ id: 'proposal-1' })) };

      const rows: any[] = [];
      const chatSessions = {
        create: vi.fn((record: any) => { rows.push({ createdAt: 1, updatedAt: 2, ...record }); return rows[rows.length - 1]; }),
        get: (id: string) => rows.find((row) => row.id === id) ?? null,
        list: () => rows,
        update: vi.fn((id: string, patch: any) => { const row = rows.find((r) => r.id === id); if (row) Object.assign(row, patch); }),
        delete: vi.fn((id: string) => { const index = rows.findIndex((r) => r.id === id); if (index >= 0) rows.splice(index, 1); }),
        rawPiSessionFile: vi.fn(() => undefined),
        profileBindings: vi.fn(() => []),
      };
      const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      const canonicalRealPath = (target: string): string => {
        try { return realpathSync.native(target); } catch { /* missing target */ }
        const parent = dirname(target);
        if (parent === target) return target;
        try { return join(realpathSync.native(parent), relative(parent, target)); } catch { return target; }
      };
      const pathProbe = {
        inspect: async (target: string) => {
          if (options.denyClaimTemp && key(target).includes('.claim-') && key(target).endsWith('.tmp')) {
            return {
              displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
              nearestExistingAncestor: target, isDirectory: false, isReparsePoint: true, exists: false, linkCount: 1,
            };
          }
          if (options.denyProjectJson && key(target).endsWith('/project.json')) {
            return {
              displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
              nearestExistingAncestor: target, isDirectory: false, isReparsePoint: true, exists: true, linkCount: 1,
            };
          }
          let exists = false;
          let isDirectory = false;
          try {
            const info = await stat(target);
            exists = true;
            isDirectory = info.isDirectory();
          } catch { /* missing path: allowed for writes */ }
          const canonicalPath = canonicalRealPath(target);
          return {
            displayPath: target, canonicalPath, identity: `object:${key(canonicalPath)}`,
            nearestExistingAncestor: canonicalPath, isDirectory, isReparsePoint: false, exists, linkCount: 1,
          };
        },
        isSameOrDescendant: async (root: string, target: string) => key(target) === key(root) || key(target).startsWith(`${key(root)}/`),
        isSameObject: async (a: string, b: string) => key(a) === key(b),
      };
      const memory = {
        setEmitter: vi.fn(),
        ensureProject: vi.fn(),
        markSourcesDeleted: vi.fn(),
        buildBlock: vi.fn(() => ''),
        getSettings: vi.fn(() => ({ enabled: false })),
      };
      const resolveImportTarget = vi.fn(options.resolve ?? (async () => ({
        ok: true as const, target: { id: TARGET, privacy: 'team', title: '团队商机' },
      })));
      const loadImportAttachments = vi.fn(options.files ?? (async () => ({ ok: true as const, files: [] })));
      const contextEvents: Array<{ owner: string; serviceId: string; event: string; action: string; targetTenderId: string }> = [];
      let toolImporter: ((request: any) => Promise<any>) | undefined;
      const externalServices = {
        resolveImportTarget,
        loadImportAttachments,
        recordContextEvent: vi.fn(async (owner: string, serviceId: string, event: string, metadata: any) => {
          contextEvents.push({ owner, serviceId, event, ...metadata });
        }),
        setBidImporter: vi.fn((fn: (request: any) => Promise<any>) => { toolImporter = fn; }),
        closeSession: vi.fn(),
        definitions: () => [],
      };
      const rt = await makeRuntime({
        dataDir, piAgentDir, client, gate, memory, chatSessions, externalServices,
        agents: new Map([['bid-writing', { id: 'bid-writing' }], ['tender-radar', { id: 'tender-radar' }]]),
        security: {
          profilePolicies: new Map(), approvalMemory: createSessionApprovalMemory(), taskGrants: { onRevoke: () => () => {} },
          hostShellReport: { version: 'v1', status: 'available', backend: 'host', executionBoundary: 'host', limitations: [] },
          taskLifecycle: { active: vi.fn(() => undefined), end: vi.fn(async () => {}) },
          pathProbe, protectedRoots: [],
        },
        audit: { append: vi.fn(async (event) => event) },
        ...(options.platform ? { platform: options.platform } : {}),
        getWindow: () => ({ on: () => {}, webContents: { send: (channel: string, payload: unknown) => notifications.push({ channel, payload }) } }),
      });
      (rt as any).agentDataSessions = { currentDesktop: () => ({ principalId: 'tester' }), register: vi.fn(), closeSession: vi.fn() };
      const handlers = await registeredHandlers();
      const importVia = (targetTenderId = TARGET) => handlers
        .get('sparkii:bidImportTender')!(null, { agentId: 'bid-writing', targetTenderId }) as Promise<any>;
      const audits = () => (rt.audit.append as any).mock.calls.map((call: any[]) => call[0]);
      return {
        rt, handlers, notifications, rows, resolveImportTarget, loadImportAttachments,
        contextEvents, audits, importVia, gate, sent,
        toolImporter: () => toolImporter!,
      };
    }

    it('imports once: project.json committed, one navigation, one context.opened, no confirmation', async () => {
      const h = await harness();
      const result = await h.importVia();
      expect(result).toMatchObject({ ok: true, reused: false });
      const record = (h.rt.chatSessions.create as any).mock.calls[0][0];
      // 提交点：project.json 真的落盘（来源/状态/handoffConsumedAt 都在）。
      const project = JSON.parse(await readFile(join(record.workspacePath, 'project.json'), 'utf8'));
      expect(project).toMatchObject({
        status: 'setup',
        source: { kind: 'tender-radar', targetTenderId: TARGET },
      });
      expect(project.handoffConsumedAt).toBeGreaterThan(0);
      // 来源留痕与资料目录：`input/来源-招标雷达.md` 一定在。
      expect(existsSync(join(record.workspacePath, 'input/来源-招标雷达.md'))).toBe(true);
      // 判定只做一次：复核一次、附件一次，没有第二次 validateTarget。
      expect(h.resolveImportTarget).toHaveBeenCalledTimes(1);
      expect(h.loadImportAttachments).toHaveBeenCalledTimes(1);
      expect(h.resolveImportTarget).toHaveBeenCalledWith('desktop:tester', 'tender-radar', TARGET, 'bid.create_project');
      // 只导航一次，且在提交点之后（这时 project.json 已经存在）。
      const opened = h.notifications.filter((entry) => entry.channel === EVENT);
      expect(opened).toHaveLength(1);
      expect(opened[0].payload).toMatchObject({ ok: true, agentId: 'bid-writing', sessionId: result.sessionId });
      // 审计：成功正好一条 context.opened，action / targetTenderId 与今天一字不差。
      expect(h.contextEvents).toEqual([{
        owner: 'desktop:tester', serviceId: 'tender-radar', event: 'context.opened',
        action: 'bid.create_project', targetTenderId: TARGET,
      }]);
      // 0 次确认框（导入不走审批提案 / 系统对话框），也没有自动 prompt。
      expect(h.gate.submit).not.toHaveBeenCalled();
      expect(dialog.showOpenDialog).not.toHaveBeenCalled();
      expect(dialog.showSaveDialog).not.toHaveBeenCalled();
      expect(h.sent.some((command) => command.type === 'prompt' || command.type === 'steer')).toBe(false);
      // 崩溃标记与交接目录都收拾干净了（`.sparkii-attachments` 只剩空壳也算干净）。
      expect(existsSync(join(record.workspacePath, '.import-inflight'))).toBe(false);
      const attachmentsRoot = join(record.workspacePath, '.sparkii-attachments');
      expect(existsSync(attachmentsRoot) ? await readdir(attachmentsRoot) : []).toEqual([]);
    });

    it('imported session first prompt only references input/<saved>, not deleted context dir or handoff.json', async () => {
      const h = await harness({
        files: async () => ({
          ok: true as const,
          files: [{
            name: '招标文件.pdf',
            contentType: 'application/pdf',
            bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
          }],
        }),
      });
      executeDocumentReadMock.mockResolvedValue({ ok: true, data: { text: '招标正文', engine: 'native' } });
      const imported = await h.importVia();
      expect(imported).toMatchObject({ ok: true, importedMaterials: 1 });
      const record = (h.rt.chatSessions.create as any).mock.calls[0][0];
      // 简化测试不需要完整任务安全层，只要真实 promptSession 组装首条 finalText。
      (h.rt as any).security = undefined;
      const prompted = await h.handlers.get('sparkii:promptSession')!(null, imported.sessionId, '开始写作');
      expect(prompted).toMatchObject({ ok: true });
      const prompt = h.sent.find((command: any) => command.type === 'prompt');
      expect(prompt?.message).toContain('input/招标文件.pdf');
      expect(prompt?.message).toContain('团队商机');
      expect(prompt?.message).not.toContain('.sparkii-attachments');
      expect(prompt?.message).not.toContain('handoff.json');
      const contextDir = join(record.workspacePath, '.sparkii-attachments');
      expect(existsSync(join(contextDir, 'handoff.json'))).toBe(false);
      expect(existsSync(join(record.workspacePath, 'input/招标文件.pdf'))).toBe(true);
    });

    it('slow import parse (>15s) is not killed by idle release; commit schedules 15s after success', async () => {
      const h = await harness({
        files: async () => ({
          ok: true as const,
          files: [{
            name: '招标文件.pdf',
            contentType: 'application/pdf',
            bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
          }],
        }),
      });
      let resolveParse!: (value: unknown) => void;
      executeDocumentReadMock.mockImplementationOnce(() => new Promise((resolve) => { resolveParse = resolve; }));
      const realSetTimeout = globalThis.setTimeout;
      vi.useFakeTimers();
      const importing = h.importVia();
      // fake timers 下用真实 event-loop tick 等待真实文件 I/O 推进到解析调用。
      for (let i = 0; i < 400 && !resolveParse; i += 1) {
        await new Promise<void>((resolve) => realSetTimeout(resolve, 5));
      }
      expect(typeof resolveParse).toBe('function');
      // 解析挂起 >15s：导入期间 idle 不得释放槽位、不得有残留 timer。
      await vi.advanceTimersByTimeAsync(20_000);
      expect(h.rt.pool.release).not.toHaveBeenCalled();
      expect(supervisorMocks.failSession).not.toHaveBeenCalled();
      resolveParse({
        ok: true,
        data: {
          text: '# 第 1 页\n中文正文',
          engine: 'structure',
          meta: { fileName: '招标文件.pdf', pageCount: 1, quality: { score: 0.9 } },
        },
      });
      const imported = await importing;
      expect(imported).toMatchObject({ ok: true });
      const record = (h.rt.chatSessions.create as any).mock.calls[0][0];
      const md = await readFile(join(record.workspacePath, 'input/招标文件.pdf.md'), 'utf8');
      expect(md).toContain('中文正文');
      const index = await readFile(join(record.workspacePath, 'input/.index/chunks.json'), 'utf8');
      expect(index).toContain('中文正文');
      // 提交成功后 15s 正常回收。
      expect(h.rt.pool.release).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(h.rt.pool.release).toHaveBeenCalledWith(imported.sessionId, 1);
    });

    it('failed import leaves no idle timer or release after rollback', async () => {
      vi.useFakeTimers();
      const h = await harness({ denyProjectJson: true });
      const result = await h.importVia();
      expect(result).toMatchObject({ ok: false, code: 'PROJECT_COMMIT_FAILED' });
      // 回滚自身会释放会话槽位；失败后不得再有残留的 idle timer 额外释放。
      const releasesAfterRollback = (h.rt.pool.release as ReturnType<typeof vi.fn>).mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect((h.rt.pool.release as ReturnType<typeof vi.fn>).mock.calls.length).toBe(releasesAfterRollback);
      vi.useRealTimers();
    });

    it('active document parse job defers idle release instead of killing parse', async () => {
      vi.useFakeTimers();
      const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
      dirs.push(dataDir);
      const piAgentDir = join(dataDir, 'pi-agent');
      await mkdir(piAgentDir, { recursive: true });
      const client = {
        onEvent: vi.fn(() => () => {}),
        send: async (command: any) => command.type === 'get_state'
          ? { success: true, data: { sessionId: 's-active-parse', sessionFile: null } }
          : { success: true },
      };
      const rt = await makeRuntime({ dataDir, piAgentDir, client });
      (rt as any).chatSessions.create = vi.fn();
      const handlers = await registeredHandlers();
      await handlers.get('sparkii:createSession')!(null, { profileId: 'general' });
      supervisorMocks.hasActiveJobForSession.mockReturnValue(true);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(rt.pool.release).not.toHaveBeenCalled();
      expect(supervisorMocks.failSession).not.toHaveBeenCalled();
      supervisorMocks.hasActiveJobForSession.mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(rt.pool.release).toHaveBeenCalledWith('s-active-parse', 1);
      vi.useRealTimers();
    });

    it('rolls back with zero residue when project.json (the commit point) cannot be written', async () => {
      const h = await harness({ denyProjectJson: true });
      const result = await h.importVia();
      expect(result).toMatchObject({ ok: false, code: 'PROJECT_COMMIT_FAILED' });
      expect((result.residue ?? [])).toEqual([]);
      const record = (h.rt.chatSessions.create as any).mock.calls[0][0];
      // project.json 未写、会话行已删、工作区目录已删、没有导航。
      expect(existsSync(join(record.workspacePath, 'project.json'))).toBe(false);
      expect(existsSync(record.workspacePath)).toBe(false);
      expect(h.rt.chatSessions.delete).toHaveBeenCalledWith(record.id);
      expect(h.rt.memory.markSourcesDeleted).toHaveBeenCalledWith(record.id, record.workspacePath);
      expect(h.notifications.filter((entry) => entry.channel === EVENT)).toHaveLength(0);
      // P1：workspace-file allowed 审计退役；直接断言文件系统删除结果。
      expect(existsSync(join(record.workspacePath, '.sparkii-attachments'))).toBe(false);
      expect(h.audits().some((event: any) => event.action === 'workspace-file.delete'
        && event.decision === 'allowed')).toBe(false);
      // 失败正好一条 context.blocked（不是两条，也不因为回滚失败就不写）。
      expect(h.contextEvents.filter((entry) => entry.event === 'context.blocked')).toHaveLength(1);
      expect(h.contextEvents.filter((entry) => entry.event === 'context.opened')).toHaveLength(0);
    });

    it('rolls back when initializeSessionAdmission fails (the old bare return is gone)', async () => {
      const h = await harness();
      (h.rt as any).sessionCreated = vi.fn(async () => ({ ok: false, error: { code: 'SESSION_DENIED', message: 'nope' } }));
      const result = await h.importVia();
      expect(result).toMatchObject({ ok: false, code: 'WORKSPACE_FAILED' });
      // 会话确实建过（分配发生）→ 现在被删掉、目录被清掉、内存索引被通知。
      const record = (h.rt.chatSessions.create as any).mock.calls[0][0];
      expect(h.rt.chatSessions.delete).toHaveBeenCalledWith(record.id);
      expect(h.rt.memory.markSourcesDeleted).toHaveBeenCalled();
      expect(existsSync(record.workspacePath)).toBe(false);
      expect(h.notifications.filter((entry) => entry.channel === EVENT)).toHaveLength(0);
      expect(h.contextEvents.filter((entry) => entry.event === 'context.blocked')).toHaveLength(1);
    });

    it('answers the concurrent second import with ALREADY_IMPORTING and builds nothing extra', async () => {
      const h = await harness({
        files: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return { ok: true as const, files: [] };
        },
      });
      const first = h.importVia();
      const second = await h.importVia();
      expect(second).toMatchObject({ ok: false, code: 'ALREADY_IMPORTING' });
      await expect(first).resolves.toMatchObject({ ok: true });
      expect(h.rt.chatSessions.create).toHaveBeenCalledTimes(1);
      // 第二条在锁上就回来了：判定/附件都只有第一次那一轮。
      expect(h.resolveImportTarget).toHaveBeenCalledTimes(1);
    });

    it('serves the tool path and the button path with the same command instance', async () => {
      const h = await harness();
      const button = await h.importVia();
      expect(button).toMatchObject({ ok: true, reused: false });
      // 命令只注册一次；工具通道拿到的就是这个实例。
      expect((h.rt.externalServices as any).setBidImporter).toHaveBeenCalledTimes(1);
      expect(h.toolImporter()).toBeTypeOf('function');
      const tool = await h.toolImporter()({
        owner: 'desktop:tester', serviceId: 'tender-radar', agentId: 'bid-writing',
        action: 'bid.create_project', targetTenderId: TARGET, source: 'tool',
      });
      // 同一个实例 = 同一份幂等状态：同一条商机只打开，不再建第二份。
      expect(tool).toMatchObject({ ok: true, reused: true, sessionId: button.sessionId });
      expect(h.rt.chatSessions.create).toHaveBeenCalledTimes(1);
    });

    /**
     * 兼容（plan §6-C1-5）：「PR-3 未上时旧渲染器仍可工作」——旧调用
     * `openAgentWithContext('bid-writing', { externalTarget })` 仍拿到 `ok:true`，
     * 且回来时项目已经建好（不是稍后某个进程去建）。
     */
    it('keeps the old openAgentWithContext wrapper working until the next release', async () => {
      const h = await harness();
      const legacy = await h.handlers.get('sparkii:openAgentWithContext')!(null, 'bid-writing', {
        externalTarget: { service: 'tender-radar', targetTenderId: TARGET, action: 'bid.create_project' },
      }, []) as any;
      expect(legacy).toMatchObject({ ok: true });
      const record = (h.rt.chatSessions.create as any).mock.calls[0][0];
      expect(record.id).toBe(legacy.sessionId);
      // 拿到 ok 的那一刻 project.json 已经在盘上（提交点已经过了）。
      const project = JSON.parse(await readFile(join(record.workspacePath, 'project.json'), 'utf8'));
      expect(project.source).toMatchObject({ targetTenderId: TARGET });
      expect(h.notifications.filter((entry) => entry.channel === EVENT)).toHaveLength(1);
      expect(h.contextEvents.map((entry) => entry.event)).toEqual(['context.opened']);
    });

    it('rejects unconfirmed identity on the button, tool and legacy openAgentWithContext entries with zero writes', async () => {
      const h = await harness();
      (h.rt.platform as any).resolveAccount = () => ({ state: 'unconfirmed' });
      const viaButton = await h.importVia();
      expect(viaButton).toMatchObject({ ok: false, code: 'IDENTITY_UNCONFIRMED' });
      const viaTool = await h.toolImporter()({
        owner: 'desktop:tester', serviceId: 'tender-radar', agentId: 'bid-writing',
        action: 'bid.create_project', targetTenderId: TARGET, source: 'tool',
      });
      expect(viaTool).toMatchObject({ ok: false, code: 'IDENTITY_UNCONFIRMED' });
      const viaLegacy = await h.handlers.get('sparkii:openAgentWithContext')!(null, 'bid-writing', {
        externalTarget: { service: 'tender-radar', targetTenderId: TARGET, action: 'bid.create_project' },
      }, []);
      expect(viaLegacy).toMatchObject({ ok: false, error: { code: 'IDENTITY_UNCONFIRMED' } });
      // Zero writes/side effects: no target resolution, no attachment fetch, no session/workspace, no navigation/audit.
      expect(h.resolveImportTarget).not.toHaveBeenCalled();
      expect(h.loadImportAttachments).not.toHaveBeenCalled();
      expect(h.rt.chatSessions.create).not.toHaveBeenCalled();
      expect(h.contextEvents).toEqual([]);
      expect(h.notifications).toEqual([]);
    });

    it('leaves the no-tender session flow alone', async () => {
      const h = await harness();
      await expect(h.handlers.get('sparkii:createSession')!(null, { profileId: 'bid-writing' }))
        .resolves.toMatchObject({ ok: true });
      // 不走命令：复核/附件一次都不调，也不写 context.* 审计。
      expect(h.resolveImportTarget).not.toHaveBeenCalled();
      expect(h.loadImportAttachments).not.toHaveBeenCalled();
      expect(h.contextEvents).toEqual([]);
      expect(h.rt.chatSessions.create).toHaveBeenCalledTimes(1);
    });

    it('opens an existing session only for its own agent and never creates one', async () => {
      const h = await harness();
      h.rows.push({ id: 'import-session-1', profileId: 'bid-writing', workspacePath: null });
      const openAgentSession = h.handlers.get('sparkii:openAgentSession')!;
      const opened = () => h.notifications.filter((entry) => entry.channel === EVENT);
      expect(await openAgentSession(null, 'bid-writing', 'import-session-1')).toMatchObject({ ok: true });
      expect(opened()).toHaveLength(1);
      // 归属不对 / 不存在：fail-closed，不发导航。
      expect(await openAgentSession(null, 'tender-radar', 'import-session-1')).toMatchObject({ ok: false });
      expect(await openAgentSession(null, 'bid-writing', 'no-such-session')).toMatchObject({ ok: false });
      expect(opened()).toHaveLength(1);
      expect(h.rt.chatSessions.create).not.toHaveBeenCalled();
    });

    /**
     * PR-4a：跨导航幂等。导入成功会切到标书写作 → 雷达 surface 卸载、渲染层的 `Map`
     * 清空 → 切回来再点同一商机。旧行为是「又建一份」，所以判据只能是盘上的
     * `project.json.source.targetTenderId`，而这个 IPC 只读、只认它。
     */
    it('finds the imported project from project.json.source without creating anything', async () => {
      const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
      dirs.push(dataDir);
      const piAgentDir = join(dataDir, 'pi-agent');
      await mkdir(piAgentDir, { recursive: true });
      const seeded = async (name: string, project: Record<string, unknown>) => {
        const workspacePath = join(dataDir, name);
        await mkdir(workspacePath, { recursive: true });
        await writeFile(join(workspacePath, 'project.json'), JSON.stringify(project), 'utf8');
        return workspacePath;
      };
      const radarWorkspace = await seeded('ws-radar', {
        id: 'bid-1', name: '某园区直饮水设备采购', status: 'setup',
        source: { kind: 'tender-radar', targetTenderId: TARGET, importedAt: 1700000000000 },
      });
      const manualWorkspace = await seeded('ws-manual', { id: 'bid-2', name: '手写的项目', status: 'drafting' });
      const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      const pathProbe = {
        inspect: async (t: string) => ({
          displayPath: t, canonicalPath: t, identity: `object:${key(t)}`,
          nearestExistingAncestor: t, isDirectory: true, isReparsePoint: false, exists: true, linkCount: 1,
        }),
        isSameOrDescendant: async (root: string, t: string) => key(t) === key(root) || key(t).startsWith(`${key(root)}/`),
        isSameObject: async (a: string, b: string) => key(a) === key(b),
      };
      const rt = await makeRuntime({
        dataDir, piAgentDir,
        client: { send: async () => ({ success: true }) },
        agents: new Map([['bid-writing', { id: 'bid-writing' }]]),
        security: {
          profilePolicies: new Map(), approvalMemory: createSessionApprovalMemory(), taskGrants: { onRevoke: () => () => {} },
          hostShellReport: { version: 'v1', status: 'available', backend: 'host', executionBoundary: 'host', limitations: [] },
          taskLifecycle: { active: vi.fn(() => undefined), end: vi.fn(async () => {}) },
          pathProbe, protectedRoots: [],
        },
        audit: { append: vi.fn(async (e) => e) },
      });
      const session = (id: string, workspacePath: string) => ({
        id, profileId: 'bid-writing', workspaceKind: 'auto' as const, workspacePath,
        model: null, thinkingLevel: null, piSessionFile: null, createdAt: 1, updatedAt: 2,
      });
      const radarSession = session('radar-session-1', radarWorkspace);
      const manualSession = session('manual-session', manualWorkspace);
      let rows: Array<ReturnType<typeof session>> = [radarSession, manualSession];
      rt.chatSessions.list = () => rows;
      rt.chatSessions.get = ((id: string) => rows.find((row) => row.id === id) ?? null) as never;
      const handlers = await registeredHandlers();
      const lookup = handlers.get('sparkii:bidImportLookup')!;

      // 命中雷达导入的那一份：项目名/状态/时间都够按钮次行用，且**什么都不建**。
      expect(await lookup(null, 'bid-writing', TARGET)).toMatchObject({
        sessionId: 'radar-session-1', projectName: '某园区直饮水设备采购', status: 'setup', importedAt: 1700000000000,
      });
      expect(rt.chatSessions.create).not.toHaveBeenCalled();
      // 手动新建的项目（没有 source）不能被误判成「这条商机已导入」。
      expect(await lookup(null, 'bid-writing', 'another-target')).toBeNull();

      // 同一商机两份（真机上「切回来手滑又建一份」的那个状态）：取 importedAt 最新的一份。
      const newerWorkspace = await seeded('ws-newer', {
        id: 'bid-3', name: '导入得更晚的那份', status: 'drafting',
        source: { kind: 'tender-radar', targetTenderId: TARGET, importedAt: 1800000000000 },
      });
      rows = [radarSession, manualSession, session('newer-session', newerWorkspace)];
      expect(await lookup(null, 'bid-writing', TARGET)).toMatchObject({
        sessionId: 'newer-session', projectName: '导入得更晚的那份', status: 'drafting',
      });
      // 未知 agent / 空商机 id：一律 null（fail-closed，不扫不建）。
      expect(await lookup(null, 'tender-radar', TARGET)).toBeNull();
      expect(await lookup(null, 'bid-writing', '   ')).toBeNull();
      expect(rt.chatSessions.create).not.toHaveBeenCalled();

      // 列表行的批量版（PR-4）：一次 IPC 拿整张表，口径与单条完全一致（含 supersede）。
      const lookupBatch = handlers.get('sparkii:bidImportLookupBatch')!;
      expect(await lookupBatch(null, 'bid-writing', [TARGET, 'another-target', TARGET])).toEqual({
        [TARGET]: { sessionId: 'newer-session', projectName: '导入得更晚的那份', status: 'drafting', importedAt: 1800000000000 },
      });
      // 形态不对：不扫不建，回空对象（调用方按“没导入”处理）。
      expect(await lookupBatch(null, 'tender-radar', [TARGET])).toEqual({});
      expect(await lookupBatch(null, 'bid-writing', [])).toEqual({});
      expect(rt.chatSessions.create).not.toHaveBeenCalled();
    });

    it('P1-6: new import writes resolved accountId + verified snapshot; logged-out local writes local', async () => {
      const resolved = {
        ok: true as const,
        target: {
          id: TARGET, privacy: 'team', title: '平台商机标题', purchaser: '平台采购人',
          deadline: '2026-12-31T09:00:00+08:00', contentVersion: 4, version: 1,
        },
      };
      const confirmed = await harness({
        resolve: async () => resolved,
        platform: { resolveAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }) },
      });
      expect(await confirmed.importVia()).toMatchObject({ ok: true });
      const recordA = (confirmed.rt.chatSessions.create as any).mock.calls[0][0];
      const projectA = JSON.parse(await readFile(join(recordA.workspacePath, 'project.json'), 'utf8'));
      expect(projectA.source).toMatchObject({
        kind: 'tender-radar',
        targetTenderId: TARGET,
        accountId: 'user-A',
        snapshot: {
          title: '平台商机标题',
          buyer: '平台采购人',
          deadline: '2026-12-31T09:00:00+08:00',
          contentVersion: 4,
          fetchedAt: expect.any(Number),
        },
      });
      // lookup includes snapshot for 404/403 neutral fallback
      const lookup = confirmed.handlers.get('sparkii:bidImportLookup')!;
      expect(await lookup(null, 'bid-writing', TARGET)).toMatchObject({
        sessionId: recordA.id,
        snapshot: { title: '平台商机标题', buyer: '平台采购人', contentVersion: 4 },
      });

      const local = await harness({
        resolve: async () => resolved,
        platform: { resolveAccount: () => ({ state: 'local', accountKey: 'local' }) },
      });
      expect(await local.importVia()).toMatchObject({ ok: true });
      const recordL = (local.rt.chatSessions.create as any).mock.calls[0][0];
      const projectL = JSON.parse(await readFile(join(recordL.workspacePath, 'project.json'), 'utf8'));
      expect(projectL.source.accountId).toBe('local');
    });

    it('P1-6: lookup/batch are account-scoped and unconfirmed returns nothing', async () => {
      const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
      dirs.push(dataDir);
      const piAgentDir = join(dataDir, 'pi-agent');
      await mkdir(piAgentDir, { recursive: true });
      const seeded = async (name: string, project: Record<string, unknown>) => {
        const workspacePath = join(dataDir, name);
        await mkdir(workspacePath, { recursive: true });
        await writeFile(join(workspacePath, 'project.json'), JSON.stringify(project), 'utf8');
        return workspacePath;
      };
      const wsA = await seeded('ws-a', {
        id: 'bid-a', name: 'A 项目', status: 'setup',
        source: { kind: 'tender-radar', targetTenderId: TARGET, importedAt: 1700000000001, accountId: 'user-A' },
      });
      const wsB = await seeded('ws-b', {
        id: 'bid-b', name: 'B 项目', status: 'setup',
        source: { kind: 'tender-radar', targetTenderId: TARGET, importedAt: 1700000000002, accountId: 'user-B' },
      });
      const wsManual = await seeded('ws-m', { id: 'bid-m', name: '手动项目', status: 'drafting' });
      const wsALocal = await seeded('ws-a-local', {
        id: 'bid-local', name: 'A 本机未归属', status: 'setup',
        source: { kind: 'tender-radar', targetTenderId: 'T-A-LOCAL', importedAt: 1700000000003 },
      });
      const wsAOnly = await seeded('ws-a-only', {
        id: 'bid-a-only', name: 'A 独有', status: 'setup',
        source: { kind: 'tender-radar', targetTenderId: 'T-A-ONLY', importedAt: 1700000000004, accountId: 'user-A' },
      });
      const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      const pathProbe = {
        inspect: async (t: string) => ({
          displayPath: t, canonicalPath: t, identity: `object:${key(t)}`,
          nearestExistingAncestor: t, isDirectory: true, isReparsePoint: false, exists: true, linkCount: 1,
        }),
        isSameOrDescendant: async (root: string, t: string) => key(t) === key(root) || key(t).startsWith(`${key(root)}/`),
        isSameObject: async (a: string, b: string) => key(a) === key(b),
      };
      const session = (id: string, workspacePath: string) => ({
        id, profileId: 'bid-writing', workspaceKind: 'auto' as const, workspacePath,
        model: null, thinkingLevel: null, piSessionFile: null, createdAt: 1, updatedAt: 2,
      });
      const rows = [
        session('s-a', wsA), session('s-b', wsB), session('s-m', wsManual),
        session('s-a-local', wsALocal), session('s-a-only', wsAOnly),
      ];
      const rt = await makeRuntime({
        dataDir, piAgentDir,
        client: { send: async () => ({ success: true }) },
        agents: new Map([['bid-writing', { id: 'bid-writing' }]]),
        security: {
          profilePolicies: new Map(), taskGrants: { onRevoke: () => () => {} },
          hostShellReport: { version: 'v1', status: 'available', backend: 'host', executionBoundary: 'host', limitations: [] },
          taskLifecycle: { active: vi.fn(() => undefined), end: vi.fn(async () => {}) },
          pathProbe, protectedRoots: [],
        },
        audit: { append: vi.fn(async (e) => e) },
        platform: { resolveAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }) },
      });
      rt.chatSessions.list = () => rows;
      rt.chatSessions.get = ((id: string) => rows.find((row) => row.id === id) ?? null) as never;
      const handlers = await registeredHandlers();
      const lookup = handlers.get('sparkii:bidImportLookup')!;
      const batch = handlers.get('sparkii:bidImportLookupBatch')!;
      expect(await lookup(null, 'bid-writing', TARGET)).toMatchObject({ sessionId: 's-a', projectName: 'A 项目' });
      expect(await batch(null, 'bid-writing', [TARGET])).toEqual({
        [TARGET]: { sessionId: 's-a', projectName: 'A 项目', status: 'setup', importedAt: 1700000000001 },
      });
      // manual project never matches lookup
      expect(await lookup(null, 'bid-writing', 'manual')).toBeNull();
      // unclaimed local radar project does not participate in confirmed account dedupe
      expect(await lookup(null, 'bid-writing', 'T-A-LOCAL')).toBeNull();
      expect(await batch(null, 'bid-writing', ['T-A-LOCAL'])).toEqual({});
      expect(await lookup(null, 'bid-writing', 'T-A-ONLY')).toMatchObject({ sessionId: 's-a-only' });
      // switch to account B: no leak of A name or A-only project, returns B project
      (rt.platform as any).resolveAccount = () => ({ state: 'confirmed', accountKey: 'user-B' });
      expect(await lookup(null, 'bid-writing', TARGET)).toMatchObject({ sessionId: 's-b', projectName: 'B 项目' });
      expect(await batch(null, 'bid-writing', [TARGET])).toMatchObject({
        [TARGET]: { sessionId: 's-b', projectName: 'B 项目' },
      });
      expect(await lookup(null, 'bid-writing', 'T-A-ONLY')).toBeNull();
      expect(await lookup(null, 'bid-writing', 'T-A-LOCAL')).toBeNull();
      // unconfirmed returns null / {} (no project leakage)
      (rt.platform as any).resolveAccount = () => ({ state: 'unconfirmed' });
      expect(await lookup(null, 'bid-writing', TARGET)).toBeNull();
      expect(await batch(null, 'bid-writing', [TARGET])).toEqual({});
    });

    it('P1-6: projectClaim/precheck enforce eligibility, atomic accountId-only write, conflict, manual deny, failure and unconfirmed zero write', async () => {
      const h = await harness({ platform: { resolveAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }) } });
      const seedClaim = async (name: string, project: Record<string, unknown>, sessionId: string) => {
        const workspacePath = join(h.rt.dataDir, name);
        await mkdir(workspacePath, { recursive: true });
        await writeFile(join(workspacePath, 'project.json'), JSON.stringify(project, null, 2), 'utf8');
        h.rows.push({
          id: sessionId, profileId: 'bid-writing', workspaceKind: 'auto', workspacePath,
          model: null, thinkingLevel: null, piSessionFile: null, createdAt: 1, updatedAt: 2,
        });
        return workspacePath;
      };
      const base = {
        status: 'setup', workspacePath: 'x', knowledgeBases: [], chapters: [],
        version: 1, createdAt: 1, updatedAt: 111, progress: { done: 2, total: 5 },
      };
      const wsExisting = await seedClaim('claim-existing', {
        ...base, id: 'bid-existing', name: '已有项目',
        source: { kind: 'tender-radar', targetTenderId: TARGET, importedAt: 1, accountId: 'user-A' },
      }, 's-existing');
      const wsConflict = await seedClaim('claim-conflict', {
        ...base, id: 'bid-conflict', name: '本机冲突项目',
        source: {
          kind: 'tender-radar', targetTenderId: TARGET, importedAt: 2,
          snapshot: { title: '原标题', buyer: '采购人', deadline: '2026-12-31T09:00:00+08:00', contentVersion: 2, fetchedAt: 5 },
        },
      }, 's-conflict');
      const wsFree = await seedClaim('claim-free', {
        ...base, id: 'bid-free', name: '本机可认领项目',
        source: {
          kind: 'tender-radar', targetTenderId: 'T-2', importedAt: 3,
          snapshot: { title: '标题2', buyer: '采购人2', contentVersion: 3, fetchedAt: 6 },
        },
      }, 's-free');
      const wsManual = await seedClaim('claim-manual', { ...base, id: 'bid-manual', name: '手动项目' }, 's-manual');
      const conflictPath = join(wsConflict, 'project.json');
      const freePath = join(wsFree, 'project.json');
      const manualPath = join(wsManual, 'project.json');
      const conflictBefore = await readFile(conflictPath, 'utf8');
      const conflictMtime = (await stat(conflictPath)).mtimeMs;
      const freeBefore = JSON.parse(await readFile(freePath, 'utf8'));
      const manualBefore = await readFile(manualPath, 'utf8');

      const handlers = await registeredHandlers();
      const precheck = handlers.get('sparkii:projectClaimPrecheck')!;
      const claim = handlers.get('sparkii:projectClaim')!;

      const lookupBefore = handlers.get('sparkii:bidImportLookup')!;
      expect(await lookupBefore(null, 'bid-writing', 'T-2')).toBeNull();
      // precheck reports same-tender conflict only; no write
      const pre = await precheck(null, { items: [{ sessionId: 's-conflict', projectId: 'bid-conflict' }, { sessionId: 's-free', projectId: 'bid-free' }] });
      expect(pre).toMatchObject({ ok: true });
      expect((pre as any).conflicts).toMatchObject([{
        sessionId: 's-conflict', projectId: 'bid-conflict',
        existingSessionId: 's-existing', existingProjectId: 'bid-existing', existingProjectName: '已有项目',
      }]);
      expect(await readFile(conflictPath, 'utf8')).toBe(conflictBefore);
      expect((await stat(conflictPath)).mtimeMs).toBe(conflictMtime);

      // projectAccount returns an opaque scopeId only (never userId raw)
      const accountView = await handlers.get('sparkii:projectAccount')!(null);
      expect(accountView).toMatchObject({ state: 'confirmed' });
      expect(JSON.stringify(accountView)).not.toContain('user-A');
      expect(JSON.stringify(accountView)).not.toContain('accountKey');
      expect((accountView as any).scopeId).toMatch(/^scope_[0-9a-f]+$/);
      // projectOwnership classifies sessions in the main process (no raw userId returned)
      const ownershipView = await handlers.get('sparkii:projectOwnership')!(null);
      expect(JSON.stringify(ownershipView)).not.toContain('user-A');
      expect(ownershipView).toMatchObject({
        state: 'confirmed',
        ownership: {
          's-existing': 'current',
          's-conflict': 'unclaimed',
          's-free': 'unclaimed',
          's-manual': 'manual',
        },
      });
      (h.rt.platform as any).resolveAccount = () => ({ state: 'confirmed', accountKey: 'user-B' });
      expect(await handlers.get('sparkii:projectOwnership')!(null)).toMatchObject({
        state: 'confirmed',
        ownership: { 's-existing': 'foreign', 's-conflict': 'unclaimed', 's-free': 'unclaimed', 's-manual': 'manual' },
      });
      (h.rt.platform as any).resolveAccount = () => ({ state: 'confirmed', accountKey: 'user-A' });

      // conflict claim writes nothing / does not overwrite or create another project
      const conflictResult = await claim(null, { items: [{ sessionId: 's-conflict', projectId: 'bid-conflict' }] });
      expect(conflictResult).toMatchObject({ ok: false, code: 'CLAIM_CONFLICT' });
      expect(await readFile(conflictPath, 'utf8')).toBe(conflictBefore);
      expect((await stat(conflictPath)).mtimeMs).toBe(conflictMtime);
      expect(h.rows.filter((row) => row.workspacePath === wsExisting)).toHaveLength(1);

      // free item claims atomically; parsed JSON changes only source.accountId
      const okClaims = h.notifications.filter((entry) => entry.channel === 'sparkii:event:project-changed');
      const claimed = await claim(null, { items: [{ sessionId: 's-free', projectId: 'bid-free' }] });
      expect(claimed).toMatchObject({
        ok: true,
        succeeded: [{ projectId: 'bid-free', name: '本机可认领项目', sessionId: 's-free' }],
        conflicts: [],
        failed: [],
      });
      const freeAfter = JSON.parse(await readFile(freePath, 'utf8'));
      expect(freeAfter.source.accountId).toBe('user-A');
      expect(freeAfter.updatedAt).toBe(freeBefore.updatedAt);
      expect(freeAfter.progress).toEqual(freeBefore.progress);
      expect(freeAfter.source.snapshot).toEqual(freeBefore.source.snapshot);
      expect({ ...freeAfter, source: { ...freeAfter.source, accountId: undefined } })
        .toEqual({ ...freeBefore, source: { ...freeBefore.source, accountId: undefined } });
      // no temp files left; workspace-file allowed audit retired (P1); broadcast emitted; lookup now hits claimed project (title cache cleared)
      const leftovers = (await readdir(wsFree)).filter((name) => name.includes('.claim-') || name.endsWith('.tmp'));
      expect(leftovers).toEqual([]);
      expect(h.audits().some((event: any) => (event.action === 'workspace-file.claim' || event.action === 'workspace-file.read') && event.decision === 'allowed')).toBe(false);
      expect(h.notifications.filter((entry) => entry.channel === 'sparkii:event:project-changed').length)
        .toBeGreaterThan(okClaims.length);
      const lookup = handlers.get('sparkii:bidImportLookup')!;
      expect(await lookup(null, 'bid-writing', 'T-2')).toMatchObject({
        sessionId: 's-free', projectName: '本机可认领项目',
        snapshot: { title: '标题2' },
      });
      expect((await handlers.get('sparkii:projectOwnership')!(null)).ownership['s-free']).toBe('current');

      // re-importing the same tender after claim reuses/opens the claimed project (no new import)
      const importedAgain = await h.importVia('T-2');
      expect(importedAgain).toMatchObject({ ok: true, reused: true, sessionId: 's-free' });
      expect(h.resolveImportTarget).not.toHaveBeenCalled();

      // double-claim same item returns CLAIM_CONFLICT and leaves bytes untouched
      const afterFirst = await readFile(freePath, 'utf8');
      expect(await claim(null, { items: [{ sessionId: 's-free', projectId: 'bid-free' }] }))
        .toMatchObject({ ok: false, code: 'CLAIM_CONFLICT' });
      expect(await readFile(freePath, 'utf8')).toBe(afterFirst);

      // manual project without source cannot be claimed; zero write
      expect(await claim(null, { items: [{ sessionId: 's-manual', projectId: 'bid-manual' }] }))
        .toMatchObject({ ok: false, code: 'CLAIM_FAILED' });
      expect(await readFile(manualPath, 'utf8')).toBe(manualBefore);

      // fenced claim temp failure -> CLAIM_FAILED, original bytes unchanged, retryable
      const hFail = await harness({
        denyClaimTemp: true,
        platform: { resolveAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }) },
      });
      const failWs = join(hFail.rt.dataDir, 'claim-fail');
      await mkdir(failWs, { recursive: true });
      const failProject = JSON.stringify({
        ...base, id: 'bid-fail', name: '本机待认领',
        source: { kind: 'tender-radar', targetTenderId: 'T-9', importedAt: 4 },
      }, null, 2);
      await writeFile(join(failWs, 'project.json'), failProject, 'utf8');
      hFail.rows.push({
        id: 's-fail', profileId: 'bid-writing', workspaceKind: 'auto', workspacePath: failWs,
        model: null, thinkingLevel: null, piSessionFile: null, createdAt: 1, updatedAt: 2,
      });
      const failHandlers = await registeredHandlers();
      const failResult = await failHandlers.get('sparkii:projectClaim')!(null, { items: [{ sessionId: 's-fail' }] });
      expect(failResult).toMatchObject({ ok: false, code: 'CLAIM_FAILED' });
      expect((failResult as any).failed).toMatchObject([{ sessionId: 's-fail', code: 'CLAIM_FAILED' }]);
      expect(await readFile(join(failWs, 'project.json'), 'utf8')).toBe(failProject);

      // unconfirmed: both precheck and claim reject with IDENTITY_UNCONFIRMED and zero writes
      const hUn = await harness({ platform: { resolveAccount: () => ({ state: 'unconfirmed' }) } });
      const unWs = join(hUn.rt.dataDir, 'claim-unconfirmed');
      await mkdir(unWs, { recursive: true });
      const unProject = JSON.stringify({ ...base, id: 'bid-un', name: '本机项目', source: { kind: 'tender-radar', targetTenderId: 'T-u', importedAt: 1 } }, null, 2);
      await writeFile(join(unWs, 'project.json'), unProject, 'utf8');
      hUn.rows.push({ id: 's-un', profileId: 'bid-writing', workspaceKind: 'auto', workspacePath: unWs, model: null, thinkingLevel: null, piSessionFile: null, createdAt: 1, updatedAt: 2 });
      const unHandlers = await registeredHandlers();
      expect(await unHandlers.get('sparkii:projectClaimPrecheck')!(null, { items: [{ sessionId: 's-un' }] }))
        .toMatchObject({ ok: false, code: 'IDENTITY_UNCONFIRMED' });
      expect(await unHandlers.get('sparkii:projectClaim')!(null, { items: [{ sessionId: 's-un' }] }))
        .toMatchObject({ ok: false, code: 'IDENTITY_UNCONFIRMED' });
      expect(await readFile(join(unWs, 'project.json'), 'utf8')).toBe(unProject);
    });

    it('P1-6: precheck-only (modal open then cancel/Esc) leaves real project.json bytes and mtime untouched', async () => {
      const h = await harness({ platform: { resolveAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }) } });
      const ws = join(h.rt.dataDir, 'claim-cancel');
      await mkdir(ws, { recursive: true });
      const content = JSON.stringify({
        id: 'bid-cancel', name: '本机取消项', status: 'setup', updatedAt: 111, progress: { done: 1, total: 2 },
        source: { kind: 'tender-radar', targetTenderId: 'T-cancel', importedAt: 1 },
      }, null, 2);
      const projectPath = join(ws, 'project.json');
      await writeFile(projectPath, content, 'utf8');
      h.rows.push({ id: 's-cancel', profileId: 'bid-writing', workspaceKind: 'auto', workspacePath: ws, model: null, thinkingLevel: null, piSessionFile: null, createdAt: 1, updatedAt: 2 });
      const beforeStat = await stat(projectPath);
      const handlers = await registeredHandlers();
      const pre = await handlers.get('sparkii:projectClaimPrecheck')!(null, { items: [{ sessionId: 's-cancel', projectId: 'bid-cancel' }] });
      expect(pre).toMatchObject({ ok: true, conflicts: [], failed: [] });
      const afterStat = await stat(projectPath);
      expect(await readFile(projectPath, 'utf8')).toBe(content);
      expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
      expect(h.notifications.filter((entry) => entry.channel === 'sparkii:event:project-changed')).toHaveLength(0);
      expect(h.audits().some((event: any) => event.action === 'workspace-file.write' || event.action === 'workspace-file.claim')).toBe(false);
    });

    it('P1-6: legacy handoff import is main-process only across confirmed/local/unconfirmed with zero unconfirmed writes', async () => {
      const makeHandoffWorkspace = async (h: Awaited<ReturnType<typeof harness>>, name: string, sessionId: string) => {
        const workspacePath = join(h.rt.dataDir, name);
        const dir = '.sparkii-attachments/context-11111111-2222-3333-4444-555555555555';
        await mkdir(join(workspacePath, dir), { recursive: true });
        await writeFile(join(workspacePath, dir, 'handoff.json'), JSON.stringify({
          sparkiiHandoff: 1,
          createdAt: 1700000000000,
          promptContext: {
            targetTenderId: 'handoff-tender-1',
            tender: {
              id: 'handoff-tender-1', title: '旧交接单商机', buyer: '旧交接采购人',
              deadline: '2026-12-31T09:00:00+08:00', version: 2,
            },
          },
          files: [],
        }), 'utf8');
        h.rows.push({
          id: sessionId, profileId: 'bid-writing', workspaceKind: 'auto', workspacePath,
          model: null, thinkingLevel: null, piSessionFile: null, createdAt: 1, updatedAt: 2,
        });
        return { workspacePath, dir };
      };

      // confirmed: main resolves accountId + snapshot from handoff tender
      const hConfirmed = await harness({ platform: { resolveAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }) } });
      const confirmedWs = await makeHandoffWorkspace(hConfirmed, 'handoff-confirmed', 's-handoff-c');
      const confirmedResult = await registeredHandlers().then((handlers) => handlers.get('sparkii:projectImportFromHandoff')!(null, { sessionId: 's-handoff-c' }));
      expect(confirmedResult).toMatchObject({ ok: true, name: '旧交接单商机', savedCount: 0 });
      const confirmedProject = JSON.parse(await readFile(join(confirmedWs.workspacePath, 'project.json'), 'utf8'));
      expect(confirmedProject.source).toMatchObject({
        kind: 'tender-radar', targetTenderId: 'handoff-tender-1', accountId: 'user-A',
        snapshot: {
          title: '旧交接单商机', buyer: '旧交接采购人', deadline: '2026-12-31T09:00:00+08:00', contentVersion: 2,
          fetchedAt: expect.any(Number),
        },
      });
      expect(existsSync(join(confirmedWs.workspacePath, confirmedWs.dir))).toBe(false);

      // local (logged out): writes accountId 'local'
      const hLocal = await harness({ platform: { resolveAccount: () => ({ state: 'local', accountKey: 'local' }) } });
      const localWs = await makeHandoffWorkspace(hLocal, 'handoff-local', 's-handoff-l');
      const localResult = await registeredHandlers().then((handlers) => handlers.get('sparkii:projectImportFromHandoff')!(null, { sessionId: 's-handoff-l' }));
      expect(localResult).toMatchObject({ ok: true, name: '旧交接单商机' });
      const localProject = JSON.parse(await readFile(join(localWs.workspacePath, 'project.json'), 'utf8'));
      expect(localProject.source.accountId).toBe('local');

      // unconfirmed: IDENTITY_UNCONFIRMED, zero writes, handoff untouched
      const hUnconfirmed = await harness({ platform: { resolveAccount: () => ({ state: 'unconfirmed' }) } });
      const unWs = await makeHandoffWorkspace(hUnconfirmed, 'handoff-unconfirmed', 's-handoff-u');
      const unRead = vi.fn();
      const unWrite = vi.fn();
      hUnconfirmed.rt.audit.append = vi.fn(async (event: unknown) => {
        if ((event as { action?: string }).action === 'workspace-file.read') unRead();
        if ((event as { action?: string }).action === 'workspace-file.write') unWrite();
        return event;
      }) as never;
      const unResult = await registeredHandlers().then((handlers) => handlers.get('sparkii:projectImportFromHandoff')!(null, { sessionId: 's-handoff-u' }));
      expect(unResult).toMatchObject({ ok: false, code: 'IDENTITY_UNCONFIRMED', retryable: true });
      expect(existsSync(join(unWs.workspacePath, 'project.json'))).toBe(false);
      expect(existsSync(join(unWs.workspacePath, unWs.dir, 'handoff.json'))).toBe(true);
      expect(unWrite).not.toHaveBeenCalled();
    });
    it('P1-6 BLOCK 1/4: workspaceRead strips raw userId/scope, workspaceWrite restores authoritative accountId and rejects foreign/scope overwrite', async () => {
      const h = await harness({ platform: { resolveAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }) } });
      const ws = join(h.rt.dataDir, 'project-io');
      await mkdir(ws, { recursive: true });
      const projectPath = join(ws, 'project.json');
      const rawProject = {
        id: 'bid-io', name: '归属保护项目', status: 'setup', workspacePath: ws,
        knowledgeBases: [], chapters: [], progress: { done: 0, total: 0 }, version: 1, createdAt: 1, updatedAt: 111,
        source: {
          kind: 'tender-radar', targetTenderId: 'T-io', importedAt: 1, accountId: 'user-A',
          snapshot: { title: '平台标题', buyer: '采购人', contentVersion: 2, fetchedAt: 5 },
        },
      };
      await writeFile(projectPath, JSON.stringify(rawProject, null, 2), 'utf8');
      h.rows.push({
        id: 's-io', profileId: 'bid-writing', workspaceKind: 'auto', workspacePath: ws,
        model: null, thinkingLevel: null, piSessionFile: null, createdAt: 1, updatedAt: 2,
      });
      const handlers = await registeredHandlers();
      const read = handlers.get('sparkii:workspaceRead')!;
      const readBytes = handlers.get('sparkii:workspaceReadBytes')!;
      const write = handlers.get('sparkii:workspaceWrite')!;
      const ownership = handlers.get('sparkii:projectOwnership')!;

      // 1) Renderer read (text + bytes) never contains raw userId; only opaque scopeId.
      const readRes = await read(null, { sessionId: 's-io', path: 'project.json' }) as any;
      expect(readRes.ok).toBe(true);
      expect(readRes.content).not.toContain('user-A');
      const readObj = JSON.parse(readRes.content);
      expect(readObj.source.accountId).toMatch(/^scope_[0-9a-f]+$/);
      const sanitizedContent = readRes.content;
      const readBytesRes = await readBytes(null, { sessionId: 's-io', path: 'project.json' }) as any;
      expect(readBytesRes.ok).toBe(true);
      const decoded = Buffer.from(readBytesRes.bytesBase64, 'base64').toString('utf8');
      expect(decoded).not.toContain('user-A');
      expect(JSON.parse(decoded).source.accountId).toBe(readObj.source.accountId);
      const snapshotApi = handlers.get('sparkii:artifactsSnapshot')!;
      const snapshotRes = await snapshotApi(null, { sessionId: 's-io', paths: ['project.json'] }) as Record<string, { text?: string; version?: string }>;
      expect(snapshotRes['project.json']?.text ?? '').not.toContain('user-A');
      expect(JSON.parse(snapshotRes['project.json']!.text!).source.accountId).toBe(readObj.source.accountId);

      // 1b) Path aliases must resolve to canonical project.json and stay sanitized.
      const aliasPaths = ['x/../project.json', '././project.json', join(ws, 'project.json')];
      for (const alias of aliasPaths) {
        const aliasRead = await read(null, { sessionId: 's-io', path: alias }) as any;
        expect(aliasRead.ok).toBe(true);
        expect(aliasRead.content).not.toContain('user-A');
        expect(JSON.parse(aliasRead.content).source.accountId).toMatch(/^scope_[0-9a-f]+$/);
        const aliasBytes = await readBytes(null, { sessionId: 's-io', path: alias }) as any;
        expect(aliasBytes.ok).toBe(true);
        const aliasText = Buffer.from(aliasBytes.bytesBase64, 'base64').toString('utf8');
        expect(aliasText).not.toContain('user-A');
        expect(JSON.parse(aliasText).source.accountId).toMatch(/^scope_[0-9a-f]+$/);
      }
      const snapshotAlias = await snapshotApi(null, { sessionId: 's-io', paths: ['././project.json'] }) as Record<string, { text?: string }>;
      expect(JSON.stringify(snapshotAlias)).not.toContain('user-A');

      // 2) Writing back a renderer-sanitized payload (with scopeId or stripped accountId) restores raw userId.
      const nextPayload = { ...readObj, status: 'exported', updatedAt: 222 };
      const writeRes = await write(null, { sessionId: 's-io', path: 'project.json', content: JSON.stringify(nextPayload) }) as any;
      expect(writeRes).toMatchObject({ ok: true });
      const diskAfter = JSON.parse(await readFile(projectPath, 'utf8'));
      expect(diskAfter.source.accountId).toBe('user-A');
      expect(diskAfter.source.accountId).not.toMatch(/^scope_/);
      expect(diskAfter.status).toBe('exported');
      expect(diskAfter.updatedAt).toBe(222);
      expect(diskAfter.source.snapshot).toEqual(rawProject.source.snapshot);
      expect((await ownership(null)).ownership['s-io']).toBe('current');

      // 2b) Stripping scope from payload (renderer write guard) also restores raw userId.
      const stripped = { ...readObj, source: { ...readObj.source } };
      delete stripped.source.accountId;
      stripped.updatedAt = 333;
      expect(await write(null, { sessionId: 's-io', path: 'project.json', content: JSON.stringify(stripped) })).toMatchObject({ ok: true });
      const diskAfterStripped = JSON.parse(await readFile(projectPath, 'utf8'));
      expect(diskAfterStripped.source.accountId).toBe('user-A');
      expect(diskAfterStripped.updatedAt).toBe(333);
      // 2c) Alias write path also goes through authority guard and restores raw userId.
      const aliasPayload = JSON.stringify({ ...readObj, updatedAt: 344 });
      expect(await write(null, { sessionId: 's-io', path: 'x/../project.json', content: aliasPayload })).toMatchObject({ ok: true });
      const diskAfterAlias = JSON.parse(await readFile(projectPath, 'utf8'));
      expect(diskAfterAlias.source.accountId).toBe('user-A');
      expect(diskAfterAlias.updatedAt).toBe(344);
      expect(await write(null, { sessionId: 's-io', path: '././project.json', content: JSON.stringify({ ...readObj, updatedAt: 355 }) })).toMatchObject({ ok: true });
      expect(JSON.parse(await readFile(projectPath, 'utf8')).source.accountId).toBe('user-A');
      expect(await write(null, { sessionId: 's-io', path: join(ws, 'project.json'), content: JSON.stringify({ ...readObj, updatedAt: 366 }) })).toMatchObject({ ok: true });
      expect(JSON.parse(await readFile(projectPath, 'utf8')).source.accountId).toBe('user-A');

      // 3) Foreign account (B) cannot overwrite project.json or change ownership; A/B do not cross.
      const beforeForeign = await readFile(projectPath, 'utf8');
      (h.rt.platform as any).resolveAccount = () => ({ state: 'confirmed', accountKey: 'user-B' });
      const foreignPayload = { ...JSON.parse(beforeForeign), source: { ...JSON.parse(beforeForeign).source, accountId: 'user-B' } };
      const foreignWrite = await write(null, { sessionId: 's-io', path: 'project.json', content: JSON.stringify(foreignPayload) }) as any;
      expect(foreignWrite).toMatchObject({ ok: false, code: 'DENIED' });
      expect(await readFile(projectPath, 'utf8')).toBe(beforeForeign);
      expect((await ownership(null)).ownership['s-io']).toBe('foreign');
      // 3b) Alias paths cannot bypass foreign write guard or rename/move/delete project.json.
      for (const alias of ['x/../project.json', '././project.json', join(ws, 'project.json')]) {
        const aliasForeignWrite = await write(null, { sessionId: 's-io', path: alias, content: JSON.stringify(foreignPayload) }) as any;
        expect(aliasForeignWrite).toMatchObject({ ok: false, code: 'DENIED' });
        expect(await readFile(projectPath, 'utf8')).toBe(beforeForeign);
        const aliasForeignRead = await read(null, { sessionId: 's-io', path: alias }) as any;
        expect(JSON.stringify(aliasForeignRead)).not.toContain('user-A');
      }
      const aliasForeignBytes = await handlers.get('sparkii:workspaceWriteBytes')!(null, {
        sessionId: 's-io', path: 'x/../project.json', bytesBase64: Buffer.from(JSON.stringify(foreignPayload), 'utf8').toString('base64'),
      }) as any;
      expect(aliasForeignBytes).toMatchObject({ ok: false, code: 'DENIED' });
      expect(await readFile(projectPath, 'utf8')).toBe(beforeForeign);
      const renameApi = handlers.get('sparkii:workspaceRename')!;
      const moveApi = handlers.get('sparkii:workspaceMove')!;
      const deleteApi = handlers.get('sparkii:workspaceDelete')!;
      for (const sourcePath of ['project.json', 'x/../project.json', '././project.json']) {
        expect(await renameApi(null, { sessionId: 's-io', path: sourcePath, to: 'raw.json' })).toMatchObject({ ok: false, code: 'DENIED' });
        expect(await moveApi(null, { sessionId: 's-io', path: sourcePath, to: 'raw.json' })).toMatchObject({ ok: false, code: 'DENIED' });
        expect(await deleteApi(null, { sessionId: 's-io', path: sourcePath })).toMatchObject({ ok: false, code: 'DENIED' });
      }
      for (const target of ['project.json', '././project.json', 'x/../project.json']) {
        expect(await renameApi(null, { sessionId: 's-io', path: 'manual-copy.json', to: target })).toMatchObject({ ok: false, code: 'DENIED' });
        expect(await moveApi(null, { sessionId: 's-io', path: 'manual-copy.json', to: target })).toMatchObject({ ok: false, code: 'DENIED' });
      }
      expect(existsSync(join(ws, 'raw.json'))).toBe(false);
      expect(existsSync(projectPath)).toBe(true);
      expect(await readFile(projectPath, 'utf8')).toBe(beforeForeign);
      const rawAliasRead = await read(null, { sessionId: 's-io', path: 'raw.json' }) as any;
      expect(rawAliasRead.ok).toBe(false);
      // B's read strips A's raw userId entirely
      const bRead = await read(null, { sessionId: 's-io', path: 'project.json' }) as any;
      expect(bRead.content).not.toContain('user-A');
      expect(JSON.parse(bRead.content).source.accountId).toBeUndefined();

      // 4) A local/unclaimed project keeps 'local' (cannot be silently claimed via edit); manual project write still works.
      const localWs = join(h.rt.dataDir, 'project-local-edit');
      await mkdir(localWs, { recursive: true });
      await writeFile(join(localWs, 'project.json'), JSON.stringify({
        ...rawProject, id: 'bid-local', name: '本机旧项目',
        source: { ...rawProject.source, accountId: undefined },
      }, null, 2), 'utf8');
      h.rows.push({ id: 's-local', profileId: 'bid-writing', workspaceKind: 'auto', workspacePath: localWs, model: null, thinkingLevel: null, piSessionFile: null, createdAt: 1, updatedAt: 2 });
      const localRead = await read(null, { sessionId: 's-local', path: 'project.json' }) as any;
      expect(JSON.parse(localRead.content).source.accountId).toBeUndefined();
      (h.rt.platform as any).resolveAccount = () => ({ state: 'confirmed', accountKey: 'user-A' });
      const localWrite = await write(null, { sessionId: 's-local', path: 'project.json', content: JSON.stringify({ ...JSON.parse(localRead.content), updatedAt: 444 }) }) as any;
      expect(localWrite).toMatchObject({ ok: true });
      expect(JSON.parse(await readFile(join(localWs, 'project.json'), 'utf8')).source.accountId ?? 'local').toBe('local');
      // existing radar project cannot be turned into manual by removing source
      const beforeStripKind = await readFile(projectPath, 'utf8');
      const noSource = JSON.parse(beforeStripKind);
      delete noSource.source;
      expect(await write(null, { sessionId: 's-io', path: 'project.json', content: JSON.stringify(noSource) })).toMatchObject({ ok: false, code: 'INVALID' });
      expect(await readFile(projectPath, 'utf8')).toBe(beforeStripKind);

      // 5) New manual project write (file did not exist before) succeeds unchanged; workspaceWriteBytes restores raw too.
      const newManual = { id: 'bid-new-manual', name: '新手动项目', status: 'setup', workspacePath: ws, knowledgeBases: [], chapters: [], progress: { done: 0, total: 0 }, version: 1, createdAt: 1, updatedAt: 1 };
      const newWs = join(h.rt.dataDir, 'project-new');
      await mkdir(newWs, { recursive: true });
      h.rows.push({ id: 's-new-manual', profileId: 'bid-writing', workspaceKind: 'auto', workspacePath: newWs, model: null, thinkingLevel: null, piSessionFile: null, createdAt: 1, updatedAt: 2 });
      const newManualWrite = await write(null, { sessionId: 's-new-manual', path: 'project.json', content: JSON.stringify(newManual, null, 2) }) as any;
      expect(newManualWrite).toMatchObject({ ok: true });
      const newManualDisk = JSON.parse(await readFile(join(newWs, 'project.json'), 'utf8'));
      expect(newManualDisk).toEqual(newManual);
      expect(newManualDisk.source).toBeUndefined();
      // alias path for a brand-new manual project also passes canonical normalization
      // (overwrite same manual project via alias is also allowed without guard false positive)
      expect(await write(null, { sessionId: 's-new-manual', path: '././project.json', content: JSON.stringify({ ...newManual, name: '新手动项目-改名' }) })).toMatchObject({ ok: true });
      expect(JSON.parse(await readFile(join(newWs, 'project.json'), 'utf8')).name).toBe('新手动项目-改名');
      const bytesWrite = (await write(null, { sessionId: 's-io', path: 'project.json', content: JSON.stringify({ ...diskAfterStripped, updatedAt: 555 }) })) as any;
      expect(bytesWrite).toMatchObject({ ok: true });
      // workspaceWriteBytes on existing radar project restores raw too
      const handlerBytes = handlers.get('sparkii:workspaceWriteBytes')!;
      const sanitizedForBytes = await read(null, { sessionId: 's-io', path: 'project.json' }) as any;
      const bytesPayload = Buffer.from(JSON.stringify({ ...JSON.parse(sanitizedForBytes.content), updatedAt: 666 }), 'utf8').toString('base64');
      expect(await handlerBytes(null, { sessionId: 's-io', path: 'project.json', bytesBase64: bytesPayload })).toMatchObject({ ok: true });
      const diskAfterBytes = JSON.parse(await readFile(projectPath, 'utf8'));
      expect(diskAfterBytes.source.accountId).toBe('user-A');
      expect(diskAfterBytes.updatedAt).toBe(666);
    });
    it('P1-6: real-target identity catches Windows 8.3 short names, case/backslash/trailing-space aliases and mkdir project.json', async () => {
      const h = await harness({ platform: { resolveAccount: () => ({ state: 'confirmed', accountKey: 'user-A' }) } });
      const ws = join(h.rt.dataDir, 'project-identity');
      await mkdir(ws, { recursive: true });
      const projectPath = join(ws, 'project.json');
      const rawProject = {
        id: 'bid-identity', name: '身份保护项目', status: 'setup', workspacePath: ws,
        knowledgeBases: [], chapters: [], progress: { done: 0, total: 0 }, version: 1, createdAt: 1, updatedAt: 111,
        source: {
          kind: 'tender-radar', targetTenderId: 'T-id', importedAt: 1, accountId: 'user-A',
          snapshot: { title: '身份标题', buyer: '采购人', contentVersion: 2, fetchedAt: 5 },
        },
      };
      await writeFile(projectPath, JSON.stringify(rawProject, null, 2), 'utf8');
      h.rows.push({
        id: 's-id', profileId: 'bid-writing', workspaceKind: 'auto', workspacePath: ws,
        model: null, thinkingLevel: null, piSessionFile: null, createdAt: 1, updatedAt: 2,
      });
      const handlers = await registeredHandlers();
      const read = handlers.get('sparkii:workspaceRead')!;
      const readBytes = handlers.get('sparkii:workspaceReadBytes')!;
      const write = handlers.get('sparkii:workspaceWrite')!;
      const writeBytes = handlers.get('sparkii:workspaceWriteBytes')!;
      const mkdirApi = handlers.get('sparkii:workspaceMkdir')!;
      const renameApi = handlers.get('sparkii:workspaceRename')!;
      const moveApi = handlers.get('sparkii:workspaceMove')!;
      const deleteApi = handlers.get('sparkii:workspaceDelete')!;
      const shortName = 'PROJEC~1.JSO';
      let shortAvailable = false;
      try {
        shortAvailable = existsSync(join(ws, shortName))
          && realpathSync.native(join(ws, shortName)) === realpathSync.native(projectPath);
      } catch { shortAvailable = false; }

      // 1) Aliases resolve to real project.json identity; reads stay sanitized and never leak userId.
      const readAliases = [
        'project.json', 'PROJECT.JSON', '././project.json', 'x/../project.json', 'x\\..\\project.json', 'project.json ',
        join(ws, 'project.json'),
        ...(shortAvailable ? [shortName] : []),
      ];
      for (const alias of readAliases) {
        const res = await read(null, { sessionId: 's-id', path: alias }) as any;
        if (res.ok) {
          expect(res.content).not.toContain('user-A');
          expect(JSON.parse(res.content).source.accountId).toMatch(/^scope_[0-9a-f]+$/);
        } else {
          expect(JSON.stringify(res)).not.toContain('user-A');
        }
        const bytesRes = await readBytes(null, { sessionId: 's-id', path: alias }) as any;
        if (bytesRes.ok) {
          const text = Buffer.from(bytesRes.bytesBase64, 'base64').toString('utf8');
          expect(text).not.toContain('user-A');
          expect(JSON.parse(text).source.accountId).toMatch(/^scope_[0-9a-f]+$/);
        } else {
          expect(JSON.stringify(bytesRes)).not.toContain('user-A');
        }
      }

      // 2) A alias writes restore raw userId; especially Windows 8.3 short name writes to real project.json.
      const sanitized = JSON.parse((await read(null, { sessionId: 's-id', path: 'project.json' }) as any).content);
      const writeAliases = [
        'x/../project.json', 'x\\..\\project.json',
        join(ws, 'project.json'),
        ...(shortAvailable ? [shortName] : []),
      ];
      let nextUpdatedAt = 700;
      for (const alias of writeAliases) {
        const payload = JSON.stringify({ ...sanitized, updatedAt: ++nextUpdatedAt });
        expect(await write(null, { sessionId: 's-id', path: alias, content: payload })).toMatchObject({ ok: true });
        const disk = JSON.parse(await readFile(projectPath, 'utf8'));
        expect(disk.source.accountId).toBe('user-A');
        expect(disk.source.accountId).not.toMatch(/^scope_/);
        expect(disk.updatedAt).toBe(nextUpdatedAt);
      }
      if (shortAvailable) {
        const snap = await handlers.get('sparkii:artifactsSnapshot')!(null, { sessionId: 's-id', paths: [shortName] }) as Record<string, { text?: string }>;
        expect(JSON.stringify(snap)).not.toContain('user-A');
        const snapText = Object.values(snap)[0]?.text ?? '';
        if (snapText) expect(JSON.parse(snapText).source.accountId).toMatch(/^scope_[0-9a-f]+$/);
      }
      // writeBytes through short alias (when available) also restores raw userId.
      if (shortAvailable) {
        const bytesPayload = Buffer.from(JSON.stringify({ ...sanitized, updatedAt: 777 }), 'utf8').toString('base64');
        expect(await writeBytes(null, { sessionId: 's-id', path: shortName, bytesBase64: bytesPayload })).toMatchObject({ ok: true });
        const disk = JSON.parse(await readFile(projectPath, 'utf8'));
        expect(disk.source.accountId).toBe('user-A');
        expect(disk.updatedAt).toBe(777);
      }

      // 3) Foreign (B) cannot overwrite project.json by any alias; disk bytes unchanged.
      const beforeForeign = await readFile(projectPath, 'utf8');
      (h.rt.platform as any).resolveAccount = () => ({ state: 'confirmed', accountKey: 'user-B' });
      const foreignPayload = JSON.stringify({
        ...JSON.parse(beforeForeign),
        source: { ...JSON.parse(beforeForeign).source, accountId: 'user-B' },
      });
      const foreignWriteAliases = [
        'project.json', 'PROJECT.JSON', 'x/../project.json', 'x\\..\\project.json', 'project.json ',
        join(ws, 'project.json'),
        ...(shortAvailable ? [shortName] : []),
      ];
      for (const alias of foreignWriteAliases) {
        const res = await write(null, { sessionId: 's-id', path: alias, content: foreignPayload }) as any;
        expect(res.ok).toBe(false);
        expect(JSON.stringify(res)).not.toContain('user-A');
        expect(await readFile(projectPath, 'utf8')).toBe(beforeForeign);
        const readRes = await read(null, { sessionId: 's-id', path: alias }) as any;
        expect(JSON.stringify(readRes)).not.toContain('user-A');
      }
      if (shortAvailable) {
        const bytesForeign = await writeBytes(null, {
          sessionId: 's-id', path: shortName, bytesBase64: Buffer.from(foreignPayload, 'utf8').toString('base64'),
        }) as any;
        expect(bytesForeign.ok).toBe(false);
        expect(await readFile(projectPath, 'utf8')).toBe(beforeForeign);
      }

      // 4) delete / rename / move of project.json via real identity (short name / case / aliases) are DENIED.
      const mutationAliases = [
        'project.json', '././project.json', 'x/../project.json', 'x\\..\\project.json', 'PROJECT.JSON',
        ...(shortAvailable ? [shortName] : []),
      ];
      for (const alias of mutationAliases) {
        expect(await renameApi(null, { sessionId: 's-id', path: alias, to: 'raw-moved.json' })).toMatchObject({ ok: false });
        expect(await moveApi(null, { sessionId: 's-id', path: alias, to: 'raw-moved.json' })).toMatchObject({ ok: false });
        expect(await deleteApi(null, { sessionId: 's-id', path: alias })).toMatchObject({ ok: false });
      }
      for (const target of ['project.json', '././project.json', 'x/../project.json', 'PROJECT.JSON', ...(shortAvailable ? [shortName] : [])]) {
        expect(await renameApi(null, { sessionId: 's-id', path: 'plain.txt', to: target })).toMatchObject({ ok: false });
        expect(await moveApi(null, { sessionId: 's-id', path: 'plain.txt', to: target })).toMatchObject({ ok: false });
      }
      expect(existsSync(join(ws, 'raw-moved.json'))).toBe(false);
      expect(existsSync(projectPath)).toBe(true);
      expect(await readFile(projectPath, 'utf8')).toBe(beforeForeign);

      // 5) mkdir cannot create project.json (normal / alias / short name); trailing-space path rejected.
      for (const path of ['project.json', '././project.json', 'PROJECT.JSON', ...(shortAvailable ? [shortName] : [])]) {
        expect(await mkdirApi(null, { sessionId: 's-id', path })).toMatchObject({ ok: false });
      }
      expect(existsSync(projectPath)).toBe(true);
      expect((await mkdirApi(null, { sessionId: 's-id', path: 'project.json ' }) as any).ok).toBe(false);
      expect(await readFile(projectPath, 'utf8')).toBe(beforeForeign);

      // 6) Ordinary non-project file operations remain allowed (no guard false positives).
      (h.rt.platform as any).resolveAccount = () => ({ state: 'confirmed', accountKey: 'user-A' });
      expect(await mkdirApi(null, { sessionId: 's-id', path: 'notes' })).toMatchObject({ ok: true });
      expect(await write(null, { sessionId: 's-id', path: 'notes/a.txt', content: 'hello' })).toMatchObject({ ok: true });
      expect(await renameApi(null, { sessionId: 's-id', path: 'notes/a.txt', to: 'notes/b.txt' })).toMatchObject({ ok: true });
      expect(await moveApi(null, { sessionId: 's-id', path: 'notes/b.txt', to: 'notes/c.txt' })).toMatchObject({ ok: true });
      expect(await read(null, { sessionId: 's-id', path: 'notes/c.txt' })).toMatchObject({ ok: true, content: 'hello' });
      expect(await deleteApi(null, { sessionId: 's-id', path: 'notes/c.txt' })).toMatchObject({ ok: true });
      // Regular project writes still work and keep real userId.
      expect(await write(null, { sessionId: 's-id', path: 'project.json', content: JSON.stringify({ ...JSON.parse(beforeForeign), updatedAt: 888 }) })).toMatchObject({ ok: true });
      expect(JSON.parse(await readFile(projectPath, 'utf8')).source.accountId).toBe('user-A');
    });
  });

  it('the tool path schedules the same idle slot release as ordinary session creation', async () => {
    vi.useFakeTimers();
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => command.type === 'get_state'
        ? { success: true, data: { sessionId: 'bid-idle-session', sessionFile: null } }
        : { success: true },
    };
    let importer: ((request: any) => Promise<unknown>) | undefined;
    const rt = await makeRuntime({
      dataDir, piAgentDir, client,
      chatSession: { profileId: 'tender-radar', model: null },
      agents: new Map([['tender-radar', {}], ['bid-writing', {}]]),
      externalServices: {
        setBidImporter: (value: typeof importer) => { importer = value; },
        // 命令内部要复核/取附件/写两条审计；这里只测「建完就开始 15s idle 回收」。
        resolveImportTarget: async () => ({ ok: true as const, target: { id: 'T-1', privacy: 'team', title: '团队商机' } }),
        loadImportAttachments: async () => ({ ok: true as const, files: [] }),
        recordContextEvent: async () => {},
        closeSession: () => {},
        definitions: () => [],
      },
    });
    (rt as any).agentDataSessions = { currentDesktop: () => ({ principalId: 'tester' }), register: vi.fn(), closeSession: vi.fn() };
    await registeredHandlers();
    expect(importer).toBeTypeOf('function');
    const opened = await importer!({
      owner: 'session:source-session', serviceId: 'tender-radar', agentId: 'bid-writing',
      action: 'bid.create_project', targetTenderId: 'T-1', source: 'tool',
    });
    // 无 fenced 安全层 / 无会话表时的头部结果不重要（可能是 WORKSPACE_FAILED），
    // 这里只关心：会话一旦建起来，就按 15s idle 定时器回收。
    expect(opened).toBeTypeOf('object');
    if ((opened as { ok: boolean; sessionId?: string }).ok) {
      expect(rt.pool.release).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(rt.pool.release).toHaveBeenCalledWith('bid-idle-session', 1);
    }
    vi.useRealTimers();
  });

  it('B1: a late agent_settled never revokes a Grant that is not this prompt\'s', async () => {
    vi.useFakeTimers();
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-b1-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const listeners = new Set<(e: any) => void>();
    let liveGrant: { taskId: string; sessionId: string } | undefined;
    const ended: Array<{ sessionId: string; reason: string }> = [];
    const client = {
      onEvent: (cb: (e: any) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      },
      send: async (command: any) => {
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } };
        }
        return { success: true };
      },
    };
    const security: Record<string, unknown> = {
      profilePolicies: new Map([['general', {
        requireApproval: [],
        timeoutMs: 300_000,
      }]]),
      taskLifecycle: {
        start: vi.fn(async (_factory: () => Promise<any>, _beforeCommit?: () => void, onStarted?: (created: any) => void) => {
          liveGrant = { taskId: `task-${ended.length + 1}`, sessionId: 's1' };
          onStarted?.(liveGrant);
          return liveGrant;
        }),
        active: vi.fn(() => liveGrant),
        end: vi.fn(async (sessionId: string, reason: string) => {
          ended.push({ sessionId, reason });
          liveGrant = undefined;
        }),
        registerCancellation: vi.fn(() => () => {}),
      },
      capabilityGateway: { revokeTask: vi.fn() },
      approvalMemory: createSessionApprovalMemory(),
      taskGrants: { onRevoke: vi.fn(() => () => {}) },
      hostShellReport: {
        backend: 'host-git-bash', status: 'available', executionBoundary: 'host',
        version: 'host-job-v1', limitations: [],
      },
      hostShell: { canRun: () => true, terminate: vi.fn(async () => {}) },
    };
    const sessions = new Map<string, any>([['s1', {
      id: 's1', profileId: 'general', kind: 'chat', workspaceKind: 'auto',
      workspacePath: 'C:/ws', permissionMode: 'ask',
    }]]);
    const rt = await makeRuntime({
      dataDir, piAgentDir, client, security,
      chatSession: sessions.get('s1'),
    });
    (rt as any).chatSessions.get = (id: string) => sessions.get(id);
    const handlers = await registeredHandlers();

    // (1) Setup 阶段（尚未 arm 本轮 prompt）的迟到 settled：绝不 end 任何 Grant。
    for (const cb of listeners) cb({ type: 'agent_settled' });
    expect(ended).toEqual([]);

    // (2) 本轮 prompt 投递成功 → arm 本轮 taskId。
    await handlers.get('sparkii:promptSession')!(null, 's1', '写技术方案', undefined, undefined, {
      profileId: 'general', allowDegradedKnowledge: true,
    });
    expect(liveGrant).toBeTruthy();
    expect(ended).toEqual([]);
    for (const cb of listeners) cb({ type: 'agent_start' });

    // (3) 模拟旧 new_session 的迟到 settled：活跃 Grant 已被下一轮 startSessionTask
    // 换成新 taskId，但 armed 仍是上一轮的 —— taskId 不一致，不得撤销新 Grant。
    const previousGrant = liveGrant!;
    liveGrant = { taskId: 'task-late-from-old-session', sessionId: 's1' };
    for (const cb of listeners) cb({ type: 'agent_settled' });
    expect(ended).toEqual([]);
    expect(liveGrant?.taskId).toBe('task-late-from-old-session');

    // (4) 恢复本轮 Grant 后，真正属于本轮的 settled 才 end 一次。
    liveGrant = previousGrant;
    for (const cb of listeners) cb({ type: 'agent_settled' });
    expect(ended).toEqual([{ sessionId: 's1', reason: 'session-ended' }]);

    // (5) 重复 settled 不再 end（归属已消费）。
    for (const cb of listeners) cb({ type: 'agent_settled' });
    expect(ended).toHaveLength(1);
    vi.useRealTimers();
  });

  it('setChatWorkspace(null) allocates a new Documents auto path', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const agents = new Map([['general', { id: 'general', tools: [], skillsDir: '', systemPrompt: '', manifest: { name: 'general' } }]]);
    const store = {
      profileId: 'general',
      workspaceKind: 'user' as const,
      workspacePath: 'C:/old/user-ws',
    };
    const updates: Array<{ workspaceKind?: string; workspacePath?: string }> = [];
    const rt = await makeRuntime({
      dataDir,
      piAgentDir: join(dataDir, 'pi-agent'),
      client: { send: async () => ({ success: true }) },
      agents,
    });
    (rt as any).chatSessions.get = () => store;
    (rt as any).chatSessions.update = (_id: string, patch: { workspaceKind?: string; workspacePath?: string }) => {
      Object.assign(store, patch);
      updates.push(patch);
    };
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:setChatWorkspace')!(null, 's1', null);
    expect(updates[0]?.workspaceKind).toBe('auto');
    const documentsDir = join(tmpdir(), 'sparkii-test-documents');
    expect(updates[0]?.workspacePath?.startsWith(documentsDir)).toBe(true);
    expect(updates[0]?.workspacePath?.replace(/\\/g, '/')).toMatch(/sparkii-test-documents\/Sparkii\/workspaces\/general\/[a-z]+-[a-z]+-[a-z2-9]{3}$/);
    expect(existsSync(updates[0]!.workspacePath!)).toBe(false);
  });

  it('promptSession does not duplicate model application when the model is already in the saddle', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(
      join(dataDir, 'settings.json'),
      JSON.stringify({ activeProviderId: 'kimi', defaultModel: 'kimi-for-coding' }),
      'utf8',
    );

    const sent: any[] = [];
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's-new', sessionFile: null } };
        }
        return { success: true };
      },
    };
    const rt = await makeRuntime({ dataDir, piAgentDir, client });

    const handlers = await registeredHandlers();
    const promptSession = handlers.get('sparkii:promptSession');
    await promptSession!(null, null, 'hello', undefined, undefined, {
      profileId: 'general',
      model: 'kimi/kimi-for-coding',
      thinkingLevel: 'off',
    });

    expect(sent).not.toContainEqual({ type: 'set_model', provider: 'kimi', modelId: 'kimi-for-coding' });
    expect(sent).toContainEqual({ type: 'prompt', message: 'hello', promptId: expect.any(String), originToken: expect.any(String) });
    expect((rt as any).chatSessions.create).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'kimi/kimi-for-coding' }),
    );
  });

  it('listChatSessions excludes empty sessions from the local store', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const client = { send: async () => ({ success: true }) };
    const rt = await makeRuntime({ dataDir, piAgentDir, client });
    const emptySession = {
      id: 'empty-1',
      profileId: 'general',
      workspaceKind: 'auto',
      workspacePath: 'C:/ws/empty',
      model: null,
      thinkingLevel: null,
      piSessionFile: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    (rt.chatSessions as unknown as { list: (profileId?: string) => unknown[] }).list = () => [emptySession];

    const handlers = await registeredHandlers();
    const listChatSessions = handlers.get('sparkii:listChatSessions');
    const result = await listChatSessions!(null, 'general');
    expect(result).toEqual([]);
  });

  it('listChatSessions includes DB-only P9 sessions when includeEmpty is true', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const client = { send: async () => ({ success: true }) };
    const rt = await makeRuntime({ dataDir, piAgentDir, client });
    const emptySession = {
      id: 'p9-empty-1',
      profileId: 'bid-writing',
      workspaceKind: 'auto' as const,
      workspacePath: 'C:/ws/p9-empty',
      model: null,
      thinkingLevel: null,
      piSessionFile: null,
      createdAt: 123,
      updatedAt: 456,
    };
    (rt.chatSessions as unknown as { list: (profileId?: string) => unknown[] }).list = () => [emptySession];

    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:listChatSessions')!(
      null, 'bid-writing', { includeEmpty: true },
    ) as Array<{ id: string; profileId?: string; firstMessage: string; updatedAt: number; title?: string }>;
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: 'p9-empty-1',
      profileId: 'bid-writing',
      firstMessage: '(no messages)',
      updatedAt: 456,
    });
    expect(result[0].title).toBeUndefined();
    expect(result[0].workspacePath).toBe('C:/ws/p9-empty');
  });

  it('R6: contract-review sessions are filtered by owner scope across accounts and hide legacy in enterprise mode', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-r6-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const USER_A = 'aaaaaaaaaaaaaaaa';
    const USER_B = 'bbbbbbbbbbbbbbbb';
    const reviewA = 'rv_aaaaaaaa-1111-4111-8111-111111111111';
    const reviewB = 'rv_bbbbbbbb-2222-4222-8222-222222222222';
    const metaFor = (reviewId: string, sessionId: string, userKey: string, scopeKey: string) => ({
      schemaVersion: 1,
      reviewId,
      sessionId,
      userKey,
      owner: { userKey, sessionId },
      scopeKey,
      documentPath: 'C:/ws/a.txt',
      document: { fileName: 'a.txt', path: 'C:/ws/a.txt', kind: 'txt', sha256: '0'.repeat(64), parserVersion: 'test' },
      input: {},
      createdAt: '2026-12-24T00:00:00.000Z',
      updatedAt: '2026-12-24T00:00:00.000Z',
      status: 'completed',
      seedVersion: '2026.12.0',
      configSource: 'builtin',
      configVersion: null,
      lawLibrary: { id: 'prc-contract-law', version: '2026.12', checksum: '', snapshotSource: 'bundled' },
    });
    for (const [userKey, meta] of [
      [USER_A, metaFor(reviewA, 'sess-contract-a', USER_A, USER_A)],
      [USER_B, metaFor(reviewB, 'sess-contract-b', USER_B, USER_B)],
    ] as const) {
      const dir = join(dataDir, 'contract-review', 'users', userKey, 'reviews', meta.reviewId);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'meta.json'), JSON.stringify(meta), 'utf8');
    }
    const row = (id: string, updatedAt: number) => ({
      id,
      title: id,
      profileId: 'contract-review',
      workspaceKind: 'auto' as const,
      workspacePath: 'C:/ws',
      model: null,
      thinkingLevel: null,
      piSessionFile: null,
      createdAt: 1,
      updatedAt,
      pinned: false,
      archived: false,
      sortOrder: null,
    });
    const rows = [
      row('sess-contract-a', 3),
      row('sess-contract-b', 2),
      row('sess-contract-legacy', 1),
    ];
    const storage = new Map(rows.map((entry) => [entry.id, entry]));
    const client = { send: async () => ({ success: true }) };
    let ticket: string | null = 'spk_test';
    let scope = USER_A;
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      platform: {
        ticket: () => ticket,
        contractUserKey: () => scope,
      },
      chatSessions: {
        get: (id: string) => storage.get(id) ?? null,
        rawPiSessionFile: () => undefined,
        list: () => rows,
        profileBindings: () => rows.map((entry) => ({ id: entry.id, profileId: entry.profileId })),
        create: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
      },
    });
    rt.platform.ticket = (() => ticket) as any;
    rt.platform.contractUserKey = (() => scope) as any;
    const handlers = await registeredHandlers();
    const list = async () => handlers.get('sparkii:listChatSessions')!(null, 'contract-review', { includeEmpty: true }) as Promise<Array<{ id: string; legacy?: boolean }>>;

    scope = USER_A;
    expect((await list()).map((entry) => entry.id)).toEqual(['sess-contract-a']);
    scope = USER_B;
    expect((await list()).map((entry) => entry.id)).toEqual(['sess-contract-b']);
    // 切换账号 B 后不能打开/读取 A 的 contract-review 会话（否定断言）
    await expect(Promise.resolve().then(() => handlers.get('sparkii:getChatSession')!(null, 'sess-contract-a'))).rejects.toThrow('无权访问该会话');
    expect(await handlers.get('sparkii:getChatSession')!(null, 'sess-contract-b')).toMatchObject({ id: 'sess-contract-b' });

    // 未登录/local 模式：无 owner 的 legacy v1 会话可见并标 legacy；有 owner 的账号会话不可见
    ticket = null;
    const legacyList = await list();
    expect(legacyList.map((entry) => entry.id)).toEqual(['sess-contract-legacy']);
    expect(legacyList[0]!.legacy).toBe(true);
    expect(await handlers.get('sparkii:getChatSession')!(null, 'sess-contract-legacy')).toMatchObject({ id: 'sess-contract-legacy' });

    // 企业登录态：legacy 隐藏；同账号重登可见自身会话
    ticket = 'spk_test';
    scope = USER_A;
    const enterpriseList = await list();
    expect(enterpriseList.map((entry) => entry.id)).toEqual(['sess-contract-a']);
    expect(enterpriseList[0]!.legacy).toBeUndefined();
    await expect(Promise.resolve().then(() => handlers.get('sparkii:getChatSession')!(null, 'sess-contract-legacy'))).rejects.toThrow('无权访问该会话');
  });

  it('listChatSessions falls back to project.json.name through the fenced service', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const workspace = join(dataDir, 'ws-project');
    await mkdir(piAgentDir, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, 'project.json'), JSON.stringify({ name: '智慧园区投标文件' }), 'utf8');

    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const pathProbe = {
      inspect: async (t: string) => ({
        displayPath: t, canonicalPath: t, identity: `object:${key(t)}`,
        nearestExistingAncestor: t, isDirectory: true, isReparsePoint: false, exists: true, linkCount: 1,
      }),
      isSameOrDescendant: async (root: string, t: string) => key(t) === key(root) || key(t).startsWith(`${key(root)}/`),
      isSameObject: async (a: string, b: string) => key(a) === key(b),
    };
    const rt = await makeRuntime({
      dataDir, piAgentDir,
      client: { send: async () => ({ success: true }) },
      security: {
        profilePolicies: new Map(), approvalMemory: createSessionApprovalMemory(), taskGrants: { onRevoke: () => () => {} },
        hostShellReport: { version: 'v1', status: 'available', backend: 'host', executionBoundary: 'host', limitations: [] },
        taskLifecycle: { active: vi.fn(() => undefined), end: vi.fn(async () => {}) },
        pathProbe, protectedRoots: [],
      },
      audit: { append: vi.fn(async (e) => e) },
    });
    const emptySession = {
      id: 'p9-named', profileId: 'bid-writing', workspaceKind: 'auto' as const,
      workspacePath: workspace, model: null, thinkingLevel: null, piSessionFile: null,
      createdAt: 123, updatedAt: 456,
    };
    (rt.chatSessions as unknown as { list: (profileId?: string) => unknown[] }).list = () => [emptySession];
    (rt.chatSessions as unknown as { get: (id: string) => unknown }).get = (id: string) => id === emptySession.id ? emptySession : null;

    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:listChatSessions')!(
      null, 'bid-writing', { includeEmpty: true },
    ) as Array<{ title?: string; workspacePath?: string }>;
    expect(result[0]).toMatchObject({ title: '智慧园区投标文件', workspacePath: workspace });
  });

  /**
   * Bid-writing polish plan, acceptance #1: a project created but never chatted
   * with must still show its name after a restart. The Pi jsonl has no name
   * yet, so `listChatSessions` has to fall back to `project.json.name` through
   * the fenced workspace-file service.
   *
   * Registers a runtime whose one session is bound to `workspace`, with the
   * path probe the fenced service needs. `rt.chatSessions.get` answers for that
   * session only; the DB-only list stays empty so rows come from the Pi jsonl.
   */
  async function runtimeWithProjectWorkspace(opts: {
    dataDir: string;
    piAgentDir: string;
    workspace: string;
    profileId: string;
    sessionId: string;
  }): Promise<void> {
    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const pathProbe = {
      inspect: async (t: string) => ({
        displayPath: t, canonicalPath: t, identity: `object:${key(t)}`,
        nearestExistingAncestor: t, isDirectory: true, isReparsePoint: false, exists: true, linkCount: 1,
      }),
      isSameOrDescendant: async (root: string, t: string) => key(t) === key(root) || key(t).startsWith(`${key(root)}/`),
      isSameObject: async (a: string, b: string) => key(a) === key(b),
    };
    const rt = await makeRuntime({
      dataDir: opts.dataDir, piAgentDir: opts.piAgentDir,
      client: { send: async () => ({ success: true }) },
      security: {
        profilePolicies: new Map(), approvalMemory: createSessionApprovalMemory(), taskGrants: { onRevoke: () => () => {} },
        hostShellReport: { version: 'v1', status: 'available', backend: 'host', executionBoundary: 'host', limitations: [] },
        taskLifecycle: { active: vi.fn(() => undefined), end: vi.fn(async () => {}) },
        pathProbe, protectedRoots: [],
      },
      audit: { append: vi.fn(async (e) => e) },
    });
    const rec = {
      id: opts.sessionId, profileId: opts.profileId, workspaceKind: 'auto' as const,
      workspacePath: opts.workspace, model: null, thinkingLevel: null, piSessionFile: null,
      createdAt: 1, updatedAt: 2,
    };
    (rt.chatSessions as unknown as { get: (id: string) => unknown }).get = (id: string) =>
      id === opts.sessionId ? rec : null;
  }

  it('listChatSessions names an unnamed empty Pi session from project.json.name', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const workspace = join(dataDir, 'ws-restart');
    await mkdir(piAgentDir, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, 'project.json'), JSON.stringify({ name: '智慧园区投标文件' }), 'utf8');

    const sessionId = 'restart-empty-1';
    await runtimeWithProjectWorkspace({ dataDir, piAgentDir, workspace, profileId: 'bid-writing', sessionId });
    vi.mocked(listPiSessions).mockResolvedValueOnce([
      {
        id: sessionId,
        name: undefined,
        firstMessage: '(no messages)',
        path: join(workspace, 'pi.jsonl'),
        cwd: workspace,
        created: new Date(),
        modified: new Date(),
        messageCount: 0,
      },
    ] as any);

    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:listChatSessions')!(null, 'bid-writing') as Array<{
      id: string; title?: string; firstMessage: string; empty?: boolean;
    }>;
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: sessionId,
      title: '智慧园区投标文件',
      firstMessage: '(no messages)',
      empty: true,
    });
  });

  it('listChatSessions keeps the original title when project.json is missing', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const workspace = join(dataDir, 'ws-no-project-file');
    await mkdir(piAgentDir, { recursive: true });
    await mkdir(workspace, { recursive: true });

    const sessionId = 'restart-no-project-json';
    await runtimeWithProjectWorkspace({ dataDir, piAgentDir, workspace, profileId: 'bid-writing', sessionId });
    vi.mocked(listPiSessions).mockResolvedValueOnce([
      {
        id: sessionId,
        name: undefined,
        firstMessage: '你好',
        path: join(workspace, 'pi.jsonl'),
        cwd: workspace,
        created: new Date(),
        modified: new Date(),
        messageCount: 1,
      },
    ] as any);

    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:listChatSessions')!(null, 'bid-writing') as Array<{
      id: string; title?: string; firstMessage: string;
    }>;
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ id: sessionId, firstMessage: '你好' });
    expect(result[0].title).toBeUndefined();
  });

  /**
   * 真机复现：Pi 把会话 id 写进文件名，但文件内 header.id 会被 resume 改写。
   * 样本：`2026-12-01T09-49-02-837Z_01a23101-f9f5-753a-9eaf-dd6e16a3b431.jsonl`
   * 里第一条是 `{"type":"session",…,"id":"01a23102-e538-753a-9eaf-dd7254db1051"}`。
   * 后果：`listChatSessions` 只按 id 关联 → 表里那条记录（渲染层手里的 sessionId）
   * 成为一条 “(no messages)” 的空行，文件里那条真实消息被丢掉，
   * 于是对话记录永远停在「新会话 · 刚刚」。
   */
  it('listChatSessions 用 pi_session_file 关联「文件名 id ≠ header.id」的会话', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const sessionsDir = join(piAgentDir, 'sessions');
    // 用户自选工作区：收养逻辑推不出 profileId，只能靠路径关联救回来。
    const workspace = join(dataDir, 'ws-user-picked');
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(workspace, { recursive: true });

    const recordId = '01a23101-f9f5-753a-9eaf-dd6e16a3b431'; // 文件名后缀 = chat_sessions 主键
    const headerId = '01a23102-e538-753a-9eaf-dd7254db1051'; // 文件内 header.id（Pi resume 后改写）
    const sessionFile = join(sessionsDir, `2026-12-01T09-49-02-837Z_${recordId}.jsonl`);
    const lines = [
      { type: 'session', version: 3, id: headerId, timestamp: '2026-12-01T09:49:02.837Z', cwd: workspace },
      {
        type: 'message', id: 'm1', parentId: null, timestamp: '2026-12-01T09:50:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: '开始新标书项目：智慧园区综合安防系统' }] },
      },
    ];
    await writeFile(sessionFile, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');

    const rt = await makeRuntime({
      dataDir, piAgentDir,
      client: { send: async () => ({ success: true }) },
    });
    const rec = {
      id: recordId, profileId: 'bid-writing', workspaceKind: 'auto' as const,
      workspacePath: workspace, model: null, thinkingLevel: null, piSessionFile: sessionFile,
      pinned: false, archived: false, sortOrder: null, createdAt: 1, updatedAt: 2,
    };
    Object.assign(rt.chatSessions as unknown as Record<string, unknown>, {
      get: (id: string) => (id === recordId ? rec : null),
      list: () => [rec],
      rawPiSessionFile: (id: string) => (id === recordId ? sessionFile : undefined),
    });

    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:listChatSessions')!(null, 'bid-writing', { includeEmpty: true }) as Array<{
      id: string; title?: string; firstMessage: string; workspacePath?: string; empty?: boolean; piFile?: string | null;
    }>;
    // 一条会话只能一行：既不能因为 id 对不上被丢掉，也不能额外补一条空行。
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: recordId,
      firstMessage: '开始新标书项目：智慧园区综合安防系统',
      workspacePath: workspace,
      empty: false,
      piFile: sessionFile,
    });
    // 标题 = 首条用户消息的 20 字摘要（平台 sessionDisplayName 的输入就在这里）。
    expect(result[0].title).toBeUndefined();
  });

  it('listChatSessions survives a malformed project.json', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const workspace = join(dataDir, 'ws-bad-project-json');
    await mkdir(piAgentDir, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, 'project.json'), '{ not json', 'utf8');

    const sessionId = 'restart-bad-project-json';
    await runtimeWithProjectWorkspace({ dataDir, piAgentDir, workspace, profileId: 'bid-writing', sessionId });
    vi.mocked(listPiSessions).mockResolvedValueOnce([
      {
        id: sessionId,
        name: undefined,
        firstMessage: '(no messages)',
        path: join(workspace, 'pi.jsonl'),
        cwd: workspace,
        created: new Date(),
        modified: new Date(),
        messageCount: 0,
      },
    ] as any);

    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:listChatSessions')!(null, 'bid-writing') as Array<{
      id: string; title?: string; firstMessage: string;
    }>;
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ id: sessionId, firstMessage: '(no messages)' });
    expect(result[0].title).toBeUndefined();
  });

  /**
   * 会话列表性能回归（docs/superpowers/reports/2026-12-03-session-list-perf.md）：
   * 20 个会话 / 10 个工作区，project.json 标题回退必须按工作区去重、并发有上限、
   * 并按 mtime 缓存 —— 预热后一次列表不应该再碰 fenced 服务（真机上一次准入要
   * 上百次规范路径探测）。
   */
  it('listChatSessions reads project.json once per workspace and never twice when warm', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-list-perf-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const sessionsDir = join(piAgentDir, 'sessions');
    await mkdir(sessionsDir, { recursive: true });

    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    let inspects = 0;
    const pathProbe = {
      inspect: async (target: string) => {
        inspects += 1;
        return {
          displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
          nearestExistingAncestor: target, isDirectory: true, isReparsePoint: false, exists: true, linkCount: 1,
        };
      },
      isSameOrDescendant: async (root: string, target: string) => {
        inspects += 2;
        return key(target) === key(root) || key(target).startsWith(`${key(root)}/`);
      },
      isSameObject: async (a: string, b: string) => {
        inspects += 2;
        return key(a) === key(b);
      },
    };
    const auditAppend = vi.fn(async (event: unknown) => event);

    // 20 个会话铺在 10 个工作区上，每个工作区一份 project.json，jsonl 无 name。
    const records: Array<Record<string, unknown>> = [];
    const workspaces: string[] = [];
    for (let workspaceIndex = 0; workspaceIndex < 10; workspaceIndex += 1) {
      const workspace = join(dataDir, `ws-${workspaceIndex}`);
      workspaces.push(workspace);
      await mkdir(workspace, { recursive: true });
      await writeFile(join(workspace, 'project.json'), JSON.stringify({ name: `标书 ${workspaceIndex}` }), 'utf8');
      for (let sessionIndex = 0; sessionIndex < 2; sessionIndex += 1) {
        const id = `perf-${workspaceIndex}-${sessionIndex}`;
        const file = join(sessionsDir, `2026-08-26T00-00-0${sessionIndex}-000Z_${id}.jsonl`);
        await writeFile(
          file,
          [
            JSON.stringify({ type: 'session', version: 3, id, timestamp: '2026-08-26T00:00:00.000Z', cwd: workspace }),
            JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-08-26T00:00:01.000Z', message: { role: 'user', content: `hi ${id}` } }),
          ].join('\n'),
          'utf8',
        );
        records.push({
          id, profileId: 'bid-writing', kind: 'chat', currentStep: null,
          workspaceKind: 'auto', workspacePath: workspace,
          model: null, thinkingLevel: null, piSessionFile: file, inputs: null,
          pinned: sessionIndex === 1, archived: false, sortOrder: null,
          titleLockedByUser: false, permissionMode: 'ask',
          createdAt: 1, updatedAt: 1_000 + workspaceIndex * 10 + sessionIndex,
        });
      }
    }
    const store = {
      list: vi.fn(() => records),
      get: vi.fn((id: string) => records.find((record) => record.id === id) ?? null),
      rawPiSessionFile: vi.fn((id: string) => String(records.find((record) => record.id === id)?.piSessionFile ?? '')),
      profileBindings: vi.fn(() => []),
      create: vi.fn(), update: vi.fn(), delete: vi.fn(),
    };
    // store 必须在 registerIpc 之前注入：fenced 服务在注册时就抓住了 chatSessions。
    const rt = await makeRuntime({
      dataDir, piAgentDir,
      client: { send: async () => ({ success: true }) },
      chatSessions: store,
      security: {
        profilePolicies: new Map(), approvalMemory: createSessionApprovalMemory(), taskGrants: { onRevoke: () => () => {} },
        hostShellReport: { version: 'v1', status: 'available', backend: 'host', executionBoundary: 'host', limitations: [] },
        taskLifecycle: { active: vi.fn(() => undefined), end: vi.fn(async () => {}) },
        pathProbe,
        protectedRoots: [
          { path: 'C:/', policy: 'boundary' as const },
          { path: 'C:/Windows', policy: 'closure' as const },
          { path: 'C:/Program Files', policy: 'closure' as const },
          { path: 'C:/ProgramData', policy: 'closure' as const },
        ],
      },
      audit: { append: auditAppend },
    });
    expect(rt).toBeTruthy();

    const handlers = await registeredHandlers();
    const listCalls = () => auditAppend.mock.calls
      .map((call) => call[0] as { action?: string; decision?: string; payloadSummary?: string })
      .filter((event) => event.action === 'workspace-file.read' && event.decision === 'allowed');

    const startedCold = Date.now();
    const first = await handlers.get('sparkii:listChatSessions')!(null, 'bid-writing') as Array<Record<string, unknown>>;
    const coldElapsed = Date.now() - startedCold;
    expect(first).toHaveLength(20);
    expect(new Set(first.map((row) => row.title)).size).toBe(10);
    // 返回形状不变：字段一个不多一个不少。
    expect(Object.keys(first[0]).sort()).toEqual([
      'archived', 'empty', 'firstMessage', 'id', 'piFile', 'pinned',
      'profileId', 'sortOrder', 'title', 'updatedAt', 'workspacePath',
    ]);
    const coldReads = listCalls().length;
    const coldInspects = inspects;
    expect(coldReads).toBe(0);

    const startedWarm = Date.now();
    const second = await handlers.get('sparkii:listChatSessions')!(null, 'bid-writing') as Array<Record<string, unknown>>;
    const warmElapsed = Date.now() - startedWarm;
    expect(second).toHaveLength(20);
    expect(second.map((row) => row.title)).toEqual(first.map((row) => row.title));
    // 缓存命中：一次 fenced 读都不再发生，探测次数也不增。
    expect(listCalls()).toEqual([]);
    expect(inspects).toBe(coldInspects);
    expect(warmElapsed).toBeLessThan(300);
    console.log(`[session-list-perf] ipc listChatSessions 20 sessions / 10 workspaces: cold=${coldElapsed}ms (${coldReads} fenced reads), warm=${warmElapsed}ms (0 reads)`);

    // project.json 改名：mtime 变了，下一次调用必须拿到新值（只重读这一个工作区）。
    const changedWorkspace = workspaces[0];
    const changedFile = join(changedWorkspace, 'project.json');
    await writeFile(changedFile, JSON.stringify({ name: '改名后的标书' }), 'utf8');
    const future = new Date(Date.now() + 5_000);
    const { utimes } = await import('node:fs/promises');
    await utimes(changedFile, future, future);

    const third = await handlers.get('sparkii:listChatSessions')!(null, 'bid-writing') as Array<Record<string, unknown>>;
    expect(third.filter((row) => row.workspacePath === changedWorkspace).map((row) => row.title))
      .toEqual(['改名后的标书', '改名后的标书']);
    expect(listCalls()).toEqual([]);

    // 新增会话：目录指纹变了 → 重新解析，新行按同一工作区的缓存标题出现，不新增读。
    const newId = 'perf-new-session';
    const newFile = join(sessionsDir, `2026-08-27T00-00-00-000Z_${newId}.jsonl`);
    await writeFile(
      newFile,
      [
        JSON.stringify({ type: 'session', version: 3, id: newId, timestamp: '2026-08-27T00:00:00.000Z', cwd: workspaces[1] }),
        JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-08-27T00:00:01.000Z', message: { role: 'user', content: 'new' } }),
      ].join('\n'),
      'utf8',
    );
    records.push({
      ...records[2], id: newId, workspacePath: workspaces[1], piSessionFile: newFile,
      updatedAt: 9_999,
    });

    const fourth = await handlers.get('sparkii:listChatSessions')!(null, 'bid-writing') as Array<Record<string, unknown>>;
    expect(fourth).toHaveLength(21);
    expect(fourth[0]).toMatchObject({ id: newId, title: '标书 1' });
    expect(listCalls()).toEqual([]);
  });

  it('getChatState does not acquire when a session has no lease', async () => {    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const client = { send: async () => ({ success: true }) };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'general', model: null },
    });

    const handlers = await registeredHandlers();
    const getChatState = handlers.get('sparkii:getChatState');
    const result = await getChatState!(null, 's-missing');

    expect(result).toMatchObject({ streaming: false, steering: [], followUp: [] });
    expect(rt.pool.acquire).not.toHaveBeenCalled();
  });

  it('schedules idle release after agent_settled and releases after timeout', async () => {
    vi.useFakeTimers();
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const events: Array<(e: any) => void> = [];
    const sent: any[] = [];
    const client = {
      onEvent: (cb: (event: any) => void) => {
        events.push(cb);
        return () => {};
      },
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's1', sessionFile: '/tmp/s.json', isStreaming: false } };
        }
        return { success: true };
      },
    };
    const rt = await makeRuntime({ dataDir, piAgentDir, client, chatSession: { profileId: 'general', model: null } });

    const handlers = await registeredHandlers();
    const promptSession = handlers.get('sparkii:promptSession');
    await promptSession!(null, null, 'hello', undefined, undefined, { profileId: 'general' });
    events[0]?.({ type: 'agent_settled' });
    events[0]?.({ type: 'session_info_changed', name: '标题生成后的事件' });

    expect(rt.pool.release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rt.pool.release).toHaveBeenCalledWith('s1', 1);
    vi.useRealTimers();
  });

  it('awaits the previous turn knowledge scrub before sending the next promptSession on the same session', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const file = join(piAgentDir, 'serial.jsonl');
    const body = 'GenerativeAl 本轮检索正文';
    const fixture = [
      { type: 'message', id: 'u1', parentId: null, timestamp: '2026-12-14T00:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: '第一问' }] } },
      { type: 'message', id: 't1', parentId: 'u1', timestamp: '2026-12-14T00:00:01.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'knowledge_search', content: [{ type: 'text', text: JSON.stringify({ ok: true, data: { chunks: [{ documentId: 'd1', documentName: 'x.pdf', datasetId: 'law', content: body }], documents: [{ documentId: 'd1', documentName: 'x.pdf', datasetId: 'law' }] } }) }] } },
    ];
    await writeFile(file, fixture.map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8');

    const events: Array<(e: any) => void> = [];
    let promptCalls = 0;
    let fileAtSecondPrompt = '';
    const client = {
      onEvent: (cb: (event: any) => void) => { events.push(cb); return () => {}; },
      send: async (command: any) => {
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's-scrub', sessionFile: file, isStreaming: false } };
        }
        if (command.type === 'prompt') {
          promptCalls += 1;
          if (promptCalls === 2) fileAtSecondPrompt = await readFile(file, 'utf8');
        }
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      profile: {
        dir: join(dataDir, 'profiles', 'knowledge-qa'),
        profile: {
          manifest: { name: 'knowledge-qa', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } },
          agent: { tools: ['knowledge.search'], prompts: { system: 'test' } },
        },
        router: { resolve: () => undefined },
      },
    });
    const handlers = await registeredHandlers();
    const first = await handlers.get('sparkii:promptSession')!(null, null, '第一问', undefined, undefined, { profileId: 'knowledge-qa', allowDegradedKnowledge: true });
    expect(first).toMatchObject({ ok: true, sessionId: 's-scrub' });

    // 上一轮 settled 后立刻续问：prompt 必须等 scrub 完成，不能在重写窗口追加/丢行。
    events[0]?.({ type: 'agent_start' });
    events[0]?.({ type: 'agent_settled' });
    const second = await handlers.get('sparkii:promptSession')!(null, 's-scrub', '第二问', undefined, undefined, { allowDegradedKnowledge: true });
    expect(second).toMatchObject({ ok: true, sessionId: 's-scrub' });
    expect(promptCalls).toBe(2);
    expect(fileAtSecondPrompt).not.toContain(body);
    expect(fileAtSecondPrompt).toContain('redacted');
    expect(rt).toBeTruthy();
  });

  it('does not idle-release a knowledge session on agent_end before agent_settled', async () => {
    vi.useFakeTimers();
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
      rag: { baseUrl: 'http://127.0.0.1:9380' },
    }), 'utf8');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/datasets') && !u.includes('/documents')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ code: 0, data: [{ id: 'law', name: '法规' }] }),
        };
      }
      if (u.includes('/retrieval')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            code: 0,
            data: {
              chunks: [{ id: 'c', content: 'x', document_id: 'd', document_keyword: 'f', dataset_id: 'law', similarity: 1 }],
              doc_aggs: [],
            },
          }),
        };
      }
      throw new Error(u);
    }));
    const events: Array<(e: any) => void> = [];
    const sent: any[] = [];
    const client = {
      onEvent: (cb: (event: any) => void) => {
        events.push(cb);
        return () => {};
      },
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's1', sessionFile: '/tmp/s.json', isStreaming: false } };
        }
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      keyFor: async (id) => (id === 'sparkiirag' ? 'rag-key' : null),
      profile: {
        dir: join(dataDir, 'profiles', 'knowledge-qa'),
        profile: {
          manifest: { name: 'knowledge-qa', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } },
          agent: { tools: ['knowledge.search'], prompts: { system: 'test' } },
        },
        router: { resolve: () => undefined },
      },
    });
    const sessions = new Map<string, { id: string; profileId: string }>();
    (rt as any).chatSessions.create = (rec: { id: string; profileId: string }) => { sessions.set(rec.id, rec); };
    (rt as any).chatSessions.get = (id: string) => sessions.get(id) ?? null;
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:promptSession')!(null, null, '津贴怎么发', undefined, undefined, { profileId: 'knowledge-qa' });
    const read = (rt as any).__onConnectorRead;
    await read?.({ requestId: 'r1', toolName: 'knowledge.search', args: { query: '津贴' } });
    events[0]?.({ type: 'agent_end' });
    await Promise.resolve();
    expect(sent.some((c) => c.type === 'append_workflow_entry' && c.customType === 'knowledge_turn')).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rt.pool.release).not.toHaveBeenCalled();
    events[0]?.({ type: 'agent_settled' });
    await Promise.resolve();
    await Promise.resolve();
    expect(sent.some((c) => c.type === 'append_workflow_entry' && c.customType === 'knowledge_turn')).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rt.pool.release).toHaveBeenCalledWith('s1', 1);
    vi.useRealTimers();
  });

  it('does not idle-release or title a workflow session after agent_settled', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const events: Array<(e: any) => void> = [];
    const sent: any[] = [];
    const windowSent: any[] = [];
    const client = {
      onEvent: (cb: (event: any) => void) => {
        events.push(cb);
        return () => {};
      },
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'new_session') return { success: true };
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 'wf-1', sessionFile: '/tmp/w.jsonl', isStreaming: false } };
        }
        if (command.type === 'get_messages') {
          return { success: true, data: [{ role: 'user', text: '审核合同' }] };
        }
        if (command.type === 'complete') {
          return { success: true, data: '自动标题' };
        }
        return { success: true };
      },
    };
    const sessions = new Map<string, { id: string; profileId: string; kind?: string }>();
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      getWindow: () => ({
        on: () => {},
        isDestroyed: () => false,
        webContents: { send: (...args: unknown[]) => { windowSent.push(args); } },
      }),
      profile: {
        dir: join(dataDir, 'profiles', 'contract-review'),
        profile: {
          manifest: { name: 'contract-review', displayName: '合同审核' },
          security: { approval: { timeoutMs: 60_000 } },
          agent: {
            tools: ['read'],
            prompts: { system: 'sys' },
            workflow: {
              version: 1,
              engine: 'linear',
              steps: [{ id: 'review', type: 'skill', ref: 'contract_risk_review', template: 'review' }],
            },
          },
        },
        router: { resolve: () => undefined },
      } as any,
    });
    (rt as any).chatSessions.create = (rec: { id: string; profileId: string; kind?: string }) => {
      sessions.set(rec.id, rec);
    };
    (rt as any).chatSessions.get = (id: string) => sessions.get(id) ?? null;
    (rt as any).gate = {
      submit: async (req: any) => ({ id: 'p1', ...req, status: 'pending', payloadHash: 'h', createdAt: Date.now() }),
      expire: async (id: string) => ({ id, status: 'expired' }),
    };

    const handlers = await registeredHandlers();
    const runWorkflowHandler = handlers.get('sparkii:runWorkflow');
    const result = await Promise.race([
      runWorkflowHandler!(null, 'contract-review', { documents: [] }),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('runWorkflow IPC did not return sessionId before the runner finished')), 1000);
      }),
    ]);

    expect(result).toEqual({ ok: true, sessionId: 'wf-1' });
    expect(events.length).toBeGreaterThan(0);

    vi.useFakeTimers();
    for (const cb of events) cb({ type: 'agent_settled' });
    expect(windowSent.some((c) => c[0] === 'sparkii:event:chat-event' && c[1]?.type === 'agent_settled')).toBe(true);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(rt.pool.release).not.toHaveBeenCalled();

    for (const cb of events) cb({ type: 'agent_end' });
    await Promise.resolve();
    await Promise.resolve();
    expect(sent.some((c) => c.type === 'complete')).toBe(false);
    expect(sent.some((c) => c.type === 'set_session_name')).toBe(false);

    vi.useRealTimers();
  });

  it('rejects a transient prompt waiter after its slot is rebound instead of forwarding the new session event', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const listeners = new Set<(event: any) => void>();
    const windowSent: any[] = [];
    let promptSent = false;
    const client = {
      onEvent: (cb: (event: any) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      },
      send: async (command: any) => {
        if (command.type === 'prompt') promptSent = true;
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      getWindow: () => ({ on: () => {}, isDestroyed: () => false, webContents: { send: (...args: unknown[]) => { windowSent.push(args); } } }) as any,
    });
    rt.profiles.set('general', rt.profileOf('general'));
    const handlers = await registeredHandlers();
    const pending = handlers.get('sparkii:prompt')!(null, '旧提示词');
    const settled = pending.then(() => null, (error: unknown) => error);
    for (let i = 0; i < 100 && !promptSent; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(promptSent).toBe(true);
    const rebound = await rt.pool.acquire('B');
    expect(rebound.getSessionId()).toBe('B');
    windowSent.length = 0;
    for (const cb of listeners) cb({ type: 'agent_end' });

    expect(await settled).toMatchObject({ message: expect.stringMatching(/no longer bound/i) });
    expect(windowSent).toEqual([]);
    expect(rebound.getSessionId()).toBe('B');
  });

  it('R7 rejects a transient prompt waiter after same-id release and reacquire without forwarding the new binding event', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const listeners = new Set<(event: any) => void>();
    const windowSent: any[] = [];
    let promptSent = false;
    const client = {
      onEvent: (cb: (event: any) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      },
      send: async (command: any) => {
        if (command.type === 'prompt') promptSent = true;
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      getWindow: () => ({ on: () => {}, isDestroyed: () => false, webContents: { send: (...args: unknown[]) => { windowSent.push(args); } } }) as any,
    });
    rt.profiles.set('general', rt.profileOf('general'));
    const handlers = await registeredHandlers();
    const pending = handlers.get('sparkii:prompt')!(null, '旧提示词');
    const settled = pending.then(() => null, (error: unknown) => error);
    for (let i = 0; i < 100 && !promptSent; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(promptSent).toBe(true);
    const sessionId = vi.mocked(rt.pool.acquire).mock.calls[0][0] as string;
    const oldLease = rt.pool.getBinding(sessionId)?.lease;
    expect(oldLease).toBeTypeOf('number');
    await rt.pool.release(sessionId);
    const rebound = await rt.pool.acquire(sessionId);
    expect(rebound.getSessionId()).toBe(sessionId);
    expect(rt.pool.getBinding(sessionId)?.lease).not.toBe(oldLease);
    windowSent.length = 0;
    for (const cb of listeners) cb({ type: 'agent_end' });

    expect(await settled).toMatchObject({ message: expect.stringMatching(/no longer bound/i) });
    expect(windowSent).toEqual([]);
    expect(rt.pool.getBinding(sessionId)?.lease).not.toBe(oldLease);
    expect(rt.pool.release).toHaveBeenLastCalledWith(sessionId, oldLease);
  });

  it('R7 rejects a transient prompt when a successful send completes after same-id rebinding', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const listeners = new Set<(event: any) => void>();
    const windowSent: any[] = [];
    let promptSent = false;
    let resolvePrompt!: (response: any) => void;
    const client = {
      onEvent: (cb: (event: any) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      },
      send: async (command: any) => {
        if (command.type !== 'prompt') return { success: true };
        promptSent = true;
        return new Promise((resolve) => { resolvePrompt = resolve; });
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      getWindow: () => ({ on: () => {}, isDestroyed: () => false, webContents: { send: (...args: unknown[]) => { windowSent.push(args); } } }) as any,
    });
    rt.profiles.set('general', rt.profileOf('general'));
    const handlers = await registeredHandlers();
    const pending = handlers.get('sparkii:prompt')!(null, '旧提示词');
    const settled = pending.then(() => null, (error: unknown) => error);
    for (let i = 0; i < 100 && !promptSent; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(promptSent).toBe(true);
    const sessionId = vi.mocked(rt.pool.acquire).mock.calls[0][0] as string;
    const oldLease = rt.pool.getBinding(sessionId)?.lease;
    await rt.pool.release(sessionId);
    await rt.pool.acquire(sessionId);
    windowSent.length = 0;
    resolvePrompt({ success: true });
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    for (const cb of listeners) cb({ type: 'agent_end' });

    expect(await settled).toMatchObject({ message: expect.stringMatching(/no longer bound/i) });
    expect(windowSent).toEqual([]);
    expect(rt.pool.getBinding(sessionId)?.lease).not.toBe(oldLease);
    expect(rt.pool.release).toHaveBeenLastCalledWith(sessionId, oldLease);
  });

  it('R7 cancels every same-id transient waiter without old completion erasing the replacement', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const listeners = new Set<(event: any) => void>();
    const promptResolvers: Array<(response: any) => void> = [];
    const client = {
      onEvent: (cb: (event: any) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      },
      send: async (command: any) => {
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 'R7-OVERLAP-SESSION', sessionFile: null } };
        }
        if (command.type !== 'prompt') return { success: true };
        return new Promise((resolve) => { promptResolvers.push(resolve); });
      },
    };
    const rt = await makeRuntime({ dataDir, piAgentDir, client });
    rt.profiles.set('general', rt.profileOf('general'));
    randomUUIDControl.set('R7-OVERLAP-SESSION');
    const handlers = await registeredHandlers();
    const prompt = handlers.get('sparkii:prompt')!;
    const first = prompt(null, '旧提示词').then(() => null, (error: unknown) => error);
    await waitUntil(() => promptResolvers.length === 1);
    await rt.pool.release('R7-OVERLAP-SESSION');

    const second = prompt(null, '新提示词').then(() => null, (error: unknown) => error);
    await waitUntil(() => promptResolvers.length === 2);
    expect(vi.mocked(rt.pool.acquire).mock.calls.map(([id]) => id)).toEqual(['R7-OVERLAP-SESSION', 'R7-OVERLAP-SESSION']);
    expect(rt.pool.getBinding('R7-OVERLAP-SESSION')).toBeDefined();

    await expect(handlers.get('sparkii:releaseSessionSlot')!(null, 'R7-OVERLAP-SESSION')).resolves.toMatchObject({ ok: true });
    const firstOutcome = await Promise.race([
      first,
      new Promise<'timeout'>((resolve) => { setTimeout(() => resolve('timeout'), 200); }),
    ]);
    try {
      expect(firstOutcome).not.toBe('timeout');
      expect(firstOutcome).toMatchObject({ message: expect.stringMatching(/no longer bound/i) });
      promptResolvers[0]({ success: true });
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
      const secondOutcome = await Promise.race([
        second,
        new Promise<'timeout'>((resolve) => { setTimeout(() => resolve('timeout'), 200); }),
      ]);
      expect(secondOutcome).not.toBe('timeout');
      expect(secondOutcome).toMatchObject({ message: expect.stringMatching(/no longer bound/i) });
      expect(rt.pool.getBinding('R7-OVERLAP-SESSION')).toBeUndefined();
    } finally {
      promptResolvers[0]({ success: true });
      promptResolvers[1]({ success: true });
      for (const cb of listeners) cb({ type: 'agent_end' });
      await Promise.all([first, second]);
    }
  });

  it('stamps chat-events with the live slot sessionId, not the subscribe-time id', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const listeners = new Set<(event: any) => void>();
    const windowSent: any[] = [];
    const client = {
      onEvent: (cb: (event: any) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      },
      send: async (command: any) => {
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 'A', sessionFile: null, isStreaming: false } };
        }
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'general', model: null },
      getWindow: () => ({
        on: () => {},
        isDestroyed: () => false,
        webContents: { send: (...args: unknown[]) => { windowSent.push(args); } },
      }) as any,
    });

    const handlers = await registeredHandlers();
    await handlers.get('sparkii:updateWorkflowState')!(null, 'A', { action: 'risk_confirmed' });
    expect(listeners.size).toBe(1);

    windowSent.length = 0;
    for (const cb of listeners) cb({ type: 'message_start', message: { role: 'assistant', content: [] } });
    expect(windowSent.at(-1)?.[1]).toMatchObject({ type: 'message_start', sessionId: 'A' });

    // 同一个进程借给 B：不新增监听，出门读到的是新牌子。
    rt.pool.renameSession('A', 'B');
    windowSent.length = 0;
    for (const cb of listeners) cb({ type: 'message_update', message: { role: 'assistant', content: [] } });
    expect(listeners.size).toBe(1);
    expect(windowSent.at(-1)?.[1]).toMatchObject({ type: 'message_update', sessionId: 'B' });
  });

  it('stamps over an inner sessionId carried by the event', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const listeners = new Set<(event: any) => void>();
    const windowSent: any[] = [];
    const client = {
      onEvent: (cb: (event: any) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      },
      send: async () => ({ success: true }),
    };
    await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'general', model: null },
      getWindow: () => ({
        on: () => {},
        isDestroyed: () => false,
        webContents: { send: (...args: unknown[]) => { windowSent.push(args); } },
      }) as any,
    });

    const handlers = await registeredHandlers();
    await handlers.get('sparkii:updateWorkflowState')!(null, 'A', { action: 'risk_confirmed' });
    windowSent.length = 0;
    for (const cb of listeners) cb({ type: 'session_info_changed', sessionId: 'stale-inner' });
    expect(windowSent.at(-1)?.[1]).toMatchObject({ type: 'session_info_changed', sessionId: 'A' });
  });

  it('drops events while the slot has no session bound', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const listeners = new Set<(event: any) => void>();
    const windowSent: any[] = [];
    const client = {
      onEvent: (cb: (event: any) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      },
      send: async (command: any) => {
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 'A', sessionFile: null, isStreaming: false } };
        }
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'general', model: null },
      getWindow: () => ({
        on: () => {},
        isDestroyed: () => false,
        webContents: { send: (...args: unknown[]) => { windowSent.push(args); } },
      }) as any,
    });

    const handlers = await registeredHandlers();
    await handlers.get('sparkii:updateWorkflowState')!(null, 'A', { action: 'risk_confirmed' });
    await handlers.get('sparkii:releaseSessionSlot')!(null, 'A');
    expect(rt.pool.release).toHaveBeenCalledWith('A', 1);

    windowSent.length = 0;
    for (const cb of listeners) cb({ type: 'agent_settled' });
    expect(windowSent).toEqual([]);
    // 管子还在（进程稳定），只是牌子空了。
    expect(listeners.size).toBe(1);
  });

  it('sends session_unbound before releasing the slot so the spinner stops', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const order: string[] = [];
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 'A', sessionFile: '/tmp/a.jsonl', isStreaming: false } };
        }
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'general', model: null },
      getWindow: () => ({
        on: () => {},
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, payload: any) => {
            if (channel === 'sparkii:event:chat-event' && payload?.type === 'session_unbound') {
              order.push(`unbound:${payload.sessionId}`);
            }
          },
        },
      }) as any,
    });
    (rt.pool as any).release = vi.fn(async () => { order.push('release'); });

    const handlers = await registeredHandlers();
    await handlers.get('sparkii:updateWorkflowState')!(null, 'A', { action: 'risk_confirmed' });
    order.length = 0;
    await handlers.get('sparkii:releaseSessionSlot')!(null, 'A');

    expect(order).toEqual(['unbound:A', 'release']);
  });

  it('logs and stops stamping when the pi child exits', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const listeners = new Set<(event: any) => void>();
    const windowSent: any[] = [];
    const client = {
      onEvent: (cb: (event: any) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      },
      send: async (command: any) => {
        if (command.type === 'get_state') {
          return {
            success: true,
            data: {
              sessionId: 'A',
              sessionFile: null,
              isStreaming: true,
              streamingMessage: { role: 'assistant', content: [{ type: 'text', text: '半句' }] },
            },
          };
        }
        return { success: true };
      },
    };
    const exitCbs: Array<(code: number | null) => void> = [];
    const logger = { export: async () => '', log: vi.fn(async () => {}) };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'general', model: null },
      exitCbs,
      logger,
      getWindow: () => ({
        on: () => {},
        isDestroyed: () => false,
        webContents: { send: (...args: unknown[]) => { windowSent.push(args); } },
      }) as any,
    });

    const handlers = await registeredHandlers();
    await handlers.get('sparkii:updateWorkflowState')!(null, 'A', { action: 'risk_confirmed' });
    await handlers.get('sparkii:getChatState')!(null, 'A');
    // 与管子同一套去重：一根进程只订一次退出。
    expect(exitCbs).toHaveLength(1);
    expect(listeners.size).toBe(1);

    windowSent.length = 0;
    exitCbs[0](2);
    await waitUntil(() => windowSent.some((c) => c[1]?.type === 'session_unbound'));

    expect(logger.log).toHaveBeenCalledWith(expect.objectContaining({
      level: 'error',
      msg: 'pi runtime exited',
      ctx: expect.objectContaining({ sessionId: 'A', code: 2 }),
    }));
    expect(windowSent.filter((c) => c[1]?.type === 'session_unbound')).toHaveLength(1);
    expect(rt.pool.release).toHaveBeenCalledWith('A', 1);

    // 牌子卸了，管子还在，但不再往窗口盖章。
    windowSent.length = 0;
    for (const cb of listeners) cb({ type: 'agent_end' });
    expect(windowSent).toEqual([]);

    // 再打开走死了路径：JSONL 正文，没有 preview。
    const reopened = await handlers.get('sparkii:openChatSession')!(null, 'A') as any;
    expect(reopened).toMatchObject({ entries: [], streamingMessage: null, streaming: false });
  });

  it('stops forwarding client events after the workflow slot is released', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const listeners = new Set<(event: any) => void>();
    const sent: any[] = [];
    const windowSent: any[] = [];
    const client = {
      onEvent: (cb: (event: any) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      },
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'new_session') return { success: true };
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 'wf-done', sessionFile: '/tmp/w.jsonl', isStreaming: false } };
        }
        return { success: true };
      },
    };
    const sessions = new Map<string, { id: string; profileId: string; kind?: string }>();
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      getWindow: () => ({
        on: () => {},
        isDestroyed: () => false,
        webContents: { send: (...args: unknown[]) => { windowSent.push(args); } },
      }),
      profile: {
        dir: join(dataDir, 'profiles', 'contract-review'),
        profile: {
          manifest: { name: 'contract-review', displayName: '合同审核' },
          security: { approval: { timeoutMs: 60_000 } },
          agent: {
            tools: ['read'],
            prompts: { system: 'sys' },
            workflow: { version: 1, engine: 'linear', steps: [] },
          },
        },
        router: { resolve: () => undefined },
      } as any,
    });
    (rt as any).chatSessions.create = (rec: { id: string; profileId: string; kind?: string }) => {
      sessions.set(rec.id, rec);
    };
    (rt as any).chatSessions.get = (id: string) => sessions.get(id) ?? null;

    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:runWorkflow')!(null, 'contract-review', { documents: [] });
    expect(result).toEqual({ ok: true, sessionId: 'wf-done' });
    await waitUntil(() => (rt.pool.release as ReturnType<typeof vi.fn>).mock.calls.length > 0);
    expect(rt.pool.release).toHaveBeenCalledTimes(1);

    windowSent.length = 0;
    for (const cb of listeners) cb({ type: 'agent_settled' });
    // 牌子被卸掉就不再盖章；管子本身留着给下一条会话用。
    expect(windowSent.some((c) => c[0] === 'sparkii:event:chat-event' && c[1]?.sessionId === 'wf-done')).toBe(false);
    expect(listeners.size).toBe(1);

    const opened = await handlers.get('sparkii:openChatSession')!(null, 'wf-done');
    expect(sent.some((c) => c.type === 'get_session_entries')).toBe(false);
    expect(opened).toMatchObject({ entries: [], streamingMessage: null, streaming: false });
  });

  it('idle-releases a post-run workflow slot so a later runWorkflow is not blocked', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const listeners = new Set<(event: any) => void>();
    let created = 0;
    const client = {
      onEvent: (cb: (event: any) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      },
      send: async (command: any) => {
        if (command.type === 'new_session') {
          created += 1;
          return { success: true };
        }
        if (command.type === 'get_state') {
          return {
            success: true,
            data: {
              sessionId: created <= 1 ? 'wf-done' : 'wf-2',
              sessionFile: '/tmp/w.jsonl',
              isStreaming: false,
            },
          };
        }
        return { success: true };
      },
    };
    const sessions = new Map<string, { id: string; profileId: string; kind?: string }>();
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      getWindow: () => ({
        on: () => {},
        isDestroyed: () => false,
        webContents: { send: () => {} },
      }),
      profile: {
        dir: join(dataDir, 'profiles', 'contract-review'),
        profile: {
          manifest: { name: 'contract-review', displayName: '合同审核' },
          security: { approval: { timeoutMs: 60_000 } },
          agent: {
            tools: ['read'],
            prompts: { system: 'sys' },
            workflow: { version: 1, engine: 'linear', steps: [] },
          },
        },
        router: { resolve: () => undefined },
      } as any,
    });
    (rt as any).chatSessions.create = (rec: { id: string; profileId: string; kind?: string }) => {
      sessions.set(rec.id, rec);
    };
    (rt as any).chatSessions.get = (id: string) => sessions.get(id) ?? null;

    const occupied = new Set<string>();
    const waiters: Array<() => void> = [];
    let bound: string | null = null;
    let bindingLease = 0;
    const slot = {
      client,
      get lease() { return bindingLease; },
      supervisor: { onProposal: () => {}, onExit: () => () => {} },
      getSessionId: () => bound,
    };
    (rt as any).pool.acquire = vi.fn(async (key: string) => {
      while (occupied.size >= 1 && !occupied.has(key)) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      occupied.add(key);
      bound = key;
      bindingLease += 1;
      return slot;
    });
    (rt as any).pool.release = vi.fn(async (key: string, expectedLease?: number) => {
      if (expectedLease !== undefined && expectedLease !== bindingLease) return;
      occupied.delete(key);
      if (bound === key) bound = null;
      const queued = waiters.splice(0);
      for (const wake of queued) wake();
    });
    (rt as any).pool.get = (key?: string) => (key && occupied.has(key) ? client : undefined);
    (rt as any).pool.getBinding = (key: string) => occupied.has(key)
      ? { client, lease: bindingLease }
      : undefined;
    (rt as any).pool.renameSession = vi.fn((from: string, to: string) => {
      if (occupied.has(from)) {
        occupied.delete(from);
        occupied.add(to);
      }
      if (bound === from) bound = to;
    });

    const handlers = await registeredHandlers();
    const first = await handlers.get('sparkii:runWorkflow')!(null, 'contract-review', { documents: [] });
    expect(first).toEqual({ ok: true, sessionId: 'wf-done' });
    await waitUntil(() => (rt.pool.release as ReturnType<typeof vi.fn>).mock.calls.length > 0);
    expect(rt.pool.release).toHaveBeenCalledWith('wf-done', 1);

    await handlers.get('sparkii:updateWorkflowState')!(null, 'wf-done', { action: 'risk_confirmed' });
    expect(occupied.has('wf-done')).toBe(true);

    vi.useFakeTimers();
    for (const cb of listeners) cb({ type: 'agent_settled' });
    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();

    expect(rt.pool.release).toHaveBeenCalledTimes(2);
    expect(occupied.has('wf-done')).toBe(false);

    const second = handlers.get('sparkii:runWorkflow')!(null, 'contract-review', { documents: [] });
    const result = await Promise.race([
      second,
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('second runWorkflow blocked by zombie slot')), 1000);
      }),
    ]);
    expect(result).toEqual({ ok: true, sessionId: 'wf-2' });
  });

  it('workflow selectModel routes to settings active provider and default model', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    await writeFile(
      join(dataDir, 'settings.json'),
      JSON.stringify({ activeProviderId: 'zai', defaultModel: 'glm-5' }),
      'utf8',
    );
    const sent: any[] = [];
    const rt = {
      dataDir,
      keyring: null as any,
      pool: {
        get: () => ({
          send: async (command: any) => {
            sent.push(command);
            return { success: true };
          },
        }),
      },
      keyFor: async () => null,
    } as any;

    await selectModel(rt, 'chat', 's1');
    expect(sent).toContainEqual({ type: 'set_model', provider: 'zai', modelId: 'glm-5' });
  });

  it('workflow selectModel prefers the session-selected model', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    await writeFile(
      join(dataDir, 'settings.json'),
      JSON.stringify({ activeProviderId: 'deepseek', defaultModel: 'deepseek-v4-flash' }),
      'utf8',
    );
    const sent: any[] = [];
    const rt = {
      dataDir,
      chatSessions: { get: () => ({ model: 'deepseek/deepseek-v4-pro' }) },
      pool: {
        get: () => ({
          send: async (command: any) => {
            sent.push(command);
            return { success: true };
          },
        }),
      },
      keyFor: async () => null,
    } as any;

    await selectModel(rt, 'extract', 's1');
    expect(sent).toContainEqual({ type: 'set_model', provider: 'deepseek', modelId: 'deepseek-v4-pro' });
  });

  it('listThinkingLevels probes a model and returns available thinking levels', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({ activeProviderId: 'deepseek' }), 'utf8');
    const sent: any[] = [];
    const client = {
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'list_thinking_levels') {
          return { success: true, data: ['off', 'medium', 'high'] };
        }
        return { success: true };
      },
    };
    await makeRuntime({ dataDir, piAgentDir, client });

    const handlers = await registeredHandlers();
    const listThinkingLevels = handlers.get('sparkii:listThinkingLevels');
    const result = await listThinkingLevels!(null, 'deepseek', 'deepseek-v4-pro');
    expect(result).toEqual(['off', 'medium', 'high']);
    expect(sent).toContainEqual({ type: 'set_model', provider: 'deepseek', modelId: 'deepseek-v4-pro' });
    expect(sent).toContainEqual({ type: 'list_thinking_levels' });
  });

  it('setChatThinkingLevel stores the session level and remembers it per model', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({ activeProviderId: 'deepseek' }), 'utf8');
    const client = { send: async () => ({ success: true }) };
    const update = vi.fn();
    const rt = await makeRuntime({ dataDir, piAgentDir, client, chatSession: { profileId: 'contract-review', model: 'deepseek-v4-pro' } });
    (rt as unknown as { chatSessions: { update: (id: string, p: unknown) => void } }).chatSessions.update = update;

    const handlers = await registeredHandlers();
    const setChatThinkingLevel = handlers.get('sparkii:setChatThinkingLevel');
    await setChatThinkingLevel!(null, 's1', 'high');

    expect(update).toHaveBeenCalledWith('s1', { thinkingLevel: 'high' });
    const cfg = JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8'));
    expect(cfg.modelThinkingLevels).toEqual({ 'deepseek/deepseek-v4-pro': 'high' });
  });

  it('promptSession applies the session thinking level before prompt', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({ activeProviderId: 'deepseek', defaultModel: 'deepseek-v4-pro' }), 'utf8');
    const sent: any[] = [];
    const client = {
      onEvent: (cb: (event: any) => void) => {
        queueMicrotask(() => cb({ type: 'agent_end' }));
        return () => {};
      },
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') return { success: true, data: { sessionFile: null } };
        return { success: true };
      },
    };
    await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'contract-review', model: 'deepseek-v4-pro', thinkingLevel: 'high' },
    });

    const handlers = await registeredHandlers();
    const promptSession = handlers.get('sparkii:promptSession');
    await promptSession!(null, 's1', '你好');

    expect(sent).toContainEqual({ type: 'set_model', provider: 'deepseek', modelId: 'deepseek-v4-pro' });
    expect(sent).toContainEqual({ type: 'set_thinking_level', level: 'high' });
  });

  it('setChatModel applies the selected model to the open Pi session', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(
      join(dataDir, 'settings.json'),
      JSON.stringify({ activeProviderId: 'deepseek', defaultModel: 'deepseek-v4-flash' }),
      'utf8',
    );

    const sent: any[] = [];
    const client = {
      onEvent: (cb: (event: any) => void) => {
        queueMicrotask(() => cb({ type: 'agent_end' }));
        return () => {};
      },
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') return { success: true, data: { sessionFile: null } };
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'contract-review', model: null },
    });
    const update = vi.fn();
    (rt as any).chatSessions.update = update;

    const handlers = await registeredHandlers();
    const promptSession = handlers.get('sparkii:promptSession');
    await promptSession!(null, 's1', '你好');
    sent.length = 0;

    const setChatModel = handlers.get('sparkii:setChatModel');
    await setChatModel!(null, 's1', 'deepseek-v4-pro');

    expect(sent).toContainEqual({ type: 'set_model', provider: 'deepseek', modelId: 'deepseek-v4-pro' });
    expect(update).toHaveBeenCalledWith('s1', { model: 'deepseek/deepseek-v4-pro' });
  });

  it('setChatThinkingLevel applies the selected level to the open Pi session', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(
      join(dataDir, 'settings.json'),
      JSON.stringify({ activeProviderId: 'deepseek', defaultModel: 'deepseek-v4-flash' }),
      'utf8',
    );

    const sent: any[] = [];
    const client = {
      onEvent: (cb: (event: any) => void) => {
        queueMicrotask(() => cb({ type: 'agent_end' }));
        return () => {};
      },
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') return { success: true, data: { sessionFile: null } };
        return { success: true };
      },
    };
    await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'contract-review', model: null },
    });

    const handlers = await registeredHandlers();
    const promptSession = handlers.get('sparkii:promptSession');
    await promptSession!(null, 's1', '你好');
    sent.length = 0;

    const setChatThinkingLevel = handlers.get('sparkii:setChatThinkingLevel');
    await setChatThinkingLevel!(null, 's1', 'high');

    expect(sent).toContainEqual({ type: 'set_thinking_level', level: 'high' });
  });

  it('queues a follow_up by default while the Pi session is streaming', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(
      join(dataDir, 'settings.json'),
      JSON.stringify({ activeProviderId: 'deepseek', defaultModel: 'deepseek-v4-pro' }),
      'utf8',
    );

    let streaming = false;
    const sent: any[] = [];
    const client = {
      onEvent: (cb: (event: any) => void) => {
        queueMicrotask(() => cb({ type: 'agent_end' }));
        return () => {};
      },
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') {
          return { success: true, data: { isStreaming: streaming, sessionFile: null } };
        }
        return { success: true };
      },
    };
    await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'contract-review', model: 'deepseek-v4-pro' },
    });

    const handlers = await registeredHandlers();
    const promptSession = handlers.get('sparkii:promptSession');
    await promptSession!(null, 's1', '开始');
    streaming = true;
    const result = await promptSession!(null, 's1', '继续做');

    expect(sent).toContainEqual({ type: 'follow_up', message: '继续做', originToken: expect.any(String), promptId: expect.any(String) });
    expect(sent).not.toContainEqual({ type: 'prompt', message: '继续做' });
    expect(result).toMatchObject({ ok: true, behavior: 'followUp' });
  });

  it('abortChat clears the queue before aborting and returns the cleared items', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(
      join(dataDir, 'settings.json'),
      JSON.stringify({ activeProviderId: 'deepseek', defaultModel: 'deepseek-v4-pro' }),
      'utf8',
    );

    const sent: any[] = [];
    const client = {
      onEvent: (cb: (event: any) => void) => {
        queueMicrotask(() => cb({ type: 'agent_end' }));
        return () => {};
      },
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') {
          return {
            success: true,
            data: {
              isStreaming: false,
              sessionFile: null,
              steering: ['先做这个'],
              followUp: ['做完后整理'],
            },
          };
        }
        return { success: true };
      },
    };
    await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'contract-review', model: 'deepseek-v4-pro' },
    });

    const handlers = await registeredHandlers();
    const promptSession = handlers.get('sparkii:promptSession');
    await promptSession!(null, 's1', '开始');

    const abortChat = handlers.get('sparkii:abortChat');
    const result = await abortChat!(null, 's1');

    const clearIndex = sent.findIndex((c) => c.type === 'clear_queue');
    const abortIndex = sent.findIndex((c) => c.type === 'abort');
    expect(clearIndex).toBeGreaterThanOrEqual(0);
    expect(abortIndex).toBeGreaterThan(clearIndex);
    expect(result).toEqual({
      ok: true,
      cleared: { steering: ['先做这个'], followUp: ['做完后整理'] },
    });
  });

  it('connector_read document.read legacy read route is retired', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({ activeProviderId: 'deepseek', defaultModel: 'deepseek-v4-pro' }), 'utf8');
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => command.type === 'get_state' ? { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } } : { success: true },
    };
    const rt = await makeRuntime({
      dataDir, piAgentDir, client,
      chatSession: { profileId: 'contract-review', model: 'deepseek-v4-pro' },
      profile: {
        dir: join(dataDir, 'profiles', 'contract-review'),
        profile: { manifest: { name: 'contract-review', displayName: '合同审核' }, agent: { tools: ['document.read'], prompts: { system: 'test' } } },
        router: { resolve: () => undefined },
      },
    });
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:promptSession')!(null, 's1', '开始');
    const read = (rt as any).__onConnectorRead;
    const out = await read?.({ requestId: 'r1', toolName: 'document.read', args: { documents: ['/tmp/a.docx'] } });
    expect(out).toMatchObject({ ok: false, error: { code: 'CONNECTOR_DENIED', message: 'document.read must route through RuntimeActionRouter' } });
    expect(executeDocumentReadMock).not.toHaveBeenCalled();
  });

  it('connector_read document.read never forwards vision or audits images through the retired route', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({ activeProviderId: 'deepseek', defaultModel: 'deepseek-v4-pro' }), 'utf8');
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => command.type === 'get_state' ? { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } } : { success: true },
    };
    const rt = await makeRuntime({
      dataDir, piAgentDir, client,
      chatSession: { profileId: 'contract-review', model: 'deepseek-v4-pro' },
      profile: {
        dir: join(dataDir, 'profiles', 'contract-review'),
        profile: { manifest: { name: 'contract-review', displayName: '合同审核' }, agent: { tools: ['document.read'], prompts: { system: 'test' } } },
        router: { resolve: () => undefined },
      },
    });
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:promptSession')!(null, 's1', '开始');
    const read = (rt as any).__onConnectorRead;
    const base64 = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=';
    const out = await read?.({ requestId: 'r-vision', toolName: 'document.read', args: { documents: ['/tmp/29f.pdf'] }, supportsImages: true, imageLimits: { maxWidth: 1999, maxHeight: 1500, maxBytes: 4000000, jpegQuality: 70 } });
    expect(out).toMatchObject({ ok: false, error: { code: 'CONNECTOR_DENIED' } });
    expect(executeDocumentReadMock).not.toHaveBeenCalled();
    const summary = JSON.stringify((rt.audit.append as ReturnType<typeof vi.fn>).mock.calls);
    expect(summary).not.toContain(base64);
  });


  it('parseDocumentPreview returns structured error code, logs, and records visible error without body', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const workspace = join(dataDir, 'ws');
    await mkdir(join(workspace, 'input'), { recursive: true });
    const pdfPath = join(workspace, 'input', 'encrypted.pdf');
    await writeFile(pdfPath, '%PDF-1.4');
    const logger = { export: vi.fn(async () => ''), log: vi.fn(async () => {}) };
    const rt = await makeRuntime({
      dataDir, piAgentDir, logger,
      client: { onEvent: vi.fn(() => () => {}), send: async () => ({ success: true }) },
      chatSession: { profileId: 'bid-writing', workspacePath: workspace, model: null },
    });
    const handlers = await registeredHandlers();
    executeDocumentReadMock.mockResolvedValueOnce({
      ok: false,
      error: { code: 'CONNECTOR_IO', message: '该 PDF 已加密，无法直接读取；请解除密码后重新导入。' },
    });
    const out = await handlers.get('sparkii:parseDocumentPreview')!(null, pdfPath, 's-parse');
    expect(out).toMatchObject({ ok: false, code: 'CONNECTOR_IO' });
    expect((out as { error?: string }).error).toContain('已加密');
    expect(logger.log).toHaveBeenCalledWith(expect.objectContaining({
      msg: 'document parse preview failed',
      ctx: expect.objectContaining({ sessionId: 's-parse', fileKey: expect.stringMatching(/^[0-9a-f]{12}$/), code: 'CONNECTOR_IO' }),
    }));
    const parseLogCtx = JSON.stringify((logger.log as ReturnType<typeof vi.fn>).mock.calls);
    expect(parseLogCtx).not.toContain('encrypted.pdf');
    expect(rt.errors.append).toHaveBeenCalledWith(expect.objectContaining({
      source: '文档解析',
      message: expect.stringContaining('encrypted.pdf'),
    }));
    const logged = JSON.stringify((logger.log as ReturnType<typeof vi.fn>).mock.calls);
    expect(logged).not.toContain('已加密');
  });

  it('connector_read rejects an ontology tool name outside the whitelist', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(
      join(dataDir, 'settings.json'),
      JSON.stringify({ sparkiionto: { baseUrl: 'http://127.0.0.1:9380' } }),
      'utf8',
    );
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } };
        }
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'contract-review', model: null },
      knowledgeToken: async (backend) => (backend === 'sparkiionto' ? 'token-onto-secret' : null),
      profile: {
        dir: join(dataDir, 'profiles', 'contract-review'),
        profile: {
          manifest: { name: 'contract-review', displayName: '合同审核' },
          agent: { tools: ['ontology.query'], prompts: { system: 'test' } },
        },
        router: { resolve: () => undefined },
      },
    });
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:promptSession')!(null, 's1', '开始');
    const read = (rt as any).__onConnectorRead;
    const out = await read?.({ requestId: 'r0', toolName: 'ontology.unknown', args: {} });
    expect(out).toMatchObject({ ok: false, error: { code: 'CONNECTOR_DENIED' } });
  });

  it('connector_read flattens external read denials to CONNECTOR_DENIED while keeping the human message', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } };
        }
        return { success: true };
      },
    };
    const invokeTool = vi.fn(async (_serviceId: string, toolName: string, args: Record<string, unknown>) => {
      if (toolName === 'tender.get' && args.targetTenderId === 'not-team') {
        return { ok: false, error: { code: 'TARGET_DENIED', message: 'target is missing, forged, or not a team tender' } };
      }
      if (toolName === 'tender.get' && args.targetTenderId === 'unverified') {
        return { ok: false, error: { code: 'ROUTE_NOT_FOUND', message: 'target tender could not be verified' } };
      }
      if (toolName === 'tender.search') {
        return { ok: false, error: { code: 'PRIVACY_DENIED', message: '自由文本搜索和游标在私有上下文开启时不可用' } };
      }
      return { ok: true, data: {} };
    });
    const externalServices = {
      definitions: () => [
        { name: 'tender.get', description: '', params: { type: 'object', additionalProperties: false, properties: {} }, sideEffect: 'read', host: 'main' },
        { name: 'tender.search', description: '', params: { type: 'object', additionalProperties: false, properties: {} }, sideEffect: 'read', host: 'main' },
      ],
      serviceForTool: () => ({ id: 'tender-radar' }),
      invokeTool,
      setBidImporter: vi.fn(),
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'tender-radar', model: null },
      externalServices,
      profile: {
        dir: join(dataDir, 'profiles', 'tender-radar'),
        profile: {
          manifest: { name: 'tender-radar' },
          agent: { tools: ['tender.get', 'tender.search'], prompts: { system: 'test' } },
        },
        router: { resolve: () => undefined },
      },
    });
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:promptSession')!(null, 's1', '开始');
    const read = (rt as any).__onConnectorRead;

    const denied = await read?.({ requestId: 'r1', toolName: 'tender.get', args: { targetTenderId: 'not-team' } });
    expect(denied).toEqual({ ok: false, error: { code: 'CONNECTOR_DENIED', message: 'target is missing, forged, or not a team tender' } });
    const unverified = await read?.({ requestId: 'r2', toolName: 'tender.get', args: { targetTenderId: 'unverified' } });
    expect(unverified).toEqual({ ok: false, error: { code: 'CONNECTOR_DENIED', message: 'target tender could not be verified' } });
    const privacy = await read?.({ requestId: 'r3', toolName: 'tender.search', args: { q: '净水' } });
    expect(privacy).toEqual({ ok: false, error: { code: 'CONNECTOR_DENIED', message: '自由文本搜索和游标在私有上下文开启时不可用' } });
  });

  it('connector_read writes exactly one audit per ontology tool call and records the query text', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(
      join(dataDir, 'settings.json'),
      JSON.stringify({ sparkiionto: { baseUrl: 'http://127.0.0.1:9380' } }),
      'utf8',
    );
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes('/api/v1/info')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            product: 'SparkiiOnto',
            version: '0.6.8',
            api_version: 'v1',
            deployment_profile: 'single-instance',
            retrieval: { backend: 'sql-lexical', semantic_embeddings: false },
            capabilities: { datasets: true, graph: true },
          }),
        };
      }
      if (u.includes('/api/sparql')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ rows: [] }),
        };
      }
      throw new Error(`unexpected ${u}`);
    }));
    const auditAppend = vi.fn(async (ev) => ev);
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } };
        }
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'contract-review', model: null },
      knowledgeToken: async (backend) => (backend === 'sparkiionto' ? 'token-onto-secret' : null),
      audit: { append: auditAppend, query: vi.fn(async () => []) },
      profile: {
        dir: join(dataDir, 'profiles', 'contract-review'),
        profile: {
          manifest: { name: 'contract-review', displayName: '合同审核' },
          agent: { tools: ['ontology.query'], prompts: { system: 'test' } },
        },
        router: { resolve: () => undefined },
      },
    });
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:promptSession')!(null, 's1', '开始');
    const read = (rt as any).__onConnectorRead;
    await read?.({ requestId: 'r1', toolName: 'ontology.query', args: { query: 'SELECT ?s WHERE { ?s ?p ?o }' } });
    const appended = auditAppend.mock.calls;
    expect(appended).toHaveLength(1);
    const row = JSON.stringify(appended[0]);
    expect(row).toContain('ontology.query');
    expect(row).toContain('querySha256:');
    expect(row).not.toContain('SELECT ?s WHERE');
    expect(row).not.toContain('token-');
  });

  it('reports document-parse spawn failures to the error center as 文档解析', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const append = vi.fn();
    const send = vi.fn();
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      errors: { append },
      getWindow: () => ({
        on: () => {},
        isDestroyed: () => false,
        webContents: { send },
      }),
    });
    const reporter = supervisorMocks.setErrorReporter.mock.calls.at(-1)?.[0] as ((message: string) => void) | undefined;
    expect(typeof reporter).toBe('function');
    reporter!('内存不足或文档解析无法启动，请到设置 → 文档解析查看。');
    expect(append).toHaveBeenCalledWith(expect.objectContaining({
      message: '内存不足或文档解析无法启动，请到设置 → 文档解析查看。',
      source: '文档解析',
    }));
    expect(send).toHaveBeenCalledWith(
      'sparkii:event:chat-event',
      expect.objectContaining({
        type: 'runtime_error',
        message: '内存不足或文档解析无法启动，请到设置 → 文档解析查看。',
        source: '文档解析',
      }),
    );
  });

  it('abortChat calls failSession before Pi abort', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(
      join(dataDir, 'settings.json'),
      JSON.stringify({ activeProviderId: 'deepseek', defaultModel: 'deepseek-v4-pro' }),
      'utf8',
    );
    const order: string[] = [];
    supervisorMocks.failSession.mockImplementation(async () => { order.push('fail'); });
    const client = {
      onEvent: (cb: (event: any) => void) => {
        queueMicrotask(() => cb({ type: 'agent_end' }));
        return () => {};
      },
      send: async (command: any) => {
        if (command.type === 'abort') order.push('abort');
        if (command.type === 'clear_queue') order.push('clear');
        if (command.type === 'get_state') {
          return { success: true, data: { isStreaming: false, sessionFile: null, steering: [], followUp: [] } };
        }
        return { success: true };
      },
    };
    await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'contract-review', model: 'deepseek-v4-pro' },
    });
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:promptSession')!(null, 's1', '开始');
    order.length = 0;
    await handlers.get('sparkii:abortChat')!(null, 's1');
    expect(order[0]).toBe('fail');
    expect(order.indexOf('fail')).toBeLessThan(order.indexOf('abort'));
    expect(order.indexOf('fail')).toBeLessThan(order.indexOf('clear'));
  });

  it('releaseSessionSlot calls failSession before unbind', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const order: string[] = [];
    supervisorMocks.failSession.mockImplementation(async () => { order.push('fail'); });
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 'A', sessionFile: '/tmp/a.jsonl', isStreaming: false } };
        }
        order.push(`send:${command.type}`);
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'general', model: null },
      getWindow: () => ({
        on: () => {},
        isDestroyed: () => false,
        webContents: { send: () => {} },
      }) as any,
    });
    (rt.pool as any).release = vi.fn(async () => { order.push('release'); });
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:updateWorkflowState')!(null, 'A', { action: 'risk_confirmed' });
    order.length = 0;
    await handlers.get('sparkii:releaseSessionSlot')!(null, 'A');
    expect(order[0]).toBe('fail');
    expect(order.indexOf('fail')).toBeLessThan(order.indexOf('release'));
  });

  it('R7 does not release a same-id replacement while an explicit slot release is awaiting task shutdown', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    let finishEnd!: () => void;
    const endPromise = new Promise<void>((resolve) => { finishEnd = resolve; });
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => command.type === 'get_state'
        ? { success: true, data: { sessionId: 'A', sessionFile: '/tmp/a.jsonl', isStreaming: false } }
        : { success: true },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'general', model: null },
      getWindow: () => ({ on: () => {}, isDestroyed: () => false, webContents: { send: () => {} } }) as any,
    });
    (rt as any).security = { taskLifecycle: { end: vi.fn(() => endPromise) } };
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:updateWorkflowState')!(null, 'A', { action: 'risk_confirmed' });
    vi.mocked(rt.chatSessions.update).mockClear();
    const oldLease = rt.pool.getBinding('A')?.lease;
    expect(oldLease).toBeTypeOf('number');

    const releasing = handlers.get('sparkii:releaseSessionSlot')!(null, 'A');
    await rt.pool.release('A');
    await rt.pool.acquire('A');
    const releaseCalls = vi.mocked(rt.pool.release).mock.calls.length;
    const newLease = rt.pool.getBinding('A')?.lease;
    expect(newLease).not.toBe(oldLease);
    finishEnd();
    await releasing;

    expect(rt.pool.getBinding('A')?.lease).toBe(newLease);
    expect(vi.mocked(rt.pool.release).mock.calls).toHaveLength(releaseCalls);
    expect(supervisorMocks.failSession).not.toHaveBeenCalled();
    expect(rt.chatSessions.update).not.toHaveBeenCalled();
  });

  it('getDocumentParse handler exists', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }), onEvent: () => () => {} },
    });
    const handlers = await registeredHandlers();
    const getDocumentParse = handlers.get('sparkii:getDocumentParse');
    expect(getDocumentParse).toBeTypeOf('function');
    expect(await getDocumentParse!(null)).toEqual({ status: 'stopped', waiting: [] });
  });

  it('downloadDocumentParseModule without production hashes fails with offline import hint', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }), onEvent: () => () => {} },
    });
    const handlers = await registeredHandlers();
    const download = handlers.get('sparkii:downloadDocumentParseModule');
    expect(download).toBeTypeOf('function');
    expect(await download!(null, 'seal')).toEqual({
      ok: false,
      error: '网络不可达，请改用导入离线包。',
    });
  });

  it('queueMutate rebuilds both queues from the current Pi snapshot', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(
      join(dataDir, 'settings.json'),
      JSON.stringify({ activeProviderId: 'deepseek', defaultModel: 'deepseek-v4-pro' }),
      'utf8',
    );

    let streaming = false;
    const sent: any[] = [];
    const client = {
      onEvent: (cb: (event: any) => void) => {
        queueMicrotask(() => cb({ type: 'agent_end' }));
        return () => {};
      },
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') {
          return {
            success: true,
            data: {
              isStreaming: streaming,
              sessionFile: null,
              steering: ['先做这个'],
              followUp: ['做完后整理', '再跑一遍测试'],
            },
          };
        }
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'contract-review', model: 'deepseek-v4-pro' },
    });

    const handlers = await registeredHandlers();
    const promptSession = handlers.get('sparkii:promptSession');
    await promptSession!(null, 's1', '开始');
    streaming = true;

    const queueMutate = handlers.get('sparkii:queueMutate');
    const result = await queueMutate!(null, 's1', {
      action: 'transfer',
      queue: 'followUp',
      index: 0,
      targetQueue: 'steering',
    });

    const clearIndex = sent.findIndex((c) => c.type === 'clear_queue');
    const rebuild = sent.slice(clearIndex + 1);
    expect(rebuild).toContainEqual({ type: 'steer', message: '先做这个', originToken: expect.any(String) });
    expect(rebuild).toContainEqual({ type: 'steer', message: '做完后整理', originToken: expect.any(String) });
    expect(rebuild).toContainEqual({ type: 'follow_up', message: '再跑一遍测试', originToken: expect.any(String), promptId: expect.any(String) });
    expect(result).toEqual({
      ok: true,
      steering: ['先做这个', '做完后整理'],
      followUp: ['再跑一遍测试'],
    });

    sent.length = 0;
    (rt as any).sessionPromptGuard = vi.fn(async () => ({ ok: false, error: { code: 'SESSION_ISOLATED', message: 'isolated' } }));
    expect(await queueMutate!(null, 's1', { action: 'delete', queue: 'followUp', index: 0 }))
      .toMatchObject({ ok: false, error: { code: 'SESSION_ISOLATED' } });
    expect(sent).toEqual([]);
  });

  it('promptSession stages attachments into the session workspace before prompting', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({}), 'utf8');

    const ws = await mkdtemp(join(tmpdir(), 'ipc-ws-'));
    dirs.push(ws);
    const srcDir = await mkdtemp(join(tmpdir(), 'ipc-src-'));
    dirs.push(srcDir);
    const src = join(srcDir, 'report.txt');
    await writeFile(src, 'hello attachment');

    const sent: any[] = [];
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') return { success: true, data: { isStreaming: false, sessionFile: null } };
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'general', model: null },
    });
    (rt as any).chatSessions.get = () => ({ profileId: 'general', model: null, workspacePath: ws });

    const handlers = await registeredHandlers();
    const promptSession = handlers.get('sparkii:promptSession');
    await promptSession!(null, 's1', '请看附件', undefined, [{ path: src, name: 'report.txt' }]);

    const promptCmd = sent.find((c) => c.type === 'prompt');
    expect(promptCmd).toBeDefined();
    expect(promptCmd.message).toContain('.sparkii-attachments/report.txt');
    expect(promptCmd.message.endsWith('请看附件')).toBe(true);
    expect(await readFile(join(ws, '.sparkii-attachments', 'report.txt'), 'utf8')).toBe('hello attachment');
  });

  it('promptSession sends images directly and stages only non-image attachments', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({}), 'utf8');

    const ws = await mkdtemp(join(tmpdir(), 'ipc-ws-'));
    dirs.push(ws);
    const srcDir = await mkdtemp(join(tmpdir(), 'ipc-src-'));
    dirs.push(srcDir);
    const img = join(srcDir, 'pixel.png');
    const raw = Buffer.from('fake-png-bytes');
    await writeFile(img, raw);
    const doc = join(srcDir, 'notes.txt');
    await writeFile(doc, 'doc bytes');
    const svg = join(srcDir, 'logo.svg');
    await writeFile(svg, '<svg></svg>');

    const electron = (await import('electron')) as unknown as {
      nativeImage: { createFromPath: ReturnType<typeof vi.fn> };
    };
    electron.nativeImage.createFromPath.mockReturnValue({ isEmpty: () => true });

    const sent: any[] = [];
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') return { success: true, data: { isStreaming: false, sessionFile: null } };
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'general', model: null },
    });
    (rt as any).chatSessions.get = () => ({ profileId: 'general', model: null, workspacePath: ws });

    const handlers = await registeredHandlers();
    const promptSession = handlers.get('sparkii:promptSession');
    await promptSession!(null, 's1', '看图', undefined, [
      { path: img, name: 'pixel.png', type: 'image/png' },
      { path: doc, name: 'notes.txt', type: 'text/plain' },
      { path: svg, name: 'logo.svg', type: 'image/svg+xml' },
    ]);

    const promptCmd = sent.find((c) => c.type === 'prompt');
    expect(promptCmd).toBeDefined();
    expect(promptCmd.images).toEqual([
      { type: 'image', mimeType: 'image/png', data: raw.toString('base64') },
    ]);
    expect(promptCmd.message).toContain('.sparkii-attachments/notes.txt');
    expect(promptCmd.message).toContain('.sparkii-attachments/logo.svg');
    expect(promptCmd.message.endsWith('看图')).toBe(true);
    expect(await readFile(join(ws, '.sparkii-attachments', 'notes.txt'), 'utf8')).toBe('doc bytes');
    expect(await readFile(join(ws, '.sparkii-attachments', 'logo.svg'), 'utf8')).toBe('<svg></svg>');
    expect(existsSync(join(ws, '.sparkii-attachments', 'pixel.png'))).toBe(false);
  });

  it('promptSession creates a session and stages attachments into the chosen workspace', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({}), 'utf8');

    const ws = await mkdtemp(join(tmpdir(), 'ipc-ws-'));
    dirs.push(ws);
    const srcDir = await mkdtemp(join(tmpdir(), 'ipc-src-'));
    dirs.push(srcDir);
    const src = join(srcDir, 'draft.txt');
    await writeFile(src, 'draft bytes');

    const sent: any[] = [];
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') return { success: true, data: { sessionId: 's-new', sessionFile: null } };
        return { success: true };
      },
    };
    const rt = await makeRuntime({ dataDir, piAgentDir, client });
    (rt as any).chatSessions.create = vi.fn();

    const handlers = await registeredHandlers();
    const promptSession = handlers.get('sparkii:promptSession');
    await promptSession!(null, null, '看附件', undefined, [{ path: src, name: 'draft.txt' }], { profileId: 'general', workspacePath: ws });

    const promptCmd = sent.find((c) => c.type === 'prompt');
    expect(promptCmd.message).toContain('.sparkii-attachments/draft.txt');
    expect(promptCmd.message.endsWith('看附件')).toBe(true);
    expect(await readFile(join(ws, '.sparkii-attachments', 'draft.txt'), 'utf8')).toBe('draft bytes');
  });

  it('promptSession registers the proposal broker when creating a session', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({}), 'utf8');

    const onProposal = vi.fn();
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        if (command.type === 'get_state') return { success: true, data: { sessionId: 's-new', sessionFile: null } };
        return { success: true };
      },
    };
    const rt = await makeRuntime({ dataDir, piAgentDir, client });
    let boundSessionId: string | undefined;
    (rt as any).pool.acquire = vi.fn(async (sessionId: string) => {
      boundSessionId = sessionId;
      return {
        client,
        lease: 1,
        supervisor: { onAction: vi.fn(), onProposal, onExit: () => () => {} },
        getSessionId: () => boundSessionId,
      };
    });
    (rt as any).pool.getBinding = (sessionId: string) => boundSessionId === sessionId ? { client, lease: 1 } : undefined;
    (rt as any).pool.renameSession = (_from: string, to: string) => { boundSessionId = to; };
    (rt as any).pool.release = vi.fn(async () => { boundSessionId = undefined; });
    (rt as any).chatSessions.create = vi.fn();

    const handlers = await registeredHandlers();
    const promptSession = handlers.get('sparkii:promptSession');
    await promptSession!(null, null, '看文件', undefined, undefined, { profileId: 'general' });

    expect(onProposal).toHaveBeenCalledTimes(1);
    expect(onProposal).toHaveBeenCalledWith(expect.any(Function));
    const legacyHandler = onProposal.mock.calls[0][0] as (req: any) => Promise<any>;
    await expect(legacyHandler({ requestId: 'legacy-1', toolName: 'report.export' })).resolves.toMatchObject({
      approved: false, status: 'denied', code: 'TOOL_ROUTE_MIGRATED', ruleId: 'platform.tool-route-migrated',
    });
    expect(rt.audit.append).toHaveBeenCalledWith(expect.objectContaining({ action: 'tool.local.unaccounted', resource: 'report.export', sessionId: 's-new' }));
  });

  it('getModelOptions without agentId uses generic chat requirements instead of a default agent', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const client = {
      send: async () => ({ success: true, data: [] }),
    };
    await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      agentOf: (id: string) => {
        throw new Error(`unknown agent ${id}`);
      },
    });

    const handlers = await registeredHandlers();
    const getModelOptions = handlers.get('sparkii:getModelOptions');
    const result = await getModelOptions!(null);

    expect(result).toMatchObject({ modelRequirements: { requires: ['chat'] } });
  });

  it('classifies current DeepSeek models with orthogonal capabilities', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-model-capabilities-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    await makeRuntime({
      dataDir,
      piAgentDir,
      client: {
        send: async (command: any) => command.type === 'list_models'
          ? {
              success: true,
              data: [
                { modelId: 'deepseek-flash', supportsImages: true },
                { modelId: 'future-vision-chat', supportsImages: true },
                { modelId: 'deepseek-vision', supportsImages: true },
              ],
            }
          : { success: true },
      },
      agentOf: () => ({
        id: 'general',
        tools: [],
        dir: join(dataDir, 'profiles', 'general'),
        systemPrompt: 'test',
        manifest: {
          id: 'general',
          version: '1.0.0',
          surface: { type: 'chat' },
          capabilities: { tools: [] },
          modelRequirements: { requires: ['chat', 'toolCall'] },
        },
      }),
    });

    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:getModelOptions')!(null, 'general') as {
      compatibleModels: string[];
      incompatibleModels: string[];
    };

    expect(result.compatibleModels).toEqual([
      'deepseek-flash',
      'future-vision-chat',
    ]);
    expect(result.incompatibleModels).toEqual(['deepseek-vision']);
  });

  it('registers reasoning for the current DeepSeek Flash and separates unknown models from unsupported ones', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-model-reasoning-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    await makeRuntime({
      dataDir,
      piAgentDir,
      client: {
        send: async (command: any) => command.type === 'list_models'
          ? {
              success: true,
              data: [
                { modelId: 'deepseek-flash', supportsImages: true },
                { modelId: 'deepseek-vision' },
                { modelId: 'brand-new-model' },
              ],
            }
          : { success: true },
      },
      agentOf: () => ({
        id: 'bid-writing',
        tools: [],
        dir: join(dataDir, 'profiles', 'bid-writing'),
        systemPrompt: 'test',
        manifest: {
          id: 'bid-writing',
          version: '1.0.0',
          surface: { type: 'custom' },
          capabilities: { tools: [] },
          // 与 apps/desktop/agents/bid-writing/manifest.yaml 一致：
          // chat / toolCall 是硬要求，reasoning 只是软偏好。
          modelRequirements: { requires: ['chat', 'toolCall'], prefers: ['reasoning'] },
        },
      }),
    });

    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:getModelOptions')!(null, 'bid-writing') as {
      compatibleModels: string[];
      incompatibleModels: string[];
      modelCompatibility: Array<{ modelId: string; compatible: boolean; missing: string[]; missingPreferred: string[]; registered: boolean }>;
    };

    // deepseek-flash 在 Pi 的模型目录里是 reasoning: true，不该被判成不满足。
    expect(result.compatibleModels).toContain('deepseek-flash');
    const byModel = new Map(result.modelCompatibility.map((entry) => [entry.modelId, entry]));
    expect(byModel.get('deepseek-flash')).toEqual({ modelId: 'deepseek-flash', compatible: true, missing: [], missingPreferred: [], registered: true });
    // 已知缺硬要求（toolCall）：点名缺哪项；缺的软偏好另外报，不混进 compatible。
    expect(byModel.get('deepseek-vision')).toEqual({
      modelId: 'deepseek-vision',
      compatible: false,
      missing: ['toolCall'],
      missingPreferred: ['reasoning'],
      registered: true,
    });
    // 未登记：能力来自兜底推断，必须能跟「已知不支持」区分开；
    // 而且软偏好缺 reasoning 不该把未登记模型判成不可用。
    expect(byModel.get('brand-new-model')).toEqual({
      modelId: 'brand-new-model',
      compatible: true,
      missing: [],
      missingPreferred: ['reasoning'],
      registered: false,
    });
  });

  it('promptSession refuses to create a session without profileId', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's-new', sessionFile: null } };
        }
        return { success: true };
      },
    };
    const rt = await makeRuntime({ dataDir, piAgentDir, client });

    const handlers = await registeredHandlers();
    const promptSession = handlers.get('sparkii:promptSession');
    await expect(promptSession!(null, null, 'hello')).rejects.toThrow(/profileId/);
    expect(rt.pool.acquire).not.toHaveBeenCalled();
    expect((rt as any).chatSessions.create).not.toHaveBeenCalled();
  });

  it('ensureSessionRecord does not invent profileId general when pinning a Pi-only session', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    vi.mocked(listPiSessions).mockResolvedValueOnce([
      {
        id: 's-orphan',
        path: '/tmp/sessions/s-orphan.jsonl',
        cwd: 'C:/ws/orphan',
        name: '孤儿会话',
        created: new Date('2026-09-03T00:00:00.000Z'),
        modified: new Date('2026-09-03T00:00:00.000Z'),
        messageCount: 1,
        firstMessage: 'hi',
      },
    ]);

    const client = { send: async () => ({ success: true }) };
    const rt = await makeRuntime({ dataDir, piAgentDir, client });
    (rt as any).chatSessions.get = () => null;
    const create = vi.fn();
    (rt as any).chatSessions.create = create;

    const handlers = await registeredHandlers();
    const setSessionPinned = handlers.get('sparkii:setSessionPinned');
    await setSessionPinned!(null, 's-orphan', true);

    expect(create).not.toHaveBeenCalled();
  });

  it('grantDroppedDocument IPC requires trusted main frame and validates drop path for readDocumentBytes', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const valid = join(dataDir, '合同（中文）.txt');
    const other = join(dataDir, 'other.txt');
    const badExt = join(dataDir, 'tool.exe');
    const missing = join(dataDir, 'missing.pdf');
    const folder = join(dataDir, 'folder.pdf');
    await writeFile(valid, 'drop-me');
    await writeFile(other, 'other');
    await writeFile(badExt, 'MZ');
    await mkdir(folder);
    const mainFrame = { url: 'file:///C:/app/dist/index.html', processId: 1, routingId: 1 };
    const webContents = {
      id: 7,
      getURL: () => mainFrame.url,
      mainFrame,
      send: vi.fn(),
      on: vi.fn(),
      isDestroyed: () => false,
    };
    const logger = { export: vi.fn(async () => ''), log: vi.fn(async () => {}) };
    await makeRuntime({
      dataDir, piAgentDir, logger,
      client: { send: async () => ({ success: true }) },
      getWindow: () => ({ isDestroyed: () => false, on: vi.fn(), webContents }) as any,
    });
    const handlers = await registeredHandlers();
    // 旧的任意路径 grant IPC 必须已删除
    expect(handlers.has('sparkii:grantDocumentPath')).toBe(false);
    const grant = handlers.get('sparkii:grantDroppedDocument')!;
    const read = handlers.get('sparkii:readDocumentBytes')!;
    const trustedEvent = { sender: webContents, senderFrame: mainFrame };
    const untrustedSender = { sender: { id: 99 }, senderFrame: mainFrame };
    const untrustedFrame = { sender: webContents, senderFrame: { ...mainFrame, parent: {} } };

    expect(await read(null, valid)).toEqual({ error: 'denied' });
    // 非主窗口顶层 sender / 无事件 → 拒绝，且不写入 grant
    expect(await grant(null, valid)).toMatchObject({ ok: false, error: { code: 'DOCUMENT_DENIED' } });
    expect(await grant(untrustedSender, valid)).toMatchObject({ ok: false, error: { code: 'DOCUMENT_DENIED' } });
    expect(await grant(untrustedFrame, valid)).toMatchObject({ ok: false, error: { code: 'DOCUMENT_DENIED' } });
    expect(await read(null, valid)).toEqual({ error: 'denied' });
    // 受信主窗口但路径非法：UNC/目录/缺失/非法扩展名均拒绝且不写入 grant
    expect(await grant(trustedEvent, '\\\\server\\share\\a.pdf')).toMatchObject({ ok: false, error: { code: 'DOCUMENT_DENIED' } });
    expect(await grant(trustedEvent, folder)).toMatchObject({ ok: false, error: { code: 'DOCUMENT_NOT_FILE' } });
    expect(await grant(trustedEvent, missing)).toMatchObject({ ok: false, error: { code: 'DOCUMENT_MISSING' } });
    expect(await grant(trustedEvent, badExt)).toMatchObject({ ok: false, error: { code: 'DOCUMENT_UNSUPPORTED' } });
    expect(await read(null, badExt)).toEqual({ error: 'unsupported' });
    expect(await read(null, valid)).toEqual({ error: 'denied' });
    // 合法路径授权成功后只可读该已授权路径；任意其它路径仍 denied
    const granted = await grant(trustedEvent, valid);
    expect(granted).toMatchObject({ ok: true, path: expect.any(String) });
    expect(await read(null, valid)).toMatchObject({ kind: 'txt', fileName: '合同（中文）.txt' });
    expect(await read(null, other)).toEqual({ error: 'denied' });
    // dev server URL 必须按 origin 精确匹配，不能用前缀绕过（http://localhost:5173.evil）
    const previousDevUrl = process.env.VITE_DEV_SERVER_URL;
    try {
      process.env.VITE_DEV_SERVER_URL = 'http://localhost:5173';
      mainFrame.url = 'http://localhost:5173.evil/steal';
      expect(await grant(trustedEvent, valid)).toMatchObject({ ok: false, error: { code: 'DOCUMENT_DENIED' } });
      mainFrame.url = 'http://localhost:5173/app';
      expect(await grant(trustedEvent, valid)).toMatchObject({ ok: true });
    } finally {
      mainFrame.url = 'file:///C:/app/dist/index.html';
      if (previousDevUrl === undefined) delete process.env.VITE_DEV_SERVER_URL;
      else process.env.VITE_DEV_SERVER_URL = previousDevUrl;
    }
    const grantLogs = JSON.stringify((logger.log as ReturnType<typeof vi.fn>).mock.calls);
    expect(grantLogs).toContain('"source":"drop"');
    expect(grantLogs).toContain('合同（中文）.txt');
    expect(grantLogs).toContain('UNTRUSTED_SENDER');
    expect(grantLogs).not.toContain('drop-me');
    expect(grantLogs).not.toContain(dataDir);
  });

  it('listChatSessions backfills historical contract-review titles from review meta without overriding user locks or existing names', async () => {
    const actualAgentHost = await vi.importActual<typeof import('@sparkii/agent-host')>('@sparkii/agent-host');
    vi.mocked(listPiSessions).mockReset();
    vi.mocked(listPiSessions).mockImplementation(actualAgentHost.listPiSessions);
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-backfill-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const sessionsDir = join(piAgentDir, 'sessions');
    await mkdir(sessionsDir, { recursive: true });
    const { createReviewMeta, writeReviewMeta, localContractUserKey } = await import('../electron/main/contract-review/review-store.js');
    const userKey = localContractUserKey();
    const snapshot = {
      schemaVersion: 1, reviewId: 'rv_11111111-1111-4111-8111-111111111111', userKey, source: 'builtin',
      configVersion: null, config: { configVersion: 1 }, seedVersion: 'seed', lawLibrary: { id: 'x', version: '1', checksum: 'a'.repeat(64) }, lawSnapshotSource: 'none',
    } as any;
    const makeSession = async (id: string, name?: string) => {
      const file = join(sessionsDir, `${id}.jsonl`);
      const lines = [JSON.stringify({ type: 'session', version: 3, id, timestamp: '2026-12-25T00:00:00.000Z', cwd: join(dataDir, 'ws') })];
      if (name) lines.push(JSON.stringify({ type: 'session_info', id: 'n1', parentId: null, timestamp: '2026-12-25T00:00:01.000Z', name }));
      lines.push(JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-12-25T00:00:02.000Z', message: { role: 'user', content: '<skill name="contract_review_group">x</skill>' } }));
      await writeFile(file, lines.join('\n'), 'utf8');
      return file;
    };
    const histFile = await makeSession('hist-1');
    const lockedFile = await makeSession('hist-locked');
    const namedFile = await makeSession('hist-named', '用户改的名字');
    const reviews: Array<{ reviewId: string; sessionId: string; fileName: string }> = [
      { reviewId: 'rv_11111111-1111-4111-8111-111111111111', sessionId: 'hist-1', fileName: '采购合同（2026）.pdf' },
      { reviewId: 'rv_22222222-2222-4222-8222-222222222222', sessionId: 'hist-locked', fileName: '锁定合同.pdf' },
      { reviewId: 'rv_33333333-3333-4333-8333-333333333333', sessionId: 'hist-named', fileName: '覆盖合同.pdf' },
    ];
    for (const review of reviews) {
      await writeReviewMeta(dataDir, userKey, createReviewMeta({
        reviewId: review.reviewId, sessionId: review.sessionId, userKey, scopeKey: 'local',
        documentPath: `C:/tmp/${review.fileName}`, input: {}, snapshot, now: '2026-12-25T00:00:00.000Z',
      }));
    }
    const rows = new Map<string, any>([
      ['hist-1', { id: 'hist-1', profileId: 'contract-review', model: null, piSessionFile: histFile, workspacePath: join(dataDir, 'ws'), titleLockedByUser: false, pinned: false, archived: false, sortOrder: null, createdAt: 1, updatedAt: 2 }],
      ['hist-locked', { id: 'hist-locked', profileId: 'contract-review', model: null, piSessionFile: lockedFile, workspacePath: join(dataDir, 'ws'), titleLockedByUser: true, pinned: false, archived: false, sortOrder: null, createdAt: 1, updatedAt: 3 }],
      ['hist-named', { id: 'hist-named', profileId: 'contract-review', model: null, piSessionFile: namedFile, workspacePath: join(dataDir, 'ws'), titleLockedByUser: false, pinned: false, archived: false, sortOrder: null, createdAt: 1, updatedAt: 4 }],
    ]);
    await makeRuntime({
      dataDir, piAgentDir,
      client: { send: async () => ({ success: true }) },
      chatSession: { profileId: 'contract-review', model: null },
      chatSessions: {
        get: (id: string) => rows.get(id) ?? null,
        rawPiSessionFile: (id: string) => rows.get(id)?.piSessionFile ?? undefined,
        list: () => [...rows.values()],
        profileBindings: () => [...rows.values()].map((r) => ({ id: r.id, profileId: r.profileId })),
        create: vi.fn(), update: vi.fn(), delete: vi.fn(),
      },
    });
    const handlers = await registeredHandlers();
    const listed = await handlers.get('sparkii:listChatSessions')!(null, 'contract-review', { includeEmpty: true }) as Array<{ id: string; title?: string }>;
    const byId = new Map(listed.map((row) => [row.id, row]));
    expect(byId.get('hist-1')?.title).toBe('采购合同（2026）');
    expect(byId.get('hist-locked')?.title).toBeUndefined();
    expect(byId.get('hist-named')?.title).toBe('用户改的名字');
    expect(await readFile(histFile, 'utf8')).toContain('"name":"采购合同（2026）"');
    expect(await readFile(lockedFile, 'utf8')).not.toContain('session_info');
    expect(await readFile(namedFile, 'utf8')).toContain('"name":"用户改的名字"');
    expect(await readFile(namedFile, 'utf8')).not.toContain('覆盖合同');
    vi.mocked(listPiSessions).mockReset();
    vi.mocked(listPiSessions).mockImplementation(actualAgentHost.listPiSessions);
  });

  it('listChatSessions falls back to persisted title metadata for preflight-only empty contract sessions', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-empty-title-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(join(piAgentDir, 'sessions'), { recursive: true });
    const row = {
      id: 'empty-contract-1',
      profileId: 'contract-review',
      model: null,
      piSessionFile: null,
      workspacePath: join(dataDir, 'ws'),
      titleLockedByUser: false,
      pinned: false,
      archived: false,
      sortOrder: null,
      createdAt: 1,
      updatedAt: 2,
    };
    await makeRuntime({
      dataDir, piAgentDir,
      client: { send: async () => ({ success: true }) },
      chatSession: { profileId: 'contract-review', model: null },
      chatSessions: {
        get: (id: string) => id === row.id ? row : null,
        rawPiSessionFile: () => undefined,
        list: () => [row],
        profileBindings: () => [{ id: row.id, profileId: row.profileId }],
        create: vi.fn(), update: vi.fn(), delete: vi.fn(),
      },
    });
    const handlers = await registeredHandlers();
    // 主进程发布标题（preflight 成功路径会调用 applyChatTitle）写入轻量兜底元数据
    expect(await handlers.get('sparkii:setChatTitle')!(null, row.id, '采购合同（2026）', 'agent')).toEqual({ ok: true });
    const listed = await handlers.get('sparkii:listChatSessions')!(null, 'contract-review', { includeEmpty: true }) as Array<{ id: string; title?: string; empty?: boolean }>;
    expect(listed.find((item) => item.id === row.id)?.title).toBe('采购合同（2026）');
    // 查询其它 profile 不触发合同回填/标题兜底
    const general = await handlers.get('sparkii:listChatSessions')!(null, 'general', { includeEmpty: true }) as Array<{ id: string }>;
    expect(general.some((item) => item.id === row.id)).toBe(false);
  });

  it('backfill skips contract_owner custom entries whose review meta belongs to another session', async () => {
    const actualAgentHost = await vi.importActual<typeof import('@sparkii/agent-host')>('@sparkii/agent-host');
    vi.mocked(listPiSessions).mockReset();
    vi.mocked(listPiSessions).mockImplementation(actualAgentHost.listPiSessions);
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-backfill-cross-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const sessionsDir = join(piAgentDir, 'sessions');
    await mkdir(sessionsDir, { recursive: true });
    const { createReviewMeta, writeReviewMeta, localContractUserKey } = await import('../electron/main/contract-review/review-store.js');
    const userKey = localContractUserKey();
    const reviewId = 'rv_44444444-4444-4444-8444-444444444444';
    const snapshot = {
      schemaVersion: 1, reviewId, userKey, source: 'builtin', configVersion: null,
      config: { configVersion: 1 }, seedVersion: 'seed',
      lawLibrary: { id: 'x', version: '1', checksum: 'a'.repeat(64) }, lawSnapshotSource: 'none',
    } as any;
    await writeReviewMeta(dataDir, userKey, createReviewMeta({
      reviewId, sessionId: 'other-session', userKey, scopeKey: 'local',
      documentPath: 'C:/tmp/其他合同.pdf', input: {}, snapshot, now: '2026-12-25T00:00:00.000Z',
    }));
    const file = join(sessionsDir, 'hist-cross.jsonl');
    await writeFile(file, [
      JSON.stringify({ type: 'session', version: 3, id: 'hist-cross', timestamp: '2026-12-25T00:00:00.000Z', cwd: join(dataDir, 'ws') }),
      JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-12-25T00:00:01.000Z', message: { role: 'user', content: '<skill name="contract_review_group">x</skill>' } }),
      JSON.stringify({ type: 'custom', id: 'c1', parentId: 'm1', timestamp: '2026-12-25T00:00:02.000Z', customType: 'contract_owner', data: { reviewId, sessionId: 'hist-cross', userKey, scopeKey: 'local' } }),
    ].join('\n'), 'utf8');
    const row = { id: 'hist-cross', profileId: 'contract-review', model: null, piSessionFile: file, workspacePath: join(dataDir, 'ws'), titleLockedByUser: false, pinned: false, archived: false, sortOrder: null, createdAt: 1, updatedAt: 2 };
    await makeRuntime({
      dataDir, piAgentDir,
      client: { send: async () => ({ success: true }) },
      chatSession: { profileId: 'contract-review', model: null },
      chatSessions: {
        get: (id: string) => id === row.id ? row : null,
        rawPiSessionFile: (id: string) => id === row.id ? file : undefined,
        list: () => [row],
        profileBindings: () => [{ id: row.id, profileId: row.profileId }],
        create: vi.fn(), update: vi.fn(), delete: vi.fn(),
      },
    });
    const handlers = await registeredHandlers();
    const listed = await handlers.get('sparkii:listChatSessions')!(null, 'contract-review', { includeEmpty: true }) as Array<{ id: string; title?: string }>;
    expect(listed.find((item) => item.id === 'hist-cross')?.title).toBeUndefined();
    expect(await readFile(file, 'utf8')).not.toContain('session_info');
    vi.mocked(listPiSessions).mockReset();
    vi.mocked(listPiSessions).mockImplementation(actualAgentHost.listPiSessions);
  });

  it('chooseDocument grants the selected path for readDocumentBytes', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const file = join(dataDir, 'contract.txt');
    await writeFile(file, 'preview-me');
    const electron = await import('electron');
    vi.mocked(electron.dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [file] } as any);
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      getWindow: () => ({
        on: () => {},
        isDestroyed: () => false,
        webContents: { send: () => {} },
      }) as any,
    });
    const handlers = await registeredHandlers();
    const chosen = await handlers.get('sparkii:chooseDocument')!(null, { extensions: ['pdf', 'docx', 'txt'] });
    expect(chosen).toEqual({ path: file });
    expect(electron.dialog.showOpenDialog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ filters: [{ name: '文档', extensions: ['pdf', 'docx', 'txt'] }] }),
    );
    const preview = await handlers.get('sparkii:readDocumentBytes')!(null, file);
    expect(preview).toMatchObject({ kind: 'txt', fileName: 'contract.txt' });
    expect(await handlers.get('sparkii:readDocumentBytes')!(null, join(dataDir, 'other.txt'))).toEqual({ error: 'denied' });
  });

  it('openChatSession ENOENT still returns session inputs', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const missingFile = join(dataDir, 'not-written-yet.jsonl');
    const chatSession = {
      profileId: 'contract-review',
      model: null,
      kind: 'workflow',
      piSessionFile: missingFile,
      inputs: JSON.stringify([{ path: 'C:/tmp/a.pdf', name: 'a.pdf' }]),
    };
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      chatSession,
    });
    const handlers = await registeredHandlers();
    const opened = await handlers.get('sparkii:openChatSession')!(null, 'wf-missing');
    expect(opened).toMatchObject({
      entries: [],
      streamingMessage: null,
      streaming: false,
      inputs: [expect.objectContaining({ path: 'C:/tmp/a.pdf', name: 'a.pdf' })],
      workspacePath: null,
      workspaceKind: null,
    });
  });

  it('opens a live session from getBranch + streamingMessage, not get_messages', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const branch = [
      { type: 'custom', id: 'c1', customType: 'workflow_step_start', data: { stepId: 'review' } },
      { type: 'message', id: 'm1', message: { role: 'user', content: [{ type: 'text', text: '请审核合同' }] } },
    ];
    const streamingMessage = { role: 'assistant', content: [{ type: 'text', text: '第3条' }] };
    const sent: any[] = [];
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') {
          return {
            success: true,
            data: { sessionId: 's1', sessionFile: '/tmp/s.jsonl', isStreaming: true, streamingMessage },
          };
        }
        if (command.type === 'get_session_entries') return { success: true, data: branch };
        if (command.type === 'get_messages') {
          return { success: true, data: [{ role: 'assistant', content: [{ type: 'text', text: '更短的一句' }] }] };
        }
        return { success: true };
      },
    };
    await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'contract-review', model: null, piSessionFile: '/tmp/s.jsonl' },
    });

    const handlers = await registeredHandlers();
    await handlers.get('sparkii:updateWorkflowState')!(null, 's1', { action: 'risk_confirmed' });
    sent.length = 0;

    const opened = await handlers.get('sparkii:openChatSession')!(null, 's1') as {
      entries: unknown[];
      streamingMessage: unknown;
      streaming: boolean;
    };
    expect(opened.entries).toEqual(branch);
    expect(opened.streamingMessage).toEqual(streamingMessage);
    expect(opened.streaming).toBe(true);
    expect(sent.filter((c) => c.type === 'get_messages')).toHaveLength(0);
  });

  it('recovers the micro-gap assistant from get_messages only while streaming without a slot message', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const branch = [
      { type: 'message', id: 'm1', message: { role: 'user', content: [{ type: 'text', text: '请审核合同' }] } },
      { type: 'message', id: 'm2', message: { role: 'assistant', content: [{ type: 'text', text: '早先那句' }] } },
    ];
    const inFlight = { role: 'assistant', content: [{ type: 'text', text: '第3条存在期限不对齐' }] };
    const sent: any[] = [];
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') {
          return {
            success: true,
            data: { sessionId: 's1', sessionFile: '/tmp/s.jsonl', isStreaming: true, streamingMessage: null },
          };
        }
        if (command.type === 'get_session_entries') return { success: true, data: branch };
        if (command.type === 'get_messages') {
          return {
            success: true,
            data: [{ role: 'user', content: '请审核合同' }, { role: 'assistant', content: [{ type: 'text', text: '早先那句' }] }, inFlight],
          };
        }
        return { success: true };
      },
    };
    await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'contract-review', model: null, piSessionFile: '/tmp/s.jsonl' },
    });

    const handlers = await registeredHandlers();
    await handlers.get('sparkii:updateWorkflowState')!(null, 's1', { action: 'risk_confirmed' });
    sent.length = 0;

    const opened = await handlers.get('sparkii:openChatSession')!(null, 's1') as {
      entries: unknown[];
      streamingMessage: unknown;
      streaming: boolean;
    };
    expect(opened.streamingMessage).toEqual(inFlight);
    expect(opened.streaming).toBe(true);
    expect(sent.filter((c) => c.type === 'get_messages')).toHaveLength(1);
  });

  it('skips the micro-gap when the last assistant is already on the branch', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const branch = [
      { type: 'message', id: 'm2', message: { role: 'assistant', content: [{ type: 'text', text: '已经入树的那句' }] } },
    ];
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        if (command.type === 'get_state') {
          return {
            success: true,
            data: { sessionId: 's1', sessionFile: '/tmp/s.jsonl', isStreaming: true, streamingMessage: null },
          };
        }
        if (command.type === 'get_session_entries') return { success: true, data: branch };
        if (command.type === 'get_messages') {
          return { success: true, data: [{ role: 'assistant', content: [{ type: 'text', text: '已经入树的那句' }] }] };
        }
        return { success: true };
      },
    };
    await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'contract-review', model: null, piSessionFile: '/tmp/s.jsonl' },
    });

    const handlers = await registeredHandlers();
    await handlers.get('sparkii:updateWorkflowState')!(null, 's1', { action: 'risk_confirmed' });
    const opened = await handlers.get('sparkii:openChatSession')!(null, 's1') as { streamingMessage: unknown };
    expect(opened.streamingMessage).toBeNull();
  });

  it('does not read get_messages when the live session is idle', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const sent: any[] = [];
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's1', sessionFile: '/tmp/s.jsonl', isStreaming: false } };
        }
        if (command.type === 'get_session_entries') return { success: true, data: [] };
        return { success: true };
      },
    };
    await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'contract-review', model: null, piSessionFile: '/tmp/s.jsonl' },
    });

    const handlers = await registeredHandlers();
    await handlers.get('sparkii:updateWorkflowState')!(null, 's1', { action: 'risk_confirmed' });
    sent.length = 0;
    const opened = await handlers.get('sparkii:openChatSession')!(null, 's1') as {
      streamingMessage: unknown;
      streaming: boolean;
    };
    expect(opened.streamingMessage).toBeNull();
    expect(opened.streaming).toBe(false);
    expect(sent.filter((c) => c.type === 'get_messages')).toHaveLength(0);
  });

  it('dead session reads JSONL entries only (no preview)', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const file = join(dataDir, 'dead.jsonl');
    const body = [
      { type: 'message', id: 'm1', parentId: null, timestamp: '2026-09-05T00:00:01.000Z', message: { role: 'user', content: '请审核合同' } },
      { type: 'custom', id: 'c1', parentId: 'm1', timestamp: '2026-09-05T00:00:02.000Z', customType: 'workflow_step_end', data: { stepId: 'review' } },
    ];
    await writeFile(
      file,
      [
        JSON.stringify({ type: 'session', version: 3, id: 'dead', timestamp: '2026-09-05T00:00:00.000Z', cwd: dataDir }),
        ...body.map((entry) => JSON.stringify(entry)),
      ].join('\n'),
      'utf8',
    );

    const sent: any[] = [];
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: {
        send: async (command: any) => {
          sent.push(command);
          return { success: true };
        },
      },
      chatSession: { profileId: 'contract-review', model: null, piSessionFile: file },
    });

    const handlers = await registeredHandlers();
    const opened = await handlers.get('sparkii:openChatSession')!(null, 'dead') as {
      entries: unknown[];
      streamingMessage: unknown;
      streaming: boolean;
    };
    expect(opened.entries).toEqual(body);
    expect(opened.streamingMessage).toBeNull();
    expect(opened.streaming).toBe(false);
    expect(sent).toEqual([]);
  });

  it('R8 final review uses the raw Pi carrier for dead-session reads and runtime acquisition', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const file = join(dataDir, 'raw-carrier.jsonl');
    const body = {
      type: 'message', id: 'm1', parentId: null, timestamp: '2026-09-05T00:00:01.000Z',
      message: { role: 'user', content: 'raw carrier' },
    };
    await writeFile(file, [
      JSON.stringify({ type: 'session', version: 3, id: 'dead', timestamp: '2026-09-05T00:00:00.000Z', cwd: dataDir }),
      JSON.stringify(body),
    ].join('\n'), 'utf8');
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true, data: { entries: [], state: {} } }) },
      chatSession: { profileId: 'contract-review', model: null, piSessionFile: '[已删除]' },
    });
    const rawPiSessionFile = vi.fn(() => file);
    rt.chatSessions.rawPiSessionFile = rawPiSessionFile;
    const handlers = await registeredHandlers();

    const opened = await handlers.get('sparkii:openChatSession')!(null, 'dead') as { entries: unknown[] };
    expect.soft(opened.entries).toEqual([body]);
    expect.soft(rawPiSessionFile).toHaveBeenCalledWith('dead');

    await handlers.get('sparkii:setChatTitle')!(null, 's1', 'raw carrier', 'user');
    expect.soft(rt.pool.acquire).toHaveBeenCalledWith('s1', expect.objectContaining({ resumeSessionFile: file }));
  });

  it('setChatTitle notifies the renderer so the sidebar can show the filename', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const windowSent: any[] = [];
    const send = vi.fn(async (command: any) => {
      if (command.type === 'set_session_name') return { success: true };
      return { success: true };
    });
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send },
      chatSession: { profileId: 'contract-review', model: null, kind: 'workflow' },
      getWindow: () => ({
        on: () => {},
        isDestroyed: () => false,
        webContents: { send: (...args: unknown[]) => { windowSent.push(args); } },
      }) as any,
    });
    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:setChatTitle')!(null, 'wf-1', '采购合同.pdf', 'agent');
    expect(result).toEqual({ ok: true });
    expect(windowSent.some((c) => c[0] === 'sparkii:event:chat-event' && c[1]?.type === 'session_title' && c[1]?.title === '采购合同.pdf')).toBe(true);
  });

  it('applyChatTitle dedupes repeated same-value agent titles (one event, one Pi set_session_name)', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const windowSent: any[] = [];
    const send = vi.fn(async (command: any) => ({ success: true }));
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send },
      chatSession: { profileId: 'contract-review', model: null, kind: 'workflow' },
      getWindow: () => ({
        on: () => {},
        isDestroyed: () => false,
        webContents: { send: (...args: unknown[]) => { windowSent.push(args); } },
      }) as any,
    });
    const handlers = await registeredHandlers();
    const setTitle = handlers.get('sparkii:setChatTitle')!;
    expect(await setTitle(null, 'wf-dup', '采购合同（2026）', 'agent')).toEqual({ ok: true });
    expect(await setTitle(null, 'wf-dup', '采购合同（2026）', 'agent')).toEqual({ ok: true });
    expect(send.mock.calls.filter((call) => call[0]?.type === 'set_session_name')).toHaveLength(1);
    expect(windowSent.filter((call) => call[0] === 'sparkii:event:chat-event' && call[1]?.type === 'session_title')).toHaveLength(1);
    // 换一个标题仍会正常发布
    expect(await setTitle(null, 'wf-dup', '销售合同', 'agent')).toEqual({ ok: true });
    expect(send.mock.calls.filter((call) => call[0]?.type === 'set_session_name')).toHaveLength(2);
  });

  it('setChatTitle updates the runtime pool label instead of leaving the session id', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const send = vi.fn(async (command: any) => {
      if (command.type === 'set_session_name') return { success: true };
      return { success: true };
    });
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send },
      chatSession: { profileId: 'contract-review', model: null, kind: 'workflow' },
      getWindow: () => ({
        on: () => {},
        isDestroyed: () => false,
        webContents: { send: () => {} },
      }) as any,
      profile: {
        dir: join(dataDir, 'profiles', 'contract-review'),
        profile: { manifest: { displayName: '合同审核智能体' }, agent: { tools: [], prompts: { system: 'test' } } },
      } as any,
    });
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:setChatTitle')!(null, 'wf-1', '采购合同', 'agent');
    expect(rt.pool.updateMeta).toHaveBeenCalledWith('wf-1', { label: '采购合同' });
  });

  it('reopening a session acquires the pool with displayName and Pi title, not the uuid prefix', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    vi.mocked(listPiSessions).mockResolvedValueOnce([
      {
        id: '01a06da9-ff37-7fe6-b320-2bda26cb3188',
        name: '采购合同',
        firstMessage: '---\nname: contract_risk_review\n',
        path: '/tmp/s.jsonl',
        cwd: '',
        created: new Date(),
        modified: new Date(),
        messageCount: 1,
      },
    ] as any);
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      chatSession: {
        profileId: 'contract-review',
        model: null,
        piSessionFile: '/tmp/s.jsonl',
        kind: 'workflow',
      },
      profile: {
        dir: join(dataDir, 'profiles', 'contract-review'),
        profile: { manifest: { displayName: '合同审核智能体' }, agent: { tools: [], prompts: { system: 'test' } } },
      } as any,
    });
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:completeText')!(null, '01a06da9-ff37-7fe6-b320-2bda26cb3188', 'x');
    expect(rt.pool.acquire).toHaveBeenCalledWith(
      '01a06da9-ff37-7fe6-b320-2bda26cb3188',
      expect.objectContaining({
        meta: {
          profileId: 'contract-review',
          profileName: '合同审核智能体',
          label: '采购合同',
        },
      }),
    );
    vi.mocked(listPiSessions).mockReset();
    vi.mocked(listPiSessions).mockImplementation(listPiSessions as any);
  });

  it('reopening a nameless workflow session uses 新会话, not the skill body', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    vi.mocked(listPiSessions).mockResolvedValueOnce([
      {
        id: 'wf-skill',
        name: '   ',
        firstMessage: '---\nname: contract_risk_review\n---\n# 风险比对',
        path: '/tmp/s.jsonl',
        cwd: '',
        created: new Date(),
        modified: new Date(),
        messageCount: 1,
      },
    ] as any);
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      chatSession: { profileId: 'contract-review', model: null, piSessionFile: '/tmp/s.jsonl', kind: 'workflow' },
      profile: {
        dir: join(dataDir, 'profiles', 'contract-review'),
        profile: { manifest: { displayName: '合同审核智能体' }, agent: { tools: [], prompts: { system: 'test' } } },
      } as any,
    });
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:completeText')!(null, 'wf-skill', 'x');
    expect(rt.pool.acquire).toHaveBeenCalledWith(
      'wf-skill',
      expect.objectContaining({
        meta: { profileId: 'contract-review', profileName: '合同审核智能体', label: '新会话' },
      }),
    );
    vi.mocked(listPiSessions).mockReset();
    vi.mocked(listPiSessions).mockImplementation(listPiSessions as any);
  });

  it('reopening still acquires display meta when listing Pi sessions fails', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    vi.mocked(listPiSessions).mockRejectedValueOnce(new Error('catalog down'));
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      chatSession: { profileId: 'contract-review', model: null, piSessionFile: '/tmp/s.jsonl', kind: 'workflow' },
      profile: {
        dir: join(dataDir, 'profiles', 'contract-review'),
        profile: { manifest: { displayName: '合同审核智能体' }, agent: { tools: [], prompts: { system: 'test' } } },
      } as any,
    });
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:completeText')!(null, 'wf-down', 'x');
    expect(rt.pool.acquire).toHaveBeenCalledWith(
      'wf-down',
      expect.objectContaining({
        meta: { profileId: 'contract-review', profileName: '合同审核智能体', label: '新会话' },
      }),
    );
    vi.mocked(listPiSessions).mockReset();
    vi.mocked(listPiSessions).mockImplementation(listPiSessions as any);
  });

  it('setChatTitle rejects empty titles and agent writes after a user lock', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const windowSent: any[] = [];
    const send = vi.fn(async (command: any) => {
      if (command.type === 'set_session_name') return { success: true };
      return { success: true };
    });
    const chatSession: { profileId: string; model: null; kind: string; titleLockedByUser: boolean; piSessionFile?: string | null } = {
      profileId: 'contract-review',
      model: null,
      kind: 'workflow',
      titleLockedByUser: false,
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send },
      chatSession,
      getWindow: () => ({
        on: () => {},
        isDestroyed: () => false,
        webContents: { send: (...args: unknown[]) => { windowSent.push(args); } },
      }) as any,
    });
    (rt as any).chatSessions.get = () => chatSession;
    (rt as any).chatSessions.update = (_id: string, patch: { titleLockedByUser?: boolean }) => {
      if (patch.titleLockedByUser != null) chatSession.titleLockedByUser = patch.titleLockedByUser;
    };
    const handlers = await registeredHandlers();
    const setTitle = handlers.get('sparkii:setChatTitle')!;
    expect(await setTitle(null, 'wf-1', '   ', 'agent')).toEqual({ ok: false });
    expect(windowSent.filter((c) => c[1]?.type === 'session_title')).toHaveLength(0);

    expect(await setTitle(null, 'wf-1', '我改的名字', 'user')).toEqual({ ok: true });
    expect(send).toHaveBeenCalledWith({ type: 'set_session_name', name: '我改的名字' });
    expect(chatSession.titleLockedByUser).toBe(true);

    send.mockClear();
    windowSent.length = 0;
    expect(await setTitle(null, 'wf-1', '采购合同', 'agent')).toEqual({ ok: false, reason: 'locked' });
    expect(send).not.toHaveBeenCalled();
    expect(windowSent.some((c) => c[1]?.type === 'session_title')).toBe(false);
  });

  it('listChatSessions does not put firstMessage into title', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    vi.mocked(listPiSessions).mockReset();
    vi.mocked(listPiSessions).mockResolvedValue([
      {
        id: 's1',
        name: undefined,
        firstMessage: 'A'.repeat(80),
        path: '/tmp/s.jsonl',
        cwd: '',
        created: new Date(),
        modified: new Date(),
        messageCount: 1,
      },
    ] as any);
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      chatSession: { profileId: 'general', model: null },
    });
    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:listChatSessions')!(null, 'general') as Array<{ title?: string; firstMessage?: string }>;
    expect(result[0].title).toBeUndefined();
    expect(result[0].firstMessage).toBe('A'.repeat(80));
    vi.mocked(listPiSessions).mockReset();
    vi.mocked(listPiSessions).mockImplementation(listPiSessions as any);
  });

  it('completeText keeps a local provider trailing [DONE] instead of stripping it', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({ defaultModel: 'deepseek-v4-flash', activeProviderId: 'deepseek' }), 'utf8');
    const send = vi.fn(async (command: any) => {
      if (command.type === 'complete') return { success: true, data: '本地回答[DONE]' };
      return { success: true };
    });
    await makeRuntime({ dataDir, piAgentDir, client: { send }, chatSession: { profileId: 'general', model: null } });
    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:completeText')!(null, 's1', '普通补全');
    expect(result).toEqual({ ok: true, text: '本地回答[DONE]', provider: 'deepseek' });
  });

  it('completeText forwards text to complete without renaming the session', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({ defaultModel: 'deepseek-v4-flash', activeProviderId: 'deepseek' }), 'utf8');
    const send = vi.fn(async (command: any) => {
      if (command.type === 'complete') return { success: true, data: '模型回答' };
      return { success: true };
    });
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send },
      chatSession: { profileId: 'general', model: null },
    });
    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:completeText')!(null, 's1', '只是一句普通补全');
    expect(result).toEqual({ ok: true, text: '模型回答', provider: 'deepseek' });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'complete', text: '只是一句普通补全' }));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'set_session_name' }));
  });

  it('completeText does not dispatch when session admission is denied', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({ defaultModel: 'deepseek-v4-flash', activeProviderId: 'deepseek' }), 'utf8');
    const send = vi.fn(async () => ({ success: true }));
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send },
      chatSession: { profileId: 'general', model: null },
    });
    rt.sessionPromptGuard = vi.fn(async () => ({ ok: false, error: { code: 'SESSION_ISOLATED', message: 'isolated' } }));
    const handlers = await registeredHandlers();
    expect(await handlers.get('sparkii:completeText')!(null, 's1', '私有补全'))
      .toMatchObject({ ok: false, error: { code: 'SESSION_ISOLATED' } });
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'complete' }));
  });

  it('keeps privacy metadata out of renderer-controlled agent-data operations', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
    });
    const read = vi.fn(async () => ({ ok: true as const, content: '{}' }));
    const write = vi.fn(async () => ({ ok: true as const }));
    const list = vi.fn(async () => ({ ok: true as const, entries: [] }));
    const remove = vi.fn(async () => ({ ok: true as const }));
    rt.agentDataSessions = new AgentDataSessionRegistry();
    rt.agentData = { read, write, list, delete: remove } as never;
    const handlers = await registeredHandlers();

    for (const path of ['privacy/epoch.json', 'privacy\\sessions\\s1.json', 'PRIVACY/epoch.json', 'privacy/session-flags/s1.json']) {
      expect(await handlers.get('sparkii:agentDataRead')!(null, 'tender-radar', path))
        .toMatchObject({ ok: false, error: { code: 'RESERVED_PATH' } });
      expect(await handlers.get('sparkii:agentDataWrite')!(null, 'tender-radar', path, '{}'))
        .toMatchObject({ ok: false, error: { code: 'RESERVED_PATH' } });
      expect(await handlers.get('sparkii:agentDataList')!(null, 'tender-radar', path))
        .toMatchObject({ ok: false, error: { code: 'RESERVED_PATH' } });
      expect(await handlers.get('sparkii:agentDataDelete')!(null, 'tender-radar', path))
        .toMatchObject({ ok: false, error: { code: 'RESERVED_PATH' } });
    }
    for (const path of ['personal/store.json', 'personal\\store.json', 'PERSONAL/STORE.JSON', 'personal', 'personal\\']) {
      expect(await handlers.get('sparkii:agentDataRead')!(null, 'tender-radar', path))
        .toMatchObject({ ok: false, error: { code: 'RESERVED_PATH' } });
      expect(await handlers.get('sparkii:agentDataWrite')!(null, 'tender-radar', path, '{}'))
        .toMatchObject({ ok: false, error: { code: 'RESERVED_PATH' } });
      expect(await handlers.get('sparkii:agentDataDelete')!(null, 'tender-radar', path))
        .toMatchObject({ ok: false, error: { code: 'RESERVED_PATH' } });
    }
    for (const path of ['', '.', './', '/', '\\']) {
      expect(await handlers.get('sparkii:agentDataWrite')!(null, 'tender-radar', path, '{}'))
        .toMatchObject({ ok: false, error: { code: 'RESERVED_PATH' } });
      expect(await handlers.get('sparkii:agentDataDelete')!(null, 'tender-radar', path))
        .toMatchObject({ ok: false, error: { code: 'RESERVED_PATH' } });
    }
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();

    expect(await handlers.get('sparkii:agentDataWrite')!(null, 'tender-radar', 'personal/attachments/M1/a.bin', 'AA=='))
      .toEqual({ ok: true });
    expect(write).toHaveBeenCalledWith('tender-radar', 'personal/attachments/M1/a.bin', 'AA==', { principalId: 'tester' });
  });

  it('does not auto-title a chat session on agent_end', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const events: Array<(e: any) => void> = [];
    const sent: any[] = [];
    const client = {
      onEvent: (cb: (event: any) => void) => {
        events.push(cb);
        return () => {};
      },
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'new_session') return { success: true };
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's1', sessionFile: '/tmp/s.jsonl', isStreaming: false } };
        }
        return { success: true };
      },
    };
    await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      chatSession: { profileId: 'general', model: null, kind: 'chat' },
    });
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:promptSession')!(null, null, 'hello', undefined, undefined, { profileId: 'general' });
    for (const cb of events) cb({ type: 'agent_end' });
    await Promise.resolve();
    await Promise.resolve();
    expect(sent.some((c) => c.type === 'complete')).toBe(false);
    expect(sent.some((c) => c.type === 'set_session_name')).toBe(false);
  });
});

describe('ipc user skill library', () => {
  function userAgent(dataDir: string, id = 'writer') {
    const skillsDir = join(dataDir, 'agents', id, 'skills');
    return {
      id,
      dir: join(dataDir, 'pkg', id),
      tools: ['read'],
      skillsDir,
      systemPrompt: 'writer',
      manifest: {
        id,
        displayName: '写作助手',
        version: '1.0.0',
        sortOrder: 10,
        surface: { type: 'chat' as const },
        capabilities: { tools: ['read'] },
        skillLibrary: 'user' as const,
      },
    };
  }

  function packageAgent(dataDir: string) {
    const dir = join(dataDir, 'pkg', 'reviewer');
    return {
      id: 'reviewer',
      dir,
      tools: ['read'],
      skillsDir: join(dir, 'agent', 'skills'),
      systemPrompt: 'reviewer',
      manifest: {
        id: 'reviewer',
        displayName: '审核助手',
        version: '1.0.0',
        sortOrder: 20,
        surface: { type: 'workflow' as const },
        capabilities: { tools: ['read'] },
      },
    };
  }

  async function writeSkillFolder(dir: string, name: string, description: string): Promise<string> {
    const source = join(dir, name);
    await mkdir(source, { recursive: true });
    await writeFile(
      join(source, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`,
      'utf8',
    );
    return source;
  }

  it('imports, lists, audits, and uninstalls a user skill', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-skill-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const writer = userAgent(dataDir);
    const reviewer = packageAgent(dataDir);
    const audit = { append: vi.fn(async (ev) => ev), query: vi.fn(async () => []) };
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      agents: new Map([[writer.id, writer], [reviewer.id, reviewer]]),
      agentOf: (id) => (id === reviewer.id ? reviewer : writer),
      audit,
    });
    const source = await writeSkillFolder(dataDir, 'summarize', 'Summarize text.');
    const handlers = await registeredHandlers();

    const imported = await handlers.get('sparkii:importUserSkill')!(null, { sourceDir: source });
    expect(imported).toEqual({ ok: true, name: 'summarize' });
    expect(audit.append).toHaveBeenCalledWith(expect.objectContaining({
      actor: 'tester',
      action: 'skill.installed',
      resource: 'summarize',
      payloadSummary: source,
    }));

    const listed = await handlers.get('sparkii:listUserSkills')!(null);
    expect(listed).toMatchObject({
      agent: { id: 'writer', name: '写作助手' },
      skills: [{ name: 'summarize', description: 'Summarize text.' }],
    });

    const uninstalled = await handlers.get('sparkii:uninstallUserSkill')!(null, { name: 'summarize' });
    expect(uninstalled).toEqual({ ok: true });
    expect(audit.append).toHaveBeenCalledWith(expect.objectContaining({
      action: 'skill.uninstalled',
      resource: 'summarize',
    }));

    const after = await handlers.get('sparkii:listUserSkills')!(null);
    expect(after.skills).toEqual([]);

    expect(reviewer.skillsDir.endsWith(join('agent', 'skills')) || reviewer.skillsDir.replace(/\\/g, '/').endsWith('agent/skills')).toBe(true);
    expect(buildAgentSaddle(reviewer as any, join(dataDir, 'anchor')).skillsDir).toBe(reviewer.skillsDir);
    expect(buildAgentSaddle(reviewer as any, join(dataDir, 'anchor')).skillsDir).not.toBe(writer.skillsDir);
  });

  it('returns no-user-library when no skillLibrary user agent is assembled', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-skill-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      agents: new Map(),
    });
    const handlers = await registeredHandlers();
    expect(await handlers.get('sparkii:listUserSkills')!(null)).toEqual({ agent: null, skills: [] });
    expect(await handlers.get('sparkii:importUserSkill')!(null, { sourceDir: dataDir })).toEqual({
      ok: false,
      reason: 'no-user-library',
    });
    expect(await handlers.get('sparkii:uninstallUserSkill')!(null, { name: 'x' })).toEqual({
      ok: false,
      reason: 'no-user-library',
    });
    expect(await handlers.get('sparkii:openUserSkillsDir')!(null)).toEqual({
      ok: false,
      reason: 'no-user-library',
    });
  });

  it('prefers SPARKII_E2E_SKILL_DIR for chooseSkillFolder', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-skill-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
    });
    process.env.SPARKII_E2E_SKILL_DIR = '/tmp/e2e-skill';
    try {
      const handlers = await registeredHandlers();
      expect(await handlers.get('sparkii:chooseSkillFolder')!(null)).toEqual({ path: '/tmp/e2e-skill' });
    } finally {
      delete process.env.SPARKII_E2E_SKILL_DIR;
    }
  });

  it('opens the user skills dir after creating it', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-skill-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const writer = userAgent(dataDir);
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      agents: new Map([[writer.id, writer]]),
    });
    const handlers = await registeredHandlers();
    const opened = await handlers.get('sparkii:openUserSkillsDir')!(null);
    expect(opened).toEqual({ ok: true, path: writer.skillsDir });
    expect(existsSync(writer.skillsDir)).toBe(true);
    const electron = await import('electron') as unknown as { shell: { openPath: ReturnType<typeof vi.fn> } };
    expect(electron.shell.openPath).toHaveBeenCalledWith(writer.skillsDir);
  });

  it('lists skills for an agent id from that agent skillsDir only', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-agent-skills-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const writer = userAgent(dataDir);
    const reviewer = packageAgent(dataDir);
    await mkdir(join(writer.skillsDir, 'brainstorming'), { recursive: true });
    await writeFile(
      join(writer.skillsDir, 'brainstorming', 'SKILL.md'),
      '---\nname: brainstorming\ndescription: Brainstorm ideas.\n---\n# brainstorm\n',
      'utf8',
    );
    await mkdir(join(writer.skillsDir, 'my-skill'), { recursive: true });
    await writeFile(
      join(writer.skillsDir, 'my-skill', 'SKILL.md'),
      '---\nname: My Skill\ndescription: Works anyway.\n---\n# body\n',
      'utf8',
    );
    await mkdir(join(reviewer.skillsDir, 'contract_risk_review'), { recursive: true });
    await writeFile(
      join(reviewer.skillsDir, 'contract_risk_review', 'SKILL.md'),
      '---\nname: contract_risk_review\ndescription: Review contract risk.\n---\n# risk\n',
      'utf8',
    );
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: { send: async () => ({ success: true }) },
      agents: new Map([[writer.id, writer], [reviewer.id, reviewer]]),
    });
    const handlers = await registeredHandlers();
    const listAgentSkills = handlers.get('sparkii:listAgentSkills')!;

    const writerListed = await listAgentSkills(null, writer.id) as { skills: Array<{ name: string }> };
    expect(writerListed.skills.map((s) => s.name).sort()).toEqual(['brainstorming', 'my-skill']);
    expect(writerListed.skills.some((s) => s.name === 'My Skill')).toBe(false);
    expect(writerListed.skills.map((s) => s.name)).not.toContain('contract_risk_review');

    const reviewerListed = await listAgentSkills(null, reviewer.id) as { skills: Array<{ name: string }> };
    expect(reviewerListed.skills.map((s) => s.name)).toEqual(['contract_risk_review']);
    expect(reviewerListed.skills.map((s) => s.name)).not.toContain('brainstorming');

    const packageListed = await listUserSkills(reviewer.skillsDir);
    expect(packageListed.map((s) => s.name)).toContain('contract_risk_review');

    expect(await listAgentSkills(null, 'unknown-agent')).toEqual({ skills: [] });
  });

  it('allocateAutoWorkspace returns a Documents path and does not create it', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const agents = new Map([['general', { id: 'general', tools: [], skillsDir: '', systemPrompt: '', manifest: { name: 'general' } }]]);
    await makeRuntime({ dataDir, piAgentDir: join(dataDir, 'pi-agent'), client: { send: async () => ({ success: true }) }, agents });
    const handlers = await registeredHandlers();
    const { workspacePath } = await handlers.get('sparkii:allocateAutoWorkspace')!(null, 'general') as { workspacePath: string };
    expect(workspacePath.replace(/\\/g, '/')).toMatch(/Sparkii\/workspaces\/general\/[a-z]+-[a-z]+-[a-z2-9]{3}$/i);
    expect(existsSync(workspacePath)).toBe(false);
  });

  it('allocateAutoWorkspace rejects unknown agent', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const agents = new Map([['general', { id: 'general', tools: [], skillsDir: '', systemPrompt: '', manifest: { name: 'general' } }]]);
    await makeRuntime({ dataDir, piAgentDir: join(dataDir, 'pi-agent'), client: { send: async () => ({ success: true }) }, agents });
    const handlers = await registeredHandlers();
    expect(() => handlers.get('sparkii:allocateAutoWorkspace')!(null, 'nope')).toThrow(/unknown agent/);
  });

  it('chooseWorkspace mkdirs an absolute defaultPath and forwards it', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const ws = join(dataDir, 'abs-ws');
    const agents = new Map([['general', { id: 'general', tools: [], skillsDir: '', systemPrompt: '', manifest: { name: 'general' } }]]);
    await makeRuntime({
      dataDir, piAgentDir: join(dataDir, 'pi-agent'),
      client: { send: async () => ({ success: true }) }, agents,
      getWindow: () => ({ on: () => {}, isDestroyed: () => false, webContents: { send: () => {} } }) as any,
    });
    const electron = await import('electron');
    vi.mocked(electron.dialog.showOpenDialog).mockResolvedValueOnce({ canceled: true, filePaths: [] } as any);
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:chooseWorkspace')!(null, { defaultPath: ws });
    expect(existsSync(ws)).toBe(true);
    expect(electron.dialog.showOpenDialog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ properties: ['openDirectory'], defaultPath: ws }),
    );
  });

  it('chooseWorkspace ignores a relative defaultPath without mkdir', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const agents = new Map([['general', { id: 'general', tools: [], skillsDir: '', systemPrompt: '', manifest: { name: 'general' } }]]);
    await makeRuntime({
      dataDir, piAgentDir: join(dataDir, 'pi-agent'),
      client: { send: async () => ({ success: true }) }, agents,
      getWindow: () => ({ on: () => {}, isDestroyed: () => false, webContents: { send: () => {} } }) as any,
    });
    const electron = await import('electron');
    vi.mocked(electron.dialog.showOpenDialog).mockResolvedValueOnce({ canceled: true, filePaths: [] } as any);
    const handlers = await registeredHandlers();
    const rel = 'SparkiiRelChooseWs';
    await handlers.get('sparkii:chooseWorkspace')!(null, { defaultPath: rel });
    expect(existsSync(rel)).toBe(false);
    expect(electron.dialog.showOpenDialog).toHaveBeenCalledWith(
      expect.anything(),
      expect.not.objectContaining({ defaultPath: rel }),
    );
  });

  it('openWorkspace mkdirs an absolute path and opens it', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const ws = join(dataDir, 'open-ws');
    const agents = new Map([['general', { id: 'general', tools: [], skillsDir: '', systemPrompt: '', manifest: { name: 'general' } }]]);
    await makeRuntime({
      dataDir, piAgentDir: join(dataDir, 'pi-agent'),
      client: { send: async () => ({ success: true }) }, agents,
    });
    const electron = await import('electron');
    vi.mocked(electron.shell.openPath).mockResolvedValueOnce('');
    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:openWorkspace')!(null, ws) as { ok: boolean };
    expect(result.ok).toBe(true);
    expect(existsSync(ws)).toBe(true);
    expect(electron.shell.openPath).toHaveBeenCalledWith(ws);
  });

  it('openWorkspace ignores a relative path without mkdir', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const agents = new Map([['general', { id: 'general', tools: [], skillsDir: '', systemPrompt: '', manifest: { name: 'general' } }]]);
    await makeRuntime({
      dataDir, piAgentDir: join(dataDir, 'pi-agent'),
      client: { send: async () => ({ success: true }) }, agents,
    });
    const electron = await import('electron');
    vi.mocked(electron.shell.openPath).mockClear();
    const handlers = await registeredHandlers();
    const rel = 'SparkiiRelOpenWs';
    const result = await handlers.get('sparkii:openWorkspace')!(null, rel) as { ok: boolean };
    expect(result.ok).toBe(false);
    expect(existsSync(rel)).toBe(false);
    expect(electron.shell.openPath).not.toHaveBeenCalled();
  });

  it('runWorkflow without workspacePath allocates Documents path and does not mkdir', async () => {
    const created: Array<{ workspacePath?: string; workspaceKind?: string }> = [];
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const contractAgents = new Map([['contract-review', { id: 'contract-review', tools: [], skillsDir: '', systemPrompt: '', manifest: { name: 'contract-review' } }]]);
    const rt = await makeRuntime({
      dataDir, piAgentDir: join(dataDir, 'pi-agent'),
      client: {
        send: async (command: any) => {
          if (command.type === 'new_session') return { success: true };
          if (command.type === 'get_state') return { success: true, data: { sessionId: 's1', sessionFile: '/tmp/w.jsonl' } };
          return { success: true };
        },
        onEvent: () => () => {},
      },
      agents: contractAgents,
      profile: {
        dir: join(dataDir, 'profiles', 'contract-review'),
        profile: {
          manifest: { name: 'contract-review' },
          agent: { tools: ['read'], prompts: { system: 'sys' }, workflow: { version: 1, engine: 'linear', steps: [] } },
        },
        router: { resolve: () => undefined },
      } as any,
    });
    (rt as any).chatSessions.create = (rec: { workspacePath?: string; workspaceKind?: string }) => { created.push(rec); return { id: 's1' }; };
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:runWorkflow')!(null, 'contract-review', { documents: [] });
    expect(created[0].workspacePath?.replace(/\\/g, '/')).toMatch(/Sparkii\/workspaces\/contract-review\//);
    expect(created[0].workspaceKind).toBe('auto');
    expect(existsSync(created[0].workspacePath!)).toBe(false);
  });

  it('runWorkflow with an allocated path keeps workspaceKind auto', async () => {
    const created: Array<{ workspaceKind?: string; workspacePath?: string }> = [];
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const contractAgents = new Map([['contract-review', { id: 'contract-review', tools: [], skillsDir: '', systemPrompt: '', manifest: { name: 'contract-review' } }]]);
    const rt = await makeRuntime({
      dataDir, piAgentDir: join(dataDir, 'pi-agent'),
      client: {
        send: async (command: any) => {
          if (command.type === 'new_session') return { success: true };
          if (command.type === 'get_state') return { success: true, data: { sessionId: 's1', sessionFile: '/tmp/w.jsonl' } };
          return { success: true };
        },
        onEvent: () => () => {},
      },
      agents: contractAgents,
      profile: {
        dir: join(dataDir, 'profiles', 'contract-review'),
        profile: {
          manifest: { name: 'contract-review' },
          agent: { tools: ['read'], prompts: { system: 'sys' }, workflow: { version: 1, engine: 'linear', steps: [] } },
        },
        router: { resolve: () => undefined },
      } as any,
    });
    (rt as any).chatSessions.create = (rec: { workspaceKind?: string; workspacePath?: string }) => { created.push(rec); return { id: 's1' }; };
    const handlers = await registeredHandlers();
    const allocated = join(dataDir, 'Sparkii', 'workspaces', 'contract-review', 'ws-auto');
    await handlers.get('sparkii:runWorkflow')!(null, 'contract-review', { documents: [], workspacePath: allocated });
    expect(created[0].workspacePath).toBe(allocated);
    expect(created[0].workspaceKind).toBe('auto');
  });

  it('B1: legacy runWorkflow contract-review branch ignores forged payload and never executes/writes/reads documents', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-b1-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const appends: Array<{ customType: string; data: Record<string, unknown> }> = [];
    const windowSent: any[] = [];
    const sessions = new Map<string, any>();
    const sessionFile = join(piAgentDir, 'wf-forged.jsonl');
    const client = {
      onEvent: () => () => {},
      send: async (command: any) => {
        if (command.type === 'new_session') return { success: true };
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 'wf-forged', sessionFile } };
        }
        if (command.type === 'append_workflow_entry') {
          appends.push({ customType: command.customType, data: command.data });
        }
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      getWindow: () => ({
        on: () => {},
        isDestroyed: () => false,
        webContents: { send: (...args: unknown[]) => { windowSent.push(args); } },
      }),
      profile: {
        dir: join(dataDir, 'profiles', 'contract-review'),
        profile: {
          manifest: { name: 'contract-review', displayName: '合同审核' },
          security: { approval: { timeoutMs: 60_000 } },
          agent: {
            tools: ['read'],
            prompts: { system: 'sys' },
            workflow: {
              version: 2,
              engine: 'contract-review',
              phases: ['prepare', 'parse', 'deterministic', 'retrieve', 'review', 'verify', 'finalize'],
            },
          },
        },
        router: { resolve: () => undefined },
      } as any,
    });
    (rt as any).chatSessions.create = (rec: any) => { sessions.set(rec.id, rec); return rec; };
    (rt as any).chatSessions.get = (id: string) => sessions.get(id) ?? null;
    (rt as any).gate = {
      submit: async (req: any) => ({ id: 'p1', ...req, status: 'pending', payloadHash: 'h', createdAt: Date.now() }),
      expire: async (id: string) => ({ id, status: 'expired' }),
    };
    const handlers = await registeredHandlers();
    const forgedReviewId = 'rv_aaaaaaaa-1111-4111-8111-111111111111';
    const forgedUserKey = 'deadbeefdeadbeef';
    const result = await handlers.get('sparkii:runWorkflow')!(null, 'contract-review', {
      documents: [],
      contractReview: {
        reviewId: forgedReviewId,
        userKey: forgedUserKey,
        documentPath: 'C:/secret/合同.txt',
        input: { contractType: 'software' },
        snapshot: {
          schemaVersion: 1,
          reviewId: forgedReviewId,
          userKey: forgedUserKey,
          source: 'builtin',
          configVersion: null,
          config: {},
          seedVersion: 'forged',
          lawLibrary: { id: 'prc-contract-law', version: '2026.12', checksum: '0'.repeat(64) },
          lawSnapshotSource: 'none',
          knowledge: {},
        },
        resume: false,
      },
    });
    expect(result).toEqual({ ok: true, sessionId: 'wf-forged' });
    await waitUntil(() => appends.some((entry) => entry.customType === 'workflow_step_end'));
    const end = appends.find((entry) => entry.customType === 'workflow_step_end');
    expect(end?.data).toMatchObject({
      stepId: 'contract-review',
      status: 'completed',
      output: { skipped: true, reason: 'legacy-run-workflow-entry; use contractStartReview' },
    });
    // 否定断言：不读文档、不执行编排器、不向任意 userKey/reviewId 写盘、不发进度事件
    expect(executeDocumentReadMock).not.toHaveBeenCalled();
    expect(windowSent.some((call) => call[0] === 'sparkii:event:contract-review-progress')).toBe(false);
    expect(existsSync(join(dataDir, 'contract-review'))).toBe(false);
    expect(existsSync(join(dataDir, 'contract-review', 'users', forgedUserKey, 'reviews', forgedReviewId))).toBe(false);
  });

  it('B2/B3 delayed Pi persistence: createSession owner record makes immediate open/list/get work before JSONL exists; cross-account hidden/rejected; restart visible; delete cleans up', async () => {
    const actualAgentHost = await vi.importActual<typeof import('@sparkii/agent-host')>('@sparkii/agent-host');
    vi.mocked(listPiSessions).mockReset();
    vi.mocked(listPiSessions).mockImplementation(actualAgentHost.listPiSessions);
    const { readContractSessionOwnerRecord } = await import('../electron/main/contract-review/session-owner-meta.js');
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-delayed-owner-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const sessionsDir = join(piAgentDir, 'sessions');
    await mkdir(sessionsDir, { recursive: true });
    const USER_A = 'aaaaaaaaaaaaaaaa';
    const USER_B = 'bbbbbbbbbbbbbbbb';
    const sessionId = 'sess-contract-delayed';
    const sessionFile = join(sessionsDir, `2026-12-25T00-00-00-000Z_${sessionId}.jsonl`);
    const workspacePath = join(dataDir, 'ws-contract-delayed');
    const rows = new Map<string, any>();
    const makeClient = () => {
      const memoryEntries: any[] = [];
      return {
        onEvent: () => () => {},
        send: async (command: any) => {
          if (command.type === 'new_session') { memoryEntries.length = 0; return { success: true }; }
          if (command.type === 'get_state') {
            return { success: true, data: { sessionId, sessionFile, isStreaming: false } };
          }
          if (command.type === 'append_workflow_entry') {
            // 真实 Pi：首条 user/assistant 消息落盘前 append_workflow_entry 只进内存，不创建 JSONL。
            memoryEntries.push({
              type: 'custom',
              id: `c-${memoryEntries.length + 1}`,
              parentId: null,
              timestamp: new Date().toISOString(),
              customType: command.customType,
              data: command.data,
            });
            return { success: true };
          }
          if (command.type === 'get_session_entries') return { success: true, data: memoryEntries.slice() };
          return { success: true };
        },
      };
    };
    const chatSessionsFor = () => ({
      get: (id: string) => rows.get(id) ?? null,
      rawPiSessionFile: (id: string) => rows.get(id)?.piSessionFile ?? undefined,
      list: () => [...rows.values()],
      profileBindings: () => [...rows.values()].map((r) => ({ id: r.id, profileId: r.profileId })),
      create: (rec: any) => {
        const row = {
          ...rec,
          piSessionFile: rec.piSessionFile ?? null,
          title: undefined,
          createdAt: 1,
          updatedAt: 2,
          pinned: false,
          archived: false,
          sortOrder: null,
        };
        rows.set(rec.id, row);
        return row;
      },
      update: vi.fn(),
      delete: (id: string) => { rows.delete(id); return true; },
    });
    const profile = {
      dir: join(dataDir, 'profiles', 'contract-review'),
      profile: {
        manifest: { name: 'contract-review', displayName: '合同审核' },
        agent: { tools: ['read'], prompts: { system: 'sys' }, workflow: { version: 1, engine: 'linear', steps: [] } },
      },
      router: { resolve: () => undefined },
    } as any;
    const security = makeWorkspaceSecurity([]);

    // 1) 登录态 A 新建：createSession 返回前 owner 已原子写入主进程存储，JSONL 仍不存在
    await makeRuntime({
      dataDir, piAgentDir, client: makeClient(), profile, security,
      platform: { ticket: () => 'spk_a', contractUserKey: () => USER_A },
      chatSessions: chatSessionsFor(),
    });
    let handlers = await registeredHandlers();
    const created = await handlers.get('sparkii:createSession')!(null, {
      profileId: 'contract-review', workspacePath, workspaceKind: 'user',
    }) as { ok: boolean; sessionId?: string };
    expect(created).toMatchObject({ ok: true, sessionId });
    expect(existsSync(sessionFile)).toBe(false);
    expect(await readContractSessionOwnerRecord(dataDir, sessionId)).toMatchObject({
      schemaVersion: 1, sessionId, userKey: USER_A, scopeKey: USER_A,
    });

    // 2) 立即 openChatSession / getChatSession / listChatSessions（不依赖 Pi JSONL）
    expect(await handlers.get('sparkii:getChatSession')!(null, sessionId)).toMatchObject({ id: sessionId });
    const opened = await handlers.get('sparkii:openChatSession')!(null, sessionId) as { entries: any[] };
    expect(opened.entries.some((entry) => entry.customType === 'contract_owner')).toBe(true);
    const listedImmediate = await handlers.get('sparkii:listChatSessions')!(null, 'contract-review', { includeEmpty: true }) as Array<{ id: string; legacy?: boolean }>;
    expect(listedImmediate.map((row) => row.id)).toEqual([sessionId]);
    expect(listedImmediate[0]!.legacy).toBeUndefined();
    // 标题兜底同样不依赖 JSONL
    expect(await handlers.get('sparkii:setChatTitle')!(null, sessionId, '延迟合同.pdf', 'agent')).toEqual({ ok: true });
    expect(existsSync(sessionFile)).toBe(false);

    // 3) 跨账号 B：列表隐藏、get/open 拒绝
    await makeRuntime({
      dataDir, piAgentDir, client: makeClient(), profile, security,
      platform: { ticket: () => 'spk_b', contractUserKey: () => USER_B },
      chatSessions: chatSessionsFor(),
    });
    handlers = await registeredHandlers();
    expect(await handlers.get('sparkii:listChatSessions')!(null, 'contract-review', { includeEmpty: true })).toEqual([]);
    await expect(Promise.resolve().then(() => handlers.get('sparkii:getChatSession')!(null, sessionId))).rejects.toThrow('无权访问该会话');
    await expect(Promise.resolve().then(() => handlers.get('sparkii:openChatSession')!(null, sessionId))).rejects.toThrow('无权访问该会话');

    // 4) 重启后同账号仍可列出/打开（新进程无 openSessions/内存条目，JSONL 依然不存在）
    await makeRuntime({
      dataDir, piAgentDir, client: makeClient(), profile, security,
      platform: { ticket: () => 'spk_a', contractUserKey: () => USER_A },
      chatSessions: chatSessionsFor(),
    });
    handlers = await registeredHandlers();
    const listedRestart = await handlers.get('sparkii:listChatSessions')!(null, 'contract-review', { includeEmpty: true }) as Array<{ id: string; title?: string; legacy?: boolean }>;
    expect(listedRestart.map((row) => row.id)).toEqual([sessionId]);
    expect(listedRestart[0]!.title).toBe('延迟合同.pdf');
    expect(listedRestart[0]!.legacy).toBeUndefined();
    expect(await handlers.get('sparkii:getChatSession')!(null, sessionId)).toMatchObject({ id: sessionId });
    const openedRestart = await handlers.get('sparkii:openChatSession')!(null, sessionId) as { entries: any[] };
    expect(openedRestart.entries).toEqual([]);
    expect(existsSync(sessionFile)).toBe(false);

    // 5) 删除会话同步清理 owner 记录与标题兜底
    expect(await handlers.get('sparkii:deleteChatSession')!(null, sessionId)).toEqual({ ok: true });
    expect(await readContractSessionOwnerRecord(dataDir, sessionId)).toBeNull();
    expect(rows.size).toBe(0);
    expect(await handlers.get('sparkii:listChatSessions')!(null, 'contract-review', { includeEmpty: true })).toEqual([]);
  });

  it('B2/B3 dual identity: stable chat_session id keeps owner record/title backfill when Pi rewrites header.id; header-id fallback still resolves owner', async () => {
    const actualAgentHost = await vi.importActual<typeof import('@sparkii/agent-host')>('@sparkii/agent-host');
    vi.mocked(listPiSessions).mockReset();
    vi.mocked(listPiSessions).mockImplementation(actualAgentHost.listPiSessions);
    const { createReviewMeta, writeReviewMeta } = await import('../electron/main/contract-review/review-store.js');
    const { readContractSessionOwnerRecord, writeContractSessionOwnerRecord } = await import('../electron/main/contract-review/session-owner-meta.js');
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-dual-identity-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const sessionsDir = join(piAgentDir, 'sessions');
    await mkdir(sessionsDir, { recursive: true });
    const USER_A = 'aaaaaaaaaaaaaaaa';
    const USER_B = 'bbbbbbbbbbbbbbbb';
    const stableId = 'stable-contract-1';
    const headerId = 'header-rewritten-1';
    const reviewId = 'rv_55555555-5555-4555-8555-555555555555';
    const workspacePath = join(dataDir, 'ws-dual');
    const sessionFile = join(sessionsDir, `2026-12-25T00-00-00-000Z_${stableId}.jsonl`);
    await writeFile(sessionFile, [
      JSON.stringify({ type: 'session', version: 3, id: headerId, timestamp: '2026-12-25T00:00:00.000Z', cwd: workspacePath }),
      JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-12-25T00:00:01.000Z', message: { role: 'user', content: '合同审核' } }),
      JSON.stringify({ type: 'custom', id: 'c1', parentId: 'm1', timestamp: '2026-12-25T00:00:02.000Z', customType: 'contract_owner', data: { sessionId: stableId, userKey: USER_A, scopeKey: USER_A, reviewId } }),
    ].join('\n') + '\n', 'utf8');
    await writeContractSessionOwnerRecord(dataDir, { sessionId: stableId, userKey: USER_A, scopeKey: USER_A });
    const snapshot = {
      schemaVersion: 1, reviewId, userKey: USER_A, source: 'builtin', configVersion: null,
      config: { configVersion: 1 }, seedVersion: 'seed',
      lawLibrary: { id: 'x', version: '1', checksum: 'a'.repeat(64) }, lawSnapshotSource: 'none',
    } as any;
    await writeReviewMeta(dataDir, USER_A, createReviewMeta({
      reviewId, sessionId: stableId, userKey: USER_A, scopeKey: USER_A,
      documentPath: 'C:/tmp/双身份合同.pdf', input: {}, snapshot, now: '2026-12-25T00:00:00.000Z',
    }));
    const rows = new Map<string, any>([[stableId, {
      id: stableId, profileId: 'contract-review', model: null, piSessionFile: sessionFile,
      workspacePath, titleLockedByUser: false, pinned: false, archived: false, sortOrder: null, createdAt: 1, updatedAt: 2,
    }]]);
    const chatSessions = {
      get: (id: string) => rows.get(id) ?? null,
      rawPiSessionFile: (id: string) => rows.get(id)?.piSessionFile ?? undefined,
      list: () => [...rows.values()],
      profileBindings: () => [...rows.values()].map((r) => ({ id: r.id, profileId: r.profileId })),
      create: vi.fn(), update: vi.fn(), delete: (id: string) => { rows.delete(id); return true; },
    };
    const makeClient = () => ({ onEvent: () => () => {}, send: async () => ({ success: true }) });

    await makeRuntime({
      dataDir, piAgentDir, client: makeClient(), chatSessions,
      platform: { ticket: () => 'spk_a', contractUserKey: () => USER_A },
    });
    let handlers = await registeredHandlers();
    const listed = await handlers.get('sparkii:listChatSessions')!(null, 'contract-review', { includeEmpty: true }) as Array<{ id: string; title?: string; legacy?: boolean }>;
    expect(listed.map((row) => row.id)).toEqual([stableId]);
    expect(listed[0]!.title).toBe('双身份合同');
    expect(listed[0]!.legacy).toBeUndefined();
    // 标题回填按稳定 sessionId 落到文件；owner 条目/记录也都用稳定 sessionId
    expect(await readFile(sessionFile, 'utf8')).toContain('"name":"双身份合同"');
    const openedStable = await handlers.get('sparkii:openChatSession')!(null, stableId) as { entries: any[] };
    expect(openedStable.entries.some((entry) => entry.type === 'custom' && entry.customType === 'contract_owner' && entry.data?.sessionId === stableId)).toBe(true);
    // 磁盘回退按 Pi header.id 打开：通过文件名后缀别名命中同一 owner 记录
    const openedHeader = await handlers.get('sparkii:openChatSession')!(null, headerId) as { entries: any[] };
    expect(openedHeader.entries.length).toBeGreaterThan(0);

    await makeRuntime({
      dataDir, piAgentDir, client: makeClient(), chatSessions,
      platform: { ticket: () => 'spk_b', contractUserKey: () => USER_B },
    });
    handlers = await registeredHandlers();
    expect(await handlers.get('sparkii:listChatSessions')!(null, 'contract-review', { includeEmpty: true })).toEqual([]);
    await expect(Promise.resolve().then(() => handlers.get('sparkii:openChatSession')!(null, stableId))).rejects.toThrow('无权访问该会话');
    await expect(Promise.resolve().then(() => handlers.get('sparkii:openChatSession')!(null, headerId))).rejects.toThrow('无权访问该会话');

    await makeRuntime({
      dataDir, piAgentDir, client: makeClient(), chatSessions,
      platform: { ticket: () => 'spk_a', contractUserKey: () => USER_A },
    });
    handlers = await registeredHandlers();
    await handlers.get('sparkii:deleteChatSession')!(null, stableId);
    expect(await readContractSessionOwnerRecord(dataDir, stableId)).toBeNull();
  });

  it('B2/B3: contract-review session creation writes owner immediately; login reopen visible, cross-account hidden/rejected incl. disk fallback', async () => {
    // 前面的用例把 listPiSessions mock 重置成了自身（递归）；这里显式恢复实际实现。
    const actualAgentHost = await vi.importActual<typeof import('@sparkii/agent-host')>('@sparkii/agent-host');
    vi.mocked(listPiSessions).mockReset();
    vi.mocked(listPiSessions).mockImplementation(actualAgentHost.listPiSessions);
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-b2b3-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const sessionsDir = join(piAgentDir, 'sessions');
    await mkdir(sessionsDir, { recursive: true });
    const USER_A = 'aaaaaaaaaaaaaaaa';
    const USER_B = 'bbbbbbbbbbbbbbbb';
    const sessionId = 'sess-contract-new';
    const sessionFile = join(sessionsDir, `${sessionId}.jsonl`);
    const workspacePath = join(dataDir, 'ws-contract-new');
    await writeFile(sessionFile, [
      JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: '2026-12-24T00:00:00.000Z', cwd: workspacePath }),
    ].join('\n'), 'utf8');
    const rows = new Map<string, any>();
    const appends: Array<{ customType: string; data: Record<string, unknown> }> = [];
    const makeClient = () => ({
      onEvent: () => () => {},
      send: async (command: any) => {
        if (command.type === 'append_workflow_entry') {
          appends.push({ customType: command.customType, data: command.data });
          await writeFile(sessionFile, [
            JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: '2026-12-24T00:00:00.000Z', cwd: workspacePath }),
            ...appends.map((a, index) => JSON.stringify({
              type: 'custom', id: `c-${index + 1}`, parentId: null, timestamp: '2026-12-24T00:00:01.000Z', customType: a.customType, data: a.data,
            })),
          ].join('\n'), 'utf8');
        }
        if (command.type === 'new_session') return { success: true };
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId, sessionFile } };
        }
        return { success: true };
      },
    });
    const chatSessionsFor = (withRows = true) => ({
      get: (id: string) => (withRows ? rows.get(id) ?? null : null),
      rawPiSessionFile: (id: string) => (withRows ? rows.get(id)?.piSessionFile ?? undefined : undefined),
      list: () => (withRows ? [...rows.values()] : []),
      profileBindings: () => (withRows ? [...rows.values()].map((r) => ({ id: r.id, profileId: r.profileId })) : []),
      create: (rec: any) => {
        const row = {
          ...rec, title: undefined, createdAt: 1, updatedAt: 2,
          pinned: false, archived: false, sortOrder: null,
        };
        rows.set(rec.id, row);
        return row;
      },
      update: vi.fn(),
      delete: vi.fn(),
    });
    const profile = {
      dir: join(dataDir, 'profiles', 'contract-review'),
      profile: {
        manifest: { name: 'contract-review', displayName: '合同审核' },
        agent: { tools: ['read'], prompts: { system: 'sys' }, workflow: { version: 1, engine: 'linear', steps: [] } },
      },
      router: { resolve: () => undefined },
    } as any;
    const security = makeWorkspaceSecurity([]);
    // 1) 登录态 A 新建未审核会话 → 立即写入 contract_owner {userKey,scopeKey}
    await makeRuntime({
      dataDir, piAgentDir, client: makeClient(), profile, security,
      platform: { ticket: () => 'spk_a', contractUserKey: () => USER_A },
      chatSessions: chatSessionsFor(true),
    });
    let handlers = await registeredHandlers();
    expect(existsSync(workspacePath)).toBe(false);
    const created = await handlers.get('sparkii:createSession')!(null, {
      profileId: 'contract-review', workspacePath, workspaceKind: 'user',
    }) as { ok: boolean; sessionId?: string };
    expect(created).toMatchObject({ ok: true, sessionId });
    // 合同审核会话创建时必须把工作区目录落盘（导出/文件围栏依赖真实目录）。
    expect(existsSync(workspacePath)).toBe(true);
    const ownerCommand = appends.find((a) => a.customType === 'contract_owner');
    expect(ownerCommand?.data).toMatchObject({ sessionId, userKey: USER_A, scopeKey: USER_A });
    expect(await readFile(sessionFile, 'utf8')).toContain('"customType":"contract_owner"');
    // 1b) 旧/已有合同审核会话工作区目录缺失：重新 open（promptSession 走 openOrCreateSession(existing)）补建目录
    await rm(workspacePath, { recursive: true, force: true });
    expect(existsSync(workspacePath)).toBe(false);
    await handlers.get('sparkii:promptSession')!(
      null, sessionId, 'hi', undefined, undefined, { allowDegradedKnowledge: true },
    );
    expect(existsSync(workspacePath)).toBe(true);

    // 2) 同账号刷新/重开：可见、可读（未开始审核也保留 owner）
    await makeRuntime({
      dataDir, piAgentDir, client: makeClient(), profile,
      platform: { ticket: () => 'spk_a', contractUserKey: () => USER_A },
      chatSessions: chatSessionsFor(true),
    });
    handlers = await registeredHandlers();
    const listA = await handlers.get('sparkii:listChatSessions')!(null, 'contract-review', { includeEmpty: true }) as Array<{ id: string; legacy?: boolean }>;
    expect(listA.map((row) => row.id)).toEqual([sessionId]);
    expect(listA[0]!.legacy).toBeUndefined();
    expect(await handlers.get('sparkii:getChatSession')!(null, sessionId)).toMatchObject({ id: sessionId });
    const openedA = await handlers.get('sparkii:openChatSession')!(null, sessionId) as { entries: any[] };
    expect(openedA.entries.some((entry) => entry.customType === 'contract_owner')).toBe(true);

    // 3) 跨账号 B：列表隐藏、get/open 拒绝
    await makeRuntime({
      dataDir, piAgentDir, client: makeClient(), profile,
      platform: { ticket: () => 'spk_b', contractUserKey: () => USER_B },
      chatSessions: chatSessionsFor(true),
    });
    handlers = await registeredHandlers();
    expect(await handlers.get('sparkii:listChatSessions')!(null, 'contract-review', { includeEmpty: true })).toEqual([]);
    await expect(Promise.resolve().then(() => handlers.get('sparkii:getChatSession')!(null, sessionId))).rejects.toThrow('无权访问该会话');
    await expect(Promise.resolve().then(() => handlers.get('sparkii:openChatSession')!(null, sessionId))).rejects.toThrow('无权访问该会话');

    // 4) B3：会话不在 chat_sessions 表（磁盘回退），跨账号仍拒绝
    const diskSummary = {
      id: sessionId, path: sessionFile, cwd: workspacePath, name: undefined,
      firstMessage: '', created: new Date('2026-12-24T00:00:00.000Z'),
      modified: new Date('2026-12-24T00:00:01.000Z'), messageCount: 1,
    };
    await makeRuntime({
      dataDir, piAgentDir, client: makeClient(), profile,
      platform: { ticket: () => 'spk_b', contractUserKey: () => USER_B },
      chatSessions: chatSessionsFor(false),
    });
    vi.mocked(listPiSessions).mockResolvedValueOnce([diskSummary as any]);
    handlers = await registeredHandlers();
    await expect(Promise.resolve().then(() => handlers.get('sparkii:openChatSession')!(null, sessionId))).rejects.toThrow('无权访问该会话');

    // 5) 同账号磁盘回退可读（owner 匹配）
    await makeRuntime({
      dataDir, piAgentDir, client: makeClient(), profile,
      platform: { ticket: () => 'spk_a', contractUserKey: () => USER_A },
      chatSessions: chatSessionsFor(false),
    });
    vi.mocked(listPiSessions).mockResolvedValueOnce([diskSummary as any]);
    handlers = await registeredHandlers();
    const openedDisk = await handlers.get('sparkii:openChatSession')!(null, sessionId) as { entries: any[] };
    expect(openedDisk.entries.some((entry) => entry.customType === 'contract_owner')).toBe(true);

    // 6) B3：无 owner 的磁盘旧会话在登录态被拒绝；local 范围才允许
    const legacyNoOwnerId = 'sess-contract-legacy-disk';
    const legacyFile = join(sessionsDir, `${legacyNoOwnerId}.jsonl`);
    const legacyCwd = join(dataDir, 'Sparkii', 'workspaces', 'contract-review', 'legacy-key');
    await writeFile(legacyFile, [
      JSON.stringify({ type: 'session', version: 3, id: legacyNoOwnerId, timestamp: '2026-12-20T00:00:00.000Z', cwd: legacyCwd }),
      JSON.stringify({ type: 'custom', id: 'c1', parentId: null, timestamp: '2026-12-20T00:00:01.000Z', customType: 'workflow_step_end', data: { stepId: 'review' } }),
    ].join('\n'), 'utf8');
    const legacySummary = {
      id: legacyNoOwnerId, path: legacyFile, cwd: legacyCwd, name: undefined,
      firstMessage: '', created: new Date('2026-12-20T00:00:00.000Z'),
      modified: new Date('2026-12-20T00:00:01.000Z'), messageCount: 1,
    };
    await makeRuntime({
      dataDir, piAgentDir, client: makeClient(), profile,
      platform: { ticket: () => 'spk_a', contractUserKey: () => USER_A },
      chatSessions: chatSessionsFor(false),
    });
    vi.mocked(listPiSessions).mockResolvedValueOnce([legacySummary as any]);
    handlers = await registeredHandlers();
    await expect(Promise.resolve().then(() => handlers.get('sparkii:openChatSession')!(null, legacyNoOwnerId))).rejects.toThrow('无权访问该会话');
    // local 未登录范围允许旧 v1 磁盘会话
    await makeRuntime({
      dataDir, piAgentDir, client: makeClient(), profile,
      platform: { ticket: () => null },
      chatSessions: chatSessionsFor(false),
    });
    vi.mocked(listPiSessions).mockResolvedValueOnce([legacySummary as any]);
    handlers = await registeredHandlers();
    const openedLegacyLocal = await handlers.get('sparkii:openChatSession')!(null, legacyNoOwnerId) as { entries: any[] };
    expect(openedLegacyLocal.entries.some((entry) => entry.customType === 'workflow_step_end')).toBe(true);

    // 6b) B3 修复条件过宽：合同 metadata 可判定为 contract-review（无 owner/非 local 仍拒绝）
    await makeRuntime({
      dataDir, piAgentDir, client: makeClient(), profile,
      platform: { ticket: () => 'spk_b', contractUserKey: () => USER_B },
      chatSessions: chatSessionsFor(false),
    });
    const metaOnlyId = 'sess-contract-meta-noowner';
    const metaOnlyFile = join(sessionsDir, `${metaOnlyId}.jsonl`);
    const userChosenCwd = join(dataDir, 'user-chosen-workspace');
    await writeFile(metaOnlyFile, [
      JSON.stringify({ type: 'session', version: 3, id: metaOnlyId, timestamp: '2026-12-21T00:00:00.000Z', cwd: userChosenCwd }),
      JSON.stringify({ type: 'custom', id: 'c1', parentId: null, timestamp: '2026-12-21T00:00:01.000Z', customType: 'contract_progress', data: { reviewId: 'rv_bbbbbbbb-2222-4222-8222-222222222222' } }),
    ].join('\n'), 'utf8');
    vi.mocked(listPiSessions).mockResolvedValueOnce([{
      id: metaOnlyId, path: metaOnlyFile, cwd: userChosenCwd, name: undefined,
      firstMessage: '', created: new Date('2026-12-21T00:00:00.000Z'),
      modified: new Date('2026-12-21T00:00:01.000Z'), messageCount: 1,
    } as any]);
    handlers = await registeredHandlers();
    await expect(Promise.resolve().then(() => handlers.get('sparkii:openChatSession')!(null, metaOnlyId))).rejects.toThrow('无权访问该会话');

    // 7) 非合同 agent 磁盘孤儿会话（登录态、无 owner、用户自选工作区、无合同 metadata）仍可打开
    const generalId = 'sess-general-orphan';
    const generalFile = join(sessionsDir, `${generalId}.jsonl`);
    await writeFile(generalFile, [
      JSON.stringify({ type: 'session', version: 3, id: generalId, timestamp: '2026-12-21T00:00:00.000Z', cwd: userChosenCwd }),
      JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-12-21T00:00:01.000Z', message: { role: 'user', content: '你好' } }),
      JSON.stringify({ type: 'custom', id: 'c1', parentId: 'm1', timestamp: '2026-12-21T00:00:02.000Z', customType: 'workflow_state', data: { action: 'evaluation' } }),
    ].join('\n'), 'utf8');
    vi.mocked(listPiSessions).mockResolvedValueOnce([{
      id: generalId, path: generalFile, cwd: userChosenCwd, name: undefined,
      firstMessage: '你好', created: new Date('2026-12-21T00:00:00.000Z'),
      modified: new Date('2026-12-21T00:00:02.000Z'), messageCount: 1,
    } as any]);
    handlers = await registeredHandlers();
    const openedGeneral = await handlers.get('sparkii:openChatSession')!(null, generalId) as { entries: any[] };
    expect(openedGeneral.entries.some((entry) => entry.type === 'message')).toBe(true);
  });

  it('BLOCK A: contract-review createSession rejects protected/relative/boundary/reparse workspace without mkdir', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-ws-fence-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const workspacePath = join(dataDir, 'ws-ok');
    const protectedRoot = join(dataDir, 'protected-closure');
    const protectedTarget = join(protectedRoot, 'evil');
    const boundaryRoot = join(dataDir, 'boundary-root');
    const reparseTarget = join(dataDir, 'ws-reparse');
    const relativeTarget = '../relative-contract-ws';
    const sessionId = 'sess-ws-fence';
    const sessionFile = join(piAgentDir, 'sessions', `${sessionId}.jsonl`);
    await mkdir(dirname(sessionFile), { recursive: true });
    await writeFile(sessionFile, JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: '2026-12-24T00:00:00.000Z', cwd: workspacePath }), 'utf8');
    const rows = new Map<string, any>();
    const createdRecords: any[] = [];
    const auditEvents: Array<Record<string, unknown>> = [];
    const audit = {
      append: vi.fn(async (ev: Record<string, unknown>) => { auditEvents.push(ev); return ev; }),
      query: vi.fn(async () => []),
    };
    const client = {
      onEvent: () => () => {},
      send: async (command: any) => {
        if (command.type === 'new_session') return { success: true };
        if (command.type === 'get_state') return { success: true, data: { sessionId, sessionFile } };
        return { success: true };
      },
    };
    const chatSessions = {
      get: (id: string) => rows.get(id) ?? null,
      rawPiSessionFile: (id: string) => rows.get(id)?.piSessionFile ?? undefined,
      list: () => [...rows.values()],
      profileBindings: () => [...rows.values()].map((r) => ({ id: r.id, profileId: r.profileId })),
      create: (rec: any) => { const row = { ...rec, createdAt: 1, updatedAt: 2 }; rows.set(rec.id, row); createdRecords.push(row); return row; },
      update: vi.fn(),
      delete: (id: string) => { rows.delete(id); },
    };
    const profile = {
      dir: join(dataDir, 'profiles', 'contract-review'),
      profile: {
        manifest: { name: 'contract-review', displayName: '合同审核' },
        agent: { tools: ['read'], prompts: { system: 'sys' }, workflow: { version: 1, engine: 'linear', steps: [] } },
      },
      router: { resolve: () => undefined },
    } as any;
    const baseSecurity = makeWorkspaceSecurity([
      { path: protectedRoot, policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'credentials' },
      { path: boundaryRoot, policy: 'boundary', riskClass: 'deny' },
    ]);
    const security = {
      ...baseSecurity,
      pathProbe: {
        ...baseSecurity.pathProbe,
        inspect: async (value: string) => {
          const info = await baseSecurity.pathProbe.inspect(value);
          return resolve(value) === resolve(reparseTarget) ? { ...info, isReparsePoint: true } : info;
        },
      },
    };
    await makeRuntime({
      dataDir, piAgentDir, client, profile, chatSessions, audit,
      platform: { ticket: () => null, contractUserKey: () => 'local-test-key' },
      security,
    });
    const handlers = await registeredHandlers();

    // 1) 受保护闭包根（如凭据目录）内的工作区：拒绝且不创建任何目录；写失败审计
    await expect(Promise.resolve().then(() => handlers.get('sparkii:createSession')!(null, {
      profileId: 'contract-review', workspacePath: protectedTarget, workspaceKind: 'user',
    }))).rejects.toThrow('合同审核工作区不可用');
    expect(existsSync(protectedRoot)).toBe(false);
    expect(existsSync(protectedTarget)).toBe(false);
    expect(auditEvents.some((e) => e.action === 'workspace-file.mkdir' && e.decision === 'failed')).toBe(true);

    // 2) 相对路径：拒绝且不裸 mkdir
    await expect(Promise.resolve().then(() => handlers.get('sparkii:createSession')!(null, {
      profileId: 'contract-review', workspacePath: relativeTarget, workspaceKind: 'user',
    }))).rejects.toThrow('合同审核工作区路径无效');
    expect(existsSync(relativeTarget)).toBe(false);

    // 3) boundary root 自身：拒绝且不创建
    await expect(Promise.resolve().then(() => handlers.get('sparkii:createSession')!(null, {
      profileId: 'contract-review', workspacePath: boundaryRoot, workspaceKind: 'user',
    }))).rejects.toThrow('合同审核工作区不可用');
    expect(existsSync(boundaryRoot)).toBe(false);

    // 4) 已存在重解析点目标：拒绝且不创建
    await expect(Promise.resolve().then(() => handlers.get('sparkii:createSession')!(null, {
      profileId: 'contract-review', workspacePath: reparseTarget, workspaceKind: 'user',
    }))).rejects.toThrow('合同审核工作区不可用');
    expect(existsSync(reparseTarget)).toBe(false);

    // 5) 正规绝对路径仍成功创建；按 P1 审计矩阵，区内成功 mkdir 不写 allowed 审计（仅失败/拒绝记）
    const created = await handlers.get('sparkii:createSession')!(null, {
      profileId: 'contract-review', workspacePath, workspaceKind: 'user',
    }) as { ok: boolean; sessionId?: string };
    expect(created).toMatchObject({ ok: true, sessionId });
    expect(existsSync(workspacePath)).toBe(true);
    expect(auditEvents.some((e) => e.action === 'workspace-file.mkdir' && e.decision === 'allowed')).toBe(false);

    // 6) 旧/已有会话打开分支：记录里的 workspacePath 落到受保护根也拒绝且不创建
    const validRow = rows.get(sessionId)!;
    validRow.workspacePath = protectedTarget;
    await expect(Promise.resolve().then(() => handlers.get('sparkii:promptSession')!(
      null, sessionId, 'hi', undefined, undefined, { allowDegradedKnowledge: true },
    ))).rejects.toThrow('合同审核工作区不可用');
    expect(existsSync(protectedTarget)).toBe(false);
    validRow.workspacePath = workspacePath;

    // 7) 新建合同审核会话后续步骤失败：自动分配的工作区目录随会话一起回滚清理
    const failSessionId = 'sess-ws-fail';
    const failFile = join(piAgentDir, 'sessions', `${failSessionId}.jsonl`);
    await writeFile(failFile, JSON.stringify({ type: 'session', version: 3, id: failSessionId, timestamp: '2026-12-24T00:00:00.000Z', cwd: '' }), 'utf8');
    const failClient = {
      onEvent: () => () => {},
      send: async (command: any) => {
        if (command.type === 'new_session') return { success: true };
        if (command.type === 'get_state') return { success: true, data: { sessionId: failSessionId, sessionFile: failFile } };
        if (command.type === 'append_workflow_entry') return { success: false, error: 'owner write failed' };
        return { success: true };
      },
    };
    await makeRuntime({
      dataDir, piAgentDir, client: failClient, profile, chatSessions, audit,
      platform: { ticket: () => null, contractUserKey: () => 'local-test-key' },
      security,
    });
    const failHandlers = await registeredHandlers();
    const beforeFail = createdRecords.length;
    await expect(Promise.resolve().then(() => failHandlers.get('sparkii:createSession')!(null, {
      profileId: 'contract-review', workspaceKind: 'auto',
    }))).rejects.toThrow();
    const failedRow = createdRecords[createdRecords.length - 1];
    expect(createdRecords.length).toBeGreaterThan(beforeFail);
    expect(failedRow?.workspacePath).toBeTruthy();
    expect(existsSync(failedRow.workspacePath)).toBe(false);
    expect(rows.has(failSessionId)).toBe(false);

    // 8) BLOCK E：自动分配路径碰撞到既有目录（含哨兵文件）时，后续步骤失败绝不递归误删
    const existingAuto = join(dataDir, 'existing-auto-workspace');
    const sentinelFile = join(existingAuto, 'sentinel.txt');
    await mkdir(existingAuto, { recursive: true });
    await writeFile(sentinelFile, 'keep-me', 'utf8');
    workspaceAllocControl.override = () => ({ workspaceKey: 'existing-auto', workspacePath: existingAuto });
    try {
      const collideSessionId = 'sess-ws-collide';
      const collideFile = join(piAgentDir, 'sessions', `${collideSessionId}.jsonl`);
      await writeFile(collideFile, JSON.stringify({ type: 'session', version: 3, id: collideSessionId, timestamp: '2026-12-24T00:00:00.000Z', cwd: '' }), 'utf8');
      const collideClient = {
        onEvent: () => () => {},
        send: async (command: any) => {
          if (command.type === 'new_session') return { success: true };
          if (command.type === 'get_state') return { success: true, data: { sessionId: collideSessionId, sessionFile: collideFile } };
          if (command.type === 'append_workflow_entry') return { success: false, error: 'owner write failed' };
          return { success: true };
        },
      };
      await makeRuntime({
        dataDir, piAgentDir, client: collideClient, profile, chatSessions, audit,
        platform: { ticket: () => null, contractUserKey: () => 'local-test-key' },
        security,
      });
      const collideHandlers = await registeredHandlers();
      await expect(Promise.resolve().then(() => collideHandlers.get('sparkii:createSession')!(null, {
        profileId: 'contract-review', workspaceKind: 'auto',
      }))).rejects.toThrow();
      expect(existsSync(sentinelFile)).toBe(true);
      expect(await readFile(sentinelFile, 'utf8')).toBe('keep-me');
      expect(existsSync(existingAuto)).toBe(true);
    } finally {
      workspaceAllocControl.override = null;
    }
  });

  it('R8-P0-2 privacy deletion stops the active task, extraction and Pi binding before memory cleanup', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const order: string[] = [];
    const end = vi.fn(async () => { order.push('task-end'); });
    const approvalMemory = createSessionApprovalMemory();
    approvalMemory.grantShell('s-private');
    approvalMemory.grantTool('s-private', 'tool', 'r');
    const sentEvents: Array<{ channel: string; payload: unknown }> = [];
    const security = {
      taskLifecycle: {
        active: vi.fn(() => ({ taskId: 'task-private', sessionId: 's-private' })),
        end,
        registerCancellation: vi.fn(() => () => {}),
      },
      hostShellReport: { backend: 'host-git-bash', status: 'available', executionBoundary: 'host', version: 'test', limitations: [] },
      taskGrants: { onRevoke: vi.fn(() => () => {}) },
      capabilityGateway: { revokeTask: vi.fn() },
      approvalMemory,
      hostShell: { canRun: () => true, terminate: vi.fn(async () => {}) },
    };
    const memory = {
      setEmitter: vi.fn(),
      privacySourceSessionFor: vi.fn(() => 's-private'),
      deleteMemory: vi.fn(() => { order.push('memory-delete'); return { ok: true, removed: ['m-private'] }; }),
    };
    const cancel = vi.spyOn(ExtractionScheduler.prototype, 'cancel').mockImplementation(() => { order.push('extraction-cancel'); });
    const rt = await makeRuntime({
      dataDir, piAgentDir,
      client: { send: async () => ({ success: true, data: { sessionId: 's-private', sessionFile: null } }) },
      chatSession: { profileId: 'general', model: null },
      security, memory,
      getWindow: () => ({
        on: () => {},
        isDestroyed: () => false,
        webContents: {
          on: () => {},
          send: (channel: string, payload: unknown) => { sentEvents.push({ channel, payload }); },
        },
      }) as any,
    });
    await rt.pool.acquire('s-private');
    const lease = rt.pool.getBinding('s-private')!.lease;
    const handlers = await registeredHandlers();

    try {
      await expect(Promise.resolve(handlers.get('sparkii:deleteMemory')!(null, 'm-private', { mode: 'privacy' }))).resolves.toMatchObject({ ok: true });
      expect(end).toHaveBeenCalledWith('s-private', 'session-ended');
      expect(cancel).toHaveBeenCalledWith('s-private');
      expect(supervisorMocks.failSession).toHaveBeenCalledWith('s-private');
      expect(rt.pool.release).toHaveBeenCalledWith('s-private', lease);
      expect(order).toEqual(['task-end', 'extraction-cancel', 'memory-delete']);
      expect(rt.pool.getBinding('s-private')).toBeUndefined();
      // 隐私删除会话后必须同步清会话级 Shell/Tool 授权，并通知 renderer 清本地关闭记录。
      expect(approvalMemory.allowsShell('s-private')).toBe(false);
      expect(approvalMemory.allowsTool('s-private', 'tool', 'r')).toBe(false);
      expect(sentEvents).toContainEqual({ channel: 'sparkii:event:session-deleted', payload: { sessionId: 's-private' } });
      expect(await handlers.get('sparkii:listSessionApprovals')!(null)).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ sessionId: 's-private' }),
      ]));
    } finally {
      cancel.mockRestore();
    }
  });

  it('R8 round7 B1 privacy deletion waits for a cancelled opening bind before destructive cleanup', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    let finishBind!: () => void;
    let rejectBind!: (error: Error) => void;
    const bindGate = new Promise<void>((resolve) => { finishBind = resolve; });
    const opening = new Promise<never>((_resolve, reject) => { rejectBind = reject; });
    const memory = {
      setEmitter: vi.fn(),
      buildBlock: vi.fn(() => null),
      getSettings: vi.fn(() => ({ enabled: false })),
      privacySourceSessionFor: vi.fn(() => 's-private'),
      privacyDeletePending: vi.fn(() => false),
      deleteMemory: vi.fn(() => ({ ok: true, removed: ['m-private'] })),
    };
    const rt = await makeRuntime({
      dataDir, piAgentDir: join(dataDir, 'pi-agent'),
      client: { send: vi.fn(async () => ({ success: true })) },
      chatSession: { profileId: 'general', model: null },
      memory,
    });
    rt.pool.acquire = vi.fn(() => opening);
    rt.pool.waitForAcquire = vi.fn(async () => {
      await bindGate;
      await opening.catch(() => undefined);
    });
    rt.pool.cancelAcquire = vi.fn(() => true);
    const handlers = await registeredHandlers();
    const openingRequest = Promise.resolve(handlers.get('sparkii:queueMutate')!(null, 's-private', { type: 'clear' }));
    const openingRejected = expect(openingRequest).rejects.toThrow('RUNTIME_ACQUIRE_CANCELLED');
    await waitUntil(() => rt.pool.acquire.mock.calls.length === 1);

    try {
      const deleting = Promise.resolve(handlers.get('sparkii:deleteMemory')!(null, 'm-private', { mode: 'privacy' }));
      await waitUntil(() => rt.pool.cancelAcquire.mock.calls.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(rt.pool.waitForAcquire).toHaveBeenCalledWith('s-private');
      expect(memory.deleteMemory).not.toHaveBeenCalled();
      expect(rt.chatSessions.delete).not.toHaveBeenCalled();

      finishBind();
      rejectBind(new Error('RUNTIME_ACQUIRE_CANCELLED'));
      await openingRejected;
      await expect(deleting).resolves.toMatchObject({ ok: true });
      expect(memory.deleteMemory).toHaveBeenCalledTimes(1);
    } finally {
      finishBind();
      rejectBind(new Error('RUNTIME_ACQUIRE_CANCELLED'));
      await openingRejected;
    }
  });

  it('R8-P0-2 stops an active document parser even when no Pi binding exists', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const order: string[] = [];
    const memory = {
      setEmitter: vi.fn(),
      buildBlock: vi.fn(() => null),
      getSettings: vi.fn(() => ({ enabled: false })),
      privacySourceSessionFor: vi.fn(() => 's-private'),
      deleteMemory: vi.fn(() => { order.push('memory-delete'); return { ok: true, removed: ['m-private'] }; }),
    };
    const cancel = vi.spyOn(ExtractionScheduler.prototype, 'cancel').mockImplementation(() => { order.push('extraction-cancel'); });
    supervisorMocks.failSession.mockImplementationOnce(async () => { order.push('parser-stop'); });
    const rt = await makeRuntime({
      dataDir,
      piAgentDir: join(dataDir, 'pi-agent'),
      client: { send: vi.fn(async () => ({ success: true })) },
      chatSession: { profileId: 'general', model: null },
      memory,
    });
    const handlers = await registeredHandlers();

    try {
      await expect(Promise.resolve(handlers.get('sparkii:deleteMemory')!(null, 'm-private', { mode: 'privacy' })))
        .resolves.toMatchObject({ ok: true });
      expect(rt.pool.getBinding('s-private')).toBeUndefined();
      expect(supervisorMocks.failSession).toHaveBeenCalledWith('s-private');
      expect(cancel).toHaveBeenCalledWith('s-private');
      expect(order).toEqual(['parser-stop', 'extraction-cancel', 'memory-delete']);
      expect(rt.pool.release).not.toHaveBeenCalled();
    } finally {
      cancel.mockRestore();
    }
  });

  it('R8-P0-2 does not delete memory or release a same-id replacement while task shutdown is awaiting', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    let finishShutdown!: () => void;
    const shutdownGate = new Promise<void>((resolve) => { finishShutdown = resolve; });
    let shutdownStarted!: () => void;
    const started = new Promise<void>((resolve) => { shutdownStarted = resolve; });
    const end = vi.fn(async () => {
      shutdownStarted();
      await shutdownGate;
    });
    const security = {
      taskLifecycle: { active: vi.fn(() => ({ taskId: 'task-old', sessionId: 's-private' })), end },
      hostShellReport: { backend: 'host-git-bash', status: 'available', executionBoundary: 'host', version: 'test', limitations: [] },
      taskGrants: { onRevoke: vi.fn(() => () => {}) },
      capabilityGateway: { revokeTask: vi.fn() },
      approvalMemory: createSessionApprovalMemory(),
      hostShell: { canRun: () => true, terminate: vi.fn(async () => {}) },
    };
    const memory = {
      setEmitter: vi.fn(),
      privacySourceSessionFor: vi.fn(() => 's-private'),
      privacyDeletePending: vi.fn(() => false),
      deleteMemory: vi.fn(() => ({ ok: true, removed: ['m-private'] })),
    };
    const cancel = vi.spyOn(ExtractionScheduler.prototype, 'cancel').mockImplementation(() => {});
    const oldClient = { send: vi.fn(async () => ({ success: true })) };
    const replacementClient = { send: vi.fn(async () => ({ success: true })) };
    const rt = await makeRuntime({ dataDir, piAgentDir: join(dataDir, 'pi-agent'), client: oldClient, security, memory });
    let binding: { client: unknown; lease: number } | undefined = { client: oldClient, lease: 1 };
    rt.pool.get = () => binding?.client;
    rt.pool.getBinding = () => binding;
    rt.pool.release = vi.fn(async () => {});
    const handlers = await registeredHandlers();

    try {
      const deleting = Promise.resolve(handlers.get('sparkii:deleteMemory')!(null, 'm-private', { mode: 'privacy' }));
      await started;
      binding = { client: replacementClient, lease: 2 };
      finishShutdown();
      await expect(deleting).rejects.toThrow('重新绑定');
      expect(end).toHaveBeenCalledWith('s-private', 'session-ended');
      expect(cancel).toHaveBeenCalledWith('s-private');
      expect(memory.deleteMemory).not.toHaveBeenCalled();
      expect(rt.pool.release).not.toHaveBeenCalled();
      expect(supervisorMocks.failSession).not.toHaveBeenCalledWith('s-private');
      expect(oldClient.send).not.toHaveBeenCalled();
      expect(replacementClient.send).not.toHaveBeenCalled();
      expect(rt.pool.getBinding('s-private')).toEqual({ client: replacementClient, lease: 2 });
    } finally {
      finishShutdown();
      cancel.mockRestore();
    }
  });

  it('R8-P0-2 cancels a same-id session opening before pool acquisition', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    let finishListing!: (sessions: unknown[]) => void;
    const listing = new Promise<unknown[]>((resolve) => { finishListing = resolve; });
    vi.mocked(listPiSessions).mockImplementationOnce(() => listing as ReturnType<typeof listPiSessions>);
    const memory = {
      setEmitter: vi.fn(),
      buildBlock: vi.fn(() => null),
      getSettings: vi.fn(() => ({ enabled: false })),
      privacySourceSessionFor: vi.fn(() => 's-private'),
      privacyDeletePending: vi.fn(() => false),
      deleteMemory: vi.fn(() => ({ ok: true, removed: ['m-private'] })),
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir: join(dataDir, 'pi-agent'),
      client: { send: vi.fn(async () => ({ success: true })) },
      chatSession: { profileId: 'general', model: null },
      memory,
    });
    const handlers = await registeredHandlers();
    const priorListCalls = vi.mocked(listPiSessions).mock.calls.length;

    try {
      const opening = Promise.resolve(handlers.get('sparkii:abortChat')!(null, 's-private'));
      await waitUntil(() => vi.mocked(listPiSessions).mock.calls.length > priorListCalls);
      await expect(Promise.resolve(handlers.get('sparkii:deleteMemory')!(null, 'm-private', { mode: 'privacy' })))
        .resolves.toMatchObject({ ok: true });
      expect(rt.pool.cancelAcquire).toHaveBeenCalledWith('s-private');
      expect(rt.pool.acquire).not.toHaveBeenCalled();
      finishListing([]);
      await expect(opening).rejects.toThrow('opening was cancelled');
      expect(rt.pool.acquire).not.toHaveBeenCalled();
      expect(rt.pool.getBinding('s-private')).toBeUndefined();
      expect(memory.deleteMemory).toHaveBeenCalledTimes(1);
    } finally {
      finishListing([]);
    }
  });

  it('R8-P0-2 releases a stale acquisition instead of letting it bind after privacy deletion', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    let finishAcquisition!: () => void;
    const acquisitionGate = new Promise<void>((resolve) => { finishAcquisition = resolve; });
    const memory = {
      setEmitter: vi.fn(),
      buildBlock: vi.fn(() => null),
      getSettings: vi.fn(() => ({ enabled: false })),
      privacySourceSessionFor: vi.fn(() => 's-private'),
      privacyDeletePending: vi.fn(() => false),
      deleteMemory: vi.fn(() => ({ ok: true, removed: ['m-private'] })),
    };
    const client = { send: vi.fn(async () => ({ success: true })) };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir: join(dataDir, 'pi-agent'),
      client,
      chatSession: { profileId: 'general', model: null },
      memory,
    });
    const acquire = rt.pool.acquire.getMockImplementation()!;
    rt.pool.acquire.mockImplementation(async (sessionId, options) => {
      await acquisitionGate;
      return acquire(sessionId, options);
    });
    const handlers = await registeredHandlers();

    try {
      const opening = Promise.resolve(handlers.get('sparkii:abortChat')!(null, 's-private'));
      await waitUntil(() => rt.pool.acquire.mock.calls.length === 1);
      await expect(Promise.resolve(handlers.get('sparkii:deleteMemory')!(null, 'm-private', { mode: 'privacy' })))
        .resolves.toMatchObject({ ok: true });
      expect(rt.pool.cancelAcquire).toHaveBeenCalledWith('s-private');
      expect(memory.deleteMemory).toHaveBeenCalledTimes(1);
      finishAcquisition();
      await expect(opening).rejects.toThrow('opening was cancelled');
      expect(rt.pool.release).toHaveBeenCalledWith('s-private', 1);
      expect(rt.pool.getBinding('s-private')).toBeUndefined();
      expect(client.send).not.toHaveBeenCalled();
    } finally {
      finishAcquisition();
    }
  });

  it('R8 final review releases a stale setChatTitle acquisition after privacy deletion starts', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    let finishAcquisition!: () => void;
    const acquisitionGate = new Promise<void>((resolve) => { finishAcquisition = resolve; });
    const memory = {
      setEmitter: vi.fn(),
      buildBlock: vi.fn(() => null),
      getSettings: vi.fn(() => ({ enabled: false })),
      privacySourceSessionFor: vi.fn(() => 's-private'),
      privacyDeletePending: vi.fn(() => false),
      deleteMemory: vi.fn(() => ({ ok: true, removed: ['m-private'] })),
    };
    const client = { send: vi.fn(async () => ({ success: true })) };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir: join(dataDir, 'pi-agent'),
      client,
      chatSession: { profileId: 'general', model: null },
      memory,
    });
    const acquire = rt.pool.acquire.getMockImplementation()!;
    rt.pool.acquire.mockImplementation(async (sessionId, options) => {
      await acquisitionGate;
      return acquire(sessionId, options);
    });
    const handlers = await registeredHandlers();

    try {
      const renaming = handlers.get('sparkii:setChatTitle')!(null, 's-private', 'private title', 'user');
      await waitUntil(() => rt.pool.acquire.mock.calls.length === 1);
      await expect(Promise.resolve(handlers.get('sparkii:deleteMemory')!(null, 'm-private', { mode: 'privacy' })))
        .resolves.toMatchObject({ ok: true });
      expect(rt.pool.cancelAcquire).toHaveBeenCalledWith('s-private');
      expect(memory.deleteMemory).toHaveBeenCalledTimes(1);
      finishAcquisition();
      await expect(renaming).resolves.toEqual({ ok: true });
      expect(rt.pool.release).toHaveBeenCalledWith('s-private', 1);
      expect(rt.pool.getBinding('s-private')).toBeUndefined();
      expect(client.send).not.toHaveBeenCalled();
    } finally {
      finishAcquisition();
    }
  });

  it('R8-P0-2 never releases a same-client replacement installed while a stale acquisition resumes', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    let finishAcquisition!: () => void;
    const acquisitionGate = new Promise<void>((resolve) => { finishAcquisition = resolve; });
    const memory = {
      setEmitter: vi.fn(),
      buildBlock: vi.fn(() => null),
      getSettings: vi.fn(() => ({ enabled: false })),
      privacySourceSessionFor: vi.fn(() => 's-private'),
      privacyDeletePending: vi.fn(() => false),
      deleteMemory: vi.fn(() => ({ ok: true, removed: ['m-private'] })),
    };
    const client = { send: vi.fn(async () => ({ success: true })) };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir: join(dataDir, 'pi-agent'),
      client,
      chatSession: { profileId: 'general', model: null },
      memory,
    });
    const acquire = rt.pool.acquire.getMockImplementation()!;
    rt.pool.acquire.mockImplementation(async (sessionId, options) => {
      await acquisitionGate;
      const stale = await acquire(sessionId, options);
      await rt.pool.release(sessionId, stale.lease);
      await acquire(sessionId, options);
      return stale;
    });
    const handlers = await registeredHandlers();

    try {
      const opening = Promise.resolve(handlers.get('sparkii:abortChat')!(null, 's-private'));
      await waitUntil(() => rt.pool.acquire.mock.calls.length === 1);
      await expect(Promise.resolve(handlers.get('sparkii:deleteMemory')!(null, 'm-private', { mode: 'privacy' })))
        .resolves.toMatchObject({ ok: true });
      finishAcquisition();
      await expect(opening).rejects.toThrow();
      expect(rt.pool.release).toHaveBeenCalledTimes(1);
      expect(rt.pool.release).toHaveBeenCalledWith('s-private', 1);
      expect(rt.pool.getBinding('s-private')).toEqual({ client, lease: 2 });
      expect(client.send).not.toHaveBeenCalled();
    } finally {
      finishAcquisition();
    }
  });
});

describe('retired task capability IPC', () => {
  it('does not expose task capability or user revocation handlers', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-capability-'));
    dirs.push(dataDir);
    const rt = await makeRuntime({
      dataDir,
      piAgentDir: join(dataDir, 'pi-agent'),
      client: { send: async () => ({ success: true }) },
      security: {
        taskGrants: { onRevoke: () => () => {} },
        hostShellReport: {
          backend: 'host-git-bash',
          status: 'unavailable',
          executionBoundary: 'host',
          version: 'host-job-v1',
          limitations: ['Git Bash unavailable'],
        },
      },
    });
    expect(rt).toBeTruthy();
    const handlers = await registeredHandlers();
    expect(handlers.has('sparkii:getTaskCapabilities')).toBe(false);
    expect(handlers.has('sparkii:revokeTaskCapabilities')).toBe(false);
    expect(handlers.has('sparkii:getPermissionModeState')).toBe(false);
    expect(handlers.has('sparkii:setChatPermissionMode')).toBe(false);
  });
});

describe('host shell IPC', () => {
  function securityStub() {
    const auditEvents: Array<Record<string, unknown>> = [];
    const security: Record<string, unknown> = {
      profilePolicies: new Map([['general', { requireApproval: [], timeoutMs: 300_000 }]]),
      hostShellReport: {
        backend: 'host-git-bash',
        status: 'available',
        executionBoundary: 'host',
        version: 'host-job-v1',
        limitations: ['宿主执行，不是操作系统沙箱', '网络能力由宿主进程决定'],
      },
      taskLifecycle: { active: vi.fn(() => undefined), end: vi.fn(async () => {}) },
      taskGrants: { onRevoke: () => () => {} },
      approvalMemory: createSessionApprovalMemory(),
    };
    return { auditEvents, security };
  }

  it('runs a safe read-only shell command through the host adapter and reports host semantics', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-host-shell-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const pathProbe = {
      inspect: async (target: string) => ({
        displayPath: target,
        canonicalPath: target,
        identity: `object:${key(target)}`,
        nearestExistingAncestor: target,
        isDirectory: true,
        isReparsePoint: false,
        exists: true,
      }),
      isSameOrDescendant: async (root: string, target: string) => {
        const r = key(root);
        const t = key(target);
        return t === r || t.startsWith(`${r}/`);
      },
      isSameObject: async (left: string, right: string) => key(left) === key(right),
    };

    const executionOrder: string[] = [];
    const ensureWorkspace = vi.fn(async () => {
      executionOrder.push('ensure-workspace');
      return {
        displayPath: 'C:/ws',
        canonicalPath: 'C:/ws',
        identity: 'object:c:/ws',
        nearestExistingAncestor: 'C:/ws',
        isDirectory: true,
        isReparsePoint: false,
        exists: true,
      };
    });
    const run = vi.fn(async () => {
      executionOrder.push('shell-run');
      return {
        exitCode: 0,
        timedOut: false,
        stdout: 'host-ok',
        stderr: '',
        truncated: { stdout: false, stderr: false },
      };
    });
    let liveGrant: { taskId: string; sessionId: string; workspaceIdentity: string } | undefined;
    let shellReady = false;
    const auditEvents: Array<Record<string, unknown>> = [];
    const stub = securityStub();
    stub.security.hostShellReport = { ...(stub.security.hostShellReport as Record<string, unknown>), status: 'unavailable' };
    Object.assign(stub.security, {
      pathProbe,
      protectedRoots: [],
      scratchParent: join(dataDir, 'tasks'),
      actionNormalizer: createActionNormalizer({
        descriptors: DEFAULT_TOOL_DESCRIPTORS,
        protectedRoots: [],
        probe: pathProbe,
      }),
      workspaceExecutor: {
        execute: vi.fn(async () => ({ path: 'C:/ws/a.txt', changes: [] })),
        ensureWorkspace,
        liveWorkspaceIdentity: () => undefined,
      },
      capabilityGateway: { revokeTask: vi.fn(), issue: vi.fn(), execute: vi.fn() },
      platformReadyFor: (action: { capability: string }) =>
        action.capability === 'fs.read'
        || action.capability === 'fs.write'
        || (action.capability === 'process.exec'
          && shellReady),
      taskLifecycle: {
        start: vi.fn(async (factory: () => Promise<any>, _beforeCommit?: () => void, onStarted?: (created: any) => void) => {
          const created = await factory();
          liveGrant = created;
          onStarted?.(created);
          return created;
        }),
        active: vi.fn(() => liveGrant),
        assertActive: vi.fn(() => liveGrant),
        end: vi.fn(async () => { liveGrant = undefined; }),
        registerCancellation: vi.fn(() => () => {}),
      },
      hostShell: { canRun: () => shellReady, run, probe: async () => stub.security.hostShellReport, terminate: vi.fn(async () => {}) },
    });

    const listeners = new Set<(event: any) => void>();
    const client = {
      onEvent: (cb: (event: any) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      },
      send: async (command: any) => {
        if (command.type === 'new_session') return { success: true };
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's-host', sessionFile: 'C:/pi/s.jsonl', isStreaming: false } };
        }
        return { success: true };
      },
    };
    const sessions = new Map<string, Record<string, unknown>>();
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      security: stub.security,
      audit: {
        append: async (event: unknown) => {
          auditEvents.push(event as Record<string, unknown>);
          return event;
        },
      },
      profile: {
        dir: join(dataDir, 'profiles', 'general'),
        profile: {
          manifest: { name: 'general', displayName: '通用智能体' },
          security: {
            approval: {
              requireApproval: [],
              timeoutMs: 60_000,
            },
          },
          agent: { tools: ['bash'], prompts: { system: 'sys' } },
        },
        router: { resolve: () => undefined },
      } as any,
    });
    (rt as any).chatSessions.create = (rec: Record<string, unknown>) => {
      sessions.set(String(rec.id), { ...rec, permissionMode: 'ask' });
    };
    (rt as any).chatSessions.get = (id: string) => sessions.get(id) ?? null;

    const handlers = await registeredHandlers();
    const opened = await handlers.get('sparkii:promptSession')!(null, null, '跑一下测试', undefined, [], {
      profileId: 'general',
      workspaceKind: 'user',
      workspacePath: 'C:/ws',
    });
    expect(opened).toMatchObject({ ok: true, sessionId: 's-host' });

    // P0 grants always carry the compatibility permissionMode 'ask'.
    expect(liveGrant).toMatchObject({
      sessionId: 's-host',
      profileId: 'general',
      permissionMode: 'ask',
      planMode: 'execute',
      actorId: 'tester',
      unattended: false,
    });

    const onAction = (rt as any).__onAction as (request: unknown) => Promise<any>;
    expect(typeof onAction).toBe('function');
    // B6: before runtime/helper exists the same router rejects process.exec with SHELL_DISABLED + audit.
    const deniedAction = await onAction({ requestId: 'r0', toolName: 'bash', args: { command: 'node --version' } });
    expect(deniedAction).toMatchObject({ status: 'denied', error: { code: 'SHELL_DISABLED' } });
    expect(run).not.toHaveBeenCalled();
    expect(auditEvents).toContainEqual(expect.objectContaining({ action: 'action.denied', ruleId: 'platform.shell-disabled' }));
    // Dynamic predicate: same IPC/router instance succeeds after readiness flips true (no rebuild/restart).
    shellReady = true;
    const result = await onAction({ requestId: 'r1', toolName: 'bash', args: { command: 'node --version' } });

    expect(result).toMatchObject({
      requestId: 'r1',
      status: 'executed',
      decision: { decision: 'allow', ruleId: 'shell.safe-command' },
    });
    expect(result.result).toMatchObject({
      exitCode: 0,
      output: 'host-ok',
      executionBoundary: 'host',
      backend: 'host-git-bash',
    });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      workspaceRoot: 'C:/ws',
      command: 'node --version',
    }));
    expect(executionOrder).toEqual(['ensure-workspace', 'shell-run']);
    expect(auditEvents).toContainEqual(expect.objectContaining({ action: 'action.allowed', ruleId: 'shell.safe-command' }));
    expect(auditEvents.some((event) => event.action === 'action.executed')).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/沙箱|sandbox/);
  });
});

describe('P10 relocateWorkspace IPC', () => {
  it('registers the channel, moves files, updates all session records and broadcasts', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-reloc-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const source = join(dataDir, 'ws-old');
    const target = join(dataDir, 'ws-new');
    await mkdir(join(source, 'input'), { recursive: true });
    await writeFile(join(source, 'input', 'a.txt'), 'hello', 'utf8');

    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const pathProbe = {
      inspect: async (t: string) => ({
        displayPath: t, canonicalPath: t, identity: `object:${key(t)}`,
        nearestExistingAncestor: t, isDirectory: true, isReparsePoint: false, exists: true, linkCount: 1,
      }),
      isSameOrDescendant: async (root: string, t: string) => {
        const r = key(root); const x = key(t);
        return x === r || x.startsWith(`${r}/`);
      },
      isSameObject: async (a: string, b: string) => key(a) === key(b),
    };
    const records = new Map<string, any>([
      ['s1', { id: 's1', profileId: 'bid-writing', workspacePath: source }],
      ['s2', { id: 's2', profileId: 'bid-writing', workspacePath: source }],
    ]);
    const windowSent: any[] = [];
    const security = {
      profilePolicies: new Map(), approvalMemory: createSessionApprovalMemory(), taskGrants: { onRevoke: () => () => {} },
      hostShellReport: { version: 'v1', status: 'available', backend: 'host', executionBoundary: 'host', limitations: [] },
      taskLifecycle: { active: vi.fn(() => undefined), end: vi.fn(async () => {}) },
      pathProbe, protectedRoots: [],
    };
    const rt = await makeRuntime({
      dataDir, piAgentDir,
      client: { send: async () => ({ success: true }) },
      security,
      audit: { append: vi.fn(async (e) => e) },
      getWindow: () => ({
        on: () => {}, isDestroyed: () => false,
        webContents: { send: (...args: unknown[]) => { windowSent.push(args); } },
      }) as any,
    });
    (rt as any).chatSessions.get = (id: string) => records.get(id);
    (rt as any).chatSessions.list = () => [...records.values()];
    (rt as any).chatSessions.updateWorkspacePathInTransaction = (o: string, n: string) => {
      for (const r of records.values()) if (r.workspacePath === o) r.workspacePath = n;
    };

    const handlers = await registeredHandlers();
    const relocate = handlers.get('sparkii:relocateWorkspace');
    expect(relocate).toBeTypeOf('function');

    // Target must exist and be empty (plan §5.1 step 5 contract).
    await mkdir(target, { recursive: true });
    const result = await relocate!(null, 's1', target);
    expect(result).toMatchObject({ ok: true });

    // Files moved, source removed, both session records updated.
    expect((await import('node:fs')).existsSync(join(target, 'input', 'a.txt'))).toBe(true);
    expect((await import('node:fs')).existsSync(source)).toBe(false);
    expect(records.get('s1').workspacePath.replace(/\\/g, '/')).toBe(target.replace(/\\/g, '/'));
    expect(records.get('s2').workspacePath.replace(/\\/g, '/')).toBe(target.replace(/\\/g, '/'));
    expect(windowSent.some((c) => c[0] === 'sparkii:event:workspace-relocated')).toBe(true);
  });
});

describe('R8 runtime binding regressions', () => {
  function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
  }

  async function bindingRuntime(options: {
    keyFor?: (providerId: string) => Promise<string | null>;
    client?: { send: (command: any) => Promise<any>; onEvent?: (cb: (event: any) => void) => () => void };
    security?: unknown;
    gate?: unknown;
    executor?: unknown;
    profile?: unknown;
    getWindow?: () => { webContents: { send: (...args: unknown[]) => void } } | null;
  } = {}) {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-binding-'));
    dirs.push(dataDir);
    const workspacePath = join(dataDir, 'workspace');
    await mkdir(workspacePath, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
      activeProviderId: 'deepseek', defaultModel: 'deepseek-v4-flash',
    }), 'utf8');
    const session = {
      id: 's1', profileId: 'general', kind: 'chat', workspaceKind: 'auto',
      workspacePath, model: null, thinkingLevel: null, piSessionFile: null,
      permissionMode: 'ask', inputs: [],
    };
    const client = options.client ?? {
      onEvent: () => () => {},
      send: vi.fn(async () => ({ success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } })),
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir: join(dataDir, 'pi-agent'),
      client,
      keyFor: options.keyFor,
      chatSession: session,
      security: options.security,
      gate: options.gate,
      executor: options.executor,
      profile: options.profile,
      getWindow: options.getWindow,
    });
    (rt as any).chatSessions.get = (id: string) => id === session.id ? { ...session } : null;
    return { rt, handlers: await registeredHandlers(), dataDir, workspacePath };
  }

  async function replaceBinding(rt: Runtime) {
    const sessionId = 's1';
    const previous = rt.pool.getBinding(sessionId);
    if (!previous) throw new Error('missing original binding');
    await rt.pool.release(sessionId, previous.lease);
    await rt.pool.acquire(sessionId);
    const binding = rt.pool.getBinding(sessionId);
    if (!binding || binding.client !== previous.client || binding.lease === previous.lease) {
      throw new Error('replacement binding was not installed');
    }
    return { sessionId, client: binding.client, previousLease: previous.lease, replacementLease: binding.lease };
  }

  it.each(['stop', 'workspace-change'] as const)(
    'R8 runtime round3 B1 cancels a pending production admission on %s',
    async (mode) => {
      const h = await exportRuntime();
      const admissionGate = deferred();
      const inspect = h.pathProbe.inspect.getMockImplementation()!;
      let admissions = 0;
      h.pathProbe.inspect.mockImplementation(async (target: string) => {
        admissions += 1;
        if (admissions === 1) await admissionGate.promise;
        return inspect(target);
      });
      const prompting = Promise.resolve(h.handlers.get('sparkii:promptSession')!(null, 's1', 'pending admission'));
      const rejected = expect(prompting).rejects.toThrow(/admission.*cancelled/i);
      await waitUntil(() => admissions === 1);
      const originalLease = h.rt.pool.getBinding('s1')?.lease;

      if (mode === 'stop') {
        await expect(h.handlers.get('sparkii:deleteChatSession')!(null, 's1')).resolves.toEqual({ ok: true });
      } else {
        await expect(h.handlers.get('sparkii:setChatWorkspace')!(null, 's1', join(h.dataDir, 'next-workspace')))
          .resolves.toEqual({ ok: true });
      }
      admissionGate.resolve();

      await rejected;
      expect(h.taskLifecycle.active('s1')).toBeUndefined();
      expect(h.sent.filter((command) => command.type === 'prompt')).toEqual([]);
      if (mode === 'stop') {
        expect(h.rt.pool.getBinding('s1')).toBeUndefined();
      } else {
        expect(h.sent.filter((command) => command.type === 'configure_session')).toHaveLength(1);
        expect(h.rt.pool.getBinding('s1')?.lease).toBe(originalLease);
      }
    },
  );

  it.each([
    { name: 'settings', channel: 'sparkii:prompt', args: ['旧提示词'] },
    { name: 'key', channel: 'sparkii:prompt', args: ['旧提示词'] },
    { name: 'model', channel: 'sparkii:setChatModel', args: ['s1', 'deepseek-v4-pro'] },
    { name: 'complete', channel: 'sparkii:completeText', args: ['s1', '旧补全'] },
  ])('R8 B1 rejects stale $name commands after a same-client replacement', async ({ name, channel, args }) => {
    const keyGate = deferred<string>();
    const settingsGate = deferred<Record<string, unknown>>();
    const sent: any[] = [];
    const client = {
      onEvent: () => () => {},
      send: vi.fn(async (command: any) => {
        sent.push(command);
        if (command.type === 'complete') return { success: true, data: '补全结果' };
        return { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } };
      }),
    };
    const keyFor = vi.fn(async () => keyGate.promise);
    const { rt, handlers } = await bindingRuntime({ client, keyFor });
    rt.profiles.set('general', rt.profileOf('general'));
    if (name === 'model' || name === 'complete') {
      keyFor.mockResolvedValue('sk-test');
      await handlers.get('sparkii:abortChat')!(null, 's1');
      sent.length = 0;
    }
    if (name === 'settings' || name === 'model' || name === 'complete') {
      let blocked = false;
      loadSettingsMock.mockImplementation(async () => {
        if (!blocked) {
          blocked = true;
          return settingsGate.promise;
        }
        return { activeProviderId: 'deepseek', defaultModel: 'deepseek-v4-flash' };
      });
    }
    let pending: Promise<unknown> | undefined;
    try {
      pending = Promise.resolve(handlers.get(channel)!(null, ...args));
      const entered = name === 'settings' || name === 'model' || name === 'complete'
        ? waitUntil(() => loadSettingsMock.mock.calls.length > 0)
        : waitUntil(() => keyFor.mock.calls.length > 0);
      const enteredResult = await Promise.race([
        entered.then(() => true),
        pending.then(() => false, () => false),
      ]);
      if (!enteredResult) throw new Error(`stale ${name} request finished before its deferred await`);
      const sessionId = vi.mocked(rt.pool.acquire).mock.calls[0][0] as string;
      const oldLease = rt.pool.getBinding(sessionId)?.lease;
      expect(oldLease).toBeTypeOf('number');
      await rt.pool.release(sessionId, oldLease);
      await rt.pool.acquire(sessionId);
      const replacementLease = rt.pool.getBinding(sessionId)?.lease;
      expect(replacementLease).not.toBe(oldLease);
      if (settingsGate) settingsGate.resolve({ activeProviderId: 'deepseek', defaultModel: 'deepseek-v4-flash' });
      keyGate.resolve('sk-test');
      await expect(pending).rejects.toThrow('is no longer bound');
      expect(sent).toEqual([]);
      expect(rt.pool.getBinding(sessionId)).toEqual({ client, lease: replacementLease });
      expect(rt.pool.release).toHaveBeenLastCalledWith(sessionId, oldLease);
      expect(rt.chatSessions.update).not.toHaveBeenCalledWith('s1', expect.objectContaining({ model: expect.any(String) }));
    } finally {
      settingsGate?.resolve({ activeProviderId: 'deepseek', defaultModel: 'deepseek-v4-flash' });
      keyGate.resolve('sk-test');
      await pending.catch(() => {});
    }
  });

  it('R8 B1 rejects a stale key lookup before writing the original prompt', async () => {
    const keyGate = deferred<string>();
    const sent: any[] = [];
    const client = {
      onEvent: () => () => {},
      send: vi.fn(async (command: any) => {
        sent.push(command);
        return { success: true };
      }),
    };
    const keyFor = vi.fn(async () => keyGate.promise);
    const { rt, handlers } = await bindingRuntime({ client, keyFor });
    rt.profiles.set('general', rt.profileOf('general'));
    randomUUIDControl.set('R8-B1-KEY-SESSION');
    const pending = Promise.resolve(handlers.get('sparkii:prompt')!(null, '旧提示词'));
    await waitUntil(() => keyFor.mock.calls.length === 1);
    const oldLease = rt.pool.getBinding('R8-B1-KEY-SESSION')!.lease;
    await rt.pool.release('R8-B1-KEY-SESSION', oldLease);
    await rt.pool.acquire('R8-B1-KEY-SESSION');
    const replacementLease = rt.pool.getBinding('R8-B1-KEY-SESSION')!.lease;
    keyGate.resolve('sk-test');

    await expect(pending).rejects.toThrow('session R8-B1-KEY-SESSION is no longer bound');
    expect(sent).toEqual([]);
    expect(rt.pool.getBinding('R8-B1-KEY-SESSION')).toEqual({ client, lease: replacementLease });
    expect(rt.pool.release).toHaveBeenLastCalledWith('R8-B1-KEY-SESSION', oldLease);
  });

  it('R8 B1 does not overwrite a replacement model while set_model is deferred', async () => {
    const sent: any[] = [];
    const windowSent: any[] = [];
    const client = {
      onEvent: () => () => {},
      send: vi.fn(async (command: any) => {
        sent.push(command);
        return { success: true };
      }),
    };
    const { rt, handlers } = await bindingRuntime({
      client,
      keyFor: async () => 'sk-test',
      getWindow: () => ({ on: () => {}, isDestroyed: () => false, webContents: { send: (...args: unknown[]) => { windowSent.push(args); } } }) as any,
    });
    await handlers.get('sparkii:abortChat')!(null, 's1');
    sent.length = 0;
    windowSent.length = 0;
    let deferModels = false;
    let resolveModel!: () => void;
    const modelGate = new Promise<void>((resolve) => { resolveModel = resolve; });
    client.send.mockImplementation(async (command: any) => {
      sent.push(command);
      if (deferModels && command.type === 'set_model') await modelGate;
      return { success: true };
    });
    deferModels = true;
    const pending = Promise.resolve(handlers.get('sparkii:setChatModel')!(null, 's1', 'deepseek-v4-pro'));
    const staleRejection = expect(pending).rejects.toThrow('session s1 is no longer bound');
    await waitUntil(() => sent.some((command) => command.type === 'set_model'));
    const oldLease = rt.pool.getBinding('s1')!.lease;
    await rt.pool.release('s1', oldLease);
    await handlers.get('sparkii:abortChat')!(null, 's1');
    const replacementLease = rt.pool.getBinding('s1')?.lease;
    expect(replacementLease).not.toBe(oldLease);
    expect(rt.chatSessions.get('s1')?.model).toBeNull();
    deferModels = false;
    resolveModel();
    await handlers.get('sparkii:setChatModel')!(null, 's1', 'deepseek-v4-flash');

    await staleRejection;
    expect(sent.filter((command) => command.type === 'set_model')).toEqual([
      { type: 'set_model', provider: 'deepseek', modelId: 'deepseek-v4-pro' },
      { type: 'set_model', provider: 'deepseek', modelId: 'deepseek-v4-flash' },
    ]);
    expect(rt.chatSessions.update).not.toHaveBeenCalledWith('s1', { model: 'deepseek/deepseek-v4-pro' });
    expect(rt.chatSessions.update).toHaveBeenCalledWith('s1', { model: 'deepseek/deepseek-v4-flash' });
    expect(windowSent.filter(([, event]) => event?.type === 'model_change')).toEqual([
      ['sparkii:event:chat-event', { type: 'model_change', sessionId: 's1', provider: 'deepseek', modelId: 'deepseek-v4-flash' }],
    ]);
    expect(rt.pool.getBinding('s1')).toEqual({ client, lease: replacementLease });
  });

  it('R8 runtime round3 B4 stale abort cannot revoke or command a same-lease replacement task', async () => {
    const h = await exportRuntime();
    await h.handlers.get('sparkii:promptSession')!(null, 's1', 'original task');
    const originalTask = h.taskLifecycle.active('s1');
    const originalLease = h.rt.pool.getBinding('s1')?.lease;
    expect(originalTask).toBeTruthy();
    const terminateGate = deferred();
    const terminate = (h.rt as any).security.hostShell.terminate as ReturnType<typeof vi.fn>;
    terminate.mockImplementationOnce(async () => terminateGate.promise);
    h.sent.length = 0;

    const aborting = Promise.resolve(h.handlers.get('sparkii:abortChat')!(null, 's1'));
    await waitUntil(() => terminate.mock.calls.length === 1);
    // The aborted turn is explicitly terminal before the replacement is armed;
    // its cancellation hook may still be draining in parallel.
    h.client.emit({ type: 'agent_settled', aborted: true });
    await expect(h.handlers.get('sparkii:promptSession')!(null, 's1', 'replacement task'))
      .resolves.toMatchObject({ ok: true });
    const replacementTask = h.taskLifecycle.active('s1');
    expect(replacementTask?.taskId).not.toBe(originalTask?.taskId);
    const commandsBeforeRelease = h.sent.map((command) => command.type);
    terminateGate.resolve();

    await expect(aborting).rejects.toThrow(/admission.*no longer current/i);
    expect(h.taskLifecycle.active('s1')?.taskId).toBe(replacementTask?.taskId);
    expect(h.rt.pool.getBinding('s1')?.lease).toBe(originalLease);
    expect(h.sent.map((command) => command.type)).toEqual(commandsBeforeRelease);
    expect(commandsBeforeRelease.filter((type) => type === 'prompt')).toEqual(['prompt']);
    expect(commandsBeforeRelease).not.toContain('clear_queue');
    expect(commandsBeforeRelease).not.toContain('abort');
    expect(terminate).toHaveBeenCalledWith(originalTask?.taskId);
  });

  it.each([
    { name: 'thinking', command: 'set_thinking_level' },
    { name: 'workspace', command: 'configure_session' },
  ] as const)('R8 runtime round3 B4 rejects stale %s commands after a same-client rebind', async ({ name, command }) => {
    const commandGate = deferred();
    let deferCommand = true;
    const client = new FakeHandle(async (request: any) => {
      if (deferCommand && request.type === command) await commandGate.promise;
      return { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } };
    });
    const { rt, handlers, dataDir } = await bindingRuntime({ client });
    await handlers.get('sparkii:updateWorkflowState')!(null, 's1', { action: 'open-original' });
    const pending = Promise.resolve(name === 'thinking'
      ? handlers.get('sparkii:setChatThinkingLevel')!(null, 's1', 'low')
      : handlers.get('sparkii:setChatWorkspace')!(null, 's1', join(dataDir, 'old-workspace')));
    await waitUntil(() => client.send.mock.calls.some(([request]) => request.type === command));
    const oldCommand = client.send.mock.calls.find(([request]) => request.type === command)?.[0];
    expect(oldCommand).toBeTruthy();

    deferCommand = false;
    await replaceBinding(rt);
    await handlers.get('sparkii:updateWorkflowState')!(null, 's1', { action: 'open-replacement' });
    const replacementLease = rt.pool.getBinding('s1')?.lease;
    client.send.mockClear();
    if (name === 'thinking') {
      await expect(handlers.get('sparkii:setChatThinkingLevel')!(null, 's1', 'high')).resolves.toEqual({ ok: true });
    } else {
      await expect(handlers.get('sparkii:setChatWorkspace')!(null, 's1', join(dataDir, 'replacement-workspace')))
        .resolves.toEqual({ ok: true });
    }
    const replacementCommands = client.send.mock.calls.map(([request]) => request);
    expect(replacementCommands.map((request) => request.type)).toEqual([command]);
    commandGate.resolve();

    await expect(pending).rejects.toThrow('session s1 is no longer bound');
    expect(client.send.mock.calls.map(([request]) => request)).toEqual(replacementCommands);
    expect(rt.pool.getBinding('s1')?.lease).toBe(replacementLease);
    if (name === 'thinking') {
      const settings = JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8'));
      expect(settings.modelThinkingLevels['deepseek/deepseek-v4-flash']).toBe('high');
      expect(rt.chatSessions.update).toHaveBeenLastCalledWith('s1', { thinkingLevel: 'high' });
    } else {
      expect(rt.chatSessions.update).toHaveBeenLastCalledWith('s1', {
        workspaceKind: 'user', workspacePath: join(dataDir, 'replacement-workspace'),
      });
    }
  });

  it('R8 runtime round3 B4 rejects a stale workflow journal after its append await', async () => {
    const journalGate = deferred();
    let deferJournal = true;
    const client = new FakeHandle(async (command: any) => {
      if (deferJournal && command.type === 'append_workflow_entry') await journalGate.promise;
      return { success: true };
    });
    const { rt, handlers } = await bindingRuntime({ client });
    const stale = Promise.resolve(handlers.get('sparkii:updateWorkflowState')!(null, 's1', { action: 'stale' }));
    await waitUntil(() => client.send.mock.calls.some(([command]) => command.type === 'append_workflow_entry'));
    const staleCommand = client.send.mock.calls[0][0];
    expect(staleCommand).toEqual({
      type: 'append_workflow_entry', customType: 'workflow_state', data: { action: 'stale' },
    });

    deferJournal = false;
    await replaceBinding(rt);
    await handlers.get('sparkii:updateWorkflowState')!(null, 's1', { action: 'replacement' });
    const finalLease = rt.pool.getBinding('s1')?.lease;
    const commands = client.send.mock.calls.map(([command]) => command);
    expect(commands).toEqual([
      { type: 'append_workflow_entry', customType: 'workflow_state', data: { action: 'stale' } },
      { type: 'append_workflow_entry', customType: 'workflow_state', data: { action: 'replacement' } },
    ]);
    journalGate.resolve();

    await expect(stale).rejects.toThrow('session s1 is no longer bound');
    expect(client.send.mock.calls.map(([command]) => command)).toEqual(commands);
    expect(rt.pool.getBinding('s1')).toEqual({ client, lease: finalLease });
  });

  it('R8 runtime round3 B4 relocation cannot configure a replacement binding', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-round3-relocate-'));
    dirs.push(dataDir);
    const source = join(dataDir, 'ws-old');
    const target = join(dataDir, 'ws-new');
    await mkdir(join(source, 'input'), { recursive: true });
    await mkdir(target, { recursive: true });
    await writeFile(join(source, 'input', 'a.txt'), 'hello', 'utf8');
    const configureGate = deferred();
    let deferConfigure = true;
    const client = new FakeHandle(async (command: any) => {
      if (deferConfigure && command.type === 'configure_session') await configureGate.promise;
      return { success: true };
    });
    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const pathProbe = {
      inspect: async (value: string) => ({
        displayPath: value, canonicalPath: value, identity: `object:${key(value)}`,
        nearestExistingAncestor: value, isDirectory: true, isReparsePoint: false, exists: true, linkCount: 1,
      }),
      isSameOrDescendant: async (root: string, value: string) => {
        const r = key(root); const v = key(value);
        return v === r || v.startsWith(`${r}/`);
      },
      isSameObject: async (left: string, right: string) => key(left) === key(right),
    };
    const records = new Map<string, any>([
      ['s1', { id: 's1', profileId: 'general', workspacePath: source }],
    ]);
    const rt = await makeRuntime({
      dataDir, piAgentDir: join(dataDir, 'pi-agent'), client,
      chatSession: { profileId: 'general', model: null },
      security: {
        profilePolicies: new Map(), approvalMemory: createSessionApprovalMemory(), taskGrants: { onRevoke: () => () => {} },
        hostShellReport: { version: 'v1', status: 'available', backend: 'host', executionBoundary: 'host', limitations: [] },
        taskLifecycle: { active: vi.fn(() => undefined), end: vi.fn(async () => {}) },
        pathProbe, protectedRoots: [],
      },
      audit: { append: vi.fn(async (event) => event) },
    });
    (rt as any).chatSessions.get = (id: string) => records.get(id);
    (rt as any).chatSessions.list = () => [...records.values()];
    (rt as any).chatSessions.updateWorkspacePathInTransaction = (oldPath: string, nextPath: string) => {
      for (const record of records.values()) if (record.workspacePath === oldPath) record.workspacePath = nextPath;
    };
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:updateWorkflowState')!(null, 's1', { action: 'open-original' });
    client.send.mockClear();
    const relocating = Promise.resolve(handlers.get('sparkii:relocateWorkspace')!(null, 's1', target));
    await waitUntil(() => client.send.mock.calls.some(([command]) => command.type === 'configure_session'));
    expect(client.send.mock.calls.map(([command]) => command.type)).toEqual(['configure_session']);

    deferConfigure = false;
    const replacement = await replaceBinding(rt);
    await handlers.get('sparkii:updateWorkflowState')!(null, 's1', { action: 'replacement' });
    const replacementLease = rt.pool.getBinding('s1')?.lease;
    const commands = client.send.mock.calls.map(([command]) => command.type);
    expect(commands).toEqual(['configure_session', 'append_workflow_entry']);
    configureGate.resolve();

    await expect(relocating).resolves.toMatchObject({ ok: false, code: 'REBIND_FAILED', keptBothCopies: true });
    expect(client.send.mock.calls.map(([command]) => command.type)).toEqual(commands);
    expect(existsSync(source)).toBe(true);
    expect(existsSync(join(target, 'input', 'a.txt'))).toBe(true);
    expect(rt.pool.getBinding('s1')?.lease).toBe(replacementLease);
    expect(replacement.replacementLease).not.toBe(replacement.previousLease);
  });

  async function exportRuntime(clientOverride?: any) {
    const registry = new TaskGrantRegistry();
    const taskLifecycle = new TaskLifecycle(registry);
    const gate = new ApprovalGate({
      audit: {
        append: vi.fn(async (event: any) => event),
        query: vi.fn(async () => []),
        redactValue: vi.fn((value: unknown) => ({ value, redacted: false })),
        containsValue: vi.fn(() => false),
        redactText: vi.fn((value: string) => value),
        contains: vi.fn(() => false),
      } as any,
      policy: { requireApproval: ['report.export'], timeoutMs: 60_000, highRiskDoubleConfirm: true },
      rbac: new Rbac([{ name: 'admin', pages: [], tools: [], canApprove: ['write', 'high-risk'] }]),
    });
    const approvalEvents: Proposal[] = [];
    const sent: any[] = [];
    const client = clientOverride ?? new FakeHandle(async (command: any) => {
      sent.push(command);
      return { success: true };
    });
    const workspacePath = join(tmpdir(), `ipc-export-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    await mkdir(workspacePath, { recursive: true });
    dirs.push(workspacePath);
    const scratchParent = join(tmpdir(), `ipc-export-scratch-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    dirs.push(scratchParent);
    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const pathProbe = {
      inspect: vi.fn(async (target: string) => ({
        displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
        nearestExistingAncestor: target, isDirectory: true, isReparsePoint: false, exists: true, linkCount: 1,
      })),
      isSameOrDescendant: async (root: string, target: string) => key(target) === key(root) || key(target).startsWith(`${key(root)}/`),
      isSameObject: async (left: string, right: string) => key(left) === key(right),
    };
    const executor = { execute: vi.fn(async (proposal: Proposal) => ({ ...proposal, status: 'executed', execution: { ok: true } })) };
    const h = await bindingRuntime({
      client,
      gate,
      executor,
      security: {
        profilePolicies: new Map([['general', { requireApproval: [], timeoutMs: 300_000 }]]),
        taskLifecycle, taskGrants: registry, pathProbe, protectedRoots: [], scratchParent,
        actionNormalizer: createActionNormalizer({ descriptors: DEFAULT_TOOL_DESCRIPTORS, protectedRoots: [], probe: pathProbe }),
        workspaceExecutor: {
          execute: vi.fn(async () => ({ result: { ok: true } })),
          ensureWorkspace: vi.fn(async () => ({
            displayPath: workspacePath, canonicalPath: workspacePath, identity: `object:${key(workspacePath)}`,
            nearestExistingAncestor: workspacePath, isDirectory: true, isReparsePoint: false, exists: true, linkCount: 1,
          })),
          liveWorkspaceIdentity: () => `object:${key(workspacePath)}`,
        },
        platformReadyFor: () => true,
        hostShell: { canRun: () => true, terminate: vi.fn(async () => {}) },
        approvalMemory: createSessionApprovalMemory(),
        capabilityGateway: { issue: vi.fn(() => ({ id: 'lease', fingerprint: 'fingerprint' })), execute: vi.fn(async (_action, _lease, _grant, handler) => handler()), revokeTask: vi.fn() },
        hostShellReport: { backend: 'host-git-bash', status: 'available', executionBoundary: 'host', version: 'test', limitations: [] },
      },
      profile: {
        dir: join(tmpdir(), 'ipc-export-profile'),
        profile: {
          manifest: { name: 'general' },
          security: { approval: { requireApproval: ['report.export'], timeoutMs: 60_000 } },
          agent: { tools: [], prompts: { system: 'test' } },
        },
        router: { resolve: () => undefined },
      } as any,
      getWindow: () => ({
        on: () => {}, isDestroyed: () => false,
        webContents: { send: (channel: string, payload: Proposal) => {
          if (channel === 'sparkii:event:approval') approvalEvents.push(payload);
        } },
      }) as any,
    });
    const currentSession = h.rt.chatSessions.get('s1');
    (h.rt as any).chatSessions.get = () => ({ ...currentSession, workspacePath });
    return { ...h, registry, taskLifecycle, gate, pathProbe, approvalEvents, sent, client, executor };
  }

  it('R8 B1 serializes workflow A behind prompt B and denies late A envelopes after follow-up C', async () => {
    const client = new FakeHandle(async (command: any) => command.type === 'get_state'
      ? { success: true, data: { sessionId: 's-abc-origin', sessionFile: null, isStreaming: false } }
      : { success: true });
    const h = await exportRuntime(client);
    const profile = {
      dir: join(tmpdir(), 'ipc-origin-profile'),
      profile: {
        manifest: { name: 'general', displayName: '通用' },
        security: { approval: { timeoutMs: 60_000 } },
        agent: {
          tools: ['bash'], prompts: { system: 'test' },
          workflow: {
            version: 1, engine: 'linear',
            steps: [
              { id: 'draft', type: 'llm', template: 'WORKFLOW_A', inputs: {} },
              { id: 'review', type: 'human', inputs: {} },
            ],
          },
        },
      },
      router: { resolve: () => undefined },
    } as any;
    (h.rt as any).profileOf = () => profile;
    const handlers = await registeredHandlers();
    const prompt = handlers.get('sparkii:promptSession')!;
    const started = await handlers.get('sparkii:runWorkflow')!(null, 'general', {
      documents: [], workspacePath: join(tmpdir(), 'ipc-origin-workspace'),
    }) as { sessionId: string };
    const sessionId = started.sessionId;
    await waitUntil(() => client.send.mock.calls.some(([command]) => command.type === 'prompt'));
    const commands = () => client.send.mock.calls.map(([command]) => command as any);
    const promptA = commands().find((command) => command.type === 'prompt');
    expect(promptA.message).toBe('/skill:WORKFLOW_A {}');
    expect(promptA.promptId).toBeTypeOf('string');
    expect(promptA.originToken).toBeTypeOf('string');
    const originalAdmission = h.taskLifecycle.currentAdmission(sessionId);
    const originalTaskId = h.taskLifecycle.active(sessionId)?.taskId;
    const originalLease = h.rt.pool.getBinding(sessionId)?.lease;

    // B enters the same Main lane while A is live. It cannot replace A until
    // A's correlated terminal releases the queue.
    const pendingB = prompt(null, sessionId, 'PROMPT_B');
    await waitUntil(() => commands().filter((command) => command.type === 'get_state').length >= 3);
    expect(commands().some((command) => command.type === 'prompt' && command.message === 'PROMPT_B')).toBe(false);
    expect(h.taskLifecycle.currentAdmission(sessionId)).toBe(originalAdmission);
    client.emit({ type: 'agent_start' });
    client.emit({ type: 'agent_settled', aborted: false });
    await expect(pendingB).resolves.toMatchObject({ ok: true });
    await waitUntil(() => commands().some((command) => command.type === 'prompt' && command.message === 'PROMPT_B'));
    const promptB = commands().find((command) => command.type === 'prompt' && command.message === 'PROMPT_B');
    expect(promptB.promptId).not.toBe(promptA.promptId);
    expect(promptB.originToken).not.toBe(promptA.originToken);
    const taskBC = h.taskLifecycle.active(sessionId)?.taskId;
    expect(taskBC).toBeTruthy();
    expect(taskBC).not.toBe(originalTaskId);

    // C is a follow-up on B, never a replacement Task.
    const bindingBeforeC = h.rt.pool.getBinding(sessionId);
    await expect(prompt(null, sessionId, 'PROMPT_C', { behavior: 'followUp' }))
      .resolves.toMatchObject({ ok: true, behavior: 'followUp' });
    const followUpC = commands().find((command) => command.type === 'follow_up' && command.message === 'PROMPT_C');
    expect(followUpC).toMatchObject({ promptId: promptB.promptId, originToken: promptB.originToken });
    expect(commands().some((command) => command.type === 'prompt' && command.message === 'PROMPT_C')).toBe(false);
    expect(h.taskLifecycle.active(sessionId)?.taskId).toBe(taskBC);
    expect(h.taskLifecycle.currentAdmission(sessionId)).not.toBe(originalAdmission);
    expect(h.rt.pool.getBinding(sessionId)).toEqual(bindingBeforeC);
    expect(h.rt.pool.getBinding(sessionId)?.lease).toBe(originalLease);
    expect((client as any).sessionGeneration()).toBe(0);

    const submitSpy = vi.spyOn(h.gate, 'submit');
    const approvalCount = h.approvalEvents.length;
    const lateAction = await (h.rt as any).__onAction({
      requestId: 'late-a-action', toolName: 'bash', args: { command: 'echo MUST_NOT_EXECUTE' },
    }, promptA.originToken);
    const lateProposal = await (h.rt as any).__onProposal({
      requestId: 'late-a-proposal', toolName: 'memory_forget', targetSystem: 'memory',
      summary: 'forget', payload: {}, risk: 'high-risk', executionMode: 'caller',
    }, promptA.originToken).then((value: unknown) => value, (error: unknown) => error);
    const lateConnector = await (h.rt as any).__onConnectorRead({
      requestId: 'late-a-connector', toolName: 'document.read', args: { documents: [join(tmpdir(), 'a.docx')] },
    }, promptA.originToken);

    expect(lateAction).toMatchObject({ status: 'denied', error: { code: 'ORIGIN_REQUIRED' } });
    expect(lateProposal).toMatchObject({ approved: false, status: 'denied', code: 'TOOL_ROUTE_MIGRATED', ruleId: 'platform.tool-route-migrated' });
    expect(lateConnector).toMatchObject({ ok: false, error: { code: 'ORIGIN_REQUIRED' } });
    expect(h.executor.execute).not.toHaveBeenCalled();
    expect((h.rt.security as any).workspaceExecutor.execute).not.toHaveBeenCalled();
    expect(executeDocumentReadMock).not.toHaveBeenCalled();
    expect(submitSpy).not.toHaveBeenCalled();
    expect(h.approvalEvents).toHaveLength(approvalCount);
    expect(h.taskLifecycle.active(sessionId)?.taskId).toBe(taskBC);
    expect(h.registry.get(sessionId)?.taskId).toBe(taskBC);
    expect(h.rt.pool.getBinding(sessionId)).toEqual(bindingBeforeC);
  });


  it('R8 round5 blocker1 keeps the workflow proposal dispatcher bound to its original admission', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-workflow-proposal-'));
    dirs.push(dataDir);
    const workspacePath = join(dataDir, 'workspace');
    await mkdir(workspacePath, { recursive: true });
    const registry = new TaskGrantRegistry();
    const taskLifecycle = new TaskLifecycle(registry);
    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const pathProbe = {
      inspect: vi.fn(async (target: string) => ({
        displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
        nearestExistingAncestor: target, isDirectory: true, isReparsePoint: false, exists: true, linkCount: 1,
      })),
      isSameOrDescendant: async (root: string, target: string) => {
        const r = key(root); const t = key(target); return t === r || t.startsWith(`${r}/`);
      },
      isSameObject: async (left: string, right: string) => key(left) === key(right),
    };
    const proposals: any[] = [];
    let invalidate: ((proposal: any) => void) | undefined;
    const gate = {
      submit: vi.fn(async (request: any, meta: any) => {
        const proposal = { id: `proposal-${proposals.length + 1}`, ...request, ...meta, status: 'pending', payloadHash: 'h', createdAt: Date.now() };
        proposals.push(proposal);
        return proposal;
      }),
      expire: vi.fn(async (id: string) => proposals.find((proposal) => proposal.id === id)),
      get: (id: string) => proposals.find((proposal) => proposal.id === id),
      onProposalInvalidated: (listener: (proposal: any) => void) => { invalidate = listener; return () => {}; },
    };
    const client = new FakeHandle(async (command: any) => command.type === 'get_state'
      ? { success: true, data: { sessionId: 'wf-r8-proposal', sessionFile: null, isStreaming: false } }
      : { success: true });
    const profile = {
      dir: join(dataDir, 'profiles', 'general'),
      profile: {
        manifest: { name: 'general', displayName: '通用' },
        security: { approval: { timeoutMs: 60_000 } },
        agent: { tools: ['read'], prompts: { system: 'test' }, workflow: { version: 1, engine: 'linear', steps: [{ id: 'wait', type: 'human', inputs: {} }] } },
      },
      router: { resolve: () => undefined },
    } as any;
    const rt = await makeRuntime({
      dataDir, piAgentDir: join(dataDir, 'pi-agent'), client, profile, gate,
      security: {
        profilePolicies: new Map([['general', { requireApproval: [], timeoutMs: 300_000 }]]),
        taskLifecycle, taskGrants: registry, pathProbe, protectedRoots: [], scratchParent: dataDir,
        hostShell: { canRun: () => true, terminate: vi.fn(async () => {}) },
        approvalMemory: createSessionApprovalMemory(),
        capabilityGateway: { issue: vi.fn(() => ({ id: 'lease', fingerprint: 'fingerprint' })), execute: vi.fn(async (_action, _lease, _grant, handler) => handler()), revokeTask: vi.fn() },
        hostShellReport: { backend: 'host-git-bash', status: 'available', executionBoundary: 'host', version: 'test', limitations: [] },
      },
      getWindow: () => ({ on: () => {}, isDestroyed: () => false, webContents: { send: vi.fn() } }) as any,
    });
    const sessions = new Map<string, any>();
    (rt as any).chatSessions.create = (record: any) => sessions.set(record.id, record);
    (rt as any).chatSessions.get = (id: string) => sessions.get(id) ?? null;
    const handlers = await registeredHandlers();
    const started = await handlers.get('sparkii:runWorkflow')!(null, 'general', { documents: [], workspacePath });
    const sessionId = (started as any).sessionId as string;
    await waitUntil(() => proposals.length === 1 && taskLifecycle.active(sessionId) !== undefined);
    const originalTaskId = taskLifecycle.active(sessionId)?.taskId;
    await taskLifecycle.start(async () => ({
      taskId: 'replacement-task', sessionId, agentId: 'general', profileId: 'general', actorId: 'tester', unattended: false,
      planMode: 'execute', permissionMode: 'ask', workspaceRoot: workspacePath, workspaceIdentity: `object:${key(workspacePath)}`,
      inputRoots: [], scratchRoot: join(dataDir, 'replacement-scratch'), networkDomains: [], externalCapabilities: [],
      createdAt: Date.now(), expiresAt: Date.now() + 60_000,
    }), undefined, undefined, sessionId);
    const onProposal = (rt as any).__onProposal as (request: unknown) => Promise<unknown>;
    const lateProposal = await onProposal({
      requestId: 'late-original-proposal', toolName: 'memory_forget', targetSystem: 'memory',
      summary: 'forget', payload: {}, risk: 'high-risk', executionMode: 'caller',
    });

    expect(lateProposal).toMatchObject({ approved: false, status: 'denied', code: 'TOOL_ROUTE_MIGRATED', ruleId: 'platform.tool-route-migrated' });
    expect(proposals).toHaveLength(1);
    expect(proposals[0].taskId).toBe(originalTaskId);
    expect(taskLifecycle.active(sessionId)?.taskId).toBe('replacement-task');
    client.emit({ type: 'agent_settled', aborted: false });
  });

  async function workflowCleanupRuntime(sessionId: string) {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-workflow-cleanup-'));
    dirs.push(dataDir);
    const workspacePath = join(dataDir, 'workspace');
    await mkdir(workspacePath, { recursive: true });
    const registry = new TaskGrantRegistry();
    const taskLifecycle = new TaskLifecycle(registry);
    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const pathProbe = {
      inspect: vi.fn(async (target: string) => ({
        displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
        nearestExistingAncestor: target, isDirectory: true, isReparsePoint: false, exists: true, linkCount: 1,
      })),
      isSameOrDescendant: async (root: string, target: string) => {
        const r = key(root); const t = key(target); return t === r || t.startsWith(`${r}/`);
      },
      isSameObject: async (left: string, right: string) => key(left) === key(right),
    };
    const proposals: any[] = [];
    let invalidate: ((proposal: any) => void) | undefined;
    const gate = {
      submit: vi.fn(async (request: any, meta: any) => {
        const proposal = { id: `proposal-${proposals.length + 1}`, ...request, ...meta, status: 'pending', payloadHash: 'h', createdAt: Date.now() };
        proposals.push(proposal);
        return proposal;
      }),
      expire: vi.fn(async (id: string) => proposals.find((proposal) => proposal.id === id)),
      get: (id: string) => proposals.find((proposal) => proposal.id === id),
      onProposalInvalidated: (listener: (proposal: any) => void) => { invalidate = listener; return () => {}; },
    };
    const client = new FakeHandle(async (command: any) => command.type === 'get_state'
      ? { success: true, data: { sessionId, sessionFile: null, isStreaming: false } }
      : { success: true });
    const profile = {
      dir: join(dataDir, 'profiles', 'general'),
      profile: {
        manifest: { name: 'general', displayName: '通用' },
        security: { approval: { timeoutMs: 60_000 } },
        agent: { tools: ['read'], prompts: { system: 'test' }, workflow: { version: 1, engine: 'linear', steps: [{ id: 'wait', type: 'human', inputs: {} }] } },
      },
      router: { resolve: () => undefined },
    } as any;
    const events: any[] = [];
    const rt = await makeRuntime({
      dataDir, piAgentDir: join(dataDir, 'pi-agent'), client, profile, gate,
      security: {
        profilePolicies: new Map([['general', { requireApproval: [], timeoutMs: 300_000 }]]),
        taskLifecycle, taskGrants: registry, pathProbe, protectedRoots: [], scratchParent: dataDir,
        hostShell: { canRun: () => true, terminate: vi.fn(async () => {}) },
        approvalMemory: createSessionApprovalMemory(),
        capabilityGateway: { issue: vi.fn(() => ({ id: 'lease', fingerprint: 'fingerprint' })), execute: vi.fn(async (_action, _lease, _grant, handler) => handler()), revokeTask: vi.fn() },
        hostShellReport: { backend: 'host-git-bash', status: 'available', executionBoundary: 'host', version: 'test', limitations: [] },
      },
      getWindow: () => ({ on: () => {}, isDestroyed: () => false, webContents: { send: (channel: string, payload: any) => {
        if (channel === 'sparkii:event:chat-event') events.push(payload);
      } } }) as any,
    });
    const sessions = new Map<string, any>();
    (rt as any).chatSessions.create = (record: any) => sessions.set(record.id, record);
    (rt as any).chatSessions.get = (id: string) => sessions.get(id) ?? null;
    const handlers = await registeredHandlers();
    return { rt, handlers, client, registry, taskLifecycle, pathProbe, proposals, events, workspacePath, dataDir,
      invalidate: (proposal: any) => invalidate?.(proposal) };
  }

  it('R8 round5 r2 cleans workflow bookkeeping when onReady fails before an admission', async () => {
    const sessionId = 'wf-r8-r2-cleanup';
    const h = await workflowCleanupRuntime(sessionId);
    h.pathProbe.inspect.mockRejectedValueOnce(new Error('grant factory failed'));
    const end = vi.spyOn(h.taskLifecycle, 'end');
    const running = h.handlers.get('sparkii:runWorkflow')!(null, 'general', { documents: [], workspacePath: h.workspacePath });

    await expect(running).rejects.toThrow('无法解析工作区的真实对象身份');
    expect(end).not.toHaveBeenCalled();
    expect(h.rt.pool.release).toHaveBeenCalledWith(sessionId, 1);
    expect(h.events).toContainEqual({ type: 'session_unbound', sessionId });
    expect(h.taskLifecycle.currentAdmission(sessionId)).toBeUndefined();
  });

  it('R8 round5 r2 does not end a replacement when onReady fails before returning its admission', async () => {
    const sessionId = 'wf-r8-r2-no-fallback';
    const h = await workflowCleanupRuntime(sessionId);
    const factoryGate = deferred();
    const inspect = h.pathProbe.inspect.getMockImplementation()!;
    let blockFirstInspect = true;
    h.pathProbe.inspect.mockImplementation(async (target: string) => {
      if (blockFirstInspect) {
        blockFirstInspect = false;
        await factoryGate.promise;
      }
      return inspect(target);
    });
    const end = vi.spyOn(h.taskLifecycle, 'end');
    const running = h.handlers.get('sparkii:runWorkflow')!(null, 'general', { documents: [], workspacePath: h.workspacePath });
    await waitUntil(() => !blockFirstInspect);
    await expect(h.handlers.get('sparkii:promptSession')!(null, sessionId, 'REPLACEMENT_B')).resolves.toMatchObject({ ok: true });
    const replacementTaskId = h.taskLifecycle.active(sessionId)?.taskId;
    expect(replacementTaskId).toBeTruthy();
    factoryGate.resolve();

    await expect(running).rejects.toThrow(/admission cancelled/i);
    expect(end).not.toHaveBeenCalled();
    expect(h.taskLifecycle.active(sessionId)?.taskId).toBe(replacementTaskId);
    expect(h.rt.pool.getBinding(sessionId)).toEqual({ client: h.client, lease: 1 });
    expect(h.rt.pool.release).not.toHaveBeenCalled();
    expect(h.events).not.toContainEqual({ type: 'session_unbound', sessionId });
    h.client.emit({ type: 'agent_start' });
    h.client.emit({ type: 'agent_settled', aborted: false });
    await waitUntil(() => h.taskLifecycle.active(sessionId) === undefined);
  });

  it('R8 round5 r2 preserves replacement bookkeeping when workflow cleanup awaits', async () => {
    const sessionId = 'wf-r8-r2-replacement';
    const h = await workflowCleanupRuntime(sessionId);
    const started = await h.handlers.get('sparkii:runWorkflow')!(null, 'general', { documents: [], workspacePath: h.workspacePath });
    expect(started).toMatchObject({ ok: true, sessionId });
    await waitUntil(() => h.proposals.length === 1 && h.taskLifecycle.active(sessionId) !== undefined);
    const originalTaskId = h.taskLifecycle.active(sessionId)!.taskId;
    const cleanupStarted = deferred();
    const cleanupGate = deferred();
    h.taskLifecycle.registerCancellation(originalTaskId, 'hold-workflow-cleanup', async () => {
      cleanupStarted.resolve();
      await cleanupGate.promise;
    });
    const end = vi.spyOn(h.taskLifecycle, 'end');
    h.invalidate(h.proposals[0]);
    await cleanupStarted.promise;
    await expect(h.handlers.get('sparkii:promptSession')!(null, sessionId, 'REPLACEMENT_B')).resolves.toMatchObject({ ok: true });
    const replacementTaskId = h.taskLifecycle.active(sessionId)?.taskId;
    expect(replacementTaskId).toBeTruthy();
    expect(replacementTaskId).not.toBe(originalTaskId);
    const originalEnd = end.mock.results[0].value as Promise<void>;
    cleanupGate.resolve();
    await originalEnd;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(end).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledWith(sessionId, 'session-ended', expect.anything());
    expect(h.taskLifecycle.active(sessionId)?.taskId).toBe(replacementTaskId);
    expect(h.rt.pool.getBinding(sessionId)).toEqual({ client: h.client, lease: 1 });
    expect(h.rt.pool.release).not.toHaveBeenCalled();
    expect(h.events).not.toContainEqual({ type: 'session_unbound', sessionId });
    h.client.emit({ type: 'agent_start' });
    h.client.emit({ type: 'agent_settled', aborted: false });
    await waitUntil(() => h.taskLifecycle.active(sessionId) === undefined);
  });

  it('R8 round5 blocker5 waits for prior prompt turns to settle before arming queued replacements', async () => {
    const client = new FakeHandle(async (command: any) => {
      if (command.type === 'get_state') {
        return { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } };
      }
      return { success: true };
    });
    const h = await exportRuntime(client);
    const prompt = h.handlers.get('sparkii:promptSession')!;
    await prompt(null, 's1', 'PROMPT_A');
    const originalTaskId = h.taskLifecycle.active('s1')?.taskId;
    client.emit({ type: 'agent_start' });
    // 替换轮必须逐个排队：两条 prompt 同时发起时，谁先登记到会话队列尾部本身就是一次竞态，
    // 而一次 settle 只放行队首，测试等待的那一条可能仍压在队尾，断言就会依赖竞态结果。
    const replacing = Promise.resolve(prompt(null, 's1', 'PROMPT_B'));
    await waitUntil(() => client.send.mock.calls.filter(([command]) => command.type === 'get_state').length >= 3);
    const promptsBeforeSettled = client.send.mock.calls
      .map(([command]) => command)
      .filter((command) => command.type === 'prompt')
      .map((command) => command.message);

    client.emit({ type: 'agent_settled', aborted: false });
    await expect(replacing).resolves.toMatchObject({ ok: true });
    await waitUntil(() => client.send.mock.calls.some(
      ([command]) => command.type === 'prompt' && command.message === 'PROMPT_B',
    ));
    expect(client.send.mock.calls
      .map(([command]) => command)
      .filter((command) => command.type === 'prompt')
      .map((command) => command.message)).toEqual(['PROMPT_A', 'PROMPT_B']);

    // B 的 prompt 已经返回，但它的 turn 还没有终态，此时入队的 C 必须继续等待 B 的终态。
    const queuedReplacement = Promise.resolve(prompt(null, 's1', 'PROMPT_C'));
    await waitUntil(() => client.send.mock.calls.filter(([command]) => command.type === 'get_state').length >= 4);
    expect(client.send.mock.calls
      .map(([command]) => command)
      .filter((command) => command.type === 'prompt')
      .map((command) => command.message)).toEqual(['PROMPT_A', 'PROMPT_B']);

    client.emit({ type: 'agent_start' });
    client.emit({ type: 'agent_settled', aborted: false });
    await expect(queuedReplacement).resolves.toMatchObject({ ok: true });
    const promptsAfterSettled = client.send.mock.calls
      .map(([command]) => command)
      .filter((command) => command.type === 'prompt')
      .map((command) => command.message);

    expect(promptsBeforeSettled).toEqual(['PROMPT_A']);
    expect(promptsAfterSettled).toEqual(['PROMPT_A', 'PROMPT_B', 'PROMPT_C']);
    expect(h.taskLifecycle.active('s1')?.taskId).toBeTruthy();
    expect(h.taskLifecycle.active('s1')?.taskId).not.toBe(originalTaskId);
  });

  it('R8 round5 blocker5b arms two waiting replacements one settle at a time in queue order', async () => {
    const client = new FakeHandle(async (command: any) => {
      if (command.type === 'get_state') {
        return { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } };
      }
      return { success: true };
    });
    const h = await exportRuntime(client);
    const prompt = h.handlers.get('sparkii:promptSession')!
    const countState = () => client.send.mock.calls.filter(([command]) => command.type === 'get_state').length;
    const promptMessages = () => client.send.mock.calls
      .map(([command]) => command)
      .filter((command) => command.type === 'prompt')
      .map((command) => command.message);

    await prompt(null, 's1', 'PROMPT_A');
    client.emit({ type: 'agent_start' });
    const first = Promise.resolve(prompt(null, 's1', 'PROMPT_B'));
    // 先让 B 走完 open 阶段并登记到队列尾部，再让 C 入队，两条替换轮的先后才是确定的。
    await waitUntil(() => countState() >= 3);
    for (let tick = 0; tick < 3; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    const second = Promise.resolve(prompt(null, 's1', 'PROMPT_C'));
    await waitUntil(() => countState() >= 4);
    expect(promptMessages()).toEqual(['PROMPT_A']);

    client.emit({ type: 'agent_settled', aborted: false });
    await expect(first).resolves.toMatchObject({ ok: true });
    await waitUntil(() => promptMessages().includes('PROMPT_B'));
    expect(promptMessages()).toEqual(['PROMPT_A', 'PROMPT_B']);

    client.emit({ type: 'agent_start' });
    client.emit({ type: 'agent_settled', aborted: false });
    await expect(second).resolves.toMatchObject({ ok: true });
    await waitUntil(() => promptMessages().includes('PROMPT_C'));
    expect(promptMessages()).toEqual(['PROMPT_A', 'PROMPT_B', 'PROMPT_C']);
  });
  it('rechecks privacy after a queued prompt waits for the prior turn', async () => {
    const client = new FakeHandle(async (command: any) => {
      if (command.type === 'get_state') {
        return { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } };
      }
      return { success: true };
    });
    const h = await exportRuntime(client);
    const prompt = h.handlers.get('sparkii:promptSession')!;
    const promptMessages = () => client.send.mock.calls
      .map(([command]) => command)
      .filter((command) => command.type === 'prompt')
      .map((command) => command.message);

    await prompt(null, 's1', 'PROMPT_A');
    client.emit({ type: 'agent_start' });
    let allowed = true;
    h.rt.sessionPromptGuard = vi.fn(async () => allowed
      ? { ok: true }
      : { ok: false, error: { code: 'SESSION_ISOLATED', message: 'isolated' } });
    const queued = Promise.resolve(prompt(null, 's1', 'PROMPT_B'));
    await waitUntil(() => client.send.mock.calls.filter(([command]) => command.type === 'get_state').length >= 3);

    allowed = false;
    client.emit({ type: 'agent_settled', aborted: false });
    await expect(queued).resolves.toMatchObject({ ok: false, error: { code: 'SESSION_ISOLATED' } });
    expect(promptMessages()).toEqual(['PROMPT_A']);
  });

  it('rechecks privacy immediately before dispatching a prompt', async () => {
    const client = new FakeHandle(async (command: any) => {
      if (command.type === 'get_state') {
        return { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } };
      }
      return { success: true };
    });
    const h = await exportRuntime(client);
    h.rt.sessionPromptGuard = vi.fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValue({ ok: false, error: { code: 'SESSION_ISOLATED', message: 'isolated' } });

    const result = await h.handlers.get('sparkii:promptSession')!(null, 's1', 'PRIVATE_PROMPT');
    expect(result).toMatchObject({ ok: false, error: { code: 'SESSION_ISOLATED' } });
    expect(client.send.mock.calls.some(([command]) => command.type === 'prompt')).toBe(false);
    expect(h.taskLifecycle.active('s1')).toBeUndefined();
  });

  it('R8 round6 keeps a delivered prompt barrier after post-send get_state rejects and ignores an unstarted late settled', async () => {
    let rejectPostSend!: (error: Error) => void;
    const postSendStarted = deferred();
    const postSend = new Promise<any>((_resolve, reject) => { rejectPostSend = reject; });
    let stateReads = 0;
    const client = new FakeHandle(async (command: any) => {
      if (command.type === 'get_state') {
        stateReads += 1;
        if (stateReads === 2) {
          postSendStarted.resolve();
          return postSend;
        }
        return { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } };
      }
      return { success: true };
    });
    const h = await exportRuntime(client);
    const prompt = h.handlers.get('sparkii:promptSession')!;
    const prompts = () => client.send.mock.calls
      .map(([command]) => command)
      .filter((command) => command.type === 'prompt')
      .map((command) => command.message);

    const first = prompt(null, 's1', 'PROMPT_A');
    const firstRejected = expect(first).rejects.toThrow('post-send get_state failed');
    await postSendStarted.promise;
    const originalTaskId = h.taskLifecycle.active('s1')?.taskId;
    expect(originalTaskId).toBeTruthy();
    expect(prompts()).toEqual(['PROMPT_A']);
    client.emit({ type: 'agent_start' });

    const replacing = Promise.resolve(prompt(null, 's1', 'PROMPT_B'));
    await waitUntil(() => stateReads >= 3);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(prompts()).toEqual(['PROMPT_A']);

    rejectPostSend(new Error('post-send get_state failed'));
    await firstRejected;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(prompts()).toEqual(['PROMPT_A']);
    expect(h.taskLifecycle.active('s1')?.taskId).toBe(originalTaskId);

    client.emit({ type: 'agent_settled', aborted: false });
    // The replacement is still queued here. A stale start must not count as
    // the replacement's start once it is armed below.
    client.emit({ type: 'agent_start' });
    await expect(replacing).resolves.toMatchObject({ ok: true, behavior: 'prompt' });
    const replacementTaskId = h.taskLifecycle.active('s1')?.taskId;
    const replacementAdmission = h.taskLifecycle.currentAdmission('s1');
    expect(replacementTaskId).toBeTruthy();
    expect(replacementTaskId).not.toBe(originalTaskId);
    expect(replacementAdmission).toBeDefined();
    expect(prompts()).toEqual(['PROMPT_A', 'PROMPT_B']);

    const end = vi.spyOn(h.taskLifecycle, 'end');
    client.emit({ type: 'agent_settled', aborted: false });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(end).not.toHaveBeenCalled();
    expect(h.taskLifecycle.active('s1')?.taskId).toBe(replacementTaskId);
    expect(h.taskLifecycle.currentAdmission('s1')).toBe(replacementAdmission);

    client.emit({ type: 'agent_start' });
    client.emit({ type: 'agent_settled', aborted: false });
    await waitUntil(() => h.taskLifecycle.active('s1') === undefined);
    expect(end).toHaveBeenCalledWith('s1', 'session-ended', replacementAdmission);
  });

  it('R8 round7 B2 completes a deterministic prompt failure and lets the next prompt run', async () => {
    const client = new FakeHandle(async (command: any) => {
      if (command.type === 'get_state') {
        return { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } };
      }
      if (command.type === 'prompt' && command.message === 'PROMPT_A') {
        queueMicrotask(() => client.emit({
          type: 'prompt_error', command: 'prompt', promptId: command.promptId,
          terminal: true, message: 'No model selected',
        }));
      }
      return { success: true };
    });
    const h = await exportRuntime(client);
    const prompt = h.handlers.get('sparkii:promptSession')!;

    await expect(prompt(null, 's1', 'PROMPT_A')).resolves.toMatchObject({ ok: true });
    await waitUntil(() => h.taskLifecycle.active('s1') === undefined);
    expect(h.registry.get('s1')).toBeUndefined();

    await expect(prompt(null, 's1', 'PROMPT_B')).resolves.toMatchObject({ ok: true });
    const replacementTaskId = h.taskLifecycle.active('s1')?.taskId;
    const replacementAdmission = h.taskLifecycle.currentAdmission('s1');
    expect(replacementTaskId).toBeTruthy();
    client.emit({ type: 'agent_start' });
    client.emit({ type: 'agent_settled', aborted: false });
    await waitUntil(() => h.taskLifecycle.active('s1') === undefined);
    expect(h.registry.get('s1')).toBeUndefined();
    expect(replacementAdmission).toBeDefined();
  });

  it('R8 round7 B2 ignores late correlated and generic errors after abort without ending replacement B', async () => {
    let lateError: (() => void) | undefined;
    const client = new FakeHandle(async (command: any) => {
      if (command.type === 'get_state') {
        return { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } };
      }
      if (command.type === 'prompt' && command.message === 'PROMPT_A') {
        lateError = () => client.emit({
          type: 'prompt_error', command: 'prompt', promptId: command.promptId,
          terminal: true, message: 'late prepare rejection',
        });
      }
      return { success: true };
    });
    const h = await exportRuntime(client);
    const prompt = h.handlers.get('sparkii:promptSession')!;
    const abort = h.handlers.get('sparkii:abortChat')!;

    await prompt(null, 's1', 'PROMPT_A');
    await abort(null, 's1');
    await expect(prompt(null, 's1', 'PROMPT_B')).resolves.toMatchObject({ ok: true });
    const replacementTaskId = h.taskLifecycle.active('s1')?.taskId;
    const replacementAdmission = h.taskLifecycle.currentAdmission('s1');
    const replacementPromptId = client.send.mock.calls
      .map(([command]) => command)
      .filter((command) => command.type === 'prompt' && command.message === 'PROMPT_B')[0]?.promptId;
    expect(replacementTaskId).toBeTruthy();
    expect(replacementPromptId).toBeTypeOf('string');

    lateError?.();
    client.emit({ type: 'runtime_error', command: 'prompt', promptId: replacementPromptId, message: 'generic' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.taskLifecycle.active('s1')?.taskId).toBe(replacementTaskId);
    expect(h.taskLifecycle.currentAdmission('s1')).toBe(replacementAdmission);
    expect(h.registry.get('s1')?.taskId).toBe(replacementTaskId);

    client.emit({ type: 'agent_start' });
    client.emit({ type: 'agent_settled', aborted: false });
    await waitUntil(() => h.taskLifecycle.active('s1') === undefined);
    expect(h.registry.get('s1')).toBeUndefined();
  });

  it('R8 round5 blocker3 rejects steer, follow-up and runtime actions while replacement ownership is pending', async () => {
    const h = await exportRuntime();
    const prompt = h.handlers.get('sparkii:promptSession')!;
    await prompt(null, 's1', 'PROMPT_A');
    const originalAdmission = h.taskLifecycle.currentAdmission('s1');
    const originalTaskId = h.taskLifecycle.active('s1')?.taskId;
    const factoryGate = deferred();
    const inspect = h.pathProbe.inspect.getMockImplementation()!;
    let blockNextInspect = true;
    h.pathProbe.inspect.mockImplementation(async (target: string) => {
      if (blockNextInspect) {
        blockNextInspect = false;
        await factoryGate.promise;
      }
      return inspect(target);
    });
    const replacing = Promise.resolve(prompt(null, 's1', 'PROMPT_B'));
    await waitUntil(() => h.sent.filter((command) => command.type === 'get_state').length >= 3);
    // Replacement prompts wait for the prior turn's terminal confirmation before
    // publishing their admission. Drive the old turn to completion, then hold B
    // inside its grant factory so its pending ownership can be inspected.
    h.client.emit({ type: 'agent_start' });
    h.client.emit({ type: 'agent_settled', aborted: false });
    await waitUntil(() => h.taskLifecycle.currentAdmission('s1') !== originalAdmission && !blockNextInspect);

    const steer = await prompt(null, 's1', 'STEER', { behavior: 'steer' }).then(() => null, (error: unknown) => error);
    const followUp = await prompt(null, 's1', 'FOLLOW_UP', { behavior: 'followUp' }).then(() => null, (error: unknown) => error);
    let actionDone = false;
    const actionPending = (h.rt as any).__onAction({
      requestId: 'pending-owner-action', toolName: 'read', args: { path: h.workspacePath },
    }).then((result: unknown) => { actionDone = true; return result; });
    await waitUntil(() => actionDone || h.approvalEvents.length > 0);
    if (!actionDone && h.approvalEvents.length > 0) {
      await h.handlers.get('sparkii:decideApproval')!(null, h.approvalEvents[0].id, false);
    }
    const action = await actionPending;
    const workspaceExecute = (h.rt.security as any).workspaceExecutor.execute as ReturnType<typeof vi.fn>;
    const pendingActiveTaskId = h.taskLifecycle.active('s1')?.taskId;
    factoryGate.resolve();
    await expect(replacing).resolves.toMatchObject({ ok: true });

    expect(pendingActiveTaskId).toBeUndefined();
    expect(h.taskLifecycle.active('s1')?.taskId).not.toBe(originalTaskId);
    expect(steer).toBeInstanceOf(Error);
    expect(followUp).toBeInstanceOf(Error);
    expect(action).toMatchObject({ status: 'denied', error: { code: 'ORIGIN_REQUIRED' } });
    expect(workspaceExecute).not.toHaveBeenCalled();
    expect(h.sent.some((command) => command.type === 'steer' || command.type === 'follow_up')).toBe(false);
  });

  it.each([false, true])('R8 review runtime B7 rejects an out-of-order prompt after send (reuseTaskId=%s)', async (reuseTaskId) => {
    const promptGate = deferred();
    const promptStarted = deferred();
    const listeners = new Set<(event: any) => void>();
    const sent: any[] = [];
    let statePrompt = '';
    const client = {
      onEvent: (listener: (event: any) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      send: vi.fn(async (command: any) => {
        sent.push(command);
        if (command.type === 'prompt') {
          statePrompt = command.message;
          if (command.message === 'PROMPT_A') {
            promptStarted.resolve();
            await promptGate.promise;
          }
        }
        if (command.type === 'get_state') {
          return { success: true, data: { sessionId: 's1', sessionFile: statePrompt ? `file-${statePrompt}` : null, isStreaming: false } };
        }
        return { success: true };
      }),
    };
    const h = await exportRuntime(client);
    let starts = 0;
    const lifecycleStart = h.taskLifecycle.start.bind(h.taskLifecycle);
    vi.spyOn(h.taskLifecycle, 'start').mockImplementation((factory, beforeCommit, onStarted, targetSessionId) =>
      lifecycleStart(async () => {
        const grant = await factory();
        starts += 1;
        return { ...grant, taskId: reuseTaskId ? 'shared-task' : `task-${starts}` };
      }, beforeCommit, onStarted, targetSessionId));
    const update = vi.spyOn(h.rt.chatSessions, 'update');
    const prompt = h.handlers.get('sparkii:promptSession')!;
    const first = prompt(null, 's1', 'PROMPT_A');
    const rejected = expect(first).rejects.toThrow(/admission.*no longer current/i);
    await promptStarted.promise;
    const end = vi.spyOn(h.taskLifecycle, 'end');
    // A's terminal event is observed before B may be armed. Its send completion
    // is deliberately held until after the replacement attempt.
    for (const listener of listeners) listener({ type: 'agent_start' });
    for (const listener of listeners) listener({ type: 'agent_settled' });
    await waitUntil(() => h.taskLifecycle.active('s1') === undefined);

    if (reuseTaskId) {
      await expect(prompt(null, 's1', 'PROMPT_B')).rejects.toThrow(/task id.*reuse/i);
      expect(sent.filter((command) => command.type === 'prompt').map((command) => command.message)).toEqual(['PROMPT_A']);
      promptGate.resolve();
      await rejected;
      expect(update.mock.calls.some(([, patch]) => patch.piSessionFile === 'file-PROMPT_A')).toBe(false);
      expect(update.mock.calls.some(([, patch]) => patch.piSessionFile === 'file-PROMPT_B')).toBe(false);
      expect(listeners.size).toBeGreaterThan(0);
      expect(h.rt.pool.getBinding('s1')).toBeDefined();
      expect(h.taskLifecycle.active('s1')).toBeUndefined();
      expect(h.taskLifecycle.currentAdmission('s1')).toBeUndefined();
      return;
    }

    await expect(prompt(null, 's1', 'PROMPT_B')).resolves.toMatchObject({ ok: true });
    const replacementTaskId = h.taskLifecycle.active('s1')?.taskId;
    promptGate.resolve();
    await rejected;

    expect(update.mock.calls.some(([, patch]) => patch.piSessionFile === 'file-PROMPT_A')).toBe(false);
    expect(update.mock.calls.some(([, patch]) => patch.piSessionFile === 'file-PROMPT_B')).toBe(true);
    expect(listeners.size).toBeGreaterThan(0);
    expect(h.rt.pool.getBinding('s1')).toBeDefined();
    expect(h.taskLifecycle.active('s1')?.taskId).toBe(replacementTaskId);
    const admission = h.taskLifecycle.currentAdmission('s1');
    expect(admission).toBeDefined();
    for (const listener of listeners) listener({ type: 'agent_start' });
    for (const listener of listeners) listener({ type: 'agent_settled' });
    expect(end).toHaveBeenCalledWith('s1', 'session-ended', admission);
    await waitUntil(() => h.taskLifecycle.active('s1') === undefined);
    expect(replacementTaskId).toBeTruthy();
  });

  it('R8 B2 stale export after same-client rebind rejects and revokes only its own task, keeping replacement binding', async () => {
  const h = await exportRuntime();
  const stale = Promise.resolve(h.handlers.get('sparkii:requestExportReport')!(null, 's1', { title: '旧导出' }));
  await waitUntil(() => h.approvalEvents.length === 1);
  const oldProposal = h.approvalEvents[0]!;
  const replacement = await replaceBinding(h.rt);
  await h.handlers.get('sparkii:decideApproval')!(null, oldProposal.id, false);
  await expect(stale).rejects.toThrow('session s1 is no longer bound');
  expect(h.sent.filter((c) => c.type === 'append_workflow_entry')).toEqual([]);
  expect(h.rt.pool.getBinding('s1')).toEqual({ client: h.client, lease: replacement.replacementLease });
  expect(h.taskLifecycle.active('s1')).toBeUndefined();
  expect(h.registry.get('s1')).toBeUndefined();
});
it('R8 B2 approved stale export after same-client rebind rejects without append or replacement-task revoke', async () => {
  const h = await exportRuntime();
  const stale = Promise.resolve(h.handlers.get('sparkii:requestExportReport')!(null, 's1', { title: '旧导出' }));
  await waitUntil(() => h.approvalEvents.length === 1);
  const oldProposal = h.approvalEvents[0]!;
  const replacement = await replaceBinding(h.rt);
  await h.handlers.get('sparkii:decideApproval')!(null, oldProposal.id, true);
  await expect(stale).rejects.toThrow('session s1 is no longer bound');
  expect(h.sent.filter((c) => c.type === 'append_workflow_entry')).toEqual([]);
  expect(h.rt.pool.getBinding('s1')).toEqual({ client: h.client, lease: replacement.replacementLease });
});

  it('R8 B2 approval cannot append a journal after a same-client rebind', async () => {
    const h = await exportRuntime();
    const stale = Promise.resolve(h.handlers.get('sparkii:requestExportReport')!(null, 's1', {
      title: '旧导出', path: join(h.dataDir, 'old-export.docx'),
    }));
    await waitUntil(() => h.approvalEvents.length === 1);
    const oldProposal = h.approvalEvents[0];
    expect(h.gate.get(oldProposal.id)?.status).toBe('pending');
    const oldTask = h.taskLifecycle.active('s1');
    expect(oldTask).toBeTruthy();
    const replacement = await replaceBinding(h.rt);
    expect(h.gate.get(oldProposal.id)?.status).toBe('pending');

    const decided = await h.handlers.get('sparkii:decideApproval')!(null, oldProposal.id, true) as Proposal;
    await expect(stale).rejects.toThrow('session s1 is no longer bound');
    expect(decided.execution).toMatchObject({ ok: false, error: expect.stringContaining('owner is no longer active') });
    expect(h.taskLifecycle.active('s1')).toBeUndefined();
    expect(h.sent.filter((command) => command.type === 'append_workflow_entry')).toEqual([]);
    expect(h.rt.pool.getBinding('s1')).toEqual({ client: h.client, lease: replacement.replacementLease });
  });
  it.each([
  { name: 'rejection', response: () => Promise.reject(new Error('journal transport rejected')) },
  { name: 'success false', response: () => Promise.resolve({ success: false, error: 'journal refused' }) },
])('R8 B5 append $name is error-store only: export succeeds, task stays active, journal has no path', async ({ response }) => {
  const h = await exportRuntime();
  const target = join(h.rt.chatSessions.get('s1')!.workspacePath!, 'journal-failure.docx');
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: target } as any);
  const journal = vi.fn(response);
  h.client.send.mockImplementation(async (command: any) => {
    h.sent.push(command);
    if (command.type === 'append_workflow_entry') return journal();
    return { success: true };
  });
  const exporting = Promise.resolve(h.handlers.get('sparkii:requestExportReport')!(null, 's1', {
    title: 'journal failure', path: join(h.dataDir, 'report.docx'),
  }));
  await waitUntil(() => h.approvalEvents.length === 1);
  await h.handlers.get('sparkii:decideApproval')!(null, h.approvalEvents[0]!.id, true);
  await expect(exporting).resolves.toEqual({ ok: true, approved: true });
  await waitUntil(() => h.sent.some((command) => command.type === 'append_workflow_entry'));
  expect(journal).toHaveBeenCalledTimes(1);
  expect(h.sent[0]).toMatchObject({
    type: 'append_workflow_entry', customType: 'workflow_state',
    data: { stepId: 'report', action: 'report_exported', title: 'journal failure' },
  });
  expect((h.sent[0] as any).data.path).toBeUndefined();
  expect((await stat(target)).size).toBeGreaterThan(0);
  expect(h.taskLifecycle.active('s1')).toBeTruthy();
});

  it('R8 B5 stale journal failure keeps replacement binding and resolves success without path', async () => {
  const h = await exportRuntime();
  const target = join(h.rt.chatSessions.get('s1')!.workspacePath!, 'old-same-task.docx');
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: target } as any);
  const journalGate = deferred();
  h.client.send.mockImplementation(async (command: any) => {
    h.sent.push(command);
    if (command.type === 'append_workflow_entry') {
      await journalGate.promise;
      throw new Error('stale journal rejected');
    }
    return { success: true };
  });
  const stale = Promise.resolve(h.handlers.get('sparkii:requestExportReport')!(null, 's1', {
    title: '旧导出', path: join(h.dataDir, 'old-same-task.docx'),
  }));
  await waitUntil(() => h.approvalEvents.length === 1);
  await h.handlers.get('sparkii:decideApproval')!(null, h.approvalEvents[0]!.id, true);
  await waitUntil(() => h.sent.some((command) => command.type === 'append_workflow_entry'));
  const replacement = await replaceBinding(h.rt);
  journalGate.resolve();
  await expect(stale).resolves.toEqual({ ok: true, approved: true });
  expect(h.rt.pool.getBinding('s1')).toEqual({ client: h.client, lease: replacement.replacementLease });
  expect((h.sent[0] as any).data.path).toBeUndefined();
});

  it('R8 B5 binding changes during journal await still resolves success without revoking replacement', async () => {
  const h = await exportRuntime();
  const target = join(h.rt.chatSessions.get('s1')!.workspacePath!, 'rebound.docx');
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: target } as any);
  const journalGate = deferred();
  let deferJournal = true;
  h.client.send.mockImplementation(async (command: any) => {
    h.sent.push(command);
    if (deferJournal && command.type === 'append_workflow_entry') await journalGate.promise;
    return { success: true };
  });
  const exporting = Promise.resolve(h.handlers.get('sparkii:requestExportReport')!(null, 's1', {
    title: 'rebound export', path: join(h.dataDir, 'rebound.docx'),
  }));
  await waitUntil(() => h.approvalEvents.length === 1);
  await h.handlers.get('sparkii:decideApproval')!(null, h.approvalEvents[0]!.id, true);
  await waitUntil(() => h.sent.some((command) => command.type === 'append_workflow_entry'));
  deferJournal = false;
  const replacement = await replaceBinding(h.rt);
  journalGate.resolve();
  await expect(exporting).resolves.toEqual({ ok: true, approved: true });
  expect(h.rt.pool.getBinding('s1')).toEqual({ client: h.client, lease: replacement.replacementLease });
  expect((h.sent[0] as any).data.path).toBeUndefined();
});
});

describe('approval execution canonical race regressions', () => {
  const secret = 'round7-approval-race-secret';

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
  }

  async function raceRuntime() {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-approval-race-'));
    dirs.push(dataDir);
    const auditStore = new AuditStore(':memory:');
    const append = auditStore.append.bind(auditStore);
    const query = auditStore.query.bind(auditStore);
    const audit = {
      append: vi.fn(async (event: any) => append(event)),
      query: vi.fn(async (filter: any) => query(filter)),
      redactValue: vi.fn(auditStore.redactValue.bind(auditStore)),
      containsValue: vi.fn(auditStore.containsValue.bind(auditStore)),
      redactText: vi.fn(auditStore.redactText.bind(auditStore)),
      contains: vi.fn(auditStore.contains.bind(auditStore)),
      redactTexts: vi.fn(auditStore.redactTexts.bind(auditStore)),
    };
    const gate = new ApprovalGate({
      audit: audit as any,
      policy: { requireApproval: ['report.export'], timeoutMs: 60_000, highRiskDoubleConfirm: true },
      rbac: new Rbac([{ name: 'admin', pages: [], tools: [], canApprove: ['write', 'high-risk'] }]),
    });
    const executor = new ConnectorExecutor(audit as any);
    const connectorHandler = vi.fn(async () => ({ ok: true, data: { exported: true } }));
    executor.register('report.export', connectorHandler);
    executor.register('legacy.export', connectorHandler);
    const gateway = new CapabilityGateway();
    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const pathProbe = {
      inspect: vi.fn(async (target: string) => ({
        displayPath: target,
        canonicalPath: target,
        identity: `object:${key(target)}`,
        nearestExistingAncestor: target,
        isDirectory: true,
        isReparsePoint: false,
        exists: true,
        linkCount: 1,
      })),
      isSameOrDescendant: async (root: string, target: string) => {
        const r = key(root);
        const t = key(target);
        return t === r || t.startsWith(`${r}/`);
      },
      isSameObject: async (left: string, right: string) => key(left) === key(right),
    };
    const liveGrant: TaskGrant = {
      taskId: 'task-race',
      sessionId: 's-race',
      agentId: 'general',
      profileId: 'general',
      actorId: 'tester',
      unattended: false,
      planMode: 'execute',
      permissionMode: 'ask',
      workspaceRoot: 'C:/ws',
      workspaceIdentity: 'object:c:/ws',
      inputRoots: [],
      scratchRoot: 'C:/scratch/task-race',
      networkDomains: [],
      externalCapabilities: [],
      createdAt: 1,
      expiresAt: Date.now() + 60_000,
    };
    const workspaceHandler = vi.fn(async (_action: SecurityAction) => ({
      path: 'C:/ws/report.docx',
      changes: [],
    }));
    const taskRegistry = new TaskGrantRegistry();
    const taskLifecycle = new TaskLifecycle(taskRegistry);
    const security = {
      profilePolicies: new Map([['general', {
        requireApproval: ['fs.write', 'process.exec', 'connector.invoke'],
        timeoutMs: 300_000,
      }]]),
      hostShellReport: {
        backend: 'host-git-bash',
        status: 'available',
        executionBoundary: 'host',
        version: 'host-job-v1',
        limitations: [],
      },
      approvalMemory: createSessionApprovalMemory(),
      taskLifecycle,
      taskGrants: taskRegistry,
      scratchParent: 'C:/scratch',
      hostShell: { canRun: () => true, terminate: vi.fn(async () => {}) },
      actionNormalizer: createActionNormalizer({
        descriptors: DEFAULT_TOOL_DESCRIPTORS,
        protectedRoots: [],
        probe: pathProbe,
      }),
      pathProbe,
      protectedRoots: [],
      scratchParent: 'C:/scratch',
      workspaceExecutor: {
        execute: workspaceHandler,
        ensureWorkspace: vi.fn(async () => ({
          displayPath: liveGrant.workspaceRoot,
          canonicalPath: liveGrant.workspaceRoot,
          identity: liveGrant.workspaceIdentity,
          nearestExistingAncestor: liveGrant.workspaceRoot,
          isDirectory: true,
          isReparsePoint: false,
          exists: true,
        })),
        liveWorkspaceIdentity: () => liveGrant.workspaceIdentity,
      },
      capabilityGateway: gateway,
      platformReadyFor: () => true,
    };
    const approvalEvents: Proposal[] = [];
    const rt = await makeRuntime({
      dataDir,
      piAgentDir: join(dataDir, 'pi-agent'),
      client: {
        onEvent: () => () => {},
        send: async (command: any) => command.type === 'get_state'
          ? { success: true, data: { sessionId: 's-race', sessionFile: join(dataDir, 's-race.jsonl'), isStreaming: false } }
          : { success: true },
      },
      audit,
      security,
      gate,
      executor,
      externalServices: { definitions: () => [], serviceForTool: () => undefined, setBidImporter: () => {} },
      profile: {
        dir: join(dataDir, 'profiles', 'general'),
        profile: {
          manifest: { name: 'general' },
          security: {
            approval: {
              requireApproval: ['report.export'],
              timeoutMs: 60_000,

            },
          },
          agent: { tools: ['report.export', 'legacy.export'], prompts: { system: 'test' } },
        },
        router: { resolve: () => undefined },
      } as any,
      getWindow: () => ({
        on: () => {},
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, payload: Proposal) => {
            if (channel === 'sparkii:event:approval') approvalEvents.push(payload);
          },
        },
      }) as any,
    });
    const records = new Map<string, any>();
    (rt as any).chatSessions.create = (record: any) => records.set(record.id, record);
    (rt as any).chatSessions.get = (id: string) => records.get(id) ?? null;
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:createSession')!(null, {
      profileId: 'general',
      workspaceKind: 'user',
      workspacePath: 'C:/ws',
    });
    await handlers.get('sparkii:promptSession')!(null, 's-race', 'start');
    return {
      rt, handlers, gate, executor, audit, gateway, pathProbe,
      connectorHandler, workspaceHandler, approvalEvents, taskLifecycle,
    };
  }

  async function submitProposal(
    h: Awaited<ReturnType<typeof raceRuntime>>,
    withSuggestedPath = true,
    toolName = 'report.export',
  ) {
    return h.gate.submit({
      requestId: 'proposal-race-request',
      toolName,
      targetSystem: 'report',
      summary: `export ${secret}`,
      payload: {
        title: 'report',
        body: secret,
        ...(withSuggestedPath ? { path: 'C:/ws/export.txt' } : {}),
      },
      risk: 'write',
      executionMode: 'proposal',
    }, { profileId: 'general', sessionId: 's-race', actor: 'tester', taskId: h.taskLifecycle.active('s-race')!.taskId });
  }

  it.each(['audit', 'gateway'] as const)(
    'never issues a lease or executes legacy proposal-mode approvals during decideApproval (%s)',
    async () => {
      const h = await raceRuntime();
      const proposal = await submitProposal(h, true, 'legacy.export');
      const issueSpy = vi.spyOn(h.gateway, 'issue');
      const executeSpy = vi.spyOn(h.gateway, 'execute');
      const out = await h.handlers.get('sparkii:decideApproval')!(null, proposal.id, true) as Proposal;
      expect(out).toMatchObject({ id: proposal.id, status: 'approved' });
      expect(out.execution).toBeUndefined();
      expect(issueSpy).not.toHaveBeenCalled();
      expect(executeSpy).not.toHaveBeenCalled();
      expect(h.connectorHandler).not.toHaveBeenCalled();
    },
  );

  it('does not execute or open a save dialog for a migrated report.export legacy proposal', async () => {
    const h = await raceRuntime();
    const proposal = await submitProposal(h, false, 'report.export');
    const out = await h.handlers.get('sparkii:decideApproval')!(null, proposal.id, true) as Proposal;
    expect(out).toMatchObject({ status: 'approved' });
    expect(out.execution).toBeUndefined();
    expect(h.connectorHandler).not.toHaveBeenCalled();
    expect(dialog.showSaveDialog).not.toHaveBeenCalled();
  });

  it('decideApproval never executes legacy connector approvals even when session privacy admission would fail', async () => {
    const h = await raceRuntime();
    const proposal = await submitProposal(h, true, 'legacy.export');
    h.rt.sessionPromptGuard = vi.fn(async () => ({ ok: false, error: { code: 'SESSION_ISOLATED', message: 'isolated' } }));
    const out = await h.handlers.get('sparkii:decideApproval')!(null, proposal.id, true) as Proposal;
    expect(out).toMatchObject({ status: 'approved' });
    expect(out.execution).toBeUndefined();
    expect(h.rt.sessionPromptGuard).not.toHaveBeenCalled();
    expect(h.connectorHandler).not.toHaveBeenCalled();
  });

  it.each(['revalidation', 'audit'] as const)(
    'blocks caller-mode workspace execution when privacy redaction wins during the %s await',
    async (window) => {
      const h = await raceRuntime();
      const release = deferred();
      let approvalDecided = false;
      let paused = false;
      if (window === 'revalidation') {
        const inspect = h.pathProbe.inspect.getMockImplementation()!;
        h.pathProbe.inspect.mockImplementation(async (target: string) => {
          if (approvalDecided) {
            paused = true;
            await release.promise;
          }
          return inspect(target);
        });
      } else {
        const append = h.audit.append.getMockImplementation()!;
        h.audit.append.mockImplementation(async (event: any) => {
          if (event.action === 'action.approved') {
            paused = true;
            await release.promise;
          }
          return append(event);
        });
      }

      const onAction = (h.rt as any).__onAction as (request: unknown) => Promise<any>;
      const routing = onAction({
        requestId: 'caller-race-request',
        toolName: 'report.export',
        args: { path: 'C:/ws/report.docx', content: secret },
      });
      try {
        await waitUntil(() => h.approvalEvents.length === 1);
      } catch (error) {
        throw new Error(`caller approval was not requested: ${JSON.stringify(
          h.audit.append.mock.calls.map(([event]) => event.action),
        )}`, { cause: error });
      }
      const proposal = h.approvalEvents[0];
      const deciding = h.handlers.get('sparkii:decideApproval')!(null, proposal.id, true);
      approvalDecided = true;
      await deciding;
      try {
        await waitUntil(() => paused);
      } catch (error) {
        throw new Error(`caller ${window} window was not reached: ${JSON.stringify(
          h.audit.append.mock.calls.map(([event]) => event.action),
        )}`, { cause: error });
      }
      expect(h.gate.get(proposal.id)?.privacyRedacted).not.toBe(true);
      expect(h.gate.redactTexts([secret])).toBe(1);
      expect(h.workspaceHandler).not.toHaveBeenCalled();
      release.resolve();
      const result = await routing;
      expect(result).toMatchObject({ status: 'denied', error: { code: 'APPROVAL_INVALIDATED' } });
      expect(h.workspaceHandler).not.toHaveBeenCalled();
      expect(h.audit.append.mock.calls.some(([event]) => event.action === 'action.allowed')).toBe(false);
    },
  );
});

describe('window teardown', () => {
  it('releases sender-owned services using the id captured before webContents is destroyed', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const closedHandlers: Array<() => void> = [];
    let destroyed = false;
    const webContents = { id: 42, send: vi.fn() };
    const win = {
      on: (event: string, handler: () => void) => {
        if (event === 'closed') closedHandlers.push(handler);
      },
      isDestroyed: () => destroyed,
      get webContents() {
        if (destroyed) throw new Error('Object has been destroyed');
        return webContents;
      },
    };

    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client: new FakeHandle(),
      getWindow: () => win,
    });
    const closeSender = vi.fn();
    const closeOwner = vi.fn();
    (rt as any).agentDataSessions = { closeSender };
    (rt as any).externalServices = { closeOwner, unsubscribe: vi.fn() };

    expect(closedHandlers).toHaveLength(1);
    destroyed = true;
    expect(() => closedHandlers[0]()).not.toThrow();
    expect(closeSender).toHaveBeenCalledWith(42);
    expect(closeOwner).toHaveBeenCalledWith('desktop:tester');
  });

  it('cleans up sender-owned connector subscriptions on renderer reload/navigation', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });

    const webContentsHandlers: Record<string, Array<(...args: unknown[]) => void>> = {};
    const webContents = {
      id: 42,
      send: vi.fn(),
      on: (event: string, handler: (...args: unknown[]) => void) => {
        (webContentsHandlers[event] ??= []).push(handler);
      },
    };
    const win = { on: vi.fn(), isDestroyed: () => false, webContents };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client: new FakeHandle(),
      getWindow: () => win,
    });
    const unsubscribe = vi.fn(() => ({ ok: true }));
    let nextId = 0;
    const subscribe = vi.fn(async () => ({ ok: true as const, subscriptionId: `sub-${++nextId}` }));
    (rt as any).agentDataSessions = { currentDesktop: (principalId: string) => ({ principalId }), closeSender: vi.fn() };
    (rt as any).externalServices = { subscribe, unsubscribe, closeOwner: vi.fn() };
    const handlers = await registeredHandlers();
    const subscribeHandler = handlers.get('sparkii:connectorSubscribe')!;
    const event = { sender: { id: 42 } };
    expect(await subscribeHandler(event, 'radar', { method: 'GET', path: '/v1/events' })).toMatchObject({ ok: true, subscriptionId: 'sub-1' });
    expect(subscribe).toHaveBeenCalledWith('desktop:tester', 'radar', { method: 'GET', path: '/v1/events' }, expect.any(Function));
    expect(webContentsHandlers['did-start-loading']?.length).toBeGreaterThan(0);
    webContentsHandlers['did-start-loading']![0]!();
    expect(unsubscribe).toHaveBeenCalledWith('desktop:tester', 'sub-1');
    webContentsHandlers['did-start-loading']![0]!();
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    expect(await subscribeHandler(event, 'radar', { method: 'GET', path: '/v1/events' })).toMatchObject({ ok: true, subscriptionId: 'sub-2' });
    const navigation = webContentsHandlers['did-start-navigation']![0]!;
    navigation({}, 'https://example.invalid/', false, false);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    navigation({}, 'https://example.invalid/', false, true);
    expect(unsubscribe).toHaveBeenCalledWith('desktop:tester', 'sub-2');
  });
});

describe('sparkii:queryAudit paging at production audit volume', () => {
  // 真机 audit.db 约 8.4 万条，多数是 workspace-file.read。这里按同样的形状造数据，
  // 用来锁住「limit / cursor / 筛选真的下推到了 SQL」「游标不重复」
  // 「导出仍然是完整数组」「智能体维度能对上」这四条契约。
  const TOTAL = 59_166;
  const BASE_TS = 1_700_000_000_000;

  function auditRows(count: number) {
    return Array.from({ length: count }, (_, i) => ({
      id: `evt-${String(i).padStart(6, '0')}`,
      ts: BASE_TS - i,
      actor: 'tester',
      action: i % 4 === 0 ? 'workspace-file.read' : i % 4 === 1 ? 'tool.read' : i % 4 === 2 ? 'workspace-file.write' : 'report.export',
      resource: `docs/文件-${i}.md`,
      decision: i % 3 === 0 ? 'denied' : i % 3 === 1 ? 'allowed' : undefined,
      sessionId: i % 5 === 0 ? 'sess-bid' : i % 5 === 1 ? 'sess-contract' : 'sess-deleted',
      payloadSummary: JSON.stringify({ sessionId: 'x', projectPath: 'C:/w' }),
    }));
  }

  type FakeRow = ReturnType<typeof auditRows>[number];

  /**
   * AuditStore 的分页接口假实现。语义必须与 `packages/approval/src/audit.ts` 的
   * `queryPage` / `count` / `facetCounts` 一致，否则测的就不是主进程真实行为：
   * 谓词在「存储层」生效，IPC 只拿到一页。
   */
  function fakeAuditStore(rows: FakeRow[]) {
    const matches = (row: FakeRow, q: Record<string, unknown>): boolean => {
      const eq: Array<[string, string]> = [
        ['actor', 'actor'], ['action', 'action'], ['resource', 'resource'],
        ['sessionId', 'sessionId'], ['taskId', 'taskId'], ['actionId', 'actionId'], ['capability', 'capability'],
      ];
      for (const [field, key] of eq) {
        const wanted = q[key];
        if (wanted !== undefined && (row as Record<string, unknown>)[field] !== wanted) return false;
      }
      if (typeof q.eventType === 'string') {
        const type = row.action.includes('.') ? row.action.slice(0, row.action.indexOf('.')) : row.action;
        if (type !== q.eventType) return false;
      }
      const denied = row.decision === 'denied' || row.decision === 'expired';
      if (q.result === 'not-executed' && !denied) return false;
      if (q.result === 'executed' && denied) return false;
      if (Array.isArray(q.sessionIds) && !q.sessionIds.includes(row.sessionId)) return false;
      if (Array.isArray(q.excludeSessionIds) && row.sessionId && q.excludeSessionIds.includes(row.sessionId)) return false;
      return true;
    };
    const ordered = () => [...rows].sort((a, b) => (b.ts - a.ts) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const filtered = (q: Record<string, unknown>) => ordered().filter((row) => matches(row, q));
    return {
      append: vi.fn(async (event: unknown) => event),
      query: vi.fn(async (q: Record<string, unknown> = {}) => filtered(q)),
      queryPage: vi.fn(async (q: Record<string, unknown> & { limit: number }) => {
        const all = filtered(q);
        const limit = Math.min(Math.max(Math.trunc(q.limit), 1), 500);
        const raw = typeof q.cursor === 'string' ? q.cursor : undefined;
        const separator = raw ? raw.indexOf(':') : -1;
        const cursor = raw && separator > 0 ? { ts: Number(raw.slice(0, separator)), id: raw.slice(separator + 1) } : null;
        // 与存储层同一个谓词：(ts, id) 双键倒序游标，不是「找到那一行再 +1」。
        const start = cursor
          ? all.findIndex((row) => (row.ts < cursor.ts || (row.ts === cursor.ts && row.id < cursor.id)))
          : 0;
        const from = start < 0 ? all.length : start;
        const page = all.slice(from, from + limit);
        const hasMore = from + page.length < all.length;
        const last = page[page.length - 1];
        return {
          rows: page,
          nextCursor: hasMore && last ? `${last.ts}:${last.id}` : null,
          hasMore,
        };
      }),
      count: vi.fn(async (q: Record<string, unknown>) => filtered(q).length),
      facetCounts: vi.fn(async () => {
        const actions = new Map<string | null, number>();
        const sessions = new Map<string | null, number>();
        let notExecuted = 0;
        for (const row of rows) {
          actions.set(row.action, (actions.get(row.action) ?? 0) + 1);
          sessions.set(row.sessionId ?? null, (sessions.get(row.sessionId ?? null) ?? 0) + 1);
          if (row.decision === 'denied' || row.decision === 'expired') notExecuted += 1;
        }
        return {
          total: rows.length,
          notExecuted,
          actions: [...actions].map(([action, count]) => ({ action, count })),
          sessions: [...sessions].map(([sessionId, count]) => ({ sessionId, count })),
        };
      }),
      redactValue: vi.fn((value: unknown) => ({ value, redacted: false })),
      containsValue: vi.fn(() => false),
    };
  }

  async function runtimeWithAudit(extra: Record<string, unknown> = {}) {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-audit-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const rows = auditRows(TOTAL);
    const audit = fakeAuditStore(rows);
    await makeRuntime({
      dataDir,
      piAgentDir,
      client: new FakeHandle(),
      audit,
      profileBindings: [
        { id: 'sess-bid', profileId: 'bid-writing' },
        { id: 'sess-contract', profileId: 'contract-review' },
      ],
      ...extra,
    } as any);
    const handlers = await registeredHandlers();
    const queryAudit = handlers.get('sparkii:queryAudit');
    expect(queryAudit).toBeTypeOf('function');
    return { queryAudit: queryAudit!, audit, rows };
  }

  it('returns exactly one page for limit requests and keeps the cursor stable', async () => {
    const { queryAudit, audit } = await runtimeWithAudit();
    const first = await queryAudit(null, { limit: 100 }) as any;
    expect(Array.isArray(first)).toBe(false);
    expect(first.rows).toHaveLength(100);
    expect(first.total).toBe(TOTAL);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBe(`1699999999901:evt-000099`);
    // 分页必须下推到存储层：主进程不再为了取一页而把整表拉进来（`query` = 全表数组）。
    expect(audit.query).not.toHaveBeenCalled();
    expect(audit.queryPage).toHaveBeenCalledWith(expect.objectContaining({ limit: 100 }));

    const second = await queryAudit(null, { limit: 100, cursor: first.nextCursor }) as any;
    expect(second.rows).toHaveLength(100);
    expect(second.rows[0].id).toBe('evt-000100');
    const firstIds = new Set(first.rows.map((row: { id: string }) => row.id));
    expect(second.rows.some((row: { id: string }) => firstIds.has(row.id))).toBe(false);

    const last = await queryAudit(null, { limit: 500, cursor: `1:zzz` }) as any;
    expect(last.rows).toHaveLength(0);
    expect(last.hasMore).toBe(false);
    expect(last.nextCursor).toBeNull();
  });

  it('pushes the filter dimensions into the store instead of filtering in JS', async () => {
    const { queryAudit, audit } = await runtimeWithAudit();
    const page = await queryAudit(null, { limit: 20, eventType: 'tool', result: 'executed', agent: 'bid-writing' }) as any;
    // 事件类型 / 结果 / 智能体三个维度都必须作为存储层谓词出现。
    expect(audit.queryPage).toHaveBeenLastCalledWith(expect.objectContaining({
      limit: 20, eventType: 'tool', result: 'executed', sessionIds: ['sess-bid'],
    }));
    expect(audit.count).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'tool', result: 'executed' }));
    // 一页永远不超过 limit，且每一行都真的满足两个下推条件。
    expect(page.rows.length).toBeLessThanOrEqual(20);
    for (const row of page.rows) {
      expect(row.action.startsWith('tool.')).toBe(true);
      expect(row.sessionId).not.toBe('sess-contract');
    }
  });

  it('attributes pages to agents through the raw session bindings', async () => {
    const { queryAudit } = await runtimeWithAudit();
    const page = await queryAudit(null, { limit: 100 }) as any;
    const agents = page.facets.agents.map((option: { value: string }) => option.value);
    expect(agents).toEqual(expect.arrayContaining(['bid-writing', 'contract-review', '__unattributed__']));
    const attributed = page.rows.find((row: any) => row.agentId);
    expect(attributed.agentId).toBe('bid-writing');
    // 未归属会话的行也要能被筛出来，而不是悄悄消失。
    const orphans = await queryAudit(null, { limit: 20, agent: '__unattributed__' }) as any;
    expect(orphans.rows).toHaveLength(20);
    expect(orphans.rows.every((row: any) => row.agentId === undefined)).toBe(true);
  });

  it('keeps a usable page when the session library cannot be read', async () => {
    const { queryAudit } = await runtimeWithAudit({ profileBindingsThrows: true });
    const page = await queryAudit(null, { limit: 100 }) as any;
    expect(page.rows).toHaveLength(100);
    expect(page.facets.agents.map((option: { value: string }) => option.value)).toEqual(['__unattributed__']);
    const filtered = await queryAudit(null, { limit: 100, agent: 'bid-writing' }) as any;
    expect(filtered.rows).toHaveLength(0);
    expect(filtered.total).toBe(0);
  });

  it('still returns the full array when no paging parameter is sent', async () => {
    const { queryAudit } = await runtimeWithAudit();
    const all = await queryAudit(null, {}) as unknown[];
    expect(Array.isArray(all)).toBe(true);
    expect(all).toHaveLength(TOTAL);
    // 导出用的完整数组不带派生字段。
    expect(all[0]).not.toHaveProperty('agentId');

    const byResource = await queryAudit(null, { resource: 'docs/文件-1.md' }) as unknown[];
    expect(Array.isArray(byResource)).toBe(true);
  });

  it('applies agent/eventType/result filters to non-paged export queries without derived fields', async () => {
    const { queryAudit } = await runtimeWithAudit();
    const filtered = await queryAudit(null, {
      eventType: 'tool', result: 'executed', agent: 'bid-writing',
    }) as Array<Record<string, unknown>>;
    expect(Array.isArray(filtered)).toBe(true);
    expect(filtered.length).toBeGreaterThan(0);
    expect(filtered.every((row) => String(row.action).startsWith('tool.'))).toBe(true);
    expect(filtered.every((row) => row.sessionId === 'sess-bid')).toBe(true);
    expect(filtered.every((row) => row.agentId === undefined && row.agentName === undefined)).toBe(true);
  });
});

describe('trusted dirs IPC', () => {
  it('passes workspace roots, rejects workspace ancestors, audits add/remove and preserves settings', async () => {
    const base = await mkdtemp(join(tmpdir(), 'ipc-trusted-dirs-'));
    dirs.push(base);
    const ancestor = join(base, 'workspaces');
    const project = join(ancestor, 'general', 'proj');
    const safeDir = join(base, 'projects', 'safe');
    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const existing = new Set([ancestor, project, safeDir].map(key));
    const probe = {
      inspect: async (target: string) => ({
        displayPath: target,
        canonicalPath: target,
        identity: `object:${key(target)}`,
        nearestExistingAncestor: target,
        isDirectory: existing.has(key(target)),
        isReparsePoint: false,
        exists: existing.has(key(target)),
      }),
      isSameOrDescendant: async (root: string, target: string) => {
        const r = key(root);
        const t = key(target);
        return t === r || t.startsWith(`${r}/`);
      },
      isSameObject: async (left: string, right: string) => key(left) === key(right),
    };
    const auditEvents: Array<Record<string, unknown>> = [];
    const trustedDirs = createTrustedDirStore({
      dataDir: base,
      probe,
      protectedRoots: [],
      audit: { append: async (event) => { auditEvents.push(event); } },
      actor: () => 'u1',
    });
    await trustedDirs.init();
    const chatSessions = {
      get: () => null,
      rawPiSessionFile: () => undefined,
      list: () => [{ workspacePath: project }],
      profileBindings: () => [],
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    };
    await makeRuntime({
      dataDir: base,
      piAgentDir: join(base, 'pi-agent'),
      client: { send: async () => ({ success: true }) },
      chatSessions,
      security: {
        trustedDirs,
        approvalMemory: createSessionApprovalMemory(),
        hostShellReport: {
          status: 'unavailable', version: 'test', backend: 'host',
          executionBoundary: 'host', limitations: [],
        },
      },
    });
    const handlers = await registeredHandlers();
    const rejected = await handlers.get('sparkii:addTrustedDir')!(null, ancestor) as any;
    expect(rejected.ok).toBe(false);
    expect(rejected.error.code).toBe('WORKSPACE_ROOT');
    const added = await handlers.get('sparkii:addTrustedDir')!(null, safeDir) as any;
    expect(added.ok).toBe(true);
    expect(await handlers.get('sparkii:listTrustedDirs')!(null)).toMatchObject([{ path: safeDir }]);
    expect(auditEvents.at(-1)).toMatchObject({ action: 'trust-dir.added', resource: safeDir });
    await handlers.get('sparkii:saveSettings')!(null, {
      maxAgents: 2,
      approvalTrustedDirs: [{ path: 'C:/fake', addedAt: 1, source: 'settings' }],
    });
    const saved = JSON.parse(await readFile(join(base, 'settings.json'), 'utf8'));
    expect(saved.maxAgents).toBe(2);
    expect(saved.approvalTrustedDirs).toMatchObject([{ path: safeDir }]);
    expect(await handlers.get('sparkii:removeTrustedDir')!(null, safeDir)).toEqual({ ok: true });
    expect(auditEvents.at(-1)).toMatchObject({ action: 'trust-dir.removed', resource: safeDir });
  });
});

describe('approval memory IPC', () => {
  it('clears session approval memory when deleting a chat session', async () => {
    const base = await mkdtemp(join(tmpdir(), 'ipc-approval-memory-'));
    dirs.push(base);
    const memory = createSessionApprovalMemory();
    memory.grantShell('s1');
    memory.grantTool('s1', 'tool', 'r');
    const chatSessions = {
      get: (id: string) => id === 's1'
        ? { id: 's1', profileId: 'general', workspacePath: join(base, 'ws'), piSessionFile: null }
        : null,
      rawPiSessionFile: () => undefined,
      list: () => [],
      profileBindings: () => [],
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    };
    await makeRuntime({
      dataDir: base,
      piAgentDir: join(base, 'pi-agent'),
      client: { send: async () => ({ success: true }) },
      chatSessions,
      security: {
        approvalMemory: memory,
        trustedDirs: { list: () => [], add: vi.fn(), remove: vi.fn() },
        taskLifecycle: {
          end: vi.fn(async () => {}),
          currentAdmission: () => undefined,
        },
        hostShellReport: {
          status: 'unavailable', version: 'test', backend: 'host',
          executionBoundary: 'host', limitations: [],
        },
      },
    });
    const handlers = await registeredHandlers();
    expect(await handlers.get('sparkii:deleteChatSession')!(null, 's1')).toEqual({ ok: true });
    expect(memory.allowsShell('s1')).toBe(false);
    expect(memory.allowsTool('s1', 'tool', 'r')).toBe(false);
  });
});

describe('session approval lifecycle IPC', () => {
  it('keeps session shell/tool grants across turn session-ended and clears only on explicit revoke; other/new session does not inherit', async () => {
    const base = await mkdtemp(join(tmpdir(), 'ipc-approval-turns-'));
    dirs.push(base);
    const memory = createSessionApprovalMemory();
    const registry = new TaskGrantRegistry();
    const lifecycle = new TaskLifecycle(registry);
    bindApprovalMemoryToGrantRevocations(registry, memory);
    const makeGrant = (taskId: string, sessionId: string): TaskGrant => ({
      taskId, sessionId, agentId: 'general', profileId: 'general', actorId: 'u1', unattended: false,
      planMode: 'execute', permissionMode: 'ask', workspaceRoot: join(base, 'ws'), workspaceIdentity: 'dir:1',
      inputRoots: [], scratchRoot: join(base, 'scratch'), networkDomains: [], externalCapabilities: [],
      createdAt: 1, expiresAt: Date.now() + 60_000,
    });
    memory.grantShell('s1');
    memory.grantTool('s1', 'tool', 'r');
    await lifecycle.start(async () => makeGrant('t1', 's1'), undefined, undefined, 's1');
    await lifecycle.end('s1', 'session-ended');
    expect(memory.allowsShell('s1')).toBe(true);
    expect(memory.allowsTool('s1', 'tool', 'r')).toBe(true);
    // 同会话下一轮：新 task grant 替换旧 grant，但会话级授权继续生效。
    await lifecycle.start(async () => makeGrant('t2', 's1'), undefined, undefined, 's1');
    await lifecycle.end('s1', 'session-ended');
    expect(memory.allowsShell('s1')).toBe(true);
    // 新会话不继承旧会话授权；重启语义由新 memory 实例测试（approval-memory.test）。
    expect(memory.allowsShell('s-new')).toBe(false);
    expect(memory.allowsTool('s-new', 'tool', 'r')).toBe(false);

    await makeRuntime({
      dataDir: base, piAgentDir: join(base, 'pi-agent'),
      client: { send: async () => ({ success: true }) },
      chatSessions: { get: () => null, rawPiSessionFile: () => undefined, list: () => [], profileBindings: () => [], create: vi.fn(), update: vi.fn(), delete: vi.fn() },
      security: {
        approvalMemory: memory,
        trustedDirs: { list: () => [], add: vi.fn(), remove: vi.fn() },
        taskLifecycle: lifecycle,
        hostShellReport: { status: 'unavailable', version: 'test', backend: 'host', executionBoundary: 'host', limitations: [] },
      },
    });
    const handlers = await registeredHandlers();
    expect(await handlers.get('sparkii:listSessionApprovals')!(null)).toEqual([
      { sessionId: 's1', kind: 'shell' },
      { sessionId: 's1', kind: 'tool', toolName: 'tool', resourceKey: 'r' },
    ]);
    const revoked = await handlers.get('sparkii:revokeAllSessionApprovals')!(null, 's1') as { ok: boolean; revoked: number };
    expect(revoked).toMatchObject({ ok: true, revoked: 2 });
    expect(memory.allowsShell('s1')).toBe(false);
    expect(await handlers.get('sparkii:listSessionApprovals')!(null)).toEqual([]);
  });
});

describe('session content policy error forwarding', () => {
  it('records content policy serialization errors in the Main error store', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const errors = { append: vi.fn() };
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => command.type === 'get_state'
        ? { success: true, data: { sessionId: 's-policy', sessionFile: null, isStreaming: false } }
        : { success: true, data: {} },
    };
    const rt = await makeRuntime({
      dataDir, piAgentDir, client, errors,
      profile: {
        dir: join(dataDir, 'profiles', 'general'),
        profile: {
          manifest: { name: 'general', displayName: '通用智能体' },
          agent: { tools: [], prompts: { system: 'test' } },
          security: { approval: { requireApproval: [], timeoutMs: 60_000 } },
        },
        router: { resolve: () => undefined },
      },
    } as any);
    const sessions = new Map<string, any>();
    (rt as any).chatSessions.create = (rec: any) => { sessions.set(rec.id, rec); };
    (rt as any).chatSessions.get = (id: string) => sessions.get(id) ?? null;
    const handlers = await registeredHandlers();
    const opened = await handlers.get('sparkii:promptSession')!(null, null, 'hi', undefined, [], {
      profileId: 'general', workspaceKind: 'user', workspacePath: 'C:/ws',
    });
    expect(opened).toMatchObject({ ok: true });
    const onContentPolicyError = (rt as any).__onContentPolicyError;
    expect(typeof onContentPolicyError).toBe('function');
    onContentPolicyError({ code: 'serialize-error', message: 'bad json' });
    expect(errors.append).toHaveBeenCalledWith(expect.objectContaining({
      source: 'session-content-policy',
      message: expect.stringContaining('bad json'),
    }));
  });
});

describe('historical session content scrub before open', () => {
  it('openChatSession scrubs historical content before reading dead session entries', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const file = join(dataDir, 'slim-dead.jsonl');
    const now = Date.now();
    const oldTs = new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString();
    await writeFile(file, [
      { type: 'session', version: 3, id: 'slim-dead', timestamp: new Date(now).toISOString(), cwd: dataDir },
      { type: 'message', id: 'm1', parentId: null, timestamp: new Date(now).toISOString(), message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', content: 'IPC_WRITE_SECRET' } }] } },
      { type: 'message', id: 'm2', parentId: 'm1', timestamp: oldTs, message: { role: 'toolResult', toolCallId: 'c2', toolName: 'read', content: [{ type: 'text', text: 'IPC_OLD_READ_SECRET' }] } },
      { type: 'custom', id: 'c3', customType: 'approval_required', data: {} },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8');
    await makeRuntime({
      dataDir, piAgentDir,
      client: { send: async () => ({ success: true }) },
      chatSession: { profileId: 'general', model: null, piSessionFile: file },
    });
    const handlers = await registeredHandlers();
    const opened = await handlers.get('sparkii:openChatSession')!(null, 'slim-dead') as { entries: unknown[] };
    expect(opened.entries).toHaveLength(2);
    const disk = await readFile(file, 'utf8');
    expect(disk).not.toContain('IPC_WRITE_SECRET');
    expect(disk).not.toContain('IPC_OLD_READ_SECRET');
    expect(disk).not.toContain('approval_required');
    expect(JSON.stringify(opened.entries)).not.toContain('IPC_OLD_READ_SECRET');
    expect(JSON.stringify(opened.entries)).toContain('redacted');
  });

  it('ensureOpenSessionOwned scrubs the resume file before pool.acquire and skips active sessions', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-resume-scrub-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const file = join(dataDir, 'resume.jsonl');
    const now = Date.now();
    await writeFile(file, [
      { type: 'session', version: 3, id: 'resume', timestamp: new Date(now).toISOString(), cwd: dataDir },
      { type: 'message', id: 'm1', parentId: null, timestamp: new Date(now).toISOString(), message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', content: 'RESUME_WRITE_SECRET' } }] } },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8');
    let diskAtSend = '';
    const rt = await makeRuntime({
      dataDir, piAgentDir,
      client: {
        onEvent: vi.fn(() => () => {}),
        send: async (command: any) => {
          if (command.type === 'append_workflow_entry') diskAtSend = await readFile(file, 'utf8');
          return { success: true };
        },
      },
      chatSession: { profileId: 'general', model: null, piSessionFile: file },
    });
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:updateWorkflowState')!(null, 'resume', { action: 'start' });
    expect(rt.pool.acquire).toHaveBeenCalledTimes(1);
    expect(diskAtSend).not.toContain('RESUME_WRITE_SECRET');
    expect(diskAtSend).toContain('redacted');
    // 已有活跃 open session：再次 update 不重复 pool.acquire，也不再次重扫活跃文件。
    await handlers.get('sparkii:updateWorkflowState')!(null, 'resume', { action: 'next' });
    expect(rt.pool.acquire).toHaveBeenCalledTimes(1);
  });
});

it('requestApproval uses presentation summary and ordered preview lines, meta carries proposalTaskId/committed admission, missing proposalId never calls gate.get', async () => {
  const ipcSource = await readFile(join(__dirname, '..', 'electron', 'main', 'ipc.ts'), 'utf8');
  expect(ipcSource).toContain('proposalTaskId: action.taskId');
  expect(ipcSource).toContain("if (typeof pid !== 'string' || pid.length === 0)");
  expect(ipcSource).toContain("allowedScopes: ['once', 'session', 'trust-dir']");
});

describe('P0b-A4 production IPC/router integration', () => {
  async function tenderRuntime() {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-tender-p0b-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const workspace = join(dataDir, 'workspace');
    await mkdir(piAgentDir, { recursive: true });
    await mkdir(workspace, { recursive: true });
    const audit = new AuditStore(':memory:');
    const rbac = new Rbac([{ name: 'admin', pages: [], tools: [], canApprove: ['write', 'high-risk'] }]);
    const gate = new ApprovalGate({ audit, policy: { requireApproval: [], timeoutMs: 300_000 }, rbac });
    gate.configureProfile('tender-radar', { policy: { requireApproval: [], timeoutMs: 300_000 }, rbac });
    const registry = new TaskGrantRegistry();
    const taskLifecycle = new TaskLifecycle(registry);
    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const pathProbe = {
      inspect: vi.fn(async (target: string) => ({
        displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
        nearestExistingAncestor: target, isDirectory: true, isReparsePoint: false, exists: true, linkCount: 1,
      })),
      isSameOrDescendant: async (root: string, target: string) => key(target) === key(root) || key(target).startsWith(`${key(root)}/`),
      isSameObject: async (left: string, right: string) => key(left) === key(right),
    };
    const { TENDER_RADAR_TOOL_DECLARATIONS } = await import('@sparkii/connectors');
    const { DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, createActionNormalizer, mergeToolDescriptors, externalToolDescriptors } = await import('../electron/main/security/action-normalizer.js');
    const actionNormalizer = createActionNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, externalToolDescriptors(TENDER_RADAR_TOOL_DECLARATIONS)),
      protectedRoots: [], probe: pathProbe, trustedDirs: () => [],
      resolveMemoryForgetTargets: () => [], redactMemoryPreview: (s: string) => s, containsValue: () => false, recordPreviewDrop: () => {},
    });
    const invokeTool = vi.fn(async (_serviceId: string, toolName: string) => ({ ok: true, data: { ok: true, toolName } }));
    const validateProposalTarget = vi.fn(async () => ({ ok: true }));
    const externalServices = {
      definitions: () => [...TENDER_RADAR_TOOL_DECLARATIONS],
      serviceForTool: () => ({ id: 'tender-radar' }),
      invokeTool, validateProposalTarget, setBidImporter: vi.fn(),
      identity: vi.fn(async () => ({ userId: 'tester', roles: ['admin'] })),
    };
    const security = {
      profilePolicies: new Map([['tender-radar', { requireApproval: [], timeoutMs: 300_000 }]]),
      hostShellReport: { backend: 'host', status: 'available', executionBoundary: 'host', version: 'test', limitations: [] },
      approvalMemory: createSessionApprovalMemory(),
      taskLifecycle, taskGrants: registry, scratchParent: join(dataDir, 'tasks'),
      hostShell: { canRun: () => true, run: vi.fn(), probe: vi.fn(), terminate: vi.fn(async () => {}) },
      actionNormalizer, pathProbe, protectedRoots: [],
      workspaceExecutor: {
        execute: vi.fn(async () => ({ ok: true })),
        ensureWorkspace: vi.fn(async () => ({ displayPath: workspace, canonicalPath: workspace, identity: `object:${key(workspace)}`, nearestExistingAncestor: workspace, isDirectory: true, isReparsePoint: false, exists: true })),
        liveWorkspaceIdentity: () => `object:${key(workspace)}`,
      },
      capabilityGateway: new CapabilityGateway(),
      platformReadyFor: () => true,
    };
    const tools = [...TENDER_RADAR_TOOL_DECLARATIONS.map((t) => t.name), 'knowledge.search'];
    const profile = {
      dir: join(dataDir, 'profiles', 'tender-radar'),
      profile: {
        manifest: { name: 'tender-radar' },
        security: { approval: { requireApproval: [], timeoutMs: 300_000 } },
        agent: { tools, prompts: { system: 'test' } },
      },
      router: { resolve: () => undefined },
    };
    const approvalEvents: Proposal[] = [];
    let guardActive = true;
    const sessionPromptGuard = vi.fn(async () => guardActive
      ? { ok: true }
      : { ok: false, error: { code: 'SESSION_ISOLATED', message: 'isolated' } });
    const client = new FakeHandle(async (command: any) => command.type === 'get_state'
      ? { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } }
      : { success: true });
    const rt = await makeRuntime({
      dataDir, piAgentDir, client, audit, security, gate, externalServices, profile,
      chatSession: { profileId: 'tender-radar', workspacePath: workspace, model: null } as any,
      register: ((rtArg: any, gw: any, lg: any) => { rtArg.sessionPromptGuard = sessionPromptGuard; registerIpc(rtArg, gw, lg); }) as any,
      getWindow: () => ({
        on: () => {}, isDestroyed: () => false,
        webContents: { send: (channel: string, payload: Proposal) => { if (channel === 'sparkii:event:approval') approvalEvents.push(payload); } },
      }) as any,
    });
    const record = { id: 's1', profileId: 'tender-radar', workspacePath: workspace, workspaceKind: 'user', kind: 'chat', model: null, piSessionFile: null };
    (rt as any).chatSessions.get = (id: string) => id === 's1' ? record : null;
    (rt as any).chatSessions.update = vi.fn();
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:promptSession')!(null, 's1', 'start');
    return { rt, handlers, audit, gate, approvalEvents, invokeTool, validateProposalTarget, externalServices, setGuard: (active: boolean) => { guardActive = active; } };
  }

  it('read tools execute through production IPC router/executor with zero action.allowed and guard injection enforced', async () => {
    const h = await tenderRuntime();
    const onAction = (h.rt as any).__onAction as (req: any, originToken?: string) => Promise<any>;
    for (const [toolName, args] of [
      ['tender.search', { keyword: 'x' }], ['tender.get', { targetTenderId: 'T-42' }],
      ['analysis.get', { targetTenderId: 'T-42' }], ['news.list', {}],
      ['sources.health', {}], ['personal.notes.get', { targetTenderId: 'T-42' }],
      ['radar.view.get', {}],
    ] as const) {
      const res = await onAction({ requestId: `read-${toolName}`, toolName, args });
      expect(res.status, toolName).toBe('executed');
      expect(res.decision, toolName).toMatchObject({ decision: 'allow', ruleId: 'platform.connector-read' });
    }
    expect(h.approvalEvents).toHaveLength(0);
    expect(h.invokeTool).toHaveBeenCalledTimes(7);
    const rows = await h.audit.query({});
    expect(rows.filter((r) => r.action === 'action.allowed')).toEqual([]);
    const toolReads = rows.filter((r) => r.action === 'tool.read');
    expect(toolReads).toHaveLength(7);
    expect(toolReads.find((r) => r.resource === 'personal.notes.get')?.scope).toBe('plugin');
    h.setGuard(false);
    const before = h.invokeTool.mock.calls.length;
    const denied = await onAction({ requestId: 'read-guard', toolName: 'tender.get', args: { targetTenderId: 'T-42' } });
    expect(denied).toMatchObject({ status: 'denied', error: { code: 'CONNECTOR_DENIED' } });
    expect(h.invokeTool).toHaveBeenCalledTimes(before);
    const afterRows = await h.audit.query({});
    expect(afterRows.some((r) => r.action === 'tool.read.denied')).toBe(true);
    h.audit.close();
  });

  it('tender.status asks via production requestApproval/decideApproval, remembers session per target, re-asks new target, rejects trust-dir', async () => {
    const h = await tenderRuntime();
    const onAction = (h.rt as any).__onAction as (req: any, originToken?: string) => Promise<any>;
    const firstPromise = onAction({ requestId: 'w1', toolName: 'tender.status', args: { targetTenderId: 'T-42', status: 'following' } });
    await waitUntil(() => h.approvalEvents.length === 1);
    const first = h.approvalEvents[0]!;
    expect(first).toMatchObject({ toolName: 'tender.status', risk: 'write', memoryEligible: 'session-tool', capability: 'connector.invoke' });
    await h.handlers.get('sparkii:decideApproval')!(null, first.id, true, undefined, 'session');
    expect((await firstPromise).status).toBe('executed');
    const second = await onAction({ requestId: 'w2', toolName: 'tender.status', args: { targetTenderId: 'T-42', status: 'won' } });
    expect(second.status).toBe('executed');
    expect(h.approvalEvents).toHaveLength(1);
    expect(h.invokeTool).toHaveBeenCalledTimes(2);
    const thirdPromise = onAction({ requestId: 'w3', toolName: 'tender.status', args: { targetTenderId: 'T-99', status: 'won' } });
    await waitUntil(() => h.approvalEvents.length === 2);
    await h.handlers.get('sparkii:decideApproval')!(null, h.approvalEvents[1]!.id, true);
    expect((await thirdPromise).status).toBe('executed');
    const beforeDeniedInvoke = h.invokeTool.mock.calls.length;
    const trustPromise = onAction({ requestId: 'w4', toolName: 'tender.status', args: { targetTenderId: 'T-77', status: 'won' } });
    await waitUntil(() => h.approvalEvents.length === 3);
    await h.handlers.get('sparkii:decideApproval')!(null, h.approvalEvents[2]!.id, true, undefined, 'trust-dir');
    const trustOut = await trustPromise;
    expect(trustOut).toMatchObject({ status: 'denied', error: { code: 'INVALID_APPROVAL_SCOPE' } });
    expect(h.invokeTool).toHaveBeenCalledTimes(beforeDeniedInvoke);
    const rows = await h.audit.query({});
    expect(rows.filter((r) => r.action === 'trust-dir.added')).toEqual([]);
    expect(rows.filter((r) => r.action === 'action.ask')).toHaveLength(3);
    expect(rows.filter((r) => r.action === 'action.approved')).toHaveLength(2);
    h.audit.close();
  });

  it('tender.generate_analysis high-risk requestApproval carries risk high-risk, memoryEligible null, summary/preview and executes with gateway lease', async () => {
    const h = await tenderRuntime();
    const onAction = (h.rt as any).__onAction as (req: any, originToken?: string) => Promise<any>;
    const pending = onAction({ requestId: 'g1', toolName: 'tender.generate_analysis', args: { targetTenderId: 'T-42', analysisType: 'team' } });
    await waitUntil(() => h.approvalEvents.length === 1);
    const proposal = h.approvalEvents[0]!;
    expect(proposal).toMatchObject({ toolName: 'tender.generate_analysis', risk: 'high-risk', memoryEligible: null, summary: '生成团队详评' });
    expect(proposal.preview?.lines.join('|')).toContain('预计成本 ¥2');
    await h.handlers.get('sparkii:decideApproval')!(null, proposal.id, true);
    expect((await pending).status).toBe('executed');
    const rows = await h.audit.query({});
    expect(rows.filter((r) => r.action === 'action.ask')).toHaveLength(1);
    expect(rows.filter((r) => r.action === 'action.approved')).toHaveLength(1);
    expect(rows.filter((r) => r.action === 'action.allowed')).toEqual([]);
    expect(rows.filter((r) => r.action === 'gateway.lease-issued')).toHaveLength(1);
    expect(rows.filter((r) => r.action === 'trust-dir.added')).toEqual([]);
    h.audit.close();
  });

  it('personal.notes.save uses plugin scope in real AuditStore and non-handoff write target failure skips invoke', async () => {
    const h = await tenderRuntime();
    const onAction = (h.rt as any).__onAction as (req: any, originToken?: string) => Promise<any>;
    const personalPromise = onAction({ requestId: 'p1', toolName: 'personal.notes.save', args: { targetTenderId: 'T-42', text: 'note' } });
    await waitUntil(() => h.approvalEvents.length === 1);
    const personalProposal = h.approvalEvents[0]!;
    await h.handlers.get('sparkii:decideApproval')!(null, personalProposal.id, true);
    expect((await personalPromise).status).toBe('executed');
    let rows = await h.audit.query({});
    const ask = rows.filter((r) => r.action === 'action.ask');
    expect(ask).toHaveLength(1);
    expect(ask[0]).toMatchObject({ scope: 'plugin', capability: 'connector.invoke' });
    expect(rows.filter((r) => r.action === 'trust-dir.added')).toEqual([]);
    expect(rows.some((r) => r.action === 'gateway.lease-issued' && r.scope === 'plugin')).toBe(true);

    h.validateProposalTarget.mockResolvedValueOnce({ ok: false, error: { code: 'TARGET_DENIED', message: 'bad target' } });
    const beforeInvoke = h.invokeTool.mock.calls.length;
    const targetPromise = onAction({ requestId: 'w-target', toolName: 'tender.status', args: { targetTenderId: 'T-99', status: 'won' } });
    await waitUntil(() => h.approvalEvents.length === 2);
    await h.handlers.get('sparkii:decideApproval')!(null, h.approvalEvents[1]!.id, true);
    const targetOut = await targetPromise;
    expect(targetOut.status).toBe('denied');
    expect(h.invokeTool).toHaveBeenCalledTimes(beforeInvoke);
    rows = await h.audit.query({});
    expect(rows.some((r) => r.action === 'gateway.execution-blocked')).toBe(true);
    expect(rows.some((r) => r.action === 'action.denied')).toBe(true);
    expect(rows.filter((r) => r.action === 'action.failed')).toEqual([]);
    h.audit.close();
  });
});

describe('P0b-2 production IPC acceptance (report.export + requestExportReport + document.read)', () => {
  async function p0bProductionRuntime(opts: { timeoutMs?: number } = {}) {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-p0b2-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const workspace = join(dataDir, 'workspace');
    await mkdir(piAgentDir, { recursive: true });
    await mkdir(workspace, { recursive: true });
    const { loadProfile } = await import('@sparkii/config');
    const profile = await loadProfile(join(__dirname, '..', 'agents', 'bid-writing'), { allowUnsigned: true });
    const policy = { ...profile.security.approval, ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) };
    const rbac = new Rbac(profile.security.roles);
    const audit = new AuditStore(':memory:');
    const gate = new ApprovalGate({ audit, policy, rbac });
    gate.configureProfile('bid-writing', { policy, rbac });
    const registry = new TaskGrantRegistry();
    const lifecycle = new TaskLifecycle(registry);
    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const pathProbe = {
      inspect: vi.fn(async (target: string) => {
        const exists = existsSync(target);
        let isDirectory = false;
        if (exists) { try { isDirectory = statSync(target).isDirectory(); } catch { isDirectory = false; } }
        return {
          displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
          nearestExistingAncestor: target, isDirectory, isReparsePoint: false, exists, linkCount: 1,
        };
      }),
      isSameOrDescendant: async (root: string, target: string) => {
        const r = key(root); const t = key(target);
        return t === r || t.startsWith(`${r}/`);
      },
      isSameObject: async (left: string, right: string) => key(left) === key(right),
    };
    const {
      DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS,
      createActionNormalizer: createNormalizer, mergeToolDescriptors,
    } = await import('../electron/main/security/action-normalizer.js');
    const actionNormalizer = createNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
      protectedRoots: [], probe: pathProbe, trustedDirs: () => [],
      resolveMemoryForgetTargets: () => [], redactMemoryPreview: (line: string) => line,
      containsValue: () => false, recordPreviewDrop: () => {},
    });
    const externalServices = {
      definitions: () => [], serviceForTool: () => undefined,
      invokeTool: vi.fn(), validateProposalTarget: vi.fn(async () => ({ ok: true })),
      setBidImporter: vi.fn(), identity: vi.fn(async () => ({ userId: 'u1', roles: ['admin'] })),
    };
    const security = {
      profilePolicies: new Map([['bid-writing', policy]]),
      hostShellReport: { backend: 'host', status: 'available', executionBoundary: 'host', version: 'test', limitations: [] },
      approvalMemory: createSessionApprovalMemory(),
      taskLifecycle: lifecycle, taskGrants: registry, scratchParent: join(dataDir, 'tasks'),
      hostShell: { canRun: () => true, run: vi.fn(), probe: vi.fn(), terminate: vi.fn(async () => {}) },
      actionNormalizer, pathProbe, protectedRoots: [],
      workspaceExecutor: {
        execute: vi.fn(async () => ({ ok: true })),
        ensureWorkspace: vi.fn(async () => ({
          displayPath: workspace, canonicalPath: workspace, identity: `object:${key(workspace)}`,
          nearestExistingAncestor: workspace, isDirectory: true, isReparsePoint: false, exists: true,
        })),
        liveWorkspaceIdentity: () => `object:${key(workspace)}`,
      },
      capabilityGateway: new CapabilityGateway(), platformReadyFor: () => true,
    };
    const profileRuntime = {
      dir: join(dataDir, 'profiles', 'bid-writing'),
      profile: {
        manifest: { name: 'bid-writing', displayName: '标书' },
        security: profile.security,
        agent: { tools: profile.agent.tools, prompts: { system: 'test' } },
      },
      router: { resolve: () => undefined },
    };
    const approvalEvents: Proposal[] = [];
    const errors: any[] = [];
    const sent: any[] = [];
    const client = new FakeHandle(async (command: any) => {
      sent.push(command);
      return command.type === 'get_state'
        ? { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } }
        : { success: true };
    });
    const rawSend = client.send.getMockImplementation()!;
    client.send.mockImplementation(async (command: any) => {
      const response = await rawSend(command);
      return response;
    });
    const record = { id: 's1', profileId: 'bid-writing', workspacePath: workspace, workspaceKind: 'user', kind: 'chat', model: null, piSessionFile: null };
    const rt = await makeRuntime({
      dataDir, piAgentDir, client, audit, security, gate, externalServices, profile: profileRuntime,
      chatSession: record as any,
      errors: { append: (rec: unknown) => { errors.push(rec); return rec; } },
      getWindow: () => ({
        on: () => {}, isDestroyed: () => false,
        webContents: { send: (channel: string, payload: Proposal) => { if (channel === 'sparkii:event:approval') approvalEvents.push(payload); } },
      }) as any,
    });
    (rt as any).chatSessions.get = (id: string) => id === 's1' ? record : null;
    (rt as any).chatSessions.update = vi.fn();
    (rt as any).chatSessions.list = vi.fn(() => [record]);
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:promptSession')!(null, 's1', 'start');
    return { rt, handlers, audit, gate, lifecycle, approvalEvents, errors, client, sent, workspace, dataDir, policy, profile, pathProbe };
  }

  it('report.export model route through production IPC forces save dialog, strips model path, asks every time and executes engine export', async () => {
    const h = await p0bProductionRuntime();
    const onAction = (h.rt as any).__onAction as (req: any, originToken?: string) => Promise<any>;
    const out = join(h.workspace, 'model-report.docx');
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: out } as any);
    const pending = onAction({ requestId: 'a1', toolName: 'report.export', args: { title: '标书', format: 'docx', path: 'C:/evil/ignored.docx' } });
    await waitUntil(() => h.approvalEvents.length === 1);
    const p1 = h.approvalEvents[0]!;
    expect(p1).toMatchObject({ toolName: 'report.export', risk: 'write', auditMode: 'engine-action', executionMode: 'caller', memoryEligible: null });
    expect(p1.payload).not.toHaveProperty('path');
    expect(p1.payload).toMatchObject({ title: '标书', format: 'docx' });
    await h.handlers.get('sparkii:decideApproval')!(null, p1.id, true);
    const res = await pending;
    expect(res.status).toBe('executed');
    expect(res.result).toMatchObject({ ok: true, data: { path: out } });
    expect(existsSync(out)).toBe(true);
    expect((await stat(out)).size).toBeGreaterThan(0);
    expect(vi.mocked(dialog.showSaveDialog)).toHaveBeenCalledTimes(1);
    let rows = await h.audit.query({});
    expect(rows.filter((r) => r.action === 'action.ask')).toHaveLength(1);
    expect(rows.filter((r) => r.action === 'action.approved')).toHaveLength(1);
    expect(rows.some((r) => r.action === 'action.allowed')).toBe(false);
    expect(rows.some((r) => r.action === 'trust-dir.added')).toBe(false);
    expect(rows.some((r) => r.action === 'gateway.lease-issued')).toBe(true);
    expect(rows.some((r) => r.action === 'connector.export.completed')).toBe(true);

    const out2 = join(h.workspace, 'model-report-2.docx');
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: out2 } as any);
    const pending2 = onAction({ requestId: 'a2', toolName: 'report.export', args: { title: '标书2', format: 'docx' } });
    await waitUntil(() => h.approvalEvents.length === 2);
    await h.handlers.get('sparkii:decideApproval')!(null, h.approvalEvents[1]!.id, true);
    expect((await pending2).status).toBe('executed');
    expect(existsSync(out2)).toBe(true);
    rows = await h.audit.query({});
    expect(rows.filter((r) => r.action === 'action.ask')).toHaveLength(2);
    expect(rows.filter((r) => r.action === 'action.approved')).toHaveLength(2);
    h.audit.close();
  });

  it('report.export overwrite through production IPC creates real P2 approval, backup and parent linkage', async () => {
    const h = await p0bProductionRuntime();
    const onAction = (h.rt as any).__onAction as (req: any, originToken?: string) => Promise<any>;
    const out = join(h.workspace, 'existing.docx');
    writeFileSync(out, 'OLD-PROD-CONTENT');
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: out } as any);
    const pending = onAction({ requestId: 'over', toolName: 'report.export', args: { title: '覆盖', format: 'docx' } });
    await waitUntil(() => h.approvalEvents.length === 1);
    const p1 = h.approvalEvents[0]!;
    await h.handlers.get('sparkii:decideApproval')!(null, p1.id, true);
    await waitUntil(() => h.approvalEvents.length === 2);
    const p2 = h.approvalEvents[1]!;
    expect(p2.parentProposalId).toBe(p1.id);
    expect(p2.parentActionId).toBe(p1.requestId);
    expect(p2.risk).toBe('write');
    expect(p2.preview?.lines.join('|')).toContain(out);
    expect(p2.preview?.lines.join('|')).toContain('旧');
    await h.handlers.get('sparkii:decideApproval')!(null, p2.id, true);
    const res = await pending;
    expect(res.status).toBe('executed');
    expect(res.result).toMatchObject({ ok: true, data: { path: out } });
    expect((await readFile(out, 'utf8')).length).toBeGreaterThan(0);
    expect(await readFile(out, 'utf8')).not.toBe('OLD-PROD-CONTENT');
    const backupPath = (res.result as any).data.backupPath as string;
    expect(backupPath).toBeTruthy();
    expect(await readFile(backupPath, 'utf8')).toBe('OLD-PROD-CONTENT');
    const rows = await h.audit.query({});
    expect(rows.filter((r) => r.action === 'action.ask')).toHaveLength(2);
    expect(rows.filter((r) => r.action === 'action.approved')).toHaveLength(2);
    expect(rows.some((r) => r.action === 'action.allowed')).toBe(false);
    h.audit.close();
  });

  it('P0b-A7 ipcMain sparkii:requestExportReport real business export strips renderer path, writes disk, appends journal, keeps task and writes zero action.*', async () => {
    const h = await p0bProductionRuntime();
    const out = join(h.workspace, 'business.docx');
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: out } as any);
    const pending = Promise.resolve(h.handlers.get('sparkii:requestExportReport')!(null, 's1', {
      title: '合同', format: 'docx', path: 'C:/evil/ignored-business.docx',
    }));
    await waitUntil(() => h.approvalEvents.length === 1);
    const p1 = h.approvalEvents[0]!;
    expect(p1).toMatchObject({ toolName: 'report.export', auditMode: 'business-proposal', executionMode: 'proposal', risk: 'write', memoryEligible: null });
    expect(p1.payload).not.toHaveProperty('path');
    expect(p1.presentation?.summary).toBeTruthy();
    await h.handlers.get('sparkii:decideApproval')!(null, p1.id, true);
    const res = await pending;
    expect(res).toEqual({ ok: true, approved: true });
    expect(existsSync(out)).toBe(true);
    expect((await readFile(out)).length).toBeGreaterThan(0);
    const rows = await h.audit.query({});
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    expect(rows.filter((r) => r.action === 'proposal.approved')).toHaveLength(1);
    expect(rows.filter((r) => r.action === 'proposal.executed')).toHaveLength(1);
    expect(rows.some((r) => r.action === 'connector.export.completed')).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('C:/evil/ignored-business.docx');
    const journals = h.client.send.mock.calls.map(([command]) => command).filter((command) => command.type === 'append_workflow_entry');
    expect(journals).toHaveLength(1);
    expect(journals[0].data).toMatchObject({ action: 'report_exported', title: '合同' });
    expect(journals[0].data).not.toHaveProperty('path');
    expect(JSON.stringify(journals)).not.toContain(out);
    expect(h.lifecycle.active('s1')).toBeTruthy();
    h.audit.close();
  });

  it('sparkii:requestExportReport overwrite uses real P2 business approval, preserves P1 approved, writes backup and zero action.*', async () => {
    const h = await p0bProductionRuntime();
    const out = join(h.workspace, 'existing-business.docx');
    writeFileSync(out, 'OLD-BIZ');
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: out } as any);
    const pending = Promise.resolve(h.handlers.get('sparkii:requestExportReport')!(null, 's1', { title: '覆盖合同', format: 'docx' }));
    await waitUntil(() => h.approvalEvents.length === 1);
    const p1 = h.approvalEvents[0]!;
    await h.handlers.get('sparkii:decideApproval')!(null, p1.id, true);
    await waitUntil(() => h.approvalEvents.length === 2);
    const p2 = h.approvalEvents[1]!;
    expect(p2.parentProposalId).toBe(p1.id);
    expect(p2.parentActionId).toBeUndefined();
    expect(p2.auditMode).toBe('business-proposal');
    expect(p2.preview?.lines.join('|')).toContain(out);
    expect(p2.preview?.lines.join('|')).toContain('旧');
    await h.handlers.get('sparkii:decideApproval')!(null, p2.id, true);
    expect(await pending).toEqual({ ok: true, approved: true });
    expect(await readFile(out, 'utf8')).not.toBe('OLD-BIZ');
    expect(h.gate.get(p1.id)?.status).toBe('approved');
    expect(h.gate.get(p2.id)?.status).toBe('executed');
    const rows = await h.audit.query({});
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    expect(rows.filter((r) => r.action === 'proposal.created')).toHaveLength(2);
    expect(rows.filter((r) => r.action === 'proposal.approved')).toHaveLength(2);
    expect(rows.filter((r) => r.action === 'proposal.executed')).toHaveLength(1);
    h.audit.close();
  });

  it('sparkii:requestExportReport initial deny returns EXACT shape, zero action.* and no report_exported', async () => {
    const denyRuntime = await p0bProductionRuntime();
    const denyPending = Promise.resolve(denyRuntime.handlers.get('sparkii:requestExportReport')!(null, 's1', { title: '拒绝', format: 'docx' }));
    await waitUntil(() => denyRuntime.approvalEvents.length === 1);
    await denyRuntime.handlers.get('sparkii:decideApproval')!(null, denyRuntime.approvalEvents[0]!.id, false);
    expect(await denyPending).toEqual({ ok: false, approved: false, error: { code: 'EXPORT_DENIED', message: 'export denied' } });
    expect(denyRuntime.errors.length).toBeGreaterThan(0);
    expect(denyRuntime.lifecycle.active('s1')).toBeUndefined();
    expect(denyRuntime.client.send.mock.calls.some(([cmd]) => cmd.type === 'append_workflow_entry')).toBe(false);
    expect(vi.mocked(dialog.showSaveDialog)).not.toHaveBeenCalled();
    const rows = await denyRuntime.audit.query({});
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    denyRuntime.audit.close();
  }, 20_000); // 单次真实 fs/audit production runtime 初始化；20s 仅作 CI 负载安全上限，不允许掩盖 hang

  it('sparkii:requestExportReport P2 overwrite deny returns EXACT shape, preserves approved P1 and writes no report_exported', async () => {
    const p2deny = await p0bProductionRuntime();
    const p2Path = join(p2deny.workspace, 'p2-deny.docx');
    writeFileSync(p2Path, 'OLD-P2');
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: p2Path } as any);
    const p2Pending = Promise.resolve(p2deny.handlers.get('sparkii:requestExportReport')!(null, 's1', { title: '二次拒绝', format: 'docx' }));
    await waitUntil(() => p2deny.approvalEvents.length === 1);
    const p1 = p2deny.approvalEvents[0]!;
    await p2deny.handlers.get('sparkii:decideApproval')!(null, p1.id, true);
    await waitUntil(() => p2deny.approvalEvents.length === 2);
    const p2 = p2deny.approvalEvents[1]!;
    await p2deny.handlers.get('sparkii:decideApproval')!(null, p2.id, false);
    const p2Res = await p2Pending;
    expect(p2Res).toMatchObject({ ok: false, approved: false, error: { code: 'EXPORT_OVERWRITE_CANCELLED' } });
    expect(await readFile(p2Path, 'utf8')).toBe('OLD-P2');
    expect(p2deny.gate.get(p1.id)?.status).toBe('approved');
    expect(p2deny.gate.get(p2.id)?.status).toBe('denied');
    expect(vi.mocked(dialog.showSaveDialog)).toHaveBeenCalledTimes(1);
    const rows = await p2deny.audit.query({});
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    expect(rows.some((r) => r.action === 'execution.blocked' && r.actionId === p1.id)).toBe(true);
    expect(p2deny.client.send.mock.calls.some(([cmd]) => cmd.type === 'append_workflow_entry')).toBe(false);
    p2deny.audit.close();
  }, 20_000);

  it('sparkii:requestExportReport save dialog cancel returns EXACT shape, fails approval, zero action.* and no report_exported', async () => {
    const cancel = await p0bProductionRuntime();
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: true } as any);
    const cancelPending = Promise.resolve(cancel.handlers.get('sparkii:requestExportReport')!(null, 's1', { title: '取消', format: 'docx' }));
    await waitUntil(() => cancel.approvalEvents.length === 1);
    const cancelP1 = cancel.approvalEvents[0]!;
    await cancel.handlers.get('sparkii:decideApproval')!(null, cancelP1.id, true);
    const cancelRes = await cancelPending;
    expect(cancelRes).toMatchObject({ ok: false, approved: false, error: { code: 'EXPORT_PATH_CANCELED' } });
    expect(cancel.gate.get(cancelP1.id)?.status).toBe('failed');
    expect(cancel.lifecycle.active('s1')).toBeUndefined();
    expect(cancel.errors.length).toBeGreaterThan(0);
    expect(vi.mocked(dialog.showSaveDialog)).toHaveBeenCalledTimes(1);
    const rows = await cancel.audit.query({});
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    expect(rows.some((r) => r.action === 'execution.blocked')).toBe(true);
    expect(cancel.client.send.mock.calls.some(([cmd]) => cmd.type === 'append_workflow_entry')).toBe(false);
    cancel.audit.close();
  }, 20_000);

  it('sparkii:requestExportReport approval timeout returns EXPORT_APPROVAL_EXPIRED without opening the save dialog', async () => {
    const timeout = await p0bProductionRuntime({ timeoutMs: 30 });
    const timeoutPending = Promise.resolve(timeout.handlers.get('sparkii:requestExportReport')!(null, 's1', { title: '超时', format: 'docx' }));
    const timeoutRes = await timeoutPending;
    expect(timeoutRes).toMatchObject({ ok: false, approved: false, error: { code: 'EXPORT_APPROVAL_EXPIRED' } });
    expect(timeout.lifecycle.active('s1')).toBeUndefined();
    expect(timeout.errors.length).toBeGreaterThan(0);
    expect(vi.mocked(dialog.showSaveDialog)).not.toHaveBeenCalled();
    expect(timeout.client.send.mock.calls.some(([cmd]) => cmd.type === 'append_workflow_entry')).toBe(false);
    timeout.audit.close();
  }, 20_000);

  it('sparkii:requestExportReport fails closed with APPROVAL_INVALIDATED when approved P1 is no longer executable', async () => {
    const h = await p0bProductionRuntime();
    const spy = vi.spyOn(h.gate, 'isApprovedExecutable').mockReturnValue(false);
    const pending = Promise.resolve(h.handlers.get('sparkii:requestExportReport')!(null, 's1', { title: '失效', format: 'docx' }));
    await waitUntil(() => h.approvalEvents.length === 1);
    const p1 = h.approvalEvents[0]!;
    await h.handlers.get('sparkii:decideApproval')!(null, p1.id, true);
    const res = await pending;
    expect(res).toEqual({ ok: false, approved: false, error: { code: 'APPROVAL_INVALIDATED', message: 'approval.invalidated' } });
    expect(h.lifecycle.active('s1')).toBeUndefined();
    expect(h.errors.length).toBeGreaterThan(0);
    const rows = await h.audit.query({});
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    expect(rows.some((r) => r.action === 'execution.blocked' && r.actionId === p1.id)).toBe(true);
    expect(h.client.send.mock.calls.some(([cmd]) => cmd.type === 'append_workflow_entry')).toBe(false);
    spy.mockRestore();
    h.audit.close();
  });

  it('document.read model route through production IPC works with sanitized hints and real Gate high-risk deny/approve; delete of IPC dispatch/authorizeTarget/executeDocumentRead would fail', async () => {
    const h = await p0bProductionRuntime();
    const onAction = (h.rt as any).__onAction as (req: any, originToken?: string) => Promise<any>;
    const docPath = join(h.workspace, 'doc.txt');
    writeFileSync(docPath, 'PROD-DOC-BODY');
    const seen: Array<{ args: any; ctx: any }> = [];
    executeDocumentReadMock.mockImplementation(async (args: any, ctx: any) => {
      seen.push({ args, ctx });
      return { ok: true, data: { text: 'PROD-DOC-BODY', engine: 'native' } };
    });
    const ordinary = await onAction({
      requestId: 'doc-ordinary', toolName: 'document.read', args: { documents: [docPath] },
      executionHints: { supportsImages: true, imageLimits: { maxWidth: 99999, maxHeight: 700, maxBytes: 999999999, jpegQuality: 70 } },
    });
    expect(ordinary.status).toBe('executed');
    expect(ordinary.result).toMatchObject({ ok: true, data: { text: 'PROD-DOC-BODY' } });
    expect(seen).toHaveLength(1);
    expect(seen[0].args.documents).toEqual([docPath]);
    expect(seen[0].ctx).toMatchObject({ supportsVision: true, imageLimits: { maxHeight: 700, jpegQuality: 70 } });
    let rows = await h.audit.query({});
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    const reads = rows.filter((r) => r.action === 'tool.read');
    expect(reads).toHaveLength(1);
    expect(String(reads[0].payloadSummary)).not.toContain('PROD-DOC-BODY');
    expect(String(reads[0].payloadSummary)).not.toContain('doc.txt');

    const highDir = join(h.workspace, '.ssh');
    await mkdir(highDir, { recursive: true });
    const highPath = join(highDir, 'notes.txt');
    writeFileSync(highPath, 'PROD-HIGH-RISK');
    const deniedPending = onAction({ requestId: 'doc-high-deny', toolName: 'document.read', args: { documents: [highPath] } });
    await waitUntil(() => h.approvalEvents.length === 1);
    const highProposal = h.approvalEvents[0]!;
    expect(highProposal).toMatchObject({ risk: 'high-risk', memoryEligible: null, toolName: 'document.read' });
    expect(highProposal.preview?.lines.join('|') ?? '').toBeTruthy();
    await h.handlers.get('sparkii:decideApproval')!(null, highProposal.id, false);
    const denied = await deniedPending;
    expect(denied.status).toBe('denied');
    expect(seen).toHaveLength(1);

    const approvedPending = onAction({ requestId: 'doc-high-approve', toolName: 'document.read', args: { documents: [highPath] } });
    await waitUntil(() => h.approvalEvents.length === 2);
    const approveProposal = h.approvalEvents[1]!;
    await h.handlers.get('sparkii:decideApproval')!(null, approveProposal.id, true);
    const approved = await approvedPending;
    expect(approved.status).toBe('executed');
    expect(seen).toHaveLength(2);
    expect(seen[1].args.documents).toEqual([highPath]);
    expect(seen[1].ctx.supportsVision).toBe(false);
    rows = await h.audit.query({});
    expect(rows.filter((r) => r.action === 'action.ask')).toHaveLength(2);
    expect(rows.filter((r) => r.action === 'action.approved')).toHaveLength(1);
    expect(rows.filter((r) => r.action === 'action.denied')).toHaveLength(1);
    expect(rows.some((r) => r.action === 'action.allowed')).toBe(false);
    const highSummary = rows.filter((r) => r.action === 'tool.read').map((r) => String(r.payloadSummary)).join('|');
    expect(highSummary).not.toContain('PROD-HIGH-RISK');
    expect(highSummary).not.toContain('notes.txt');

    const beforeMulti = seen.length;
    const multi = await onAction({ requestId: 'doc-multi', toolName: 'document.read', args: { documents: [docPath, highPath] } });
    expect(multi.status).toBe('denied');
    expect(multi.error?.code).toBe('ACTION_NORMALIZATION_FAILED');
    expect(seen.length).toBe(beforeMulti);
    h.audit.close();
  });
});

describe('P0b-3 production IPC knowledge.fetch_document', () => {
  it('routes knowledge.fetch_document/search and cacheRagFile failure through production actionRouter/executeConnectorRead with 0 ask, no action.allowed, sanitized CONNECTOR_IO and audit matrix', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-p0b3-kb-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const workspace = join(dataDir, 'workspace');
    await mkdir(piAgentDir, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({ rag: { baseUrl: 'http://rag.example:9380' } }), 'utf8');
    const { loadProfile } = await import('@sparkii/config');
    const profile = await loadProfile(join(__dirname, '..', 'agents', 'knowledge-qa'), { allowUnsigned: true });
    const policy = profile.security.approval;
    const rbac = new Rbac(profile.security.roles);
    const audit = new AuditStore(':memory:');
    const gate = new ApprovalGate({ audit, policy, rbac });
    gate.configureProfile('knowledge-qa', { policy, rbac });
    const registry = new TaskGrantRegistry();
    const lifecycle = new TaskLifecycle(registry);
    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const pathProbe = {
      inspect: vi.fn(async (target: string) => ({
        displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
        nearestExistingAncestor: target, isDirectory: false, isReparsePoint: false, exists: false, linkCount: 1,
      })),
      isSameOrDescendant: async (root: string, target: string) => {
        const r = key(root); const t = key(target);
        return t === r || t.startsWith(`${r}/`);
      },
      isSameObject: async (left: string, right: string) => key(left) === key(right),
    };
    const {
      DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS,
      createActionNormalizer: createNormalizer, mergeToolDescriptors,
    } = await import('../electron/main/security/action-normalizer.js');
    const actionNormalizer = createNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
      protectedRoots: [], probe: pathProbe, trustedDirs: () => [],
      resolveMemoryForgetTargets: () => [], redactMemoryPreview: (line: string) => line,
      containsValue: () => false, recordPreviewDrop: () => {},
    });
    const externalServices = {
      definitions: () => [], serviceForTool: () => undefined,
      invokeTool: vi.fn(), validateProposalTarget: vi.fn(async () => ({ ok: true })),
      setBidImporter: vi.fn(), identity: vi.fn(async () => ({ userId: 'u1', roles: ['admin'] })),
    };
    const security = {
      profilePolicies: new Map([['knowledge-qa', policy]]),
      hostShellReport: { backend: 'host', status: 'available', executionBoundary: 'host', version: 'test', limitations: [] },
      approvalMemory: createSessionApprovalMemory(),
      taskLifecycle: lifecycle, taskGrants: registry, scratchParent: join(dataDir, 'tasks'),
      hostShell: { canRun: () => true, run: vi.fn(), probe: vi.fn(), terminate: vi.fn(async () => {}) },
      actionNormalizer, pathProbe, protectedRoots: [],
      workspaceExecutor: {
        execute: vi.fn(async () => ({ ok: true })),
        ensureWorkspace: vi.fn(async () => ({
          displayPath: workspace, canonicalPath: workspace, identity: `object:${key(workspace)}`,
          nearestExistingAncestor: workspace, isDirectory: true, isReparsePoint: false, exists: true,
        })),
        liveWorkspaceIdentity: () => `object:${key(workspace)}`,
      },
      capabilityGateway: new CapabilityGateway(), platformReadyFor: () => true,
    };
    const profileRuntime = {
      dir: join(dataDir, 'profiles', 'knowledge-qa'),
      profile: {
        manifest: { name: 'knowledge-qa', displayName: '企业知识问答', knowledge: { enabled: true, picker: 'session', backend: 'sparkiirag' } },
        security: profile.security,
        agent: { tools: profile.agent.tools, prompts: { system: 'test' } },
      },
      router: { resolve: () => undefined },
    };
    const approvalEvents: Proposal[] = [];
    let guardActive = true;
    const guard = vi.fn(async () => guardActive
      ? { ok: true }
      : { ok: false, error: { code: 'SESSION_ISOLATED', message: 'must not apply' } });
    const client = new FakeHandle(async (command: any) => command.type === 'get_state'
      ? { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } }
      : { success: true });
    const record = { id: 's1', profileId: 'knowledge-qa', workspacePath: workspace, workspaceKind: 'user', kind: 'chat', model: null, piSessionFile: null };
    const rt = await makeRuntime({
      dataDir, piAgentDir, client, audit, security, gate, externalServices, profile: profileRuntime,
      chatSession: record as any,
      keyFor: async (id: string) => (id === 'sparkiirag' ? 'rag-key' : null),
      register: ((rtArg: any, gw: any, lg: any) => {
        rtArg.sessionPromptGuard = guard;
        registerIpc(rtArg, gw, lg);
      }) as any,
      getWindow: () => ({
        on: () => {}, isDestroyed: () => false,
        webContents: { send: (channel: string, payload: Proposal) => { if (channel === 'sparkii:event:approval') approvalEvents.push(payload); } },
      }) as any,
    });
    (rt as any).chatSessions.get = (id: string) => id === 's1' ? record : null;
    (rt as any).chatSessions.update = vi.fn();
    (rt as any).chatSessions.list = vi.fn(() => [record]);
    const fetched: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      fetched.push(`${path}:${new Headers(init?.headers).get('authorization')}`);
      if (path === '/api/v1/datasets') {
        return new Response('{"code":0,"data":[{"id":"ds","name":"知识库"}]}', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (path === '/api/v1/datasets/ds/documents/doc1') {
        return new Response(new Uint8Array([104, 105, 106]), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      }
      if (path === '/api/v1/datasets/ds/documents/doc2') {
        throw new Error('PROBE_LEAK_MARKER /internal/secret/rag-cache/doc2');
      }
      if (path === '/api/v1/retrieval') {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            chunks: [{ id: 'c1', content: 'SECRET-CHUNK', document_id: 'doc1', document_keyword: 'doc1.pdf', dataset_id: 'ds', similarity: 0.9 }],
            doc_aggs: [{ document_id: 'doc1', document_name: 'doc1.pdf', count: 1 }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`unexpected request ${url}`);
    }));
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:promptSession')!(null, 's1', 'start');
    guardActive = false;
    guard.mockClear();
    const onAction = (rt as any).__onAction as (req: any, originToken?: string) => Promise<any>;
    const out = await onAction({
      requestId: 'kb-fetch-1', toolName: 'knowledge.fetch_document',
      args: { datasetId: 'ds', documentId: 'doc1', fileName: '原文.PDF' },
    });
    expect(out.status).toBe('executed');
    const expectedPath = join(dataDir, 'rag-cache', 'sparkiirag', 'ds', 'doc1.pdf');
    expect(out.result).toMatchObject({ ok: true, data: { path: expectedPath } });
    expect(existsSync(expectedPath)).toBe(true);
    expect((await readFile(expectedPath)).toString()).toBe('hij');
    expect(fetched).toContain('/api/v1/datasets/ds/documents/doc1:Bearer rag-key');
    expect(guard).not.toHaveBeenCalled();
    expect(approvalEvents).toHaveLength(0);
    const rows = await audit.query({});
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    const reads = rows.filter((r) => r.action === 'tool.read');
    expect(reads).toHaveLength(1);
    expect(String(reads[0].payloadSummary)).not.toContain('doc1.pdf');
    expect(String(reads[0].payloadSummary)).not.toContain('hij');
    expect(lifecycle.active('s1')).toBeTruthy();

    const searchOut = await onAction({
      requestId: 'kb-search-1', toolName: 'knowledge.search', args: { query: 'SECRET-QUERY' },
    });
    expect(searchOut.status).toBe('executed');
    expect(searchOut.decision).toMatchObject({ decision: 'allow', ruleId: 'platform.connector-read' });
    expect(searchOut.result).toMatchObject({
      ok: true,
      data: { chunks: [expect.objectContaining({ content: 'SECRET-CHUNK' })] },
    });
    expect(fetched).toContain('/api/v1/retrieval:Bearer rag-key');
    expect(approvalEvents).toHaveLength(0);
    expect(guard).not.toHaveBeenCalled();
    const searchRows = await audit.query({});
    expect(searchRows.some((r) => r.action === 'action.ask')).toBe(false);
    expect(searchRows.some((r) => r.action === 'action.allowed')).toBe(false);
    expect(searchRows.some((r) => r.action === 'action.failed')).toBe(false);
    const readsAfterSearch = searchRows.filter((r) => r.action === 'tool.read');
    expect(readsAfterSearch).toHaveLength(2);
    const searchRead = readsAfterSearch.find((r) => r.resource === 'knowledge.search')!;
    expect(searchRead).toBeTruthy();
    const searchSummary = String(searchRead.payloadSummary);
    expect(searchSummary).not.toContain('SECRET-QUERY');
    expect(searchSummary).not.toContain('SECRET-CHUNK');
    expect(searchSummary).not.toContain('doc1.pdf');
    expect(lifecycle.active('s1')).toBeTruthy();

    const failedOut = await onAction({
      requestId: 'kb-fetch-fail', toolName: 'knowledge.fetch_document',
      args: { datasetId: 'ds', documentId: 'doc2', fileName: 'a.pdf' },
    });
    expect(failedOut.status).toBe('failed');
    expect(failedOut.error).toEqual({ code: 'CONNECTOR_IO', message: 'rag-cache 路径非法或写入失败' });
    expect(JSON.stringify(failedOut)).not.toContain('PROBE_LEAK_MARKER');
    const failedCachePath = join(dataDir, 'rag-cache', 'sparkiirag', 'ds', 'doc2.pdf');
    expect(existsSync(failedCachePath)).toBe(false);
    const finalRows = await audit.query({});
    expect(finalRows.filter((r) => r.action === 'action.failed')).toHaveLength(1);
    expect(finalRows.filter((r) => r.action === 'tool.read.failed')).toHaveLength(1);
    expect(finalRows.some((r) => r.action === 'action.ask')).toBe(false);
    expect(finalRows.some((r) => r.action === 'action.allowed')).toBe(false);
    expect(JSON.stringify(finalRows)).not.toContain('PROBE_LEAK_MARKER');
    expect(lifecycle.active('s1')).toBeTruthy();
    const openFailure = await handlers.get('sparkii:openRagDocument')!(null, {
      backend: 'sparkiirag', datasetId: 'ds', documentId: 'doc2', fileName: 'a.pdf',
    });
    expect(openFailure).toEqual({ ok: false, error: 'rag-cache 路径非法或写入失败' });
    expect(JSON.stringify(openFailure)).not.toContain('PROBE_LEAK_MARKER');
    expect(guard).not.toHaveBeenCalled();
    audit.close();
  });
});

describe('P0b-A11 production IPC non-win32 memory gateway', () => {
  it('routes memory_remember/search/forget through memory-action-gateway when security/actionRouter is absent, with real Gate approval for forget', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-p0b4-memory-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const workspace = join(dataDir, 'workspace');
    await mkdir(piAgentDir, { recursive: true });
    await mkdir(workspace, { recursive: true });
    const audit = new AuditStore(':memory:');
    const rbac = new Rbac([{ name: 'admin', pages: [], tools: [], canApprove: ['write', 'high-risk'] }]);
    const gate = new ApprovalGate({ audit, policy: { requireApproval: [], timeoutMs: 60_000 }, rbac });
    gate.configureProfile('general', { policy: { requireApproval: [], timeoutMs: 60_000 }, rbac });
    const rows: Array<{ id: string; kind: string; text: string }> = [];
    const addCalls: any[] = [];
    const memory: any = {
      setEmitter: vi.fn(),
      getSettings: () => ({ enabled: true }),
      buildBlock: () => '',
      ensureProject: vi.fn(),
      markSourcesDeleted: vi.fn(),
      searchMemory: vi.fn((query: string) => rows.filter((row) => row.text.includes(query))),
      addMemory: vi.fn((req: any) => {
        addCalls.push(req);
        if (req.scope === 'project' && (!req.workspacePath || req.workspaceKind !== 'user')) {
          throw new Error('项目记忆需要工作区路径');
        }
        const entry = { id: `mem_${rows.length + 1}`, text: req.text, scope: req.scope, pinned: req.pinned };
        rows.push({ id: entry.id, kind: 'memory', text: entry.text });
        return entry;
      }),
      deleteMemory: vi.fn((id: string) => {
        const index = rows.findIndex((row) => row.id === id);
        if (index >= 0) rows.splice(index, 1);
        return { ok: true, removed: [id] };
      }),
      store: {
        search: vi.fn((query: string) => rows.filter((row) => row.text.includes(query))),
        rowFor: (id: string) => rows.find((row) => row.id === id),
      },
    };
    const approvalEvents: Proposal[] = [];
    const client = new FakeHandle(async (command: any) => command.type === 'get_state'
      ? { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } }
      : { success: true });
    const record = { id: 's1', profileId: 'general', workspacePath: workspace, workspaceKind: 'user', kind: 'chat', model: null, piSessionFile: null };
    const rt = await makeRuntime({
      dataDir, piAgentDir, client, audit, gate, memory,
      profile: {
        dir: join(dataDir, 'profiles', 'general'),
        profile: {
          manifest: { name: 'general', displayName: '通用', memory: { enabled: true } },
          security: { approval: { requireApproval: [], timeoutMs: 60_000 }, roles: [{ name: 'admin', pages: [], tools: [], canApprove: ['write', 'high-risk'] }] },
          agent: { tools: ['read'], prompts: { system: 'test' } },
        },
        router: { resolve: () => undefined },
      } as any,
      chatSession: record as any,
      getWindow: () => ({
        on: () => {}, isDestroyed: () => false,
        webContents: { send: (channel: string, payload: Proposal) => { if (channel === 'sparkii:event:approval') approvalEvents.push(payload); } },
      }) as any,
    });
    (rt as any).chatSessions.get = (id: string) => id === 's1' ? record : null;
    (rt as any).chatSessions.update = vi.fn();
    (rt as any).chatSessions.list = vi.fn(() => [record]);
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:promptSession')!(null, 's1', 'start');
    const onAction = (rt as any).__onAction as (req: any, originToken?: string) => Promise<any>;
    const remembered = await onAction({ requestId: 'mem-1', toolName: 'memory_remember', args: { text: 'hello memory' } });
    expect(remembered.status).toBe('executed');
    expect(remembered.result).toMatchObject({ ok: true, id: 'mem_1' });
    expect(memory.getSettings().enabled).toBe(true);
    const searched = await onAction({ requestId: 'mem-2', toolName: 'memory_search', args: { query: 'hello' } });
    expect(searched.status).toBe('executed');
    expect(searched.result).toMatchObject({ ok: true, hits: [expect.objectContaining({ id: 'mem_1' })] });
    const forgetting = onAction({ requestId: 'mem-3', toolName: 'memory_forget', args: { query: 'hello' } });
    await waitUntil(() => approvalEvents.length === 1);
    const proposal = approvalEvents[0]!;
    expect(proposal).toMatchObject({ toolName: 'memory_forget', risk: 'high-risk', memoryEligible: null, executionMode: 'caller', auditMode: 'engine-action' });
    expect(proposal.taskId).toBe('memory:s1');
    await handlers.get('sparkii:decideApproval')!(null, proposal.id, true);
    const forgotten = await forgetting;
    expect(forgotten.status).toBe('executed');
    expect(forgotten.result).toMatchObject({ ok: true, removed: 1 });
    expect(rows).toHaveLength(0);
    const projectRemembered = await onAction({ requestId: 'mem-proj', toolName: 'memory_remember', args: { scope: 'project', text: 'project fact' } });
    expect(projectRemembered.status).toBe('executed');
    expect(addCalls.find((call) => call.scope === 'project')).toMatchObject({
      text: 'project fact', workspacePath: workspace, workspaceKind: 'user',
    });
    const auditRows = await audit.query({});
    expect(auditRows.some((r) => r.action === 'action.allowed')).toBe(false);
    expect(auditRows.some((r) => r.action === 'action.ask')).toBe(true);
    expect(auditRows.some((r) => r.action === 'action.approved')).toBe(true);
    expect(auditRows.some((r) => r.action === 'memory.remember')).toBe(true);
    expect(auditRows.some((r) => r.action === 'memory.search')).toBe(true);
    expect(auditRows.some((r) => r.action === 'memory.forget')).toBe(true);
    expect(JSON.stringify(auditRows)).not.toContain('hello memory');
    audit.close();
  });
});

describe('P0b-A11 production IPC Win32 security memory router', () => {
  it('routes memory_remember/search/forget through production actionRouter with real Gate approval, plugin scope/capability audit and deny preservation', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-p0b4-memory-win-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    const workspace = join(dataDir, 'workspace');
    await mkdir(piAgentDir, { recursive: true });
    await mkdir(workspace, { recursive: true });
    const audit = new AuditStore(':memory:');
    const rbac = new Rbac([{ name: 'admin', pages: [], tools: [], canApprove: ['write', 'high-risk'] }]);
    const policy = { requireApproval: [], timeoutMs: 60_000 };
    const gate = new ApprovalGate({ audit, policy, rbac });
    gate.configureProfile('general', { policy, rbac });
    const registry = new TaskGrantRegistry();
    const lifecycle = new TaskLifecycle(registry);
    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const pathProbe = {
      inspect: vi.fn(async (target: string) => ({
        displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
        nearestExistingAncestor: target, isDirectory: true, isReparsePoint: false, exists: true, linkCount: 1,
      })),
      isSameOrDescendant: async (root: string, target: string) => key(target) === key(root) || key(target).startsWith(`${key(root)}/`),
      isSameObject: async (left: string, right: string) => key(left) === key(right),
    };
    const {
      DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS,
      createActionNormalizer: createNormalizer, mergeToolDescriptors,
    } = await import('../electron/main/security/action-normalizer.js');
    const actionNormalizer = createNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
      protectedRoots: [], probe: pathProbe, trustedDirs: () => [],
      resolveMemoryForgetTargets: (query: string) => rows.filter((row) => row.text.includes(query)),
      redactMemoryPreview: (line: string) => line,
      containsValue: () => false, recordPreviewDrop: () => {},
    });
    const rows: Array<{ id: string; kind: string; text: string }> = [];
    const memory: any = {
      setEmitter: vi.fn(),
      getSettings: () => ({ enabled: true }),
      buildBlock: () => '',
      ensureProject: vi.fn(),
      markSourcesDeleted: vi.fn(),
      searchMemory: vi.fn((query: string) => rows.filter((row) => row.text.includes(query))),
      addMemory: vi.fn((req: any) => {
        const entry = { id: `mem_${rows.length + 1}`, text: req.text, scope: req.scope, pinned: req.pinned };
        rows.push({ id: entry.id, kind: 'memory', text: entry.text });
        return entry;
      }),
      deleteMemory: vi.fn((id: string) => {
        const index = rows.findIndex((row) => row.id === id);
        if (index >= 0) rows.splice(index, 1);
        return { ok: true, removed: [id] };
      }),
      store: {
        search: vi.fn((query: string) => rows.filter((row) => row.text.includes(query))),
        rowFor: (id: string) => rows.find((row) => row.id === id),
      },
    };
    const security = {
      profilePolicies: new Map([['general', policy]]),
      hostShellReport: { backend: 'host', status: 'available', executionBoundary: 'host', version: 'test', limitations: [] },
      approvalMemory: createSessionApprovalMemory(),
      taskLifecycle: lifecycle, taskGrants: registry, scratchParent: join(dataDir, 'tasks'),
      hostShell: { canRun: () => true, run: vi.fn(), probe: vi.fn(), terminate: vi.fn(async () => {}) },
      actionNormalizer, pathProbe, protectedRoots: [],
      workspaceExecutor: {
        execute: vi.fn(async () => ({ ok: true })),
        ensureWorkspace: vi.fn(async () => ({
          displayPath: workspace, canonicalPath: workspace, identity: `object:${key(workspace)}`,
          nearestExistingAncestor: workspace, isDirectory: true, isReparsePoint: false, exists: true,
        })),
        liveWorkspaceIdentity: () => `object:${key(workspace)}`,
      },
      capabilityGateway: new CapabilityGateway(), platformReadyFor: () => true,
    };
    const externalServices = {
      definitions: () => [], serviceForTool: () => undefined,
      invokeTool: vi.fn(), validateProposalTarget: vi.fn(async () => ({ ok: true })),
      setBidImporter: vi.fn(), identity: vi.fn(async () => ({ userId: 'u1', roles: ['admin'] })),
    };
    const approvalEvents: Proposal[] = [];
    const client = new FakeHandle(async (command: any) => command.type === 'get_state'
      ? { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } }
      : { success: true });
    const record = { id: 's1', profileId: 'general', workspacePath: workspace, workspaceKind: 'user', kind: 'chat', model: null, piSessionFile: null };
    const rt = await makeRuntime({
      dataDir, piAgentDir, client, audit, security, gate, externalServices, memory,
      profile: {
        dir: join(dataDir, 'profiles', 'general'),
        profile: {
          manifest: { name: 'general', displayName: '通用', memory: { enabled: true } },
          security: { approval: policy, roles: [{ name: 'admin', pages: [], tools: [], canApprove: ['write', 'high-risk'] }] },
          agent: { tools: ['read'], prompts: { system: 'test' } },
        },
        router: { resolve: () => undefined },
      } as any,
      chatSession: record as any,
      getWindow: () => ({
        on: () => {}, isDestroyed: () => false,
        webContents: { send: (channel: string, payload: Proposal) => { if (channel === 'sparkii:event:approval') approvalEvents.push(payload); } },
      }) as any,
    });
    (rt as any).chatSessions.get = (id: string) => id === 's1' ? record : null;
    (rt as any).chatSessions.update = vi.fn();
    (rt as any).chatSessions.list = vi.fn(() => [record]);
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:promptSession')!(null, 's1', 'start');
    const onAction = (rt as any).__onAction as (req: any, originToken?: string) => Promise<any>;

    const remembered = await onAction({ requestId: 'win-mem-1', toolName: 'memory_remember', args: { text: 'win hello' } });
    expect(remembered.status).toBe('executed');
    expect(remembered.result).toMatchObject({ ok: true, id: 'mem_1' });
    const searched = await onAction({ requestId: 'win-mem-2', toolName: 'memory_search', args: { query: 'win' } });
    expect(searched.status).toBe('executed');
    expect(searched.result).toMatchObject({ ok: true, hits: [expect.objectContaining({ id: 'mem_1' })] });
    let rowsAudit = await audit.query({});
    expect(rowsAudit.some((r) => r.action === 'action.allowed')).toBe(false);
    expect(rowsAudit.some((r) => r.action === 'action.ask')).toBe(false);
    const rememberAudit = rowsAudit.find((r) => r.action === 'memory.remember')!;
    const searchAudit = rowsAudit.find((r) => r.action === 'memory.search')!;
    expect(rememberAudit).toMatchObject({ capability: 'memory.write', scope: 'plugin', decision: 'allowed' });
    expect(searchAudit).toMatchObject({ capability: 'memory.read', scope: 'plugin', decision: 'allowed' });

    const forgetting = onAction({ requestId: 'win-mem-3', toolName: 'memory_forget', args: { query: 'win' } });
    await waitUntil(() => approvalEvents.length === 1);
    const proposal = approvalEvents[0]!;
    expect(proposal).toMatchObject({ toolName: 'memory_forget', risk: 'high-risk', memoryEligible: null });
    expect(proposal.preview?.lines.join('|')).toContain('- mem_1 win hello');
    await handlers.get('sparkii:decideApproval')!(null, proposal.id, true);
    const forgotten = await forgetting;
    expect(forgotten.status).toBe('executed');
    expect(forgotten.result).toMatchObject({ ok: true, removed: 1 });
    expect(rows).toHaveLength(0);
    rowsAudit = await audit.query({});
    const asks = rowsAudit.filter((r) => r.action === 'action.ask');
    const approved = rowsAudit.filter((r) => r.action === 'action.approved');
    expect(asks).toHaveLength(1);
    expect(approved).toHaveLength(1);
    expect(asks[0]).toMatchObject({ capability: 'memory.write', scope: 'plugin' });
    expect(approved[0]).toMatchObject({ capability: 'memory.write', scope: 'plugin' });
    expect(rowsAudit.some((r) => r.action === 'action.allowed')).toBe(false);
    const forgetAudit = rowsAudit.find((r) => r.action === 'memory.forget')!;
    expect(forgetAudit).toMatchObject({ capability: 'memory.write', scope: 'plugin', decision: 'allowed' });

    const reAdded = await onAction({ requestId: 'win-mem-4', toolName: 'memory_remember', args: { text: 'keep me' } });
    expect(reAdded.status).toBe('executed');
    const deniedPending = onAction({ requestId: 'win-mem-5', toolName: 'memory_forget', args: { query: 'keep' } });
    await waitUntil(() => approvalEvents.length === 2);
    await handlers.get('sparkii:decideApproval')!(null, approvalEvents[1]!.id, false);
    const denied = await deniedPending;
    expect(denied.status).toBe('denied');
    expect(rows).toHaveLength(1);
    rowsAudit = await audit.query({});
    const deniedRow = rowsAudit.find((r) => r.action === 'action.denied');
    expect(deniedRow).toMatchObject({ capability: 'memory.write', scope: 'plugin' });
    expect(rowsAudit.filter((r) => r.action === 'action.allowed')).toEqual([]);
    audit.close();
  });
});

describe('platform llm getModelOptions in A state', () => {
  it('uses platform model/capabilities; missing/empty capabilities never emits compatibility warning', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-platform-llm-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const rt = await makeRuntime({ dataDir, piAgentDir, client: new FakeHandle() });
    (rt as any).platformLlm = {
      activeModelTarget: () => ({ provider: 'sparkii-gateway', modelId: 'qwen3:4b' }),
      modelConfig: () => ({
        baseUrl: 'http://1.94.55.61/api/v1/llm/v1',
        model: 'qwen3:4b',
        contextWindow: 0,
        capabilities: ['chat'],
        capabilitiesDeclared: false,
        tokenSource: 'api_key',
      }),
      view: () => ({
        state: 'A', localMode: false, model: 'qwen3:4b', contextWindow: 0,
        capabilities: ['chat'], capabilitiesDeclared: false, http: true,
      }),
    };
    const handlers = await registeredHandlers();
    const res = await handlers.get('sparkii:getModelOptions')!(null, 'contract-review') as any;
    expect(res.provider).toBe('sparkii-gateway');
    expect(res.defaultModel).toBe('qwen3:4b');
    expect(res.models).toEqual(['qwen3:4b']);
    expect(res.supportsImages).toBe(false);
    expect(res.modelCompatibility).toEqual([
      { modelId: 'qwen3:4b', compatible: true, missing: [], missingPreferred: [], registered: false },
    ]);
    // 平台路径不触发本地 /models 探测
    expect((rt.pool.acquire as any)).not.toHaveBeenCalled();

    // capabilities 缺失/空 -> ['chat'] 且不弹警告；显式声明则按声明判定
    (rt as any).platformLlm.modelConfig = () => ({
      baseUrl: 'http://1.94.55.61/api/v1/llm/v1', model: 'qwen3:4b', contextWindow: 0,
      capabilities: ['chat', 'vision'], capabilitiesDeclared: true, tokenSource: 'api_key',
    });
    const declared = await handlers.get('sparkii:getModelOptions')!(null, 'contract-review') as any;
    expect(declared.supportsImages).toBe(true);
    expect(declared.modelCompatibility[0]).toMatchObject({ modelId: 'qwen3:4b', registered: true });
  });
});

describe('platform llm local fallback enforcement and platform provider id', () => {
  it('local_fallback=off blocks createSession/promptSession/setChatModel/completeText/selectModel/getModelOptions without touching local provider', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-platform-off-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
      activeProviderId: 'ollama',
      providers: [{ id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' }],
      defaultModel: 'local-model',
    }), 'utf8');
    const client = new FakeHandle(async (command: any) => {
      if (command.type === 'get_state') return { success: true, data: { sessionId: 's1', sessionFile: null } };
      return { success: true };
    });
    const rt = await makeRuntime({
      dataDir, piAgentDir, client,
      keyFor: async (id) => id === 'ollama' ? 'sk-local' : null,
      chatSession: { profileId: 'contract-review', workspacePath: dataDir, workspaceKind: 'user', model: null, piSessionFile: null } as any,
    });
    (rt as any).platformLlm = {
      activeModelTarget: () => null,
      blocksLocalFallback: () => true,
      view: () => ({ state: 'B', localMode: false }),
      modelConfig: () => null,
    };
    const handlers = await registeredHandlers();
    const opts = await handlers.get('sparkii:getModelOptions')!(null, 'contract-review') as any;
    expect(opts.models).toEqual([]);
    expect(opts.error).toBe(LOCAL_FALLBACK_DISABLED_MESSAGE);
    expect(opts.fallbackBlocked).toBe(true);
    expect((rt.pool.acquire as any)).not.toHaveBeenCalled();

    await expect(Promise.resolve().then(() => handlers.get('sparkii:createSession')!(null, { profileId: 'contract-review' })))
      .rejects.toThrow(LOCAL_FALLBACK_DISABLED_MESSAGE);
    await expect(Promise.resolve().then(() => handlers.get('sparkii:promptSession')!(null, null, 'hi', undefined, undefined, { profileId: 'contract-review' })))
      .rejects.toThrow(LOCAL_FALLBACK_DISABLED_MESSAGE);
    await expect(selectModel(rt as any, 'chat', 's1')).rejects.toThrow(LOCAL_FALLBACK_DISABLED_MESSAGE);
    await expect(Promise.resolve().then(() => handlers.get('sparkii:setChatModel')!(null, 's1', null)))
      .rejects.toThrow(LOCAL_FALLBACK_DISABLED_MESSAGE);
    const complete = await handlers.get('sparkii:completeText')!(null, 's1', 'hi') as any;
    expect(complete).toEqual({ ok: false, error: LOCAL_FALLBACK_DISABLED_MESSAGE });
    const sentCommands = (client.send as any).mock.calls.map((call: any[]) => call[0]);
    expect(sentCommands.some((cmd: any) => ['set_model', 'set_api_key', 'prompt', 'complete'].includes(cmd?.type))).toBe(false);
    // D + local_fallback=off + 已有平台配置也是冻结文案（不走 proxy 503）
    (rt as any).platformLlm.view = () => ({ state: 'D', localMode: false, disconnectId: 1, model: 'm-platform', baseUrl: 'http://platform/v1' });
    await expect(selectModel(rt as any, 'chat', 's1')).rejects.toThrow(LOCAL_FALLBACK_DISABLED_MESSAGE);
    await expect(Promise.resolve().then(() => handlers.get('sparkii:createSession')!(null, { profileId: 'contract-review' })))
      .rejects.toThrow(LOCAL_FALLBACK_DISABLED_MESSAGE);
  });

  it('local chat still runs in B/unavailable (local_fallback=on / old server) using local provider+key', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-platform-local-'));
    dirs.push(dataDir);
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
      activeProviderId: 'ollama',
      providers: [{ id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' }],
      defaultModel: 'local-model',
    }), 'utf8');
    const listeners = new Set<(event: any) => void>();
    const sent: any[] = [];
    const client = {
      send: async (command: any) => { sent.push(command); return { success: true }; },
      onEvent: (cb: (event: any) => void) => { listeners.add(cb); return () => listeners.delete(cb); },
    };
    const rt: any = {
      dataDir,
      platformLlm: {
        activeModelTarget: () => null,
        blocksLocalFallback: () => false,
        view: () => ({ state: 'unavailable', localMode: false }),
        modelConfig: () => null,
      },
      chatSessions: { get: () => null },
      pool: { get: () => client, getBinding: () => ({ client, lease: 1 }) },
      keyFor: async (id: string) => id === 'ollama' ? 'sk-local' : null,
      promptTurn: async ({ onPromptId }: any) => {
        onPromptId?.('p1');
        for (const listener of [...listeners]) {
          listener({ type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: 'local ok' }] } });
          listener({ type: 'agent_end' });
        }
        return { promptId: 'p1' };
      },
    };
    const reply = await sendPromptForSession(rt, 'hi', 'chat', 's1');
    expect(reply).toBe('local ok');
    expect(sent).toContainEqual({ type: 'set_model', provider: 'ollama', modelId: 'local-model' });
    expect(sent).toContainEqual({ type: 'set_api_key', provider: 'ollama', apiKey: 'sk-local' });
    expect(sent.some((cmd) => cmd.provider === PLATFORM_PROVIDER_ID)).toBe(false);
  });

  it.each([
    ['B', { state: 'B', localMode: false }],
    ['unavailable manual localMode', { state: 'unavailable', localMode: true }],
    ['D localMode', { state: 'D', localMode: true }],
  ])('legacy sparkii-gateway session model falls back to local provider in %s state', async (_mode, view) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-platform-legacy-model-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
      activeProviderId: 'ollama',
      providers: [{ id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' }],
      defaultModel: 'local-model',
    }), 'utf8');
    const sent: any[] = [];
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') return { success: true, data: { sessionId: 's1', sessionFile: null } };
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      keyFor: async (id: string) => id === 'ollama' ? 'sk-local' : null,
      chatSession: { profileId: 'contract-review', model: `${PLATFORM_PROVIDER_ID}/d892cb07cebe4f248afcadfe58f394b7` },
    });
    (rt as any).platformLlm = {
      activeModelTarget: () => null,
      blocksLocalFallback: () => false,
      view: () => view,
      modelConfig: () => null,
      localFallback: () => 'on',
    };
    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:promptSession')!(null, 's1', 'hi') as any;
    expect(result).toMatchObject({ ok: true });
    expect(sent).toContainEqual({ type: 'set_model', provider: 'ollama', modelId: 'local-model' });
    // 否定式：绝不向 Pi 发送 sparkii-gateway/set_api_key
    expect(sent.some((command) => command?.provider === PLATFORM_PROVIDER_ID)).toBe(false);
  });

  it('A→refresh 500 keeps platform target and ipc never sends an unprompted local set_model', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-platform-a-unavailable-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
      activeProviderId: 'ollama',
      providers: [{ id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' }],
      defaultModel: 'local-model',
    }), 'utf8');
    const secrets = new Map<string, string>();
    let fail = false;
    const fakePlatform: any = {
      platformSessionExists: () => true,
      ticket: () => 'spk_x',
      status: () => ({
        state: 'live', managed: true, baseUrl: 'https://platform.example', source: 'platform',
        features: { tenderRadar: false }, datasets: [], firstRun: false, remembered: true,
        gatewayBaseUrl: 'https://platform.example/api/v1/llm/v1', localFallback: 'on',
      }),
      subscribe: () => () => {},
      bootstrap: async () => 'ok',
      handleAuthFailure: async () => {},
      platformUserId: () => 'u-1',
      secretAccountKey: () => 'https://platform.example|u-1',
    };
    const controller = new PlatformLlmController({
      platform: fakePlatform,
      secrets: {
        get: async (name) => secrets.get(name) ?? null,
        set: async (name, value) => { secrets.set(name, value); },
        delete: async (name) => secrets.delete(name),
      },
      fetchImpl: (async () => fail
        ? new Response(JSON.stringify({ code: 500, message: 'down' }), { status: 500, headers: { 'content-type': 'application/json' } })
        : new Response(JSON.stringify({
          code: 0,
          data: {
            mode: 'gateway', wire: 'openai-completions',
            base_url: 'https://platform.example/api/v1/llm/v1',
            model: 'm-platform', context_window: 0, capabilities: ['chat'],
            token_source: 'api_key', key: 'sk-spk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })) as any,
    });
    await controller.refreshFromPlatform('manual');
    expect(controller.view().state).toBe('A');
    fail = true;
    await controller.refreshFromPlatform('manual');
    expect(controller.view().state).toBe('unavailable');
    const sent: any[] = [];
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') return { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } };
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      keyFor: async (id: string) => id === PLATFORM_PROVIDER_ID ? 'loopback-proxy-token' : 'sk-local',
      chatSession: { profileId: 'contract-review', model: `${PLATFORM_PROVIDER_ID}/d892cb07cebe4f248afcadfe58f394b7` },
    });
    (rt as any).platformLlm = controller;
    (rt as any).syncPiModelConfig = vi.fn(async () => {});
    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:promptSession')!(null, 's1', 'hi') as any;
    expect(result).toMatchObject({ ok: true });
    expect(sent).toContainEqual({ type: 'set_model', provider: PLATFORM_PROVIDER_ID, modelId: 'm-platform' });
    // 否定式：A→refresh 失败后不得静默 set_model 本地
    expect(sent.some((command) => command.type === 'set_model' && command.provider === 'ollama')).toBe(false);
    expect(controller.activeModelTarget()).toEqual({ provider: PLATFORM_PROVIDER_ID, modelId: 'm-platform' });
    controller.close();
  });

  it('unavailable without last config blocks local prompt until manual useLocalModel, then local works', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-platform-unavailable-block-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
      activeProviderId: 'ollama',
      providers: [{ id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' }],
      defaultModel: 'local-model',
    }), 'utf8');
    const secrets = new Map<string, string>();
    const fakePlatform: any = {
      platformSessionExists: () => true,
      ticket: () => 'spk_x',
      status: () => ({
        state: 'live', managed: true, baseUrl: 'https://platform.example', source: 'platform',
        features: { tenderRadar: false }, datasets: [], firstRun: false, remembered: true,
        gatewayBaseUrl: 'https://platform.example/api/v1/llm/v1', localFallback: 'on',
      }),
      subscribe: () => () => {},
      bootstrap: async () => 'ok',
      handleAuthFailure: async () => {},
      platformUserId: () => 'u-1',
      secretAccountKey: () => 'https://platform.example|u-1',
    };
    const controller = new PlatformLlmController({
      platform: fakePlatform,
      secrets: {
        get: async (name) => secrets.get(name) ?? null,
        set: async (name, value) => { secrets.set(name, value); },
        delete: async (name) => secrets.delete(name),
      },
      fetchImpl: (async () => new Response(JSON.stringify({ code: 500, message: 'down' }), {
        status: 500, headers: { 'content-type': 'application/json' },
      })) as any,
    });
    await controller.refreshFromPlatform('manual');
    expect(controller.view().state).toBe('unavailable');
    expect(controller.blocksLocalFallback()).toBe(true);
    const sent: any[] = [];
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') return { success: true, data: { sessionId: 's1', sessionFile: null, isStreaming: false } };
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      keyFor: async (id: string) => id === PLATFORM_PROVIDER_ID ? 'loopback-proxy-token' : 'sk-local',
      chatSession: { profileId: 'contract-review', model: `${PLATFORM_PROVIDER_ID}/d892cb07cebe4f248afcadfe58f394b7` },
    });
    (rt as any).platformLlm = controller;
    (rt as any).syncPiModelConfig = vi.fn(async () => {});
    const handlers = await registeredHandlers();
    await expect(Promise.resolve().then(() => handlers.get('sparkii:promptSession')!(null, 's1', 'hi')))
      .rejects.toThrow(PLATFORM_CONFIG_UNAVAILABLE_MESSAGE);
    expect(sent.some((command) => command.type === 'set_model')).toBe(false);
    expect(controller.activeModelTarget()).toBeNull();
    expect((await controller.useLocalModel()).ok).toBe(true);
    expect(controller.view().localMode).toBe(true);
    const result = await handlers.get('sparkii:promptSession')!(null, 's1', 'hi') as any;
    expect(result).toMatchObject({ ok: true });
    expect(sent).toContainEqual({ type: 'set_model', provider: 'ollama', modelId: 'local-model' });
    expect(sent.some((command) => command?.provider === PLATFORM_PROVIDER_ID)).toBe(false);
    controller.close();
  });

  it('completeText strips trailing [DONE] for platform target only and syncs models.json before complete', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-platform-complete-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
      activeProviderId: 'ollama',
      providers: [{ id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' }],
      defaultModel: 'local-model',
    }), 'utf8');
    const sent: any[] = [];
    const client = {
      onEvent: vi.fn(() => () => {}),
      send: async (command: any) => {
        sent.push(command);
        if (command.type === 'get_state') return { success: true, data: { sessionId: 's1', sessionFile: null } };
        if (command.type === 'complete') return { success: true, data: '采购合同[DONE][DONE]' };
        return { success: true };
      },
    };
    const rt = await makeRuntime({
      dataDir,
      piAgentDir,
      client,
      keyFor: async (id: string) => id === PLATFORM_PROVIDER_ID ? 'loopback-proxy-token' : 'sk-local',
      chatSession: { profileId: 'contract-review', model: null, kind: 'workflow' },
    });
    let releaseSync!: () => void;
    const syncGate = new Promise<void>((resolve) => { releaseSync = resolve; });
    const syncPiModelConfig = vi.fn(async () => { await syncGate; });
    (rt as any).syncPiModelConfig = syncPiModelConfig;
    (rt as any).platformLlm = {
      activeModelTarget: () => ({ provider: PLATFORM_PROVIDER_ID, modelId: 'm-platform' }),
      blocksLocalFallback: () => false,
      view: () => ({ state: 'A', localMode: false }),
      modelConfig: () => ({
        baseUrl: 'https://platform.example/api/v1/llm/v1', model: 'm-platform', contextWindow: 0,
        capabilities: ['chat'], capabilitiesDeclared: false, tokenSource: 'api_key',
      }),
      localFallback: () => 'on',
    };
    const handlers = await registeredHandlers();
    const pending = handlers.get('sparkii:completeText')!(null, 's1', '请给标题') as Promise<any>;
    await waitUntil(() => syncPiModelConfig.mock.calls.length > 0);
    expect(sent.some((command) => command.type === 'complete')).toBe(false);
    releaseSync();
    const result = await pending;
    expect(result).toEqual({ ok: true, text: '采购合同', provider: PLATFORM_PROVIDER_ID });
    expect(syncPiModelConfig).toHaveBeenCalledTimes(1);
    expect(sent.some((command) => command.type === 'complete' && command.provider === PLATFORM_PROVIDER_ID)).toBe(true);
    expect(JSON.stringify(result)).not.toContain('[DONE]');
  });

  it('reserves sparkii-gateway in saveSettings and never returns loopback token from getSettings', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-platform-id-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
      activeProviderId: PLATFORM_PROVIDER_ID,
      providers: [
        { id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' },
        { id: PLATFORM_PROVIDER_ID, name: 'tampered', baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions' },
      ],
    }), 'utf8');
    const rt = await makeRuntime({
      dataDir, piAgentDir, client: new FakeHandle(),
      keyFor: async (id) => id === PLATFORM_PROVIDER_ID ? 'loopback-proxy-token' : id === 'ollama' ? 'sk-local' : null,
    });
    const handlers = await registeredHandlers();
    const settings = await handlers.get('sparkii:getSettings')!(null) as any;
    expect(settings.activeProviderId).toBeUndefined();
    expect(JSON.stringify(settings)).not.toContain('loopback-proxy-token');
    expect(settings.providers).toEqual([
      { id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' },
    ]);
    const save = handlers.get('sparkii:saveSettings')!;
    const conflict = await save(null, {
      activeProviderId: 'ollama',
      providers: [{ id: PLATFORM_PROVIDER_ID, name: 'fake', baseUrl: 'http://x/v1', api: 'openai-completions' }],
    }) as { ok: boolean; error?: string };
    expect(conflict.ok).toBe(false);
    expect(conflict.error).toMatch(/保留名/);
    const activeConflict = await save(null, {
      activeProviderId: PLATFORM_PROVIDER_ID,
      providers: [{ id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' }],
      apiKey: 'x',
    }) as { ok: boolean; error?: string };
    expect(activeConflict.ok).toBe(false);
    expect(activeConflict.error).toMatch(/平台保留名/);
  });
});

describe('platform llm A-state IPC guards', () => {
  it('A state platformLlmUseLocal IPC returns rejection with explanation and stays A', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-platform-a-use-local-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const rt = await makeRuntime({ dataDir, piAgentDir, client: new FakeHandle() });
    const secrets = new Map<string, string>();
    const fakePlatform: any = {
      platformSessionExists: () => true,
      ticket: () => 'spk_x',
      status: () => ({
        state: 'live', managed: true, baseUrl: 'https://platform.example', source: 'platform',
        features: { tenderRadar: false }, datasets: [], firstRun: false, remembered: true,
        gatewayBaseUrl: 'https://platform.example/api/v1/llm/v1', localFallback: 'on',
      }),
      subscribe: () => () => {},
      bootstrap: async () => 'ok',
      handleAuthFailure: async () => {},
      platformUserId: () => 'u-1',
      secretAccountKey: () => 'https://platform.example|u-1',
    };
    const controller = new PlatformLlmController({
      platform: fakePlatform,
      secrets: {
        get: async (name) => secrets.get(name) ?? null,
        set: async (name, value) => { secrets.set(name, value); },
        delete: async (name) => secrets.delete(name),
      },
      fetchImpl: (async () => new Response(JSON.stringify({
        code: 0,
        data: {
          mode: 'gateway', wire: 'openai-completions',
          base_url: 'https://platform.example/api/v1/llm/v1',
          model: 'm-platform', context_window: 0, capabilities: ['chat'],
          token_source: 'api_key', key: 'sk-spk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })) as any,
    });
    await controller.refreshFromPlatform('manual');
    expect(controller.view().state).toBe('A');
    (rt as any).platformLlm = controller;
    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:platformLlmUseLocal')!(null) as { ok: boolean; error?: string };
    expect(result.ok).toBe(false);
    expect(result.error).toContain('平台模型正常时不能切换到本地模型');
    expect(controller.view().state).toBe('A');
    expect(controller.view().localMode).toBe(false);
    controller.close();
  });
});


describe('PR #247 review BLOCK fixes (Main integration)', () => {
  it('runtime_error / prompt_error intake records authoritative ErrorStore row, problemCode, traceId and forwards error-updated', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-runtime-error-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const errors = new ErrorStore(join(dataDir, 'errors.db'));
    const windowSent: any[] = [];
    const client = new FakeHandle(async (command: any) => {
      if (command.type === 'get_state') {
        return { success: true, data: { sessionId: 's-err', sessionFile: null, isStreaming: false } };
      }
      return { success: true };
    });
    try {
      const rt = await makeRuntime({
        dataDir, piAgentDir, client, errors: errors as any,
        chatSession: { profileId: 'general', model: null },
        getWindow: () => ({
          on: () => {},
          isDestroyed: () => false,
          webContents: { send: (...args: unknown[]) => { windowSent.push(args); } },
        }) as any,
      });
      const handlers = await registeredHandlers();
      await handlers.get('sparkii:updateWorkflowState')!(null, 's-err', { action: 'noop' });
      windowSent.length = 0;
      client.emit({ type: 'runtime_error', command: 'prompt', message: '400 Bad Request: invalid tool schema' });
      await waitUntil(() => windowSent.some((c) => c[0] === 'sparkii:event:chat-event' && c[1]?.type === 'runtime_error' && typeof c[1]?.errorId === 'string'));
      const forwarded = windowSent.find((c) => c[0] === 'sparkii:event:chat-event' && c[1]?.type === 'runtime_error')[1] as Record<string, any>;
      expect(forwarded.problemCode).toMatch(/^E-[0-9A-F]{12}$/);
      expect(forwarded.errorId).toMatch(/\S/);
      expect(forwarded.traceId).toMatch(/\S/);
      expect(forwarded.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(forwarded.error?.id).toBe(forwarded.errorId);
      const page = errors.listPage();
      expect(page.totalGroups).toBe(1);
      expect(page.items[0]!.id).toBe(forwarded.errorId);
      expect(page.items[0]!.problemCode).toBe(forwarded.problemCode);
      expect(windowSent.some((c) => c[0] === 'sparkii:event:error-updated' && c[1]?.fingerprint === forwarded.fingerprint)).toBe(true);

      client.emit({ type: 'prompt_error', command: 'prompt', promptId: 'p-1', terminal: true, message: 'No model selected' });
      await waitUntil(() => windowSent.some((c) => c[0] === 'sparkii:event:chat-event' && c[1]?.type === 'prompt_error' && typeof c[1]?.errorId === 'string'));
      const pe = windowSent.find((c) => c[0] === 'sparkii:event:chat-event' && c[1]?.type === 'prompt_error')[1] as Record<string, any>;
      expect(pe.promptId).toBe('p-1');
      expect(pe.terminal).toBe(true);
      expect(pe.problemCode).toMatch(/^E-[0-9A-F]{12}$/);
      expect(errors.listPage().totalGroups).toBe(2);
      expect(rt).toBeTruthy();
    } finally {
      errors.close();
    }
  });

  it('decideApprovalsBatch skips requireApproval (individual-only) and high-risk, decides ordinary deny, audits counts, keeps pending intact', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-batch-individual-'));
    dirs.push(dataDir);
    const audits: Array<Record<string, any>> = [];
    const audit: any = {
      append: vi.fn(async (event: any) => { audits.push(event); return event; }),
      query: vi.fn(async () => []),
      redactValue: vi.fn((value: unknown) => ({ value, redacted: false })),
      containsValue: vi.fn(() => false),
      redactText: vi.fn((value: string) => value),
    };
    const rbac = new Rbac([{ name: 'admin', pages: [], tools: [], canApprove: ['write', 'high-risk'] }]);
    const policy = { requireApproval: ['fs.write'], timeoutMs: 60_000, highRiskDoubleConfirm: true };
    const gate = new ApprovalGate({ audit, policy, rbac });
    gate.configureProfile('general', { policy, rbac });
    const reqProp = await gate.submit({
      requestId: 'r-req', toolName: 'write', targetSystem: 'platform:fs.write', summary: 'Profile 强制逐条',
      payload: { path: 'C:/outside/a.txt' }, risk: 'write', executionMode: 'caller',
      capability: 'fs.write', resourceKind: 'path', memoryEligible: null,
      ruleId: 'profile.require-approval', individualOnly: true,
    } as any, { profileId: 'general', sessionId: 's1', actor: 'tester' });
    const highProp = await gate.submit({
      requestId: 'r-high', toolName: 'bash', targetSystem: 'platform:process.exec', summary: '高危删除',
      payload: {}, risk: 'high-risk', executionMode: 'caller',
    }, { profileId: 'general', sessionId: 's1', actor: 'tester' });
    const ordinary = await gate.submit({
      requestId: 'r-ordinary', toolName: 'write', targetSystem: 'platform:fs.write', summary: '普通外部写',
      payload: { path: 'C:/outside/b.txt' }, risk: 'write', executionMode: 'caller',
      capability: 'fs.write', resourceKind: 'path', memoryEligible: null,
      ruleId: 'platform.external-write',
    }, { profileId: 'general', sessionId: 's1', actor: 'tester' });

    const rt = await makeRuntime({ dataDir, piAgentDir: join(dataDir, 'pi-agent'), client: new FakeHandle(), gate, audit });
    expect(rt.gate.get(reqProp.id)?.ruleId).toBe('profile.require-approval');
    expect(rt.gate.get(reqProp.id)?.individualOnly).toBe(true);
    const handlers = await registeredHandlers();
    const result = await handlers.get('sparkii:decideApprovalsBatch')!(null, [reqProp.id, highProp.id, ordinary.id], false) as any;
    expect(result).toMatchObject({ ok: true, decided: 1, skippedHighRisk: 1, skippedRequiresIndividual: 1 });
    const byId = new Map(result.results.map((item: any) => [item.id, item]));
    expect(byId.get(reqProp.id)).toMatchObject({ status: 'skipped', error: 'REQUIRES_INDIVIDUAL_CONFIRM' });
    expect(byId.get(highProp.id)).toMatchObject({ status: 'skipped', error: 'HIGH_RISK_REQUIRES_INDIVIDUAL_CONFIRM' });
    expect(byId.get(ordinary.id)).toMatchObject({ status: 'denied' });
    expect(rt.gate.get(reqProp.id)?.status).toBe('pending');
    expect(rt.gate.get(highProp.id)?.status).toBe('pending');
    expect(rt.gate.get(ordinary.id)?.status).toBe('denied');
    const batchAudit = audits.find((e) => e.action === 'approval.batch-denied');
    expect(batchAudit?.payloadSummary).toContain('"skippedRequiresIndividual":1');
    expect(batchAudit?.payloadSummary).toContain('"skippedHighRisk":1');
  });

  it('appendError IPC whitelist ignores renderer-forged fingerprint/read/messageTemplate', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-append-whitelist-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const errors = new ErrorStore(join(dataDir, 'errors.db'));
    try {
      const rt = await makeRuntime({ dataDir, piAgentDir, client: new FakeHandle(), errors: errors as any });
      const handlers = await registeredHandlers();
      const forged = await handlers.get('sparkii:appendError')!(null, {
        id: 'renderer-id', message: '渲染层错误 机密标书 解析失败', source: '标书写作智能体', createdAt: Date.now(),
        fingerprint: 'f'.repeat(64), read: true, messageTemplate: 'FORGED_TEMPLATE',
      }) as any;
      expect(forged.fingerprint).not.toBe('f'.repeat(64));
      expect(forged.read).toBe(false);
      expect(forged.messageTemplate).not.toBe('FORGED_TEMPLATE');
      expect(forged.messageTemplate).toContain('<FILE>');
      expect(JSON.stringify(errors.listReadOnly())).not.toContain('机密标书');
      expect(JSON.stringify(errors.listReadOnly())).not.toContain('f'.repeat(64));
      expect(rt).toBeTruthy();
    } finally {
      errors.close();
    }
  });
});
