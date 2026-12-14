// @vitest-environment node
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  KnowledgeScrubber,
  scrubKnowledgeSessionFile,
  scrubKnowledgeSessionText,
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
      const { rename } = await import('node:fs/promises');
      await rename(from, to);
    };
    const result = await scrubKnowledgeSessionFile(file, { renameFile, retryDelaysMs: [0, 0, 0], sleep: async () => {} });
    expect(result).toEqual({ ok: true, changed: true });
    expect(calls).toBe(3);
    expect(await readFile(file, 'utf8')).not.toContain(SNIPPET);
  });

  it('reports a non-regular path as an error instead of silently succeeding', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-dir-'));
    const folder = join(dir, 'session.jsonl');
    await mkdir(folder);
    const result = await scrubKnowledgeSessionFile(folder);
    expect(result.ok).toBe(false);
  });
});
