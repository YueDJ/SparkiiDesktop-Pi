/**
 * P1b：按 `(path, version)` 读图字节，blob URL 按版本缓存复用（N5）。
 *
 * 旧实现（`wysiwyg.tsx:86-99`）是「src / sessionId 变了就读」，失败与尚未加载同形
 * （都 `return`，什么都不设）。这里拆成显式状态机：
 *
 *   idle ──(有会话/路径)──▶ loading ──读成功──▶ ready
 *                              └──读失败──▶ failed（带 reason）
 *
 * 版本语义：
 *  - **同 path 同 version 只读一次字节**（cache 命中直接复用；并发挂载也只发一次 IPC）；
 *  - **版本变化 ⇒ 旧 blob URL 立刻 revoke、按新版本重读**（批量补齐期间不积压）。
 *
 * 缓存 key 带 sessionId：不同项目可能有相同的 `output/figures/x.png` 路径，字节不同。
 */
import { useEffect, useRef, useState } from 'react';
import type { SparkiiApi } from '../../../src/types/sparkii-api.js';

export type FigureBytesStatus = 'idle' | 'loading' | 'failed' | 'ready';

export interface FigureBytesState {
  status: FigureBytesStatus;
  url: string | null;
  reason: string | null;
}

interface CacheEntry { url: string; refs: number }
interface PendingRead { promise: Promise<ReadResult>; consumers: number }
type ReadResult = { ok: true; url: string } | { ok: false; reason: string };

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, PendingRead>();

function keyOf(sessionId: string, path: string, version: string | null): string {
  return `${sessionId}\n${path}\n${version ?? ''}`;
}

function sparkiiApi(): Partial<SparkiiApi> {
  return ((window as unknown as { sparkii?: Partial<SparkiiApi> }).sparkii ?? {});
}

function toObjectUrl(base64: string): string {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let index = 0; index < bin.length; index += 1) bytes[index] = bin.charCodeAt(index);
  return URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
}

function readBytes(sessionId: string, path: string): Promise<ReadResult> {
  const api = sparkiiApi();
  const read = api.workspaceReadBytes;
  if (typeof read !== 'function') return Promise.resolve({ ok: false, reason: '读图能力不可用' });
  return Promise.resolve(read({ sessionId, path }))
    .then((result: unknown) => {
      const record = result as { ok?: unknown; bytesBase64?: unknown; reason?: unknown } | null;
      if (!record?.ok || typeof record.bytesBase64 !== 'string' || record.bytesBase64.length === 0) {
        return {
          ok: false as const,
          reason: typeof record?.reason === 'string' && record.reason ? String(record.reason) : '文件不存在',
        };
      }
      return { ok: true as const, url: toObjectUrl(record.bytesBase64) };
    })
    .catch((error: unknown) => ({
      ok: false as const,
      reason: error instanceof Error ? error.message : '读取失败',
    }));
}

/** 测试用：清掉跨组件缓存（会把还活着的 URL 一并 revoke）。 */
export function resetFigureBlobCache(): void {
  for (const entry of cache.values()) URL.revokeObjectURL(entry.url);
  cache.clear();
  inflight.clear();
}

export function useFigureBytes(args: {
  sessionId: string | null | undefined;
  path: string | null;
  version: string | null;
  /** 版本快照是否已经到齐：还没到齐时先停在 loading，不抢跑读“无版本”的字节。 */
  versionReady: boolean;
  /** 素材占位 / 外链不需要读字节。 */
  enabled?: boolean;
}): FigureBytesState {
  const { sessionId, path, version, versionReady, enabled = true } = args;
  const [state, setState] = useState<FigureBytesState>({ status: 'idle', url: null, reason: null });
  const acquiredRef = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled || !sessionId || !path) {
      setState({ status: 'idle', url: null, reason: null });
      return undefined;
    }
    if (!version && !versionReady) {
      setState({ status: 'loading', url: null, reason: null });
      return undefined;
    }
    const key = keyOf(sessionId, path, version);
    let cancelled = false;

    const release = () => {
      if (acquiredRef.current !== key) return;
      acquiredRef.current = null;
      const entry = cache.get(key);
      if (!entry) return;
      entry.refs -= 1;
      if (entry.refs <= 0) {
        cache.delete(key);
        URL.revokeObjectURL(entry.url);
      }
    };

    const cached = cache.get(key);
    if (cached) {
      cached.refs += 1;
      acquiredRef.current = key;
      setState({ status: 'ready', url: cached.url, reason: null });
      return release;
    }

    setState({ status: 'loading', url: null, reason: null });
    let pending = inflight.get(key);
    if (!pending) {
      pending = { promise: readBytes(sessionId, path), consumers: 0 };
      inflight.set(key, pending);
    }
    const shared = pending;
    shared.consumers += 1;
    void shared.promise.then((result) => {
      // 同一个 (path, version) 可能有两个组件同时挂载：只有最后一个消费者
      // 放弃且没进 cache 时才回收 URL，否则会把别人正在用的 blob 撤掉。
      shared.consumers -= 1;
      const last = shared.consumers <= 0;
      if (last && inflight.get(key) === shared) inflight.delete(key);
      if (cancelled) {
        if (last && result.ok && !cache.has(key)) URL.revokeObjectURL(result.url);
        return;
      }
      if (!result.ok) {
        setState({ status: 'failed', url: null, reason: result.reason });
        return;
      }
      const entry = cache.get(key);
      if (entry) entry.refs += 1;
      else cache.set(key, { url: result.url, refs: 1 });
      acquiredRef.current = key;
      setState({ status: 'ready', url: result.url, reason: null });
    });

    return () => {
      cancelled = true;
      release();
    };
  }, [enabled, sessionId, path, version, versionReady]);

  return state;
}
