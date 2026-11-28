import { randomUUID } from 'node:crypto';
import {
  closeSync, mkdirSync, openSync, renameSync,
  rmSync, writeFileSync, fstatSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { AuditStore } from '@sparkii/approval';
import {
  assertNoReparseOrHardlinks, inspectTruthFileTwice, readTruthDirectoryVerified,
  readTruthFileVerifiedResult, removeTruthPathVerified,
  type TruthAttributeProbe,
} from './memory/truth-path.js';

export interface AgentDataError { ok: false; error: { code: string; message: string } }
export type AgentDataSimpleResult = { ok: true } | AgentDataError;
export type AgentDataReadResult = { ok: true; content: string } | AgentDataError;
export type AgentDataMutateResult = { ok: true; content: string } | AgentDataError;
export type AgentDataListResult = { ok: true; entries: Array<{ name: string; type: 'file' | 'directory' }> } | AgentDataError;
export type AgentDataSealResult = { ok: true; ref: string } | AgentDataError;
export type AgentDataUnsealResult = { ok: true; value: string } | AgentDataError;

export interface AgentDataPrincipal { principalId: string; sessionId?: string }
export interface AgentDataStorage {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}
export interface AgentDataServiceOptions {
  dataDir: string;
  audit: AuditStore;
  safeStorage: AgentDataStorage;
  probeAttributes?: TruthAttributeProbe;
  maxFileBytes?: number;
}

const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PRINCIPAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SECRET_REF = /^ads_[0-9a-f]{32}$/;
const RESERVED = new Set(['.sparkii', '.secrets']);
const MAX_FILE_BYTES = 8 * 1024 * 1024;

function failure(code: string, message: string): AgentDataError {
  return { ok: false, error: { code, message } };
}
function codeOf(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  return typeof code === 'string' ? code : 'AGENT_DATA_UNSAFE';
}
function assertId(kind: 'agent' | 'principal', value: unknown): string {
  const id = typeof value === 'string' ? value : '';
  const pattern = kind === 'agent' ? AGENT_ID : PRINCIPAL_ID;
  if (!pattern.test(id) || id === '.' || id === '..' || RESERVED.has(id.toLowerCase())) {
    throw new Error(`invalid ${kind} id`);
  }
  return id;
}
function safeRelativePath(value: unknown): string {
  if (value === '.' || value === '') return '';
  if (typeof value !== 'string' || !value || value.includes('\0') || value.length > 1024) {
    throw new Error('invalid agent-data path');
  }
  // Reject both Windows and POSIX spellings before normalizing either platform.
  if (isAbsolute(value) || /^[\\/]/.test(value) || /^[A-Za-z]:/.test(value) || /^\\\\/.test(value)) {
    throw new Error('absolute agent-data path is not allowed');
  }
  const parts = value.replace(/\\/g, '/').split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part.includes(':')
    || /[<>"|?*]/.test(part) || /[. ]$/.test(part) || RESERVED.has(part.toLowerCase()))) {
    throw new Error('agent-data path escapes or enters a reserved directory');
  }
  return join(...parts);
}
function contained(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/**
 * Dedicated protected store. It deliberately does not use workspace Task Grants:
 * workspace roots remain protected/closed to ordinary filesystem tools.
 */
export class AgentDataService {
  private readonly root: string;
  private readonly probe: TruthAttributeProbe;
  private readonly maxBytes: number;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: AgentDataServiceOptions) {
    this.root = resolve(options.dataDir, 'agent-data');
    this.probe = options.probeAttributes ?? ((paths) => paths.map(() => 0));
    this.maxBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private namespace(agentId: unknown, principal: AgentDataPrincipal): { agent: string; principal: string; root: string } {
    const agent = assertId('agent', agentId);
    const id = assertId('principal', principal?.principalId);
    return { agent, principal: id, root: join(this.root, agent, id) };
  }

  private ancestry(path: string): string[] {
    const paths: string[] = [];
    let current = resolve(path);
    while (true) {
      paths.unshift(current);
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
    return paths;
  }

  private inspect(path: string, allowMissing = false): ReturnType<typeof inspectTruthFileTwice> {
    const info = inspectTruthFileTwice(path, this.probe, { allowMissing });
    const canonicalRoot = resolve(this.root);
    const lexicalRoot = join(canonicalRoot, ...relative(canonicalRoot, resolve(path)).split(sep).filter((part) => part && part !== '..'));
    if (!contained(canonicalRoot, resolve(path)) || !contained(canonicalRoot, lexicalRoot)) {
      throw new Error('agent-data lexical containment failed');
    }
    if (info) {
      const real = realpathNative(path);
      if (!contained(canonicalRoot, real)) throw new Error('agent-data canonical containment failed');
    }
    // Includes the data/agent-data ancestors, not only the principal directory.
    assertNoReparseOrHardlinks(this.ancestry(path), this.probe);
    return info;
  }

  /** Create one verified component at a time; recursive mkdir can traverse a junction before inspection. */
  private ensureDirectory(path: string): void {
    const verified = (): boolean => {
      const info = inspectTruthFileTwice(path, this.probe, { allowMissing: true });
      assertNoReparseOrHardlinks(this.ancestry(path), this.probe);
      if (info && !info.stats.isDirectory()) throw new Error('agent-data parent must be a directory');
      return Boolean(info);
    };
    if (verified()) return;
    const parent = dirname(path);
    if (parent === path) throw new Error('agent-data directory has no safe ancestor');
    this.ensureDirectory(parent);
    mkdirSync(path, { mode: 0o700 });
    if (!verified()) throw new Error('agent-data directory creation was not verified');
    if (contained(this.root, path)) {
      const real = realpathNative(path);
      if (!contained(this.root, real)) throw new Error('agent-data directory escaped its root');
    }
  }

  private ensureRoot(ns: ReturnType<AgentDataService['namespace']>): void {
    this.ensureDirectory(this.root);
    this.ensureDirectory(join(this.root, ns.agent));
    this.ensureDirectory(ns.root);
    this.inspect(ns.root);
  }

  private resolvePath(agentId: unknown, principal: AgentDataPrincipal, path: unknown): { ns: ReturnType<AgentDataService['namespace']>; rel: string; path: string } {
    const ns = this.namespace(agentId, principal);
    const rel = safeRelativePath(path);
    const target = resolve(ns.root, rel);
    if (!contained(ns.root, target)) throw new Error('agent-data path is outside principal namespace');
    return { ns, rel, path: target };
  }

  private async intent(principal: AgentDataPrincipal, operation: string, agentId: unknown, path: unknown, decision: 'allowed' | 'denied' | 'failed' = 'allowed'): Promise<void> {
    const resource = `agent-data:${String(agentId)}/${principal.principalId}/${typeof path === 'string' ? path : ''}`;
    await this.options.audit.append({
      actor: principal.principalId,
      action: `agent-data.${operation}`,
      resource,
      decision,
      ...(principal.sessionId ? { sessionId: principal.sessionId } : {}),
    });
  }

  private async run<T>(
    principal: AgentDataPrincipal,
    operation: string,
    agentId: unknown,
    path: unknown,
    work: (resolved: { ns: ReturnType<AgentDataService['namespace']>; rel: string; path: string }) => T,
  ): Promise<T | AgentDataError> {
    return this.serial(async () => {
      // Audit before touching the filesystem. Audit failure denies the operation.
      try { await this.intent(principal, operation, agentId, path); }
      catch { return failure('AUDIT_UNAVAILABLE', 'agent-data audit is unavailable'); }
      try {
        const resolved = this.resolvePath(agentId, principal, path);
        this.ensureRoot(resolved.ns);
        this.inspect(resolved.path, true);
        return work(resolved);
      } catch (error) {
        const code = codeOf(error);
        await this.intent(principal, `${operation}.denied`, agentId, path, code === 'ENOENT' ? 'failed' : 'denied').catch(() => undefined);
        return failure(code === 'ENOENT' ? 'NOT_FOUND' : code === 'ENOTDIR' ? 'NOT_FOUND' : code === 'EACCES' ? 'DENIED' : code, 'agent-data operation denied or unsafe');
      }
    });
  }

  read(agentId: string, path: string, principal: AgentDataPrincipal): Promise<AgentDataReadResult> {
    return this.run(principal, 'read', agentId, path, ({ path }) => {
      const info = this.inspect(path);
      if (!info?.stats.isFile() || info.stats.nlink !== 1n) throw new Error('target must be an ordinary file');
      if (info.stats.size > BigInt(this.maxBytes)) throw new Error('invalid file size');
      const read = readTruthFileVerifiedResult(path, { probeAttributes: this.probe });
      if (!read || read.content.length > this.maxBytes) throw new Error('invalid file size');
      return { ok: true as const, content: read.content.toString('utf8') };
    });
  }

  private writeContent(path: string, content: string): void {
    if (typeof content !== 'string' || Buffer.byteLength(content) > this.maxBytes) throw new Error('invalid content size');
    const parent = dirname(path);
    this.ensureDirectory(parent);
    this.inspect(parent);
    const existing = this.inspect(path, true);
    if (existing && (!existing.stats.isFile() || existing.stats.nlink !== 1n)) throw new Error('target must be an ordinary file');
    const temp = join(parent, `.agent-data-${randomUUID()}.tmp`);
    let fd: number | undefined;
    try {
      fd = openSync(temp, 'wx', 0o600);
      writeFileSync(fd, content, 'utf8');
      fstatSync(fd);
      closeSync(fd); fd = undefined;
      this.inspect(temp);
      this.inspect(path, true);
      renameSync(temp, path);
      this.inspect(path);
    } finally {
      if (fd !== undefined) closeSync(fd);
      rmSync(temp, { force: true });
    }
  }

  write(agentId: string, path: string, content: string, principal: AgentDataPrincipal): Promise<AgentDataSimpleResult> {
    return this.run(principal, 'write', agentId, path, ({ path }) => {
      this.writeContent(path, content);
      return { ok: true as const };
    });
  }

  mutate(
    agentId: string,
    path: string,
    principal: AgentDataPrincipal,
    mutate: (current: string | undefined) => string,
  ): Promise<AgentDataMutateResult> {
    return this.run(principal, 'mutate', agentId, path, ({ path }) => {
      const existing = this.inspect(path, true);
      let current: string | undefined;
      if (existing) {
        if (!existing.stats.isFile() || existing.stats.nlink !== 1n) throw new Error('target must be an ordinary file');
        if (existing.stats.size > BigInt(this.maxBytes)) throw new Error('invalid file size');
        const read = readTruthFileVerifiedResult(path, { probeAttributes: this.probe });
        if (!read || read.content.length > this.maxBytes) throw new Error('invalid file size');
        current = read.content.toString('utf8');
      }
      const next = mutate(current);
      this.writeContent(path, next);
      return { ok: true as const, content: next };
    });
  }

  list(agentId: string, path: string, principal: AgentDataPrincipal): Promise<AgentDataListResult> {
    return this.run(principal, 'list', agentId, path, ({ path }) => {
      const names = readTruthDirectoryVerified(path, this.probe).filter((name) => name.toLowerCase() !== '.secrets');
      const entries = names.map((name) => {
        const child = join(path, name);
        const info = this.inspect(child);
        if (!info) throw new Error('directory entry changed');
        if (info.stats.isDirectory()) return { name, type: 'directory' as const };
        if (info.stats.isFile() && info.stats.nlink === 1n) return { name, type: 'file' as const };
        throw new Error('directory contains an unsafe entry');
      });
      return { ok: true as const, entries };
    });
  }

  delete(agentId: string, path: string, principal: AgentDataPrincipal): Promise<AgentDataSimpleResult> {
    return this.run(principal, 'delete', agentId, path, ({ ns, path }) => {
      if (resolve(path) === resolve(ns.root)) throw new Error('cannot delete principal root');
      const info = this.inspect(path);
      if (!info) throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      if (info.stats.isDirectory()) {
        // Verify every descendant before recursive removal; never follow a link.
        const walk = (dir: string): void => {
          for (const name of readTruthDirectoryVerified(dir, this.probe)) {
            const child = join(dir, name);
            const stat = this.inspect(child);
            if (!stat || stat.stats.isSymbolicLink() || (!stat.stats.isDirectory() && stat.stats.nlink !== 1n)) throw new Error('unsafe delete tree');
            if (stat.stats.isDirectory()) walk(child);
          }
        };
        walk(path);
      } else if (!info.stats.isFile() || info.stats.nlink !== 1n) throw new Error('unsafe delete target');
      removeTruthPathVerified(path, { probeAttributes: this.probe, expectedIdentity: info.identity, recursive: true });
      return { ok: true as const };
    });
  }

  private secretPath(agentId: unknown, principal: AgentDataPrincipal, ref: unknown): { ns: ReturnType<AgentDataService['namespace']>; path: string; ref: string } {
    const ns = this.namespace(agentId, principal);
    if (typeof ref !== 'string' || !SECRET_REF.test(ref)) throw new Error('invalid secret reference');
    return { ns, ref, path: join(ns.root, '.secrets', `${ref}.enc`) };
  }

  seal(agentId: string, value: string, principal: AgentDataPrincipal): Promise<AgentDataSealResult> {
    return this.serial(async () => {
      try { await this.intent(principal, 'seal', agentId, '<secret>'); }
      catch { return failure('AUDIT_UNAVAILABLE', 'agent-data audit is unavailable'); }
      try {
        const ns = this.namespace(agentId, principal);
        this.ensureRoot(ns);
        if (typeof value !== 'string' || Buffer.byteLength(value) > this.maxBytes || !value) throw new Error('invalid secret size');
        if (!this.options.safeStorage.isEncryptionAvailable()) throw Object.assign(new Error('DPAPI unavailable'), { code: 'DPAPI_UNAVAILABLE' });
        const ref = `ads_${randomUUID().replaceAll('-', '')}`;
        const path = join(ns.root, '.secrets', `${ref}.enc`);
        this.ensureDirectory(dirname(path));
        this.inspect(dirname(path));
        const encrypted = this.options.safeStorage.encryptString(value);
        if (!Buffer.isBuffer(encrypted) || !encrypted.length || encrypted.length > this.maxBytes + 64 * 1024) throw new Error('invalid encrypted secret size');
        writeFileSync(path, encrypted, { flag: 'wx', mode: 0o600 });
        this.inspect(path);
        await this.intent(principal, 'seal.completed', agentId, ref);
        return { ok: true as const, ref };
      } catch (error) {
        const code = codeOf(error);
        await this.intent(principal, 'seal.denied', agentId, '<secret>', 'failed').catch(() => undefined);
        return failure(code, 'secret could not be sealed');
      }
    });
  }

  unseal(agentId: string, ref: string, principal: AgentDataPrincipal): Promise<AgentDataUnsealResult> {
    return this.serial(async () => {
      try { await this.intent(principal, 'unseal', agentId, '<secret>'); }
      catch { return failure('AUDIT_UNAVAILABLE', 'agent-data audit is unavailable'); }
      try {
        const secret = this.secretPath(agentId, principal, ref);
        this.ensureRoot(secret.ns);
        if (!this.options.safeStorage.isEncryptionAvailable()) throw Object.assign(new Error('DPAPI unavailable'), { code: 'DPAPI_UNAVAILABLE' });
        const info = this.inspect(secret.path, true);
        if (!info) return failure('NOT_FOUND', 'secret reference does not exist');
        if (!info.stats.isFile() || info.stats.nlink !== 1n) throw new Error('unsafe secret');
        if (info.stats.size > BigInt(this.maxBytes + 64 * 1024)) throw new Error('invalid encrypted secret size');
        const read = readTruthFileVerifiedResult(secret.path, { probeAttributes: this.probe });
        if (!read) return failure('NOT_FOUND', 'secret reference does not exist');
        let value: string;
        try { value = this.options.safeStorage.decryptString(read.content); }
        catch { throw Object.assign(new Error('ciphertext is corrupt'), { code: 'SECRET_CORRUPT' }); }
        if (typeof value !== 'string' || !value || Buffer.byteLength(value) > this.maxBytes) throw new Error('invalid secret size');
        await this.intent(principal, 'unseal.completed', agentId, secret.ref);
        return { ok: true as const, value };
      } catch (error) {
        const code = codeOf(error);
        await this.intent(principal, 'unseal.denied', agentId, '<secret>', 'failed').catch(() => undefined);
        return failure(code === 'ENOENT' ? 'NOT_FOUND' : code, 'secret could not be unsealed');
      }
    });
  }

  deleteSealed(agentId: string, ref: string, principal: AgentDataPrincipal): Promise<AgentDataSimpleResult> {
    return this.serial(async () => {
      try { await this.intent(principal, 'deleteSealed', agentId, '<secret>'); }
      catch { return failure('AUDIT_UNAVAILABLE', 'agent-data audit is unavailable'); }
      try {
        const secret = this.secretPath(agentId, principal, ref);
        this.ensureRoot(secret.ns);
        const info = this.inspect(secret.path, true);
        if (!info) return failure('NOT_FOUND', 'secret reference does not exist');
        if (!info.stats.isFile() || info.stats.nlink !== 1n) throw new Error('unsafe secret');
        removeTruthPathVerified(secret.path, { probeAttributes: this.probe, expectedIdentity: info.identity });
        await this.intent(principal, 'deleteSealed.completed', agentId, secret.ref);
        return { ok: true as const };
      } catch (error) {
        const code = codeOf(error);
        await this.intent(principal, 'deleteSealed.denied', agentId, '<secret>', 'failed').catch(() => undefined);
        return failure(code, 'secret could not be deleted');
      }
    });
  }
}

// Kept local so path verification has no dependency on Electron's app lifecycle.
import { realpathSync as realpathNative } from 'node:fs';

/** Main-owned renderer/session registry. There is intentionally no userId IPC argument. */
export class AgentDataSessionRegistry {
  private readonly sessions = new Map<string, AgentDataPrincipal>();
  private readonly senders = new Map<number, Set<string>>();

  register(sessionId: string, principalId: string, senderId?: number): void {
    const id = assertId('principal', principalId);
    if (!/^[A-Za-z0-9:_-]{1,200}$/.test(sessionId)) throw new Error('invalid session id');
    this.sessions.set(sessionId, { principalId: id, sessionId });
    if (senderId !== undefined) {
      const owned = this.senders.get(senderId) ?? new Set<string>();
      owned.add(sessionId);
      this.senders.set(senderId, owned);
    }
  }

  principalForSession(sessionId: unknown, senderId?: number): AgentDataPrincipal | undefined {
    if (typeof sessionId !== 'string') return undefined;
    const principal = this.sessions.get(sessionId);
    if (!principal) return undefined;
    if (senderId !== undefined && !this.senders.get(senderId)?.has(sessionId)) return undefined;
    return principal;
  }

  closeSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    for (const [sender, ids] of this.senders) {
      ids.delete(sessionId);
      if (!ids.size) this.senders.delete(sender);
    }
  }

  closeSender(senderId: number): void {
    for (const id of this.senders.get(senderId) ?? []) this.sessions.delete(id);
    this.senders.delete(senderId);
  }

  currentDesktop(principalId: string): AgentDataPrincipal {
    return { principalId: assertId('principal', principalId) };
  }
}
