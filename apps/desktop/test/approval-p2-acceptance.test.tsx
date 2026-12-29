import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import {
  BASH_TTL_COMMAND_PLACEHOLDER,
  SESSION_CONTENT_TTL_DAYS,
  SESSION_TOOL_RESULT_MAX_BYTES,
  WRITE_REFERENCE_NOTE,
  createPiSdkSessionHost,
  normalizeHistoryMessagesForProvider,
  redactSessionEntryForPersistence,
  scrubKnowledgeSessionText,
  wrapSessionManagerPersistence,
  type PiRuntimeEnvelope,
} from '@sparkii/agent-host';
import { SessionManager, ModelRuntime } from '../../../packages/agent-host/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { AuditStore, ApprovalGate } from '@sparkii/approval';
import { Rbac } from '@sparkii/identity';
import { ToolCard, normalizeSessionEntries, summarizeToolInput, summarizeToolResult } from '@sparkii/ui';
import { scrubKnowledgeSessionFile } from '../electron/main/knowledge-scrub.js';
import { recordToolAuditEvent } from '../electron/main/security/tool-audit.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(TEST_DIR, '..', '..', '..');
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const NOW = 1_800_000_000_000;
const OLD = NOW - (SESSION_CONTENT_TTL_DAYS + 1) * 24 * 60 * 60 * 1000;
const FRESH = NOW - 24 * 60 * 60 * 1000;

const tempDirs: string[] = [];
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function jsonl(entries: unknown[]): string {
  return entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
}

describe('P2 acceptance', () => {
  it('P2-A1/A2/A7: migrates/reopens write/edit/TTL bash/truncated read without content, cards non-empty, next-turn context valid', () => {
    const writeBody = 'WRITE_BODY_SECRET\nline2';
    // 必须超过 256KiB（UTF-8 字节）才能触达截断路径。
    const readHuge = 'READ_SECRET_'.repeat(Math.ceil(SESSION_TOOL_RESULT_MAX_BYTES / 12) + 10);
    const raw = jsonl([
      { type: 'session', version: 3, id: 'p2', timestamp: new Date(FRESH).toISOString(), cwd: 'C:/ws' },
      { type: 'custom', id: 'approval', customType: 'approval_required', data: {} },
      { type: 'message', id: 'm1', parentId: null, timestamp: new Date(OLD).toISOString(), message: { role: 'assistant', content: [
        { type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'C:/ws/a.txt', content: writeBody } },
        { type: 'toolCall', id: 'c2', name: 'edit', arguments: { path: 'C:/ws/a.txt', edits: [{ oldText: 'EDIT_OLD_SECRET', newText: 'EDIT_NEW_SECRET' }] } },
        { type: 'toolCall', id: 'c3', name: 'bash', arguments: { command: 'echo CMD_TTL_SECRET' } },
        { type: 'toolCall', id: 'c4', name: 'read', arguments: { path: 'C:/ws/big.txt' } },
      ] } },
      { type: 'message', id: 'm2', parentId: 'm1', timestamp: new Date(FRESH).toISOString(), message: { role: 'toolResult', toolCallId: 'c1', toolName: 'write', content: [{ type: 'text', text: JSON.stringify({ ok: true, path: 'C:/ws/a.txt', bytes: 22, backupPath: 'C:/bk/a', content: 'WRITE_RESULT_SECRET' }) }] } },
      { type: 'message', id: 'm3', parentId: 'm2', timestamp: new Date(OLD).toISOString(), message: { role: 'toolResult', toolCallId: 'c3', toolName: 'bash', content: [{ type: 'text', text: 'OLD_BASH_OUTPUT_SECRET' }] } },
      { type: 'message', id: 'm4', parentId: 'm3', timestamp: new Date(FRESH).toISOString(), message: { role: 'toolResult', toolCallId: 'c4', toolName: 'read', content: [{ type: 'text', text: readHuge }] } },
    ]);
    const scrubbed = scrubKnowledgeSessionText(raw, NOW);
    expect(scrubbed.changed).toBe(true);
    // 旧审批移除、正文零命中
    for (const secret of ['approval_required', 'WRITE_BODY_SECRET', 'EDIT_OLD_SECRET', 'EDIT_NEW_SECRET', 'WRITE_RESULT_SECRET', 'OLD_BASH_OUTPUT_SECRET']) {
      expect(scrubbed.text).not.toContain(secret);
    }
    expect(scrubbed.text).toContain('ttl-expired');
    expect(scrubbed.text).toContain('[truncated: totalBytes=');
    expect(Buffer.byteLength(readHuge, 'utf8')).toBeGreaterThan(SESSION_TOOL_RESULT_MAX_BYTES);
    // 二次清扫幂等（write/edit toolResult 已是元数据形状时不得再改写）
    expect(scrubKnowledgeSessionText(scrubbed.text, NOW).changed).toBe(false);

    const entries = scrubbed.text.trim().split('\n').map((line) => JSON.parse(line));
    // 重开投影：pi-timeline 不崩溃、卡片输入非空、连续对话历史形状合法
    const timeline = normalizeSessionEntries(entries);
    const toolEntries = timeline.filter((entry) => entry.kind === 'tool');
    expect(toolEntries.length).toBeGreaterThanOrEqual(3);
    for (const entry of toolEntries) {
      if (entry.toolName === 'read') {
        expect(entry.result).toBeTruthy();
        continue;
      }
      expect(entry.input).toBeTruthy();
      expect(JSON.stringify(entry.input)).not.toBe('{}');
    }
    // 工具卡摘要（write/edit/bash TTL/read truncated）
    const blocks = entries.flatMap((entry) => Array.isArray(entry.message?.content)
      ? entry.message.content.filter((block: any) => block?.type === 'toolCall')
      : []);
    const writeArgs = blocks.find((block: any) => block.name === 'write').arguments;
    expect(summarizeToolInput('write', writeArgs)).toContain('已引用化');
    expect(summarizeToolInput('write', writeArgs)).toContain(writeArgs.sha256.slice(0, 12));
    const editArgs = blocks.find((block: any) => block.name === 'edit').arguments;
    expect(summarizeToolInput('edit', editArgs)).toContain('已引用化');
    expect(summarizeToolInput('edit', editArgs)).toContain('行 1-1');
    const bashArgs = blocks.find((block: any) => block.name === 'bash').arguments;
    expect(bashArgs.command).toBe(BASH_TTL_COMMAND_PLACEHOLDER);
    expect(summarizeToolInput('bash', bashArgs)).toContain('TTL');
    const readEntry = entries.find((entry) => entry.message?.toolName === 'read') as any;
    expect(summarizeToolResult(readEntry.message)).toContain('已截断');
    expect(summarizeToolResult(readEntry.message)).toContain('sha256:');

    // context hook 规范化：write/edit 补 note，TTL bash 保证 command 字符串存在，不伪正文。
    const historyMessages = entries
      .filter((entry) => entry.type === 'message')
      .map((entry) => entry.message);
    const normalized = normalizeHistoryMessagesForProvider(historyMessages) as any[];
    const normalizedCalls = normalized.flatMap((message) => message.role === 'assistant' && Array.isArray(message.content)
      ? message.content.filter((block: any) => block.type === 'toolCall')
      : []);
    const writeCall = normalizedCalls.find((block) => block.name === 'write');
    const bashCall = normalizedCalls.find((block) => block.name === 'bash');
    expect(typeof writeCall.arguments.content).toBe('string');
    expect(writeCall.arguments.content).toContain('历史写入正文已省略');
    expect(JSON.stringify(normalized)).not.toContain('serialize-error');
    expect(bashCall.arguments.command).toBe(BASH_TTL_COMMAND_PLACEHOLDER);
    expect(JSON.stringify(normalized)).not.toContain('WRITE_BODY_SECRET');
    expect(JSON.stringify(normalized)).toContain('[truncated: totalBytes=');

    // 工具卡渲染不空白、不坏 JSON
    render(<ToolCard toolName="write" input={writeArgs} />);
    expect(screen.getByTestId('tool-card').textContent).toContain('已引用化');
    render(<ToolCard toolName="bash" input={bashArgs} />);
    expect(screen.getAllByTestId('tool-card').at(-1)!.textContent).toContain('TTL');
    render(<ToolCard toolName="read" input={{ path: 'big.txt' }} result={readEntry.message} />);
    expect(screen.getAllByTestId('tool-card').at(-1)!.textContent).toContain('已截断');
  });

  it('P2-A1 hash matches execution content and pure redaction is idempotent', () => {
    const content = 'exact-content-123';
    const out = redactSessionEntryForPersistence({
      type: 'message', timestamp: NOW,
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c', name: 'write', arguments: { path: 'a.txt', content } }] },
    }, NOW);
    const args = (out.value as any).message.content[0].arguments;
    expect(args.sha256).toBe(sha(content));
    expect(args.bytes).toBe(Buffer.byteLength(content, 'utf8'));
    expect(redactSessionEntryForPersistence(out.value, NOW).changed).toBe(false);
  });

  it('P2-A4/A7: fail-safe scrub keeps unparseable lines and branch/compaction projection does not throw', () => {
    const corrupt = '{"type":"message","message":{"role":"assistant"';
    const raw = jsonl([
      { type: 'message', id: 'm1', timestamp: new Date(NOW).toISOString(), message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', content: 'BODY' } }] } },
      { type: 'compaction', id: 'cmp', summary: 'summary', firstKeptEntryId: 'm1' },
    ]) + corrupt;
    const scrubbed = scrubKnowledgeSessionText(raw, NOW);
    expect(scrubbed.changed).toBe(true);
    expect(scrubbed.text.endsWith(corrupt)).toBe(true);
    expect(() => normalizeSessionEntries(scrubbed.text.trim().split('\n').slice(0, -1).map((line) => JSON.parse(line)))).not.toThrow();
    expect(JSON.stringify(scrubbed.text)).not.toContain('BODY');
  });

  it('B-item371: malformed write/edit arguments fail closed to omitted placeholders without raw body or serialize-error', () => {
    const raw = jsonl([
      { type: 'message', id: 'm1', timestamp: new Date(FRESH).toISOString(), message: { role: 'assistant', content: [
        { type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', content: { leak: 'MALFORMED_WRITE_BODY' } } },
        { type: 'toolCall', id: 'c2', name: 'edit', arguments: { path: 'a.txt', edits: 'BAD_EDIT_SHAPE' } },
      ] } },
    ]);
    const errors: Array<{ code: string }> = [];
    const scrubbed = scrubKnowledgeSessionText(raw, NOW, (error) => errors.push(error));
    expect(scrubbed.changed).toBe(true);
    expect(scrubbed.text).not.toContain('MALFORMED_WRITE_BODY');
    expect(scrubbed.text).not.toContain('BAD_EDIT_SHAPE');
    expect(scrubbed.text).not.toContain('serialize-error');
    expect(scrubbed.text).toContain('"redacted":"omitted"');
    expect(errors).toEqual([]);
    expect(scrubKnowledgeSessionText(scrubbed.text, NOW).changed).toBe(false);
  });

  it('P2-A5/A6: hook contract registers only context/tool_execution_end and no approval gate hooks', () => {
    const source = readFileSync(join(REPO_ROOT, 'packages', 'agent-host', 'src', 'pi-sdk-runtime.ts'), 'utf8');
    expect(source).toMatch(/pi\.on\(\s*["']context["']/);
    expect(source).toMatch(/pi\.on\(\s*["']tool_execution_end["']/);
    expect(source).not.toMatch(/pi\.on\(\s*["']tool_call["']/);
    expect(source).not.toMatch(/pi\.on\(\s*["']tool_result["']/);
    const ipcSource = readFileSync(join(TEST_DIR, '..', 'electron', 'main', 'ipc.ts'), 'utf8');
    expect(ipcSource).toContain('onContentPolicyError');
    expect(ipcSource).toContain("source: 'session-content-policy'");
  });

  it('B1 real disk: real SessionManager persistence + real file migration + real reopen/projection', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'p2-real-disk-'));
    tempDirs.push(dir);
    const manager = SessionManager.create(dir, dir);
    const file = manager.getSessionFile()!;
    wrapSessionManagerPersistence(manager, { now: () => NOW });
    const writeBody = 'REAL_WRITE_SECRET\nline2';
    const hugeRead = `${'READ_SECRET_'.repeat(Math.ceil(SESSION_TOOL_RESULT_MAX_BYTES / 12) + 10)}TAIL_NEVER_KEPT_SECRET`;
    manager.appendMessage({
      role: 'assistant', timestamp: NOW,
      content: [
        { type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'C:/ws/a.txt', content: writeBody } },
        { type: 'toolCall', id: 'c2', name: 'edit', arguments: { path: 'C:/ws/a.txt', edits: [{ oldText: 'REAL_EDIT_OLD_SECRET', newText: 'REAL_EDIT_NEW_SECRET' }] } },
      ],
    } as never);
    manager.appendMessage({
      role: 'toolResult', toolCallId: 'c1', toolName: 'write', timestamp: NOW,
      content: [{ type: 'text', text: JSON.stringify({ ok: true, path: 'C:/ws/a.txt', bytes: 22, content: 'REAL_RESULT_SECRET' }) }],
    } as never);
    manager.appendMessage({
      role: 'toolResult', toolCallId: 'c3', toolName: 'read', timestamp: NOW,
      content: [{ type: 'text', text: hugeRead }],
    } as never);

    const rawDisk = await readFile(file, 'utf8');
    for (const secret of ['REAL_WRITE_SECRET', 'REAL_EDIT_OLD_SECRET', 'REAL_EDIT_NEW_SECRET', 'REAL_RESULT_SECRET', 'TAIL_NEVER_KEPT_SECRET']) {
      expect(rawDisk.includes(secret), secret).toBe(false);
    }
    expect(rawDisk).not.toContain(hugeRead);
    const persistedEntries = rawDisk.trim().split('\n').map((line) => JSON.parse(line));
    const persistedReadText = persistedEntries
      .find((entry) => entry.message?.toolName === 'read')?.message.content[0].text as string;
    expect(Buffer.byteLength(persistedReadText, 'utf8')).toBeLessThanOrEqual(SESSION_TOOL_RESULT_MAX_BYTES);
    expect(rawDisk).toContain('redacted');
    expect(rawDisk).toContain('[truncated: totalBytes=');
    // 本轮内存上下文保留原文，branch/摘要输入与重开投影拿不到正文。
    expect(JSON.stringify(manager.getEntries())).toContain('REAL_WRITE_SECRET');
    expect(JSON.stringify(manager.getBranch())).not.toContain('REAL_WRITE_SECRET');
    const reopened = SessionManager.open(file);
    const projected = JSON.stringify(reopened.buildSessionProjection().messages);
    expect(projected).not.toContain('REAL_WRITE_SECRET');
    expect(projected).toContain('[truncated: totalBytes=');

    // 真实文件迁移（含旧审批/旧 TTL/伪 marker 混入）与二次幂等。
    const legacy = join(dir, 'legacy.jsonl');
    const oldTs = new Date(OLD).toISOString();
    await writeFile(legacy, jsonl([
      { type: 'session', version: 3, id: 'legacy', timestamp: new Date(FRESH).toISOString(), cwd: dir },
      { type: 'custom', id: 'approval', customType: 'approval_required', data: {} },
      { type: 'message', id: 'm-write', timestamp: new Date(FRESH).toISOString(), message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', content: 'LEGACY_WRITE_SECRET' } }] } },
      { type: 'message', id: 'm-old-read', timestamp: oldTs, message: { role: 'toolResult', toolCallId: 'c2', toolName: 'read', content: [{ type: 'text', text: 'LEGACY_OLD_READ_SECRET' }] } },
      { type: 'message', id: 'm-old-bash', timestamp: oldTs, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c3', name: 'bash', arguments: { command: 'echo LEGACY_OLD_COMMAND_SECRET' } }] } },
    ]) + '{"type":"message","message":{"role":"assistant"', 'utf8');
    const migrated = await scrubKnowledgeSessionFile(legacy, { now: NOW });
    expect(migrated).toEqual({ ok: true, changed: true });
    const legacyDisk = await readFile(legacy, 'utf8');
    for (const secret of ['LEGACY_WRITE_SECRET', 'LEGACY_OLD_READ_SECRET', 'LEGACY_OLD_COMMAND_SECRET', 'approval_required']) {
      expect(legacyDisk).not.toContain(secret);
    }
    expect(legacyDisk).toContain('ttl-expired');
    expect(legacyDisk).toContain('"role":"assistant"');
    expect(await scrubKnowledgeSessionFile(legacy, { now: NOW })).toEqual({ ok: true, changed: false });
  }, 20_000);

  it('B1 real provider/context: reopens slimmed session through real context hook and keeps placeholders', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'p2-real-provider-'));
    tempDirs.push(dir);
    await writeFile(join(dir, 'auth.json'), '{"anthropic":{"type":"apiKey","apiKey":"test-only"}}', 'utf8');
    const file = join(dir, 'context.jsonl');
    const freshTs = new Date(FRESH).toISOString();
    await writeFile(file, jsonl([
      { type: 'session', version: 3, id: 'p2-provider', timestamp: freshTs, cwd: dir },
      { type: 'message', id: 'm0', parentId: null, timestamp: freshTs, message: { role: 'user', content: [{ type: 'text', text: '继续' }] } },
      { type: 'message', id: 'm1', parentId: 'm0', timestamp: freshTs, message: { role: 'assistant', content: [
        { type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', sha256: 'a'.repeat(64), bytes: 3, lineCount: 1, redacted: true } },
        { type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'echo REAL_RAW_COMMAND_SECRET', commandSha256: 'c'.repeat(64), commandLength: 27, redacted: 'ttl-expired', note: '命令正文已过 TTL，需要时重新执行' } },
      ] } },
      { type: 'message', id: 'm2', parentId: 'm1', timestamp: freshTs, message: { role: 'toolResult', toolCallId: 'c3', toolName: 'read', content: [{ type: 'text', text: 'HEAD\n[truncated: totalBytes=999, sha256=' + 'b'.repeat(64) + ']' }] } },
    ]), 'utf8');
    const captured: string[] = [];
    let modelCalls = 0;
    const streamSpy = vi.spyOn(ModelRuntime.prototype, 'streamSimple');
    streamSpy.mockImplementation(((model: any, context: any) => {
      modelCalls += 1;
      captured.push(JSON.stringify(context.messages));
      const message = {
        role: 'assistant', content: [{ type: 'text', text: 'ok' }],
        api: model.api, provider: model.provider, model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        stopReason: 'stop', timestamp: Date.now(),
      };
      return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: 'stop' }; }, result: async () => message };
    }) as any);
    const transport = { postMessage: () => {}, onMessage: () => () => {} };
    const host = await createPiSdkSessionHost({ transport, cwd: dir, agentDir: dir });
    const errors: string[] = [];
    host.current().onRuntimeError?.((error: any) => { errors.push(String(error?.message ?? error)); });
    try {
      await host.current().setApiKey('anthropic', 'test-only');
      await host.configureSaddle({
        tools: [], cwd: dir, workspaceRoot: dir, systemPrompt: 'test',
        model: { provider: 'anthropic', modelId: 'claude-haiku-4-5' },
      });
      await host.switchSession(file);
      const settled = new Promise<void>((resolve) => {
        const off = host.current().subscribe((event: any) => {
          if (event?.type === 'agent_settled') { off?.(); resolve(); }
        });
      });
      await host.current().prompt('继续', { originToken: 'origin-test', promptId: 'prompt-p2' });
      await vi.waitFor(() => expect(modelCalls).toBeGreaterThanOrEqual(1), { timeout: 5000 });
      await settled;
      expect(errors).toEqual([]);
      expect(captured[0]).not.toContain('REAL_RAW_COMMAND_SECRET');
      expect(captured[0]).toContain('历史写入正文已省略');
      expect(captured[0]).toContain(BASH_TTL_COMMAND_PLACEHOLDER);
      expect(captured[0]).not.toContain('serialize-error');
    } finally {
      host.current().dispose();
      streamSpy.mockRestore();
    }
  }, 20_000);

  it('B1 real PiRuntime hook: unknown tool tool_execution_end emits unaccounted audit and Main records it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'p2-real-hook-'));
    tempDirs.push(dir);
    await writeFile(join(dir, 'auth.json'), '{"anthropic":{"type":"apiKey","apiKey":"test-only"}}', 'utf8');
    const sent: PiRuntimeEnvelope[] = [];
    const transport = {
      postMessage: (envelope: PiRuntimeEnvelope) => { sent.push(envelope); },
      onMessage: () => () => {},
    };
    let modelCalls = 0;
    const streamSpy = vi.spyOn(ModelRuntime.prototype, 'streamSimple');
    streamSpy.mockImplementation(((model: any) => {
      modelCalls += 1;
      const content = modelCalls === 1
        ? [{ type: 'toolCall', id: 'call-unknown', name: 'unknown_tool', arguments: { content: 'UNKNOWN_TOOL_ARG_SECRET' } }]
        : [{ type: 'text', text: 'done' }];
      const message = {
        role: 'assistant', content,
        api: model.api, provider: model.provider, model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        stopReason: modelCalls === 1 ? 'toolUse' : 'stop', timestamp: Date.now(),
      };
      return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: message.stopReason }; }, result: async () => message };
    }) as any);
    const host = await createPiSdkSessionHost({ transport, cwd: dir, agentDir: dir });
    try {
      await host.current().setApiKey('anthropic', 'test-only');
      await host.configureSaddle({
        tools: [], cwd: dir, workspaceRoot: dir, systemPrompt: 'test',
        model: { provider: 'anthropic', modelId: 'claude-haiku-4-5' },
      });
      await host.newSession();
      const settled = new Promise<void>((resolve) => {
        const off = host.current().subscribe((event: any) => {
          if (event?.type === 'agent_settled') { off?.(); resolve(); }
        });
      });
      await host.current().prompt('call unknown', { originToken: 'origin-hook', promptId: 'prompt-hook' });
      await vi.waitFor(() => expect(sent.some((envelope) =>
        'toolAudit' in envelope && envelope.toolAudit.decision === 'unaccounted',
      )).toBe(true), { timeout: 5000 });
      await settled;
      const unaccounted = sent.find((envelope) =>
        'toolAudit' in envelope && envelope.toolAudit.decision === 'unaccounted',
      );
      expect(unaccounted).toBeTruthy();
      expect(JSON.stringify(unaccounted)).not.toContain('UNKNOWN_TOOL_ARG_SECRET');
      const auditEvent = 'toolAudit' in unaccounted! ? unaccounted.toolAudit : undefined;
      expect(auditEvent).toMatchObject({ toolName: 'unknown_tool', ruleId: 'tool.execution.unaccounted' });

      const audit = new AuditStore(join(dir, 'audit.db'));
      try {
        await recordToolAuditEvent({ event: auditEvent!, sessionId: 's-hook', actor: 'tester', audit });
        const rows = await audit.query({ action: 'tool.local.unaccounted' });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ decision: 'failed', ruleId: 'tool.execution.unaccounted', resource: 'unknown_tool' });
        expect(JSON.stringify(rows)).not.toContain('UNKNOWN_TOOL_ARG_SECRET');
      } finally {
        audit.close();
      }
    } finally {
      host.current().dispose();
      streamSpy.mockRestore();
    }
  }, 20_000);

  it('B1 privacy redaction: real Gate + AuditStore redacts proposal/audit and rejects decided proposal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'p2-real-privacy-'));
    tempDirs.push(dir);
    const audit = new AuditStore(join(dir, 'audit.db'));
    try {
      const rbac = new Rbac([{ name: 'admin', pages: [], tools: [], canApprove: ['write', 'high-risk'] }]);
      const gate = new ApprovalGate({ audit });
      gate.configureProfile('general', { policy: { requireApproval: [], timeoutMs: 300_000, highRiskDoubleConfirm: true }, rbac });
      const secret = 'P2_REAL_PRIVACY_SECRET_71C';
      const p = await gate.submit({
        requestId: 'privacy-1', toolName: 'report.export', targetSystem: 'report', summary: '导出',
        payload: { title: '标题', content: secret }, risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal',
      }, { profileId: 'general', sessionId: 's1', actor: 'u1' });
      expect(JSON.stringify(await audit.query({}))).not.toContain(secret);
      expect(gate.redactTexts([secret])).toBe(1);
      await expect(gate.decide(p.id, { userId: 'admin', roles: ['admin'] }, true)).rejects.toMatchObject({ code: 'NOT_PENDING' });
      const redacted = gate.get(p.id)!;
      expect(redacted.privacyRedacted).toBe(true);
      expect(JSON.stringify(redacted)).not.toContain(secret);
      await audit.append({ actor: 'agent', action: 'action.denied', resource: 'write', payloadSummary: `leak ${secret}`, decision: 'denied' });
      expect(JSON.stringify(await audit.query({}))).not.toContain(secret);
      expect(await audit.exportJsonl()).not.toContain(secret);
    } finally {
      audit.close();
    }
  });
});
