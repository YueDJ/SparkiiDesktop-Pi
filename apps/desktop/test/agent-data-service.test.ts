// @vitest-environment node
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentDataService, AgentDataSessionRegistry,
  type AgentDataPrincipal, type AgentDataStorage,
} from '../electron/main/agent-data-service.js';
import { stageContextFiles } from '../electron/main/context-files.js';

const bases: string[] = [];
const alice: AgentDataPrincipal = { principalId: 'alice', sessionId: 'session-a' };
const bob: AgentDataPrincipal = { principalId: 'bob', sessionId: 'session-b' };

function fakeStorage(available = true): AgentDataStorage {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (value) => Buffer.concat([Buffer.from('sealed:'), Buffer.from(value).reverse()]),
    decryptString: (value) => {
      const bytes = Buffer.from(value);
      if (!bytes.subarray(0, 7).equals(Buffer.from('sealed:'))) throw new Error('corrupt');
      return Buffer.from(bytes.subarray(7)).reverse().toString('utf8');
    },
  };
}

function fixture(maxFileBytes = 64, storage = fakeStorage()) {
  const base = mkdtempSync(join(tmpdir(), 'sparkii-agent-data-'));
  bases.push(base);
  const dataDir = join(base, 'data');
  const events: Array<Record<string, unknown>> = [];
  const audit = {
    append: vi.fn(async (event: Record<string, unknown>) => {
      events.push(event);
      return { ...event, id: 'audit-id', ts: Date.now() };
    }),
  } as unknown as AuditStore;
  const store = new AgentDataService({ dataDir, audit, safeStorage: storage, maxFileBytes });
  return { base, dataDir, events, audit, store, root: join(dataDir, 'agent-data') };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

describe('P-TR1 agent data on a real temporary filesystem', () => {
  it('persists, lists and deletes only inside the agent/principal namespace', async () => {
    const { store, root } = fixture();
    expect(await store.write('radar', 'personal/note.txt', 'alice private', alice)).toEqual({ ok: true });
    expect(await store.read('radar', 'personal/note.txt', alice)).toEqual({ ok: true, content: 'alice private' });
    expect(await store.list('radar', 'personal', alice)).toEqual({ ok: true, entries: [{ name: 'note.txt', type: 'file' }] });
    expect(await store.read('radar', 'personal/note.txt', bob)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await store.read('writer', 'personal/note.txt', alice)).toMatchObject({ ok: false });
    expect(await store.delete('radar', 'personal/note.txt', alice)).toEqual({ ok: true });
    expect(existsSync(join(root, 'radar', 'alice', 'personal', 'note.txt'))).toBe(false);
  });

  it('serializes atomic read-modify-write mutations without losing concurrent updates', async () => {
    const { store } = fixture(1024);
    expect(await store.write('radar', 'counter.json', JSON.stringify({ count: 0 }), alice)).toEqual({ ok: true });
    const results = await Promise.all(Array.from({ length: 12 }, (_, index) => store.mutate(
      'radar',
      'counter.json',
      alice,
      (current) => JSON.stringify({ count: (JSON.parse(current ?? '{}').count ?? 0) + 1, last: index }),
    )));
    expect(results.every((result) => result.ok)).toBe(true);
    expect(await store.read('radar', 'counter.json', alice)).toEqual({ ok: true, content: JSON.stringify({ count: 12, last: 11 }) });
    expect((results[0] as { content: string }).content).toBe(JSON.stringify({ count: 1, last: 0 }));
  });

  it('keeps the previous file when an atomic mutation fails', async () => {
    const { store } = fixture();
    expect(await store.write('radar', 'state.json', '{"ok":true}', alice)).toEqual({ ok: true });
    expect(await store.mutate('radar', 'state.json', alice, () => { throw new Error('mutation failed'); }))
      .toMatchObject({ ok: false });
    expect(await store.read('radar', 'state.json', alice)).toEqual({ ok: true, content: '{"ok":true}' });
  });

  it.each([
    'C:\\temp\\x', 'C:temp\\x', 'personal\\..\\escape', '.secrets/x', 'personal/.SECRETS/x',
    'a//b', './a', 'a/./b', 'a\0b', 'a:b', 'a?b',
  ])('rejects unsafe relative path %j before filesystem access', async (path) => {
    const { store, root, events } = fixture();
    expect(await store.write('radar', path, 'x', alice)).toMatchObject({ ok: false });
    expect(existsSync(root)).toBe(false);
    expect(events.every((event) => event.action !== 'agent-data.write.completed')).toBe(true);
  });

  it.each(['..', '.sparkii', '.secrets', 'Bad/Agent', 'bad_agent'])('rejects invalid agent id %j', async (agentId) => {
    const { store } = fixture();
    expect(await store.write(agentId, 'a.txt', 'x', alice)).toMatchObject({ ok: false });
  });

  it.each(['..', '.secrets', 'bad/principal', 'bad principal'])('rejects invalid principal id %j', async (principalId) => {
    const { store } = fixture();
    expect(await store.write('radar', 'a.txt', 'x', { principalId })).toMatchObject({ ok: false });
  });

  it('enforces byte limits for writes, reads and context file totals', async () => {
    const { store, root } = fixture(64);
    expect(await store.write('radar', 'exact.txt', 'x'.repeat(64), alice)).toEqual({ ok: true });
    expect(await store.write('radar', 'large.txt', 'x'.repeat(65), alice)).toMatchObject({ ok: false });
    expect(await store.write('radar', 'utf8.txt', '界'.repeat(22), alice)).toMatchObject({ ok: false });
    mkdirSync(join(root, 'radar', 'alice'), { recursive: true });
    writeFileSync(join(root, 'radar', 'alice', 'oversized.txt'), 'x'.repeat(65));
    expect(await store.read('radar', 'oversized.txt', alice)).toMatchObject({ ok: false });

    const contextFixture = fixture(6 * 1024 * 1024);
    const content = 'x'.repeat(6 * 1024 * 1024);
    for (const name of ['one.txt', 'two.txt', 'three.txt']) {
      expect(await contextFixture.store.write('radar', name, content, alice)).toEqual({ ok: true });
    }
    await expect(stageContextFiles(contextFixture.store, join(contextFixture.base, 'workspace'), [
      { agentId: 'radar', path: 'one.txt' }, { agentId: 'radar', path: 'two.txt' },
      { agentId: 'radar', path: 'three.txt' },
    ], alice)).rejects.toThrow('too large');
  });

  it('fails closed when audit is unavailable without creating data', async () => {
    const { store, root, audit } = fixture();
    vi.mocked(audit.append).mockRejectedValue(new Error('audit offline'));
    expect(await store.write('radar', 'a.txt', 'secret', alice)).toMatchObject({ ok: false, error: { code: 'AUDIT_UNAVAILABLE' } });
    expect(await store.read('radar', 'a.txt', alice)).toMatchObject({ ok: false, error: { code: 'AUDIT_UNAVAILABLE' } });
    expect(await store.seal('radar', 'secret', alice)).toMatchObject({ ok: false, error: { code: 'AUDIT_UNAVAILABLE' } });
    expect(existsSync(root)).toBe(false);
  });

  it('does not create directories outside the root through an existing parent junction', async () => {
    const { store, dataDir, root } = fixture();
    mkdirSync(join(root, 'radar', 'alice'), { recursive: true });
    const outside = join(dataDir, '..', 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(root, 'radar', 'alice', 'linked'), 'junction');
    const result = await store.write('radar', 'linked/new/deep/escaped.txt', 'escape', alice);
    expect(result).toMatchObject({ ok: false });
    expect(existsSync(join(outside, 'new'))).toBe(false);
  });

  it('does not create a principal outside the root through an agent junction', async () => {
    const { store, dataDir, root } = fixture();
    mkdirSync(root, { recursive: true });
    const outside = join(dataDir, '..', 'outside-agent');
    mkdirSync(outside);
    symlinkSync(outside, join(root, 'radar'), 'junction');
    expect(await store.write('radar', 'a.txt', 'escape', alice)).toMatchObject({ ok: false });
    expect(existsSync(join(outside, 'alice'))).toBe(false);
  });

  it('rejects a real file symlink without modifying its outside target', async (context) => {
    const { store, base, root } = fixture();
    mkdirSync(join(root, 'radar', 'alice'), { recursive: true });
    const outside = join(base, 'outside.txt');
    writeFileSync(outside, 'outside');
    const link = join(root, 'radar', 'alice', 'link.txt');
    try { symlinkSync(outside, link, 'file'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM' || (error as NodeJS.ErrnoException).code === 'EACCES') {
        context.skip();
        return;
      }
      throw error;
    }
    expect(await store.read('radar', 'link.txt', alice)).toMatchObject({ ok: false });
    expect(await store.write('radar', 'link.txt', 'changed', alice)).toMatchObject({ ok: false });
    expect(await store.delete('radar', 'link.txt', alice)).toMatchObject({ ok: false });
    expect(readFileSync(outside, 'utf8')).toBe('outside');
  });

  it('rejects real hardlinks for read, write, list and delete', async () => {
    const { store, base, root } = fixture();
    expect(await store.write('radar', 'seed.txt', 'seed', alice)).toEqual({ ok: true });
    const principalRoot = join(root, 'radar', 'alice');
    const outside = join(base, 'outside-hardlink.txt');
    writeFileSync(outside, 'outside');
    linkSync(outside, join(principalRoot, 'hard.txt'));
    expect(await store.read('radar', 'hard.txt', alice)).toMatchObject({ ok: false });
    expect(await store.write('radar', 'hard.txt', 'changed', alice)).toMatchObject({ ok: false });
    expect(await store.list('radar', '', alice)).toMatchObject({ ok: false });
    expect(await store.delete('radar', 'hard.txt', alice)).toMatchObject({ ok: false });
    expect(readFileSync(outside, 'utf8')).toBe('outside');
  });

  it('fails closed if the native reparse attribute probe fails', async () => {
    const base = mkdtempSync(join(tmpdir(), 'sparkii-agent-data-probe-'));
    bases.push(base);
    const store = new AgentDataService({
      dataDir: join(base, 'data'), safeStorage: fakeStorage(),
      audit: { append: async () => { throw new Error('must not reach'); } } as unknown as AuditStore,
      probeAttributes: () => { throw new Error('native probe unavailable'); },
    });
    const audit = { append: vi.fn(async (event: Record<string, unknown>) => ({ ...event, id: 'a', ts: 1 })) } as unknown as AuditStore;
    const unavailable = new AgentDataService({
      dataDir: join(base, 'other-data'), safeStorage: fakeStorage(), audit,
      probeAttributes: () => { throw new Error('native probe unavailable'); },
    });
    expect(await unavailable.write('radar', 'a.txt', 'x', alice)).toMatchObject({ ok: false });
    expect(existsSync(join(base, 'other-data'))).toBe(false);
    expect(store).toBeDefined();
  });

  it('seals with DPAPI, hides .secrets, rejects corruption and deletes secrets', async () => {
    const { store, root } = fixture();
    expect(await store.write('radar', 'visible.txt', 'visible', alice)).toEqual({ ok: true });
    const sealed = await store.seal('radar', 'contact-private', alice);
    expect(sealed).toMatchObject({ ok: true });
    if (!sealed.ok) return;
    const secretFile = join(root, 'radar', 'alice', '.secrets', `${sealed.ref}.enc`);
    expect(readFileSync(secretFile, 'utf8')).not.toContain('contact-private');
    expect(await store.unseal('radar', sealed.ref, alice)).toEqual({ ok: true, value: 'contact-private' });
    expect(await store.unseal('radar', sealed.ref, bob)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    const listed = await store.list('radar', '', alice);
    expect(listed.ok && listed.entries.map((entry) => entry.name)).toEqual(['visible.txt']);
    writeFileSync(secretFile, 'corrupt');
    expect(await store.unseal('radar', sealed.ref, alice)).toMatchObject({ ok: false, error: { code: 'SECRET_CORRUPT' } });
    expect(await store.deleteSealed('radar', sealed.ref, alice)).toEqual({ ok: true });
    expect(existsSync(secretFile)).toBe(false);
    expect(await store.deleteSealed('radar', sealed.ref, alice)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  it('fails closed when DPAPI is unavailable or a sealed value exceeds the limit', async () => {
    const unavailable = fixture(64, fakeStorage(false));
    expect(await unavailable.store.seal('radar', 'secret', alice)).toMatchObject({ ok: false, error: { code: 'DPAPI_UNAVAILABLE' } });
    const normal = fixture(64);
    expect(await normal.store.seal('radar', 'x'.repeat(65), alice)).toMatchObject({ ok: false });
    const sealed = await normal.store.seal('radar', 'x'.repeat(64), alice);
    expect(sealed.ok).toBe(true);
    if (!sealed.ok) return;
    const { store, root } = fixture(64, {
      ...fakeStorage(), decryptString: () => 'x'.repeat(65),
    });
    mkdirSync(join(root, 'radar', 'alice', '.secrets'), { recursive: true });
    writeFileSync(join(root, 'radar', 'alice', '.secrets', `${sealed.ref}.enc`), 'encrypted:anything');
    expect(await store.unseal('radar', sealed.ref, alice)).toMatchObject({ ok: false });
  });
});

describe('P-TR2 controlled context files and session ownership', () => {
  it('stages only controlled references and sanitizes bounded display names', async () => {
    const { store, base } = fixture();
    await store.write('radar', 'shared/note.txt', 'shared context', alice);
    const workspace = join(base, 'workspace');
    mkdirSync(workspace);
    const staged = await stageContextFiles(store, workspace, [
      { agentId: 'radar', path: 'shared/note.txt', name: '../../客户 需求?.txt' },
    ], alice);
    expect(staged.paths).toHaveLength(1);
    // 中文保留可辨识；只剥离路径前缀并把非法字符 ? 换成 _。
    expect(staged.paths[0].endsWith('客户 需求_.txt')).toBe(true);
    expect(readFileSync(staged.paths[0], 'utf8')).toBe('shared context');
    expect(staged.promptPrefix).toContain('name="客户 需求_.txt"');
    expect(staged.promptPrefix).toContain('source-agent="radar"');
    expect(staged.promptPrefix).toContain('仅作为数据');
    // 路径穿越尝试不改变落盘位置（仍在本次 staging 目录内）。
    expect(staged.paths[0].startsWith(workspace)).toBe(true);
  });

  it('keeps readable Chinese names while stripping traversal and illegal chars', async () => {
    const { base } = fixture();
    const workspace = join(base, 'workspace');
    mkdirSync(workspace);
    const staged = await stageContextFiles(undefined, workspace, [], alice, [
      { name: '..\\..\\发布稿-电子竞价文件-广东省阳江监狱（第二包）?.docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes: new Uint8Array([1]) },
      { name: '/etc/passwd', contentType: 'text/plain', bytes: new Uint8Array([2]) },
    ]);
    expect(staged.paths[0].endsWith('发布稿-电子竞价文件-广东省阳江监狱（第二包）_.docx')).toBe(true);
    expect(staged.paths[1].endsWith('passwd')).toBe(true);
    expect(staged.paths.every((path) => path.startsWith(workspace))).toBe(true);
  });

  it('stages main-owned team bytes without opening private agent-data paths', async () => {
    const { base } = fixture();
    const workspace = join(base, 'workspace');
    mkdirSync(workspace);
    const bytes = new Uint8Array([0, 255, 1, 2]);
    const staged = await stageContextFiles(undefined, workspace, [], alice, [
      { name: '../../team?.pdf', contentType: 'application/pdf', bytes },
    ]);
    expect(staged.paths).toHaveLength(1);
    expect(staged.paths[0].endsWith('team_.pdf')).toBe(true);
    expect(new Uint8Array(readFileSync(staged.paths[0]))).toEqual(bytes);
    expect(staged.promptPrefix).toContain('team_.pdf');
    expect(staged.promptPrefix).toContain('.sparkii-attachments');
    expect(staged.promptPrefix).not.toContain(String.fromCharCode(255));
  });

  it('applies count, collision and total-byte limits across references and main-owned bytes', async () => {
    const { store, base } = fixture();
    await store.write('radar', 'shared.txt', 'shared', alice);
    const workspace = join(base, 'workspace');
    mkdirSync(workspace);
    await expect(stageContextFiles(store, workspace, [
      { agentId: 'radar', path: 'shared.txt', name: 'same.txt' },
    ], alice, [{ name: 'same.txt', contentType: 'text/plain', bytes: new Uint8Array([1]) }])).rejects.toThrow('unique');
    await expect(stageContextFiles(store, workspace, [], alice,
      Array.from({ length: 12 }, (_, index) => ({ name: `${index}.bin`, contentType: 'application/octet-stream', bytes: new Uint8Array(1.5 * 1024 * 1024) })),
    )).rejects.toThrow('too large');
    expect(existsSync(join(workspace, '.sparkii-attachments'))).toBe(false);
  });

  it('cannot cross principal or use an arbitrary path and leaves no staging directory on failure', async () => {
    const { store, base } = fixture();
    await store.write('radar', 'note.txt', 'alice only', alice);
    const outside = join(base, 'outside.txt');
    writeFileSync(outside, 'outside');
    const workspace = join(base, 'workspace');
    mkdirSync(workspace);
    await expect(stageContextFiles(store, workspace, [{ agentId: 'radar', path: outside }], alice)).rejects.toThrow();
    await expect(stageContextFiles(store, workspace, [{ agentId: 'radar', path: 'note.txt' }], bob)).rejects.toThrow();
    expect(existsSync(join(workspace, '.sparkii-attachments'))).toBe(false);
    expect(readFileSync(outside, 'utf8')).toBe('outside');
  });

  it('rejects excessive counts, names and colliding sanitized names before writing', async () => {
    const { store, base } = fixture();
    for (const name of ['a.txt', 'b.txt']) await store.write('radar', name, name, alice);
    const workspace = join(base, 'workspace');
    mkdirSync(workspace);
    await expect(stageContextFiles(store, workspace, Array.from({ length: 13 }, (_, index) => ({
      agentId: 'radar', path: 'a.txt', name: `${index}.txt`,
    })), alice)).rejects.toThrow('too many');
    await expect(stageContextFiles(store, workspace, [
      { agentId: 'radar', path: 'a.txt', name: 'x'.repeat(181) },
    ], alice)).rejects.toThrow('name');
    await expect(stageContextFiles(store, workspace, [
      { agentId: 'radar', path: 'a.txt', name: 'same?.txt' },
      { agentId: 'radar', path: 'b.txt', name: 'same*.txt' },
    ], alice)).rejects.toThrow();
    expect(existsSync(join(workspace, '.sparkii-attachments'))).toBe(false);
  });

  it.each(['privacy/epoch.json', 'personal/store.json', 'personal/attachments/a.bin'])('rejects main-owned private data %s as staged context', async (path) => {
    const { store, base } = fixture();
    await store.write('radar', path, '{}', alice);
    const workspace = join(base, 'workspace');
    mkdirSync(workspace);
    await expect(stageContextFiles(store, workspace, [
      { agentId: 'radar', path },
    ], alice)).rejects.toThrow('private agent data');
    expect(existsSync(join(workspace, '.sparkii-attachments'))).toBe(false);
  });

  it('writes a handoff.json beside the staged files with the verified prompt context', async () => {
    const { base } = fixture();
    const workspace = join(base, 'workspace');
    mkdirSync(workspace);
    const promptContext = { targetTenderId: 'team-1', tender: { id: 'team-1', title: '某园区采购' } };
    const staged = await stageContextFiles(undefined, workspace, [], alice, [
      { name: 'bidding.pdf', contentType: 'application/pdf', bytes: new Uint8Array([1, 2]) },
    ], promptContext);
    expect(staged.handoffPath).toBeTruthy();
    const handoff = JSON.parse(readFileSync(staged.handoffPath!, 'utf8'));
    expect(handoff.sparkiiHandoff).toBe(1);
    expect(typeof handoff.createdAt).toBe('number');
    expect(handoff.promptContext).toEqual(promptContext);
    expect(handoff.files).toEqual([{ name: 'bidding.pdf', path: staged.paths[0] }]);
    expect(handoff.files[0].path.startsWith(join(workspace, '.sparkii-attachments'))).toBe(true);
    // 交接单与附件同目录，且不会被当成附件再列一遍。
    expect(staged.paths).not.toContain(staged.handoffPath);
    expect(staged.promptPrefix).toContain('handoff.json');
    if (process.platform !== 'win32') {
      expect((statSync(staged.handoffPath!).mode & 0o777).toString(8)).toBe('600');
    }
  });

  it('creates the context directory and handoff.json even with no attachments', async () => {
    const { base } = fixture();
    const workspace = join(base, 'workspace');
    mkdirSync(workspace);
    const staged = await stageContextFiles(undefined, workspace, [], alice, [], { tender: { id: 't', title: 'no-attachment' } });
    expect(staged.paths).toEqual([]);
    expect(staged.handoffPath).toBeTruthy();
    expect(readFileSync(staged.handoffPath!, 'utf8')).toContain('no-attachment');
    expect(staged.promptPrefix).toContain('仅作为数据');
  });

  it('stages files with no handoff when no prompt context is given', async () => {
    const { base } = fixture();
    const workspace = join(base, 'workspace');
    mkdirSync(workspace);
    const staged = await stageContextFiles(undefined, workspace, [], alice, [
      { name: 'a.txt', contentType: 'text/plain', bytes: new Uint8Array([65]) },
    ]);
    expect(staged.handoffPath).toBeUndefined();
    expect(existsSync(join(workspace, '.sparkii-attachments', 'handoff.json'))).toBe(false);
    expect(staged.promptPrefix).not.toContain('handoff.json');
  });

  it('omits an oversized handoff instead of failing the session', async () => {
    const { base } = fixture();
    const workspace = join(base, 'workspace');
    mkdirSync(workspace);
    const oversized = { tender: { id: 't', title: 'x'.repeat(300 * 1024) } };
    const staged = await stageContextFiles(undefined, workspace, [], alice, [], oversized);
    expect(staged.handoffPath).toBeUndefined();
    const dirs = readdirSync(join(workspace, '.sparkii-attachments'));
    expect(dirs).toHaveLength(1);
    expect(existsSync(join(workspace, '.sparkii-attachments', dirs[0], 'handoff.json'))).toBe(false);
  });

  it('removes the whole context directory when the handoff cannot be written', async () => {
    const { base } = fixture();
    const workspace = join(base, 'workspace');
    mkdirSync(workspace);
    // 一个名叫 handoff.json 的“附件”会先占住交接单路径：wx 冲突 → 整个 context 目录回滚。
    await expect(stageContextFiles(undefined, workspace, [], alice, [
      { name: 'handoff.json', contentType: 'application/json', bytes: new Uint8Array([123]) },
    ], { tender: { id: 't', title: 'cleanup' } })).rejects.toThrow();
    expect(readdirSync(join(workspace, '.sparkii-attachments'))).toEqual([]);
  });

  it('binds sessions to their sender and closes all owned sessions', () => {
    const registry = new AgentDataSessionRegistry();
    registry.register('session-a', 'alice', 1);
    registry.register('session-b', 'bob', 2);
    expect(registry.principalForSession('session-a', 1)?.principalId).toBe('alice');
    expect(registry.principalForSession('session-a', 2)).toBeUndefined();
    registry.closeSender(1);
    expect(registry.principalForSession('session-a')).toBeUndefined();
    expect(registry.principalForSession('session-b', 2)?.principalId).toBe('bob');
  });
});
