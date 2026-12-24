/**
 * 法规库运行时接线（N4）：
 * - 按 ${baseUrl}|${userKey} 复用同一个 LawLibraryClient 实例（ETag 在实例内，真实审核链路可发
 *   If-None-Match / 收 304）；避免每次审核新建 client 导致 ETag 永不命中；
 * - 记录当前 userKey 最近一次 resolve 的有效快照来源（platform/cache/bundled/none），
 *   供 ContractConfigService.resolveLawSnapshot 同步反映到只读设置/配置 pin。
 */
import { LawLibraryClient, type LawLibraryClientResult, type LawLibraryFs, type LawLibraryPointerInput } from './law-library-client.js';
import { loadBundledLawSnapshot } from '../../../shared/contract-review/law/snapshot.js';
import type { PinnedLawLibraryRef } from '../../../shared/contract-review/types-config.js';

let cachedBundledPointer: PinnedLawLibraryRef | null = null;

/** 打包内置快照指针（缺省/回退用；校验失败 fail loud）。 */
export function bundledLawPointer(): PinnedLawLibraryRef {
  if (!cachedBundledPointer) {
    const snapshot = loadBundledLawSnapshot();
    cachedBundledPointer = { id: snapshot.id, version: snapshot.version, checksum: snapshot.checksum };
  }
  return { ...cachedBundledPointer };
}

export const DEFAULT_LAW_LIBRARY_TIMEOUT_MS = 5000;

export interface LawLibraryRuntimePlatform {
  knowledgeConnection(): { baseUrl: string; credential: string } | null;
  handleAuthFailure(reason: 'expired' | 'revoked'): void | Promise<void>;
  contractUserKey(): string;
}

export interface LawSnapshotSummary {
  id: string;
  version: string;
  checksum: string;
  source: 'platform' | 'cache' | 'bundled' | 'none';
}

export interface ContractLawLibraryRuntimeOptions {
  dataDir: string;
  platform: LawLibraryRuntimePlatform;
  fetchImpl?: typeof fetch;
  fs?: LawLibraryFs;
  now?: () => number;
  maxAttempts?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export class ContractLawLibraryRuntime {
  private readonly clients = new Map<string, LawLibraryClient>();
  private readonly lastByUserKey = new Map<string, LawSnapshotSummary>();

  constructor(private readonly options: ContractLawLibraryRuntimeOptions) {}

  private baseUrl(): string {
    return this.options.platform.knowledgeConnection()?.baseUrl ?? '';
  }

  /** 复用同一 baseUrl+userKey 的 client（保留 ETag map）。 */
  clientFor(userKey: string, baseUrl = this.baseUrl()): LawLibraryClient {
    const key = `${baseUrl}|${userKey}`;
    const existing = this.clients.get(key);
    if (existing) return existing;
    const client = new LawLibraryClient({
      baseUrl,
      token: () => this.options.platform.knowledgeConnection()?.credential ?? null,
      userKey,
      dataDir: this.options.dataDir,
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
      ...(this.options.fs ? { fs: this.options.fs } : {}),
      ...(this.options.now ? { now: this.options.now } : {}),
      maxAttempts: this.options.maxAttempts ?? 1,
      ...(this.options.retryDelayMs !== undefined ? { retryDelayMs: this.options.retryDelayMs } : {}),
      // N4a：默认 5000ms（旧 ipc 显式值）；可注入以便测试/调用方覆盖，避免网络挂起卡住审核。
      timeoutMs: this.options.timeoutMs ?? DEFAULT_LAW_LIBRARY_TIMEOUT_MS,
      ...(this.options.sleep ? { sleep: this.options.sleep } : {}),
      onAuthFailure: (reason) => this.options.platform.handleAuthFailure(
        reason === 'revoked' ? 'revoked' : 'expired',
      ),
    });
    this.clients.set(key, client);
    return client;
  }

  async resolve(
    pointer: PinnedLawLibraryRef | LawLibraryPointerInput,
    userKey = this.options.platform.contractUserKey(),
  ): Promise<LawLibraryClientResult> {
    const client = this.clientFor(userKey);
    const result = await client.resolve(pointer);
    const snapshotPointer = pointer as LawLibraryPointerInput;
    this.lastByUserKey.set(userKey, {
      id: result.snapshot?.id ?? snapshotPointer.id ?? '',
      version: result.snapshot?.version ?? snapshotPointer.version ?? '',
      checksum: result.snapshot?.checksum ?? snapshotPointer.checksum ?? '',
      source: result.source,
    });
    return result;
  }

  /** ContractConfigService.resolveLawSnapshot：当前 userKey 最近一次解析结果。 */
  resolveSnapshot(): LawSnapshotSummary | null {
    return this.lastByUserKey.get(this.options.platform.contractUserKey()) ?? null;
  }
}
