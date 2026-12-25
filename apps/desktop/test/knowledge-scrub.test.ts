// @vitest-environment node
import { appendFile, mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  KnowledgeScrubber,
  scrubKnowledgeSessionFile,
  scrubKnowledgeSessionText,
  scrubSessionFileBestEffort,
} from '../electron/main/knowledge-scrub.js';

const SNIPPET = '汕梅高速改扩建 TJ5 标段墩柱共 490 根';
const OTHER = '普通对话正文不该被改动';

let dir = '';
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = '';
});

const knowledgeEntry = {
  type: 'custom',
  id: 'e1',
  parentId: null,
  timestamp: '2026-12-11T00:00:00Z',
  customType: 'knowledge_turn',
  data: {
    refused: false,
    documents: [{ documentId: 'd1', documentName: 'TJ5.docx', datasetId: 'law' }],
    citations: [{ index: 1, documentId: 'd1', documentName: 'TJ5.docx', datasetId: 'law', snippet: SNIPPET, backend: 'sparkiirag' }],
  },
};

const toolResultEntry = {
  type: 'message',
  id: 'e2',
  parentId: 'e1',
  timestamp: '2026-12-11T00:00:01Z',
  message: {
    role: 'toolResult',
    toolCallId: 'c1',
    toolName: 'knowledge.search',
    content: [{ type: 'text', text: JSON.stringify({
      ok: true,
      data: {
        chunks: [
          { documentId: 'd1', documentName: 'TJ5.docx', datasetId: 'law', content: SNIPPET },
          { documentId: 'd2', documentName: '图纸.docx', datasetId: 'law', content: '第二段正文' },
        ],
        documents: [{ documentId: 'd1', documentName: 'TJ5.docx', datasetId: 'law' }],
      },
    }) }],
  },
};

const userEntry = {
  type: 'message', id: 'e0', parentId: null, timestamp: '2026-12-11T00:00:00Z',
  message: { role: 'user', content: [{ type: 'text', text: OTHER }] },
};

function jsonl(entries: unknown[]): string {
  return entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
}

describe('knowledge session scrub', () => {
  it('removes snippets from knowledge turns and bodies from search tool results', () => {
    const { text, changed } = scrubKnowledgeSessionText(jsonl([userEntry, knowledgeEntry, toolResultEntry]));
    expect(changed).toBe(true);
    expect(text).not.toContain(SNIPPET);
    expect(text).not.toContain('第二段正文');
    expect(text).toContain(OTHER);
    const parsed = text.trim().split('\n').map((line) => JSON.parse(line));
    expect(parsed[1].data.citations[0]).toEqual({ index: 1, documentId: 'd1', documentName: 'TJ5.docx', datasetId: 'law', backend: 'sparkiirag' });
    const tool = JSON.parse(parsed[2].message.content[0].text);
    expect(tool).toMatchObject({ redacted: true, hits: 2, note: '正文需在线重取' });
    expect(tool.documents).toEqual([{ documentId: 'd1', documentName: 'TJ5.docx', datasetId: 'law' }]);
    // 结构必须仍然可恢复：toolCallId / toolName 保留。
    expect(parsed[2].message.toolCallId).toBe('c1');
    expect(parsed[2].message.toolName).toBe('knowledge.search');
  });

  it('removes bodies when the runtime records the tool under its wire name', () => {
    // The Pi runtime registers knowledge.search as `knowledge_search` (function
    // names cannot carry a dot), so the entry on disk uses that spelling. A real
    // run on 2026-12-11 left every chunk body in the session jsonl because the
    // scrub only knew the connector's dotted name.
    const wireNamed = {
      ...toolResultEntry,
      message: { ...toolResultEntry.message, toolName: 'knowledge_search' },
    };
    const { text, changed } = scrubKnowledgeSessionText(jsonl([userEntry, wireNamed]));
    expect(changed).toBe(true);
    expect(text).not.toContain(SNIPPET);
    expect(text).not.toContain('第二段正文');
    expect(text).toContain(OTHER);
    const parsed = text.trim().split('\n').map((line) => JSON.parse(line));
    expect(JSON.parse(parsed[1].message.content[0].text)).toMatchObject({ redacted: true, hits: 2 });
    expect(parsed[1].message.toolName).toBe('knowledge_search');
  });

  it('leaves non-knowledge tool results and truncated crash residue untouched', () => {
    const bash = {
      type: 'message', id: 'e3', parentId: null, timestamp: 't',
      message: { role: 'toolResult', toolCallId: 'c2', toolName: 'bash', content: [{ type: 'text', text: OTHER }] },
    };
    const raw = `${JSON.stringify(userEntry)}\n${JSON.stringify(bash)}\n{"type":"message","message":{"role":"assistant"`;
    const { text, changed } = scrubKnowledgeSessionText(raw);
    expect(changed).toBe(false);
    expect(text).toBe(raw);
  });

  it('is idempotent: a second scrub sees nothing to change', () => {
    const first = scrubKnowledgeSessionText(jsonl([knowledgeEntry, toolResultEntry]));
    const second = scrubKnowledgeSessionText(first.text);
    expect(second.changed).toBe(false);
    expect(second.text).toBe(first.text);
  });

  it('rewrites the session file so a real fragment has zero hits in the data dir', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-'));
    const sessions = join(dir, 'pi-agent', 'sessions');
    await mkdir(sessions, { recursive: true });
    const file = join(sessions, 'session.jsonl');
    await writeFile(file, jsonl([userEntry, knowledgeEntry, toolResultEntry]), 'utf8');
    const result = await scrubKnowledgeSessionFile(file);
    expect(result).toEqual({ ok: true, changed: true });
    const raw = await readFile(file, 'utf8');
    expect(raw).not.toContain(SNIPPET);
    expect(raw).not.toContain('第二段正文');
  });

  it('sweeps crash residue on startup: a half-written line is kept, the full lines are cleaned', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-sweep-'));
    const sessions = join(dir, 'pi-agent', 'sessions', 'nested');
    await mkdir(sessions, { recursive: true });
    const crashed = join(sessions, 'crashed.jsonl');
    // 模拟写盘中途被杀：完整行 + 半行。
    await writeFile(crashed, `${JSON.stringify(knowledgeEntry)}\n{"type":"message","message":{"role":"assistant"`, 'utf8');
    const other = join(sessions, 'clean.jsonl');
    await writeFile(other, `${JSON.stringify(userEntry)}\n`, 'utf8');
    const errors: Array<{ message: string; source: string }> = [];
    const scrubber = new KnowledgeScrubber({
      dirs: [join(dir, 'pi-agent', 'sessions')],
      registerError: (rec) => errors.push(rec),
    });
    const result = await scrubber.sweep();
    expect(result.scanned).toBe(2);
    expect(result.scrubbed).toBe(1);
    expect(result.failed).toEqual([]);
    expect(await readFile(crashed, 'utf8')).not.toContain(SNIPPET);
    expect(await readFile(crashed, 'utf8')).toContain('"role":"assistant"');
    expect(errors).toEqual([]);
    expect(scrubber.diagnostics()).toMatchObject({ scanned: 2, scrubbed: 1, failed: 0 });
  });

  it('surfaces a scrub failure in the result, the error store and diagnostics', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-fail-'));
    const sessions = join(dir, 'pi-agent', 'sessions');
    await mkdir(sessions, { recursive: true });
    await writeFile(join(sessions, 'a.jsonl'), `${JSON.stringify(userEntry)}\n`, 'utf8');
    const registerError = vi.fn();
    const scrubber = new KnowledgeScrubber({
      dirs: [join(dir, 'pi-agent', 'sessions')],
      registerError,
      scrubFile: async () => ({ ok: false, changed: false, error: 'locked by another process' }),
    });
    const result = await scrubber.sweep();
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].error).toContain('locked');
    expect(registerError).toHaveBeenCalledWith(expect.objectContaining({ source: 'knowledge-scrub.sweep' }));
    expect(scrubber.diagnostics().failed).toBe(1);
  });

  it('falls back to an in-place rewrite when rename fails with Windows EPERM and records no error', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-eperm-'));
    const sessions = join(dir, 'pi-agent', 'sessions');
    await mkdir(sessions, { recursive: true });
    const file = join(sessions, 'locked.jsonl');
    const original = jsonl([userEntry, knowledgeEntry, toolResultEntry]);
    await writeFile(file, original, 'utf8');
    // 否定式断言：修复前内容确实在盘上。
    expect(await readFile(file, 'utf8')).toContain(SNIPPET);

    const eperm = Object.assign(new Error('EPERM: operation not permitted, rename tmp -> locked.jsonl'), { code: 'EPERM' });
    const renameFile = vi.fn(async () => { throw eperm; });
    const errors: Array<{ message: string; source: string }> = [];
    const scrubber = new KnowledgeScrubber({
      dirs: [sessions],
      registerError: (rec) => errors.push(rec),
      scrubFile: (path) => scrubKnowledgeSessionFile(path, { renameFile, retryDelaysMs: [0, 0], sleep: async () => {} }),
    });
    const result = await scrubber.sweep();
    // rename 重试后仍失败 → 回退就地截断重写；本轮成功，不写 error-store。
    expect(renameFile).toHaveBeenCalledTimes(3);
    expect(result.failed).toEqual([]);
    expect(result.scrubbed).toBe(1);
    expect(errors).toEqual([]);
    expect(scrubber.diagnostics()).toMatchObject({ scanned: 1, scrubbed: 1, failed: 0 });
    const cleaned = await readFile(file, 'utf8');
    expect(cleaned).not.toContain(SNIPPET);
    expect(cleaned).not.toContain('第二段正文');
    expect(cleaned).toContain(OTHER);
    expect(cleaned).toContain('redacted');
    // 不留下临时文件。
    expect((await readdir(sessions)).filter((name) => name.includes('.scrub.tmp'))).toEqual([]);
  });

  it('retries a transient rename EPERM and succeeds without fallback or error noise', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-retry-'));
    const sessions = join(dir, 'pi-agent', 'sessions');
    await mkdir(sessions, { recursive: true });
    const file = join(sessions, 'retry.jsonl');
    await writeFile(file, jsonl([knowledgeEntry, toolResultEntry]), 'utf8');
    let calls = 0;
    const renameFile = async (from: string, to: string) => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error('EPERM: busy'), { code: 'EPERM' });
      await rename(from, to);
    };
    const result = await scrubKnowledgeSessionFile(file, { renameFile, retryDelaysMs: [0, 0, 0], sleep: async () => {} });
    expect(result).toEqual({ ok: true, changed: true });
    expect(calls).toBe(3);
    expect(await readFile(file, 'utf8')).not.toContain(SNIPPET);
  });

  it('preserves a line appended concurrently during an EPERM fallback (no lost messages)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-append-'));
    const sessions = join(dir, 'pi-agent', 'sessions');
    await mkdir(sessions, { recursive: true });
    const file = join(sessions, 'concurrent.jsonl');
    await writeFile(file, jsonl([userEntry, knowledgeEntry, toolResultEntry]), 'utf8');
    const appended = JSON.stringify({ ...userEntry, id: 'e-new', message: { role: 'user', content: [{ type: 'text', text: '并发追加的新消息' }] } }) + '\n';
    let first = true;
    const renameFile = vi.fn(async () => {
      if (first) {
        first = false;
        await appendFile(file, appended, 'utf8');
      }
      throw Object.assign(new Error('EPERM: locked'), { code: 'EPERM' });
    });
    const result = await scrubKnowledgeSessionFile(file, { renameFile, retryDelaysMs: [0], sleep: async () => {} });
    expect(result).toEqual({ ok: true, changed: true });
    const cleaned = await readFile(file, 'utf8');
    expect(cleaned).toContain('并发追加的新消息');
    expect(cleaned).not.toContain(SNIPPET);
    expect(cleaned).toContain('redacted');
  });

  it('loops a short in-place write until complete and verifies the final size', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-short-'));
    const file = join(dir, 'short.jsonl');
    await writeFile(file, jsonl([userEntry, knowledgeEntry, toolResultEntry]), 'utf8');
    let writes = 0;
    const openFile = async (path: string, flags: string) => {
      const handle = await open(path, flags);
      return {
        readFile: (opts: { encoding: 'utf8' }) => handle.readFile(opts) as Promise<string>,
        write: async (buffer: Buffer, offset: number, length: number, position: number) => {
          writes += 1;
          return handle.write(buffer, offset, Math.min(7, length), position);
        },
        truncate: (length?: number) => handle.truncate(length),
        sync: () => handle.sync(),
        stat: () => handle.stat(),
        close: () => handle.close(),
      };
    };
    const result = await scrubKnowledgeSessionFile(file, {
      renameFile: async () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); },
      openFile,
      retryDelaysMs: [],
      sleep: async () => {},
    });
    expect(result).toEqual({ ok: true, changed: true });
    expect(writes).toBeGreaterThan(1);
    const cleaned = await readFile(file, 'utf8');
    expect(cleaned).not.toContain(SNIPPET);
    expect(cleaned).toContain('redacted');
    expect(cleaned.endsWith('\n')).toBe(true);
  });

  it('fails closed when the in-place write fails or reports zero bytes written', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-writefail-'));
    const file = join(dir, 'writefail.jsonl');
    await writeFile(file, jsonl([userEntry, knowledgeEntry, toolResultEntry]), 'utf8');
    const openFile = async (path: string, flags: string) => {
      const handle = await open(path, flags);
      let calls = 0;
      return {
        readFile: (opts: { encoding: 'utf8' }) => handle.readFile(opts) as Promise<string>,
        write: async (buffer: Buffer, offset: number, length: number, position: number) => {
          calls += 1;
          if (calls === 1) return handle.write(buffer, offset, Math.min(4, length), position);
          if (calls === 2) return { bytesWritten: 0 };
          throw new Error('disk write boom');
        },
        truncate: (length?: number) => handle.truncate(length),
        sync: () => handle.sync(),
        stat: () => handle.stat(),
        close: () => handle.close(),
      };
    };
    const result = await scrubKnowledgeSessionFile(file, {
      renameFile: async () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); },
      openFile,
      retryDelaysMs: [],
      sleep: async () => {},
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/short write|disk write boom|in-place rewrite failed/);
  });

  it.skipIf(process.platform !== 'win32')('cleans a file whose rename is blocked by a real open Windows handle (in-place fallback)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-real-lock-'));
    const file = join(dir, 'locked-real.jsonl');
    await writeFile(file, jsonl([userEntry, knowledgeEntry, toolResultEntry]), 'utf8');
    const holder = await open(file, 'r+');
    try {
      const result = await scrubKnowledgeSessionFile(file, { retryDelaysMs: [0, 0], sleep: async () => {} });
      expect(result).toEqual({ ok: true, changed: true });
      const cleaned = await readFile(file, 'utf8');
      expect(cleaned).not.toContain(SNIPPET);
      expect(cleaned).toContain('redacted');
      expect(cleaned).toContain(OTHER);
    } finally {
      await holder.close();
    }
  });

  it('reports a non-regular path as an error instead of silently succeeding', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-dir-'));
    const folder = join(dir, 'session.jsonl');
    await mkdir(folder);
    const result = await scrubKnowledgeSessionFile(folder);
    expect(result.ok).toBe(false);
  });

  it('P2-A3/A4: migrates 31-day-old read/bash content to TTL, removes legacy approval entries, keeps unknown/corrupt lines', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-content-'));
    const sessions = join(dir, 'pi-agent', 'sessions');
    await mkdir(sessions, { recursive: true });
    const file = join(sessions, 'history.jsonl');
    const now = 1_800_000_000_000;
    const oldTs = new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString();
    const freshTs = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
    const raw = [
      JSON.stringify({ type: 'session', version: 3, id: 's', timestamp: freshTs, cwd: dir }),
      JSON.stringify({ type: 'message', id: 'm-write', timestamp: freshTs, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', content: 'WRITE_HISTORY_SECRET' } }] } }),
      JSON.stringify({ type: 'message', id: 'm-edit', timestamp: freshTs, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c2', name: 'edit', arguments: { path: 'a.txt', edits: [{ oldText: 'EDIT_OLD_SECRET', newText: 'EDIT_NEW_SECRET' }] } }] } }),
      JSON.stringify({ type: 'message', id: 'm-old-bash', timestamp: oldTs, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c3', name: 'bash', arguments: { command: 'echo OLD_COMMAND_SECRET' } }] } }),
      JSON.stringify({ type: 'message', id: 'm-old-bash-out', timestamp: oldTs, message: { role: 'toolResult', toolCallId: 'c3', toolName: 'bash', content: [{ type: 'text', text: 'OLD_BASH_OUTPUT_SECRET' }] } }),
      JSON.stringify({ type: 'message', id: 'm-old-read', timestamp: oldTs, message: { role: 'toolResult', toolCallId: 'c4', toolName: 'read', content: [{ type: 'text', text: 'OLD_READ_SECRET' }] } }),
      JSON.stringify({ type: 'custom', id: 'c5', customType: 'approval_required', data: { toolName: 'write' } }),
      JSON.stringify({ type: 'custom', id: 'c6', customType: 'approval_resolved', data: {} }),
      JSON.stringify({ type: 'custom', id: 'c7', customType: 'workflow_state', data: { action: 'keep' } }),
      JSON.stringify({ type: 'future_entry', id: 'e8', payload: { keep: 'UNKNOWN_ENTRY_KEEP' } }),
      '{"type":"message","message":{"role":"assistant"',
    ].join('\n');
    await writeFile(file, raw, 'utf8');
    const result = await scrubKnowledgeSessionFile(file, { now });
    expect(result).toEqual({ ok: true, changed: true });
    const cleaned = await readFile(file, 'utf8');
    expect(cleaned).not.toContain('WRITE_HISTORY_SECRET');
    expect(cleaned).not.toContain('EDIT_OLD_SECRET');
    expect(cleaned).not.toContain('EDIT_NEW_SECRET');
    expect(cleaned).not.toContain('OLD_COMMAND_SECRET');
    expect(cleaned).not.toContain('OLD_BASH_OUTPUT_SECRET');
    expect(cleaned).not.toContain('OLD_READ_SECRET');
    expect(cleaned).not.toContain('approval_required');
    expect(cleaned).not.toContain('approval_resolved');
    expect(cleaned).toContain('UNKNOWN_ENTRY_KEEP');
    expect(cleaned).toContain('"role":"assistant"');
    expect(cleaned).toContain('ttl-expired');
    // 写工具结果已是元数据形状，二次清扫不再改动。
    const second = await scrubKnowledgeSessionFile(file, { now });
    expect(second).toEqual({ ok: true, changed: false });
  });

  it('P2-A4/B13: malformed write/edit arguments persist only serialize-error marker and report policy errors', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-serialize-error-'));
    const file = join(dir, 'bad.jsonl');
    const now = 1_800_000_000_000;
    const freshTs = new Date(now - 24 * 60 * 60 * 1000).toISOString();
    await writeFile(file, [
      { type: 'message', id: 'm-bad-write', timestamp: freshTs, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', content: { secret: 'BAD_WRITE_RAW' } } }] } },
      { type: 'message', id: 'm-bad-edit', timestamp: freshTs, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c2', name: 'edit', arguments: { path: 'a.txt', edits: 'not-an-array' } }] } },
      { type: 'message', id: 'm-bad-result', timestamp: freshTs, message: { role: 'toolResult', toolCallId: 'c1', toolName: 'write', content: [{ type: 'text', text: JSON.stringify({ ok: true, path: 'a.txt', bytes: 31, content: 'RAW_RESULT_BODY' }) }] } },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8');
    const policyErrors: Array<{ code: string; message: string }> = [];
    const result = await scrubKnowledgeSessionFile(file, { now, onPolicyError: (error) => policyErrors.push(error) });
    expect(result).toEqual({ ok: true, changed: true });
    const cleaned = await readFile(file, 'utf8');
    expect(cleaned).not.toContain('BAD_WRITE_RAW');
    expect(cleaned).not.toContain('not-an-array');
    expect(cleaned).not.toContain('RAW_RESULT_BODY');
    expect(cleaned).toContain('"redacted":"serialize-error"');
    expect(policyErrors).toEqual([
      expect.objectContaining({ code: 'serialize-error' }),
      expect.objectContaining({ code: 'serialize-error' }),
    ]);
    expect(await scrubKnowledgeSessionFile(file, { now })).toEqual({ ok: true, changed: false });
  });

  it('item332: sweep aggregates per-entry policy errors into one warning and one error record, then is silent/idempotent on marked files', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-aggregate-'));
    const sessions = join(dir, 'sessions');
    await mkdir(sessions, { recursive: true });
    const now = 1_800_000_000_000;
    const freshTs = new Date(now - 24 * 60 * 60 * 1000).toISOString();
    const files: string[] = [];
    for (let f = 0; f < 3; f += 1) {
      const file = join(sessions, `s-${f}.jsonl`);
      files.push(file);
      const entries = [0, 1].map((i) => ({
        type: 'message', id: `m-${f}-${i}`, timestamp: freshTs,
        message: {
          role: 'toolResult', toolCallId: `c-${f}-${i}`, toolName: i % 2 === 0 ? 'write' : 'edit',
          content: [{ type: 'text', text: `LEGACY_PLAINTEXT_BODY_${f}_${i}` }],
        },
      }));
      await writeFile(file, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8');
    }
    const logs: Array<{ level: string; msg: string; ctx?: Record<string, unknown> }> = [];
    const errors: Array<{ message: string; source: string }> = [];
    const scrubber = new KnowledgeScrubber({
      dirs: [sessions],
      now: () => now,
      log: (level, msg, ctx) => { logs.push({ level, msg, ...(ctx ? { ctx } : {}) }); },
      registerError: (rec) => { errors.push(rec); },
    });
    const first = await scrubber.sweep();
    expect(first.scanned).toBe(3);
    expect(first.scrubbed).toBe(3);
    expect(first.failed).toEqual([]);
    // 一轮只允许一条汇总告警（文件 3 / entry 6 / failed 0），不再逐 entry 刷 6 条。
    expect(logs.filter((entry) => entry.msg === 'session content serialization failed')).toHaveLength(1);
    expect(logs).toHaveLength(1);
    expect(logs[0]!.ctx).toMatchObject({ files: 3, entries: 6, failed: 0 });
    // errors.db 一轮至多一条聚合记录。
    expect(errors).toHaveLength(1);
    expect(errors[0]!.source).toBe('session-content-policy');
    expect(errors[0]!.message).toContain('6 条 entry');
    for (const file of files) {
      const text = await readFile(file, 'utf8');
      expect(text).not.toContain('LEGACY_PLAINTEXT_BODY');
      for (const line of text.trim().split('\n')) {
        const entry = JSON.parse(line) as { message: { content: Array<{ text: string }> } };
        expect(entry.message.content[0]!.text).toBe('{"redacted":"serialize-error","note":"内容序列化失败，已省略原始正文"}');
      }
    }
    // 已是标记的文件再跑一轮：零告警、零新增 error、文件内容与 mtime 均不变。
    const before = await Promise.all(files.map(async (file) => ({
      content: await readFile(file, 'utf8'),
      mtimeMs: (await stat(file)).mtimeMs,
    })));
    logs.length = 0;
    errors.length = 0;
    const second = await scrubber.sweep();
    expect(second.scanned).toBe(3);
    expect(second.scrubbed).toBe(0);
    expect(second.failed).toEqual([]);
    expect(logs).toEqual([]);
    expect(errors).toEqual([]);
    for (let i = 0; i < files.length; i += 1) {
      expect(await readFile(files[i]!, 'utf8')).toBe(before[i]!.content);
      expect((await stat(files[i]!)).mtimeMs).toBe(before[i]!.mtimeMs);
    }
  });

  it('item332: Pi native write/edit plain-text acknowledgements pass a sweep untouched with zero warnings/errors', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-pi-ack-'));
    const sessions = join(dir, 'sessions');
    await mkdir(sessions, { recursive: true });
    const file = join(sessions, 'acks.jsonl');
    const now = 1_800_000_000_000;
    const ts = new Date(now - 24 * 60 * 60 * 1000).toISOString();
    const raw = [
      { type: 'message', id: 'w1', timestamp: ts, message: { role: 'toolResult', toolCallId: 'c1', toolName: 'write', content: [{ type: 'text', text: 'Successfully wrote to C:/ws/a.txt' }] } },
      { type: 'message', id: 'w2', timestamp: ts, message: { role: 'toolResult', toolCallId: 'c2', toolName: 'write', content: [{ type: 'text', text: 'Successfully wrote 12 bytes to C:/ws/a.txt' }] } },
      { type: 'message', id: 'e1', timestamp: ts, message: { role: 'toolResult', toolCallId: 'c3', toolName: 'edit', content: [{ type: 'text', text: 'Successfully replaced 2 block(s) in C:/ws/a.txt.' }] } },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n';
    await writeFile(file, raw, 'utf8');
    const logs: unknown[] = [];
    const errors: unknown[] = [];
    const scrubber = new KnowledgeScrubber({
      dirs: [sessions],
      now: () => now,
      log: (...args) => { logs.push(args); },
      registerError: (rec) => { errors.push(rec); },
    });
    const result = await scrubber.sweep();
    expect(result).toMatchObject({ scanned: 1, scrubbed: 0, failed: [] });
    expect(logs).toEqual([]);
    expect(errors).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(raw);
  });

  it('KnowledgeScrubber.sweep records serialize-error policy errors in error-store with source session-content-policy', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-policy-errorstore-'));
    const sessions = join(dir, 'sessions');
    await mkdir(sessions, { recursive: true });
    const file = join(sessions, 'bad.jsonl');
    const now = 1_800_000_000_000;
    await writeFile(file, JSON.stringify({
      type: 'message', id: 'm1', timestamp: new Date(now - 24 * 60 * 60 * 1000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', content: 42 } }] },
    }) + '\n', 'utf8');
    const registerError = vi.fn();
    const scrubber = new KnowledgeScrubber({ dirs: [sessions], now: () => now, registerError });
    const result = await scrubber.sweep();
    expect(result).toMatchObject({ scanned: 1, scrubbed: 1, failed: [] });
    expect(registerError).toHaveBeenCalledWith(expect.objectContaining({ source: 'session-content-policy' }));
    expect(await readFile(file, 'utf8')).not.toContain('42');
  });

  it('P2-A3: keeps content within 30 days unchanged while TTLing older entries', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-ttl-edge-'));
    const file = join(dir, 'edge.jsonl');
    const now = 1_800_000_000_000;
    const freshTs = new Date(now - 29 * 24 * 60 * 60 * 1000).toISOString();
    const oldTs = new Date(now - 30 * 24 * 60 * 60 * 1000 - 1000).toISOString();
    await writeFile(file, [
      { type: 'message', id: 'fresh', timestamp: freshTs, message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'FRESH_KEEP' }] } },
      { type: 'message', id: 'old', timestamp: oldTs, message: { role: 'toolResult', toolCallId: 'c2', toolName: 'read', content: [{ type: 'text', text: 'OLD_TTL' }] } },
    ].map((entry) => JSON.stringify(entry)).join('\n'), 'utf8');
    const result = await scrubKnowledgeSessionFile(file, { now });
    expect(result).toEqual({ ok: true, changed: true });
    const cleaned = await readFile(file, 'utf8');
    expect(cleaned).toContain('FRESH_KEEP');
    expect(cleaned).not.toContain('OLD_TTL');
    expect(cleaned).toContain('ttl-expired');
  });

  it('P2-A4: scrubSessionFileBestEffort never throws and records error-store for open path', async () => {
    const registerError = vi.fn();
    const log = vi.fn();
    await expect(scrubSessionFileBestEffort('C:/locked.jsonl', {
      scrubFile: async () => ({ ok: false, changed: false, error: 'file locked' }),
      log, registerError,
    })).resolves.toBeUndefined();
    expect(registerError).toHaveBeenCalledWith(expect.objectContaining({ source: 'knowledge-scrub.open' }));
    expect(log).toHaveBeenCalledWith('warn', 'session content scrub failed before read', expect.objectContaining({ error: 'file locked' }));
  });

  it('P2-A4: concurrent scrub of the same file is serialized by path lock and preserves appended lines', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-lock-'));
    const file = join(dir, 'lock.jsonl');
    const now = 1_800_000_000_000;
    const oldTs = new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString();
    await writeFile(file, [
      { type: 'message', id: 'm1', timestamp: oldTs, message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'OLD_BODY' }] } },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8');
    const [a, b] = await Promise.all([
      scrubKnowledgeSessionFile(file, { now }),
      scrubKnowledgeSessionFile(file, { now }),
    ]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(a.changed || b.changed).toBe(true);
    expect(await readFile(file, 'utf8')).not.toContain('OLD_BODY');
  });
});
