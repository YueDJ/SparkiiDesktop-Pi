import { describe, it, expect } from 'vitest';
import { applyChatEvent, normalizeHistoricalSessionEntries, normalizeSessionEntries } from '../src/workbench/pi-timeline.js';
import { shouldShowEntry } from '../src/workbench/chat-detail-level.js';

describe('normalizeSessionEntries', () => {
  it('rebuilds messages, tool calls and lifecycle events from persisted entries', () => {
    const entries = normalizeSessionEntries([
      { type: 'message', message: { role: 'user', content: 'hi' } },
      {
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '先分析' },
            { type: 'text', text: '答案是 42' },
            { type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: 'ls' } },
          ],
        },
      },
      {
        type: 'message',
        message: { role: 'toolResult', toolCallId: 'call_1', toolName: 'bash', content: [{ type: 'text', text: 'out' }] },
      },
      { type: 'compaction', summary: '已压缩较早内容', firstKeptEntryId: 'm2', tokensBefore: 150000 },
      { type: 'model_change', provider: 'deepseek', modelId: 'deepseek-v4-pro' },
      { type: 'thinking_level_change', thinkingLevel: 'high' },
    ]);

    expect(entries).toHaveLength(6);
    expect(entries[0]).toMatchObject({ kind: 'message', role: 'user', text: 'hi' });
    expect(entries[1]).toMatchObject({ kind: 'message', role: 'assistant', text: '答案是 42', thinking: '先分析' });
    expect(entries[2]).toMatchObject({ kind: 'tool', toolName: 'bash', toolCallId: 'call_1', input: { command: 'ls' } });
    expect(entries[2]).toMatchObject({ result: expect.objectContaining({ role: 'toolResult', toolCallId: 'call_1' }) });
    expect(entries[3]).toMatchObject({ kind: 'event', event: 'compaction' });
    expect(entries[3]).toMatchObject({ detail: expect.stringContaining('150000') });
    expect(entries[4]).toMatchObject({ kind: 'event', event: 'model_change' });
    expect(entries[5]).toMatchObject({ kind: 'event', event: 'thinking_level_change' });
  });

});

describe('trailing [DONE] defense in timeline normalization', () => {
  it('strips platform trailing sentinels from assistant messages but preserves local/body/code texts', () => {
    const entries = normalizeSessionEntries([
      { type: 'message', message: { role: 'assistant', provider: 'sparkii-gateway', content: [{ type: 'text', text: '你好[DONE][DONE]' }] } },
      { type: 'message', message: { role: 'assistant', provider: 'sparkii-gateway', content: [{ type: 'text', text: '请解释 [DONE] 标记' }] } },
      { type: 'message', message: { role: 'assistant', provider: 'sparkii-gateway', content: [{ type: 'text', text: '结束标记是 [DONE]' }] } },
      { type: 'message', message: { role: 'assistant', provider: 'sparkii-gateway', content: [{ type: 'text', text: 'data: [DONE]' }] } },
      { type: 'message', message: { role: 'assistant', provider: 'sparkii-gateway', content: [{ type: 'text', text: '```ts\nconst x = "[DONE]";\n```' }] } },
      { type: 'message', message: { role: 'assistant', provider: 'sparkii-gateway', content: [{ type: 'text', text: '```ts\ncode\n[DONE]' }] } },
      { type: 'message', message: { role: 'assistant', provider: 'deepseek', content: [{ type: 'text', text: '你好[DONE]' }] } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: '你好[DONE]' }] } },
    ]);
    expect(entries[0]).toMatchObject({ kind: 'message', role: 'assistant', text: '你好', provider: 'sparkii-gateway' });
    expect(entries[1]).toMatchObject({ kind: 'message', role: 'assistant', text: '请解释 [DONE] 标记' });
    expect(entries[2]).toMatchObject({ kind: 'message', role: 'assistant', text: '结束标记是 [DONE]' });
    expect(entries[3]).toMatchObject({ kind: 'message', role: 'assistant', text: 'data: [DONE]' });
    expect(entries[4]).toMatchObject({ kind: 'message', role: 'assistant', text: '```ts\nconst x = "[DONE]";\n```' });
    expect(entries[5]).toMatchObject({ kind: 'message', role: 'assistant', text: '```ts\ncode\n[DONE]' });
    expect(entries[6]).toMatchObject({ kind: 'message', role: 'assistant', text: '你好[DONE]' });
    expect(entries[7]).toMatchObject({ kind: 'message', role: 'assistant', text: '你好[DONE]' });
  });

  it('strips trailing sentinels from platform live assistant events but not local events', () => {
    let entries = applyChatEvent([], { type: 'message_start', message: { role: 'assistant', content: [] } });
    entries = applyChatEvent(entries, { type: 'message_update', message: { ...assistant('你好[DONE]'), provider: 'sparkii-gateway' } });
    expect(entries.at(-1)).toMatchObject({ kind: 'message', role: 'assistant', text: '你好' });
    entries = applyChatEvent(entries, { type: 'message_update', message: { ...assistant('你好[DONE]'), provider: 'deepseek' } });
    expect(entries.at(-1)).toMatchObject({ kind: 'message', role: 'assistant', text: '你好[DONE]' });
    entries = applyChatEvent(entries, { type: 'message_end', message: { ...assistant('你好[DONE][DONE]'), provider: 'sparkii-gateway' } });
    expect(entries.at(-1)).toMatchObject({ kind: 'message', role: 'assistant', text: '你好', streaming: false });
  });
});

describe('recovered failed attempts do not leave permanent error bars after reopen/replay', () => {
  it('normalizeSessionEntries consumes context_edit(null) and removes the failed attempt from history', () => {
    const entries = normalizeSessionEntries([
      { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: '写方案' }] } },
      { type: 'message', id: 'f1', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Request timed out.' } },
      { type: 'context_edit', id: 'ce1', targetId: 'f1', replacement: null },
      { type: 'message', id: 's1', message: { role: 'assistant', content: [{ type: 'text', text: '重试成功正文' }], stopReason: 'stop' } },
    ]);
    expect(entries.some((e) => e.kind === 'message' && e.role === 'assistant' && e.errorMessage)).toBe(false);
    expect(entries.some((e) => e.kind === 'message' && e.role === 'assistant' && e.text === '重试成功正文')).toBe(true);
    const history = normalizeHistoricalSessionEntries([
      { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: '写方案' }] } },
      { type: 'message', id: 'f1', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'context_length_exceeded' } },
      { type: 'context_edit', id: 'ce1', targetId: 'f1', replacement: null },
      { type: 'message', id: 's1', message: { role: 'assistant', content: [{ type: 'text', text: '压缩后成功' }], stopReason: 'stop' } },
    ]);
    expect(history.some((e) => e.kind === 'message' && e.errorMessage)).toBe(false);
  });

  it('later success in the same turn clears recovered failures even without context_edit', () => {
    const entries = normalizeSessionEntries([
      { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: '继续' }] } },
      { type: 'message', id: 'f1', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Request timed out.' } },
      { type: 'message', id: 's1', message: { role: 'assistant', content: [{ type: 'text', text: '成功回复' }], stopReason: 'stop' } },
      // 下一轮用户消息后仍失败：这是真正未恢复的终态错误，应该保留。
      { type: 'message', id: 'u2', message: { role: 'user', content: [{ type: 'text', text: '再来一次' }] } },
      { type: 'message', id: 'f2', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '400 Bad Request' } },
    ]);
    const assistantErrors = entries.filter((e) => e.kind === 'message' && e.role === 'assistant' && e.errorMessage);
    expect(assistantErrors).toHaveLength(1);
    expect(assistantErrors[0]).toMatchObject({ errorMessage: '400 Bad Request' });
  });

  it('manual retry (a new user message) followed by success removes the old failure from history', () => {
    const entries = normalizeSessionEntries([
      { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: '【STUB:FAIL_ONCE】' }] } },
      { type: 'message', id: 'f1', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '400 Bad Request' } },
      // 手动重试走 send(text)，Pi 会追加一条新的 user 消息，而不是在同一 user turn 内重试。
      { type: 'message', id: 'u2', message: { role: 'user', content: [{ type: 'text', text: '【STUB:FAIL_ONCE】' }] } },
      { type: 'message', id: 's1', message: { role: 'assistant', content: [{ type: 'text', text: 'FAIL_ONCE_RECOVERED_OK' }], stopReason: 'stop' } },
    ]);
    expect(entries.some((e) => e.kind === 'message' && e.errorMessage)).toBe(false);
    expect(entries.some((e) => e.kind === 'message' && e.role === 'assistant' && e.text === 'FAIL_ONCE_RECOVERED_OK')).toBe(true);
    // 末尾真正未恢复的失败仍保留错误条。
    const terminal = normalizeSessionEntries([
      { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: '失败' }] } },
      { type: 'message', id: 'f1', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '400 Bad Request' } },
    ]);
    expect(terminal.some((e) => e.kind === 'message' && e.errorMessage === '400 Bad Request')).toBe(true);
  });

  it('live context-overflow recovery clears the failed attempt before and after success', () => {
    let entries = applyChatEvent([], { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: '写方案' }] } });
    entries = applyChatEvent(entries, { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'context_length_exceeded' } });
    expect(entries.some((e) => e.kind === 'message' && e.errorMessage)).toBe(true);
    entries = applyChatEvent(entries, { type: 'agent_end', willRetry: false });
    entries = applyChatEvent(entries, { type: 'compaction_start', reason: 'overflow' });
    entries = applyChatEvent(entries, { type: 'entry_appended', entry: { type: 'context_edit', id: 'ce1', targetId: 'm2', replacement: null } });
    entries = applyChatEvent(entries, { type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: true, result: { tokensBefore: 1000, estimatedTokensAfter: 200 } });
    expect(entries.some((e) => e.kind === 'message' && e.errorMessage)).toBe(false);
    entries = applyChatEvent(entries, { type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: '压缩后成功' }], stopReason: 'stop' } });
    entries = applyChatEvent(entries, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '压缩后成功' }], stopReason: 'stop' } });
    entries = applyChatEvent(entries, { type: 'agent_end', willRetry: false });
    expect(entries.some((e) => e.kind === 'message' && e.errorMessage)).toBe(false);
    expect(entries.some((e) => e.kind === 'message' && e.role === 'assistant' && e.text === '压缩后成功')).toBe(true);
  });

  it('direct success message_end without a streaming slot clears the current-turn failure', () => {
    let entries = applyChatEvent([], { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: '写方案' }] } });
    entries = applyChatEvent(entries, { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Request timed out.' } });
    entries = applyChatEvent(entries, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '直接成功正文' }], stopReason: 'stop' } });
    expect(entries.some((e) => e.kind === 'message' && e.errorMessage)).toBe(false);
    expect(entries.some((e) => e.kind === 'message' && e.role === 'assistant' && e.text === '直接成功正文')).toBe(true);
  });
});

describe('normalizeHistoricalSessionEntries', () => {
  it('adds Pi start, end, and settled lifecycle cards around persisted entries', () => {
    const entries = normalizeHistoricalSessionEntries([
      { type: 'message', message: { role: 'user', content: 'hi' } },
    ]);

    expect(entries.map((entry) => entry.kind === 'event' ? entry.event : entry.kind))
      .toEqual(['agent_start', 'message', 'agent_end', 'agent_settled']);
    expect(entries[0]).toMatchObject({ event: 'agent_start' });
    expect(entries[2]).toMatchObject({ event: 'agent_end' });
    expect(entries[3]).toMatchObject({ event: 'agent_settled' });
  });
});

const assistant = (text: string, extra: unknown[] = []) => ({
  role: 'assistant',
  content: [...extra, { type: 'text', text }],
});

describe('applyChatEvent', () => {
  it('replaces the streaming slot with the full message on message_update', () => {
    let entries = applyChatEvent([], { type: 'message_start', message: { role: 'assistant', content: [] } });
    entries = applyChatEvent(entries, { type: 'message_update', message: assistant('第3条') });
    entries = applyChatEvent(entries, { type: 'message_update', message: assistant('第3条存在期限不对齐') });
    expect(entries.filter((e) => e.kind === 'message')).toHaveLength(1);
    expect(entries.at(-1)).toMatchObject({ kind: 'message', text: '第3条存在期限不对齐', streaming: true });
  });

  it('drops an empty assistant placeholder when a turn only emits a tool call', () => {
    let entries = applyChatEvent([], { type: 'message_start', message: { role: 'assistant', content: [] } });
    entries = applyChatEvent(entries, { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'ls', args: {} });
    entries = applyChatEvent(entries, {
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'ls', arguments: {} }] },
    });
    entries = applyChatEvent(entries, { type: 'tool_execution_end', toolCallId: 'c1', toolName: 'ls', result: { content: [] } });
    expect(entries.filter((e) => e.kind === 'message')).toHaveLength(0);
    expect(entries.filter((e) => e.kind === 'tool')).toHaveLength(1);
  });

  it('keeps a thinking-only or text assistant turn', () => {
    let entries = applyChatEvent([], { type: 'message_start', message: { role: 'assistant', content: [] } });
    entries = applyChatEvent(entries, {
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: '先分析' }] },
    });
    expect(entries.filter((e) => e.kind === 'message')).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'message', role: 'assistant', thinking: '先分析', streaming: false });
    entries = applyChatEvent([], { type: 'message_start', message: { role: 'assistant', content: [] } });
    entries = applyChatEvent(entries, { type: 'message_end', message: assistant('答案') });
    expect(entries.filter((e) => e.kind === 'message')).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'message', role: 'assistant', text: '答案' });
  });

  it('finalizes on message_end without waiting for a tree id', () => {
    let entries = applyChatEvent([], { type: 'message_start', message: assistant('完') });
    entries = applyChatEvent(entries, { type: 'message_end', message: assistant('完') });
    expect(entries.filter((e) => e.kind === 'message')).toHaveLength(1);
    expect(entries.at(-1)).toMatchObject({ kind: 'message', streaming: false, text: '完' });
  });

  it('does not stitch deltas onto the slot', () => {
    let entries = applyChatEvent([], { type: 'message_start', message: { role: 'assistant', content: [] } });
    entries = applyChatEvent(entries, { type: 'message_update', delta: '第3', message: assistant('第3') });
    entries = applyChatEvent(entries, { type: 'message_update', delta: '条', message: assistant('第3条') });
    expect(entries.at(-1)).toMatchObject({ kind: 'message', text: '第3条' });
  });

  it('carries thinking blocks into the streaming slot', () => {
    let entries = applyChatEvent([], { type: 'message_start', message: { role: 'assistant', content: [] } });
    entries = applyChatEvent(entries, {
      type: 'message_update',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: '让我想想' }] },
    });
    expect(entries.at(-1)).toMatchObject({ kind: 'message', role: 'assistant', thinking: '让我想想', streaming: true });
  });

  it('appends a user bubble on message_start user', () => {
    const entries = applyChatEvent([], {
      type: 'message_start',
      message: { role: 'user', content: [{ type: 'text', text: '请审核' }] },
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'message', role: 'user', text: '请审核', streaming: false });
  });

  it('updates the streaming slot even when a tool block is last', () => {
    let entries = applyChatEvent([], { type: 'message_start', message: assistant('a') });
    entries = applyChatEvent(entries, { type: 'tool_execution_start', toolCallId: 't1', toolName: 'read' });
    entries = applyChatEvent(entries, { type: 'message_update', message: assistant('ab') });
    expect(entries.at(-1)).toMatchObject({ kind: 'tool', toolName: 'read' });
    const msg = entries.find((e) => e.kind === 'message' && e.role === 'assistant');
    expect(msg).toMatchObject({ text: 'ab', streaming: true });
  });

  it('opens a fresh slot for the next assistant turn after message_end', () => {
    let entries = applyChatEvent([], { type: 'message_start', message: assistant('一') });
    entries = applyChatEvent(entries, { type: 'message_end', message: assistant('一') });
    entries = applyChatEvent(entries, { type: 'message_start', message: assistant('二') });
    entries = applyChatEvent(entries, { type: 'message_update', message: assistant('二三') });
    expect(entries.filter((e) => e.kind === 'message')).toHaveLength(2);
    expect(entries[0]).toMatchObject({ text: '一', streaming: false });
    expect(entries[1]).toMatchObject({ text: '二三', streaming: true });
  });

  it('pairs the tool execution triple by toolCallId', () => {
    let entries = applyChatEvent([], { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'write', args: { path: 'a.ts' } });
    entries = applyChatEvent(entries, { type: 'tool_execution_start', toolCallId: 'c2', toolName: 'write', params: { path: 'b.ts' } });
    entries = applyChatEvent(entries, { type: 'tool_execution_update', toolCallId: 'c1', toolName: 'write', partialResult: { lines: 1 } });
    expect(entries[0]).toMatchObject({ kind: 'tool', input: { path: 'a.ts' }, partialResult: { lines: 1 } });
    expect(entries[0]).not.toHaveProperty('result');
    entries = applyChatEvent(entries, { type: 'tool_execution_end', toolCallId: 'c1', toolName: 'write', result: { ok: true } });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ kind: 'tool', result: { ok: true }, awaitingApproval: false });
    expect(entries[1]).toMatchObject({ kind: 'tool', input: { path: 'b.ts' } });
    expect(entries[1]).not.toHaveProperty('result');
  });

  it('marks a failed tool execution as an error', () => {
    let entries = applyChatEvent([], { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'ls' } });
    entries = applyChatEvent(entries, { type: 'tool_execution_end', toolCallId: 'c1', toolName: 'bash', result: { error: 'nope' }, isError: true });
    expect(entries[0]).toMatchObject({ kind: 'tool', isError: true, result: { error: 'nope' } });
    expect(shouldShowEntry(entries[0], 'minimal')).toBe(true);
  });

  it('derives isError from an ok:false tool result even when Pi did not set isError', () => {
    let entries = applyChatEvent([], { type: 'tool_execution_start', toolCallId: 'c2', toolName: 'knowledge_fetch_document', args: {} });
    const result = {
      content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code: 'CONNECTOR_IO', message: '原文下载超时' } }) }],
      details: {},
    };
    entries = applyChatEvent(entries, { type: 'tool_execution_end', toolCallId: 'c2', toolName: 'knowledge_fetch_document', result });
    expect(entries[0]).toMatchObject({ kind: 'tool', isError: true, result });
    expect(shouldShowEntry(entries[0], 'minimal')).toBe(true);
  });

  it('derives isError when replaying a persisted ok:false toolResult message', () => {
    const entries = normalizeSessionEntries([
      { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call_9', name: 'knowledge_fetch_document', arguments: {} }] } },
      { type: 'message', message: { role: 'toolResult', toolCallId: 'call_9', toolName: 'knowledge_fetch_document', content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code: 'CONNECTOR_IO', message: 'timeout' } }) }] } },
    ]);
    expect(entries[0]).toMatchObject({ kind: 'tool', toolName: 'knowledge_fetch_document', isError: true });
  });

  it('records a tool_execution_end that arrives without a start', () => {
    const entries = applyChatEvent([], { type: 'tool_execution_end', toolCallId: 'c9', toolName: 'read', result: { ok: true } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'tool', toolName: 'read', toolCallId: 'c9', result: { ok: true } });
  });

  it('keeps unknown event types in the list as debug events', () => {
    const entries = applyChatEvent([], { type: 'future_thing', x: 1 });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: 'event',
      event: 'future_thing',
      label: 'future_thing',
      payload: expect.objectContaining({ type: 'future_thing', x: 1 }),
    });
    expect(shouldShowEntry(entries[0], 'standard')).toBe(false);
    expect(shouldShowEntry(entries[0], 'debug')).toBe(true);
  });

  it('turns compaction events into timeline cards while preserving messages', () => {
    let entries = applyChatEvent([], { type: 'message_start', message: assistant('你好') });
    entries = applyChatEvent(entries, { type: 'message_end', message: assistant('你好') });
    entries = applyChatEvent(entries, { type: 'compaction_start', reason: 'threshold' });
    entries = applyChatEvent(entries, {
      type: 'compaction_end',
      reason: 'threshold',
      result: { tokensBefore: 150000, estimatedTokensAfter: 32000 },
      aborted: false,
      willRetry: false,
    });

    expect(entries[0]).toMatchObject({ kind: 'message', text: '你好' });
    expect(entries[1]).toMatchObject({ kind: 'event', event: 'compaction_start', detail: expect.stringContaining('threshold') });
    expect(entries[2]).toMatchObject({ kind: 'event', event: 'compaction_end' });
  });

  it('renders a live thinking level change event', () => {
    const entries = applyChatEvent([], { type: 'thinking_level_changed', level: 'off' });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'event', event: 'thinking_level_change', detail: 'off' });
  });

  it('finalizes a still-streaming slot on agent_end', () => {
    let entries = applyChatEvent([], { type: 'message_start', message: assistant('半句') });
    entries = applyChatEvent(entries, { type: 'agent_end' });
    expect(entries[0]).toMatchObject({ kind: 'message', streaming: false, text: '半句' });
    expect(entries[1]).toMatchObject({ kind: 'event', event: 'agent_end' });
  });

  it('does not grow the list for each bash_execution_update chunk', () => {
    let entries = applyChatEvent([], {
      type: 'tool_execution_start',
      toolCallId: 'bash_1',
      toolName: 'bash',
      args: { command: 'ls' },
    });
    for (let i = 0; i < 20; i++) {
      entries = applyChatEvent(entries, { type: 'bash_execution_update', id: 'bash_1', delta: 'x' });
    }
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'tool', toolCallId: 'bash_1', partialResult: 'x'.repeat(20) });
  });

  it('normalizes redacted write/edit/TTL bash and truncated read entries without blank or bad JSON', () => {
    const entries = normalizeSessionEntries([
      { type: 'message', id: 'm1', message: { role: 'assistant', content: [
        { type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', sha256: 'a'.repeat(64), bytes: 1, lineCount: 1, redacted: true, note: '正文已引用化，需要时请重新 read 该文件' } },
        { type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: '<命令正文已过 TTL，已省略>', commandSha256: 'b'.repeat(64), commandLength: 3, redacted: 'ttl-expired', note: '命令正文已过 TTL，需要时重新执行' } },
        { type: 'toolCall', id: 'c3', name: 'edit', arguments: '{"path":"a.txt","redacted":true}' },
      ] } },
      { type: 'message', id: 'm2', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'write', content: [{ type: 'text', text: '{"ok":true,"path":"a.txt","bytes":1}' }] } },
    ]);
    const tools = entries.filter((entry) => entry.kind === 'tool');
    expect(tools).toHaveLength(3);
    expect(tools[0]).toMatchObject({ toolName: 'write', input: { path: 'a.txt', redacted: true } });
    expect(tools[1]).toMatchObject({ toolName: 'bash', input: { command: '<命令正文已过 TTL，已省略>' } });
    expect(tools[2]).toMatchObject({ toolName: 'edit', input: { path: 'a.txt', redacted: true } });
    expect(JSON.stringify(entries)).not.toContain('undefined');
  });
});
