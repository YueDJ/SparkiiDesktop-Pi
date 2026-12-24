import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import {
  BASH_TTL_COMMAND_PLACEHOLDER,
  SESSION_CONTENT_TTL_DAYS,
  SESSION_TOOL_RESULT_MAX_BYTES,
  normalizeHistoryMessagesForProvider,
  redactSessionEntryForPersistence,
} from '@sparkii/agent-host';
import { ToolCard, normalizeSessionEntries, summarizeToolInput, summarizeToolResult } from '@sparkii/ui';
import { scrubKnowledgeSessionText } from '../../../packages/agent-host/src/knowledge-redaction.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(TEST_DIR, '..', '..', '..');
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const NOW = 1_800_000_000_000;
const OLD = NOW - (SESSION_CONTENT_TTL_DAYS + 1) * 24 * 60 * 60 * 1000;
const FRESH = NOW - 24 * 60 * 60 * 1000;

afterEach(cleanup);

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
    expect(writeCall.arguments.content).toBeUndefined();
    expect(writeCall.arguments.note).toBe('正文已引用化，需要时请重新 read 该文件');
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

  it('P2-A4/B13: malformed write/edit arguments become serialize-error markers without raw body', () => {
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
    expect(scrubbed.text).toContain('"redacted":"serialize-error"');
    expect(errors.length).toBeGreaterThanOrEqual(2);
    expect(scrubKnowledgeSessionText(scrubbed.text, NOW).changed).toBe(false);
  });

  it('P2-A5/A6: hook contract registers only context/tool_execution_end and no approval gate hooks', () => {
    const source = readFileSync(join(REPO_ROOT, 'packages', 'agent-host', 'src', 'pi-sdk-runtime.ts'), 'utf8');
    expect(source).toContain('pi.on("context"');
    expect(source).toContain('pi.on("tool_execution_end"');
    expect(source).not.toContain('pi.on("tool_call"');
    expect(source).not.toContain('pi.on("tool_result"');
    const ipcSource = readFileSync(join(TEST_DIR, '..', 'electron', 'main', 'ipc.ts'), 'utf8');
    expect(ipcSource).toContain('onContentPolicyError');
    expect(ipcSource).toContain("source: 'session-content-policy'");
  });
});
