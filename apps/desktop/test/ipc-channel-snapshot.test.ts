import { describe, expect, it, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readIpcSource } from './ipc-source-helper.js';

const { handlers, order } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  order: [] as string[],
}));

vi.mock('electron', async () => {
  const { tmpdir } = await import('node:os');
  const { join: joinPath } = await import('node:path');
  return {
    getHandlers: () => handlers,
    ipcMain: {
      handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
        handlers.set(channel, fn);
        order.push(channel);
      },
    },
    app: {
      getPath: (name: string) => (name === 'documents' ? joinPath(tmpdir(), 'sparkii-ipc-snapshot-docs') : ''),
      getVersion: () => '0.2.4',
      on: () => {},
      once: () => {},
      quit: () => {},
    },
    dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
    shell: { openPath: vi.fn(async () => '') },
    nativeImage: { createFromPath: vi.fn() },
    safeStorage: { isEncryptionAvailable: () => false },
  };
});

vi.mock('../electron/main/document-parse-supervisor.js', () => ({
  getDocumentParseSupervisor: () => ({
    failSession: vi.fn(async () => {}),
    subscribe: vi.fn(() => () => {}),
    snapshot: vi.fn(() => ({ status: 'stopped', waiting: [] })),
    stopCurrent: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
    beginQuit: vi.fn(async () => {}),
    setIdleMinutes: vi.fn(),
    setKeepResident: vi.fn(),
    clearCircuit: vi.fn(),
    setErrorReporter: vi.fn(),
    setDiagnosticLogger: vi.fn(),
    hasActiveJobForSession: vi.fn(() => false),
  }),
}));

import { registerIpc } from '../electron/main/ipc.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const snapshot = JSON.parse(readFileSync(join(testDir, 'fixtures', 'ipc-channel-snapshot.json'), 'utf8')) as {
  version: number; count: number; channels: string[]; keyErrorCodes: string[]; updateChannels: string[];
};

function fakeRuntime(dataDir: string) {
  return {
    profiles: new Map(),
    agents: new Map(),
    gate: {},
    executor: {},
    audit: { append: async () => {}, query: async () => [] },
    errors: { append: () => {} },
    pool: { subscribe: () => () => {}, acquire: async () => ({ client: {} }), release: async () => {} },
    subject: { userId: 'tester', roles: [] as string[] },
    security: undefined,
    chatSessions: { get: () => null, list: () => [] },
    dataDir,
    keyFor: async () => null,
    setKey: async () => {},
    knowledgeToken: async () => null,
    setKnowledgeToken: async () => {},
    agentOf: () => ({}),
    platform: {
      subscribe: () => () => {},
      status: () => ({ state: 'loggedOut', baseUrl: '', source: 'local', features: { tenderRadar: false }, datasets: [], firstRun: false, remembered: true }),
      diagnostics: () => ({}),
      platformSessionExists: () => false,
      knowledgeConnection: () => null,
      handleAuthFailure: async () => {},
    },
  } as any;
}

function staticChannels(): string[] {
  const src = readIpcSource();
  return [...src.matchAll(/ipcMain\.handle\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]!);
}

describe('P1-2 IPC channel snapshot (174 channels)', () => {
  beforeEach(() => {
    handlers.clear();
    order.length = 0;
  });

  it('snapshot fixture keeps 174 unique channels and key error codes', () => {
    expect(snapshot.version).toBe(1);
    expect(snapshot.count).toBe(174);
    expect(snapshot.channels).toHaveLength(174);
    expect(new Set(snapshot.channels).size).toBe(174);
    expect(snapshot.updateChannels).toHaveLength(12);
    expect(snapshot.keyErrorCodes).toContain('PRIVACY_PENDING_UNKNOWN');
    expect(snapshot.keyErrorCodes).toContain('POINTER_INVALID');
  });

  it('static regex extraction (including multi-line parseDocumentPreview) equals snapshot', () => {
    const channels = staticChannels();
    expect(channels).toHaveLength(174);
    // Static extraction is file-grouped; runtime registration below is authoritative for order.
    expect([...channels].sort()).toEqual([...snapshot.channels].sort());
  });

  it('runtime mock registration equals snapshot order, has no duplicates and count 174', () => {
    registerIpc(fakeRuntime('/tmp/ipc-snapshot-1'), () => null, {
      level: 'info', export: async () => '', log: async () => {},
    } as any);
    expect(order).toHaveLength(174);
    expect(new Set(order).size).toBe(174);
    expect(order).toEqual(snapshot.channels);
    expect([...handlers.keys()].sort()).toEqual([...snapshot.channels].sort());
  });

  it('registering the same runtime twice is rejected (context singleton guard)', () => {
    const rt = fakeRuntime('/tmp/ipc-snapshot-2');
    const logger = { level: 'info', export: async () => '', log: async () => {} } as any;
    registerIpc(rt, () => null, logger);
    expect(() => registerIpc(rt, () => null, logger)).toThrow(/twice/);
  });
});
