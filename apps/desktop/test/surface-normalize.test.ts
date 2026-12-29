import { describe, it, expect } from 'vitest';
import { normalizeSessionEntries, applySurfaceEvent, deriveWorkflowTimeline, extractWorkflowResult } from '../src/surface/normalize.js';

describe('surface normalize', () => {
  it('maps workflow_step_start/end to typed entries', () => {
    const out = normalizeSessionEntries([
      { type: 'message', message: { role: 'user', content: [{ type: 'text', text: '上传合同' }] } },
      { type: 'custom', customType: 'workflow_step_start', data: { stepId: 'compare', startedAt: '2026-09-02T00:00:00Z' } },
      { type: 'custom', customType: 'workflow_step_end', data: { stepId: 'compare', status: 'completed' } },
      { type: 'custom', customType: 'workflow_state', data: { stepId: 'compare', action: 'risk_confirmed', payload: { riskId: 'f0' } } },
    ]);
    expect(out.map((e) => e.kind)).toContain('custom');
    const step = out.find((e) => e.kind === 'custom' && e.customType === 'workflow_step_start') as any;
    expect(step).toMatchObject({ kind: 'custom', customType: 'workflow_step_start', data: { stepId: 'compare' } });
  });

  it('applies a live message event onto entries', () => {
    const base = normalizeSessionEntries([]);
    const next = applySurfaceEvent(base, {
      type: 'message_update',
      message: { role: 'assistant', content: [{ type: 'text', text: '你好' }] },
    });
    expect(next.at(-1)).toMatchObject({ kind: 'message', role: 'assistant', text: '你好', streaming: true });
  });

  it('keeps a user message in the live timeline (mirrors the JSONL)', () => {
    const base = normalizeSessionEntries([{ type: 'message', message: { role: 'user', content: [{ type: 'text', text: '先' }] } }]);
    const next = applySurfaceEvent(base, {
      type: 'message_start',
      message: { role: 'user', content: [{ type: 'text', text: '先检查一下结果' }] },
    });
    expect(next.at(-1)).toMatchObject({ kind: 'message', role: 'user', text: '先检查一下结果' });
  });

  it('ignores a user entry_appended that repeats the last user bubble', () => {
    let entries = applySurfaceEvent([], {
      type: 'message_start',
      message: { role: 'user', content: [{ type: 'text', text: '请审核' }] },
    });
    entries = applySurfaceEvent(entries, {
      type: 'entry_appended',
      entry: { type: 'message', id: 'm1', message: { role: 'user', content: [{ type: 'text', text: '请审核' }] } },
    });
    expect(entries.filter((e) => e.kind === 'message' && e.role === 'user')).toHaveLength(1);
  });

  it('appends a user bubble from entry_appended when there was no message_start', () => {
    const entries = applySurfaceEvent([], {
      type: 'entry_appended',
      entry: { type: 'message', id: 'm1', message: { role: 'user', content: [{ type: 'text', text: '请审核' }] } },
    });
    expect(entries.filter((e) => e.kind === 'message' && e.role === 'user')).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'message', role: 'user', text: '请审核', streaming: false });
  });

  it('applies an assistant thinking block onto entries', () => {
    const next = applySurfaceEvent([], {
      type: 'message_update',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: '让我想想' }] },
    });
    expect(next.at(-1)).toMatchObject({ kind: 'message', role: 'assistant', thinking: '让我想想', streaming: true });
  });

  it('pairs the tool execution triple in the live stream', () => {
    let entries = applySurfaceEvent([], { type: 'tool_execution_start', toolName: 'bash', toolCallId: 'c1', args: { command: 'ls' } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'tool', toolName: 'bash', toolCallId: 'c1', input: { command: 'ls' } });
    entries = applySurfaceEvent(entries, { type: 'tool_execution_end', toolName: 'bash', toolCallId: 'c1', result: { exitCode: 0 } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'tool', result: { exitCode: 0 } });
  });

  it('keeps a workflow step row ahead of the streaming assistant slot', () => {
    let entries = applySurfaceEvent([], {
      type: 'message_start',
      message: { role: 'assistant', content: [{ type: 'text', text: '第3条' }] },
    });
    entries = applySurfaceEvent(entries, {
      type: 'entry_appended',
      entry: { type: 'custom', id: 'c4', customType: 'workflow_step_end', data: { stepId: 'review', output: { riskFindings: [] } } },
    });
    entries = applySurfaceEvent(entries, {
      type: 'message_update',
      message: { role: 'assistant', content: [{ type: 'text', text: '第3条存在期限不对齐' }] },
    });
    expect(entries.map((e) => e.kind)).toEqual(['message', 'custom']);
    expect(entries[0]).toMatchObject({ kind: 'message', text: '第3条存在期限不对齐', streaming: true });
    expect(extractWorkflowResult(entries)).toEqual({ review: { riskFindings: [] } });
  });

  it('reopen snapshot with failed attempt + context_edit(null) + success does not surface a permanent error entry', () => {
    const out = normalizeSessionEntries([
      { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: '写方案' }] } },
      { type: 'message', id: 'f1', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Request timed out.' } },
      { type: 'custom', id: 'c1', customType: 'workflow_step_start', data: { stepId: 'review' } },
      { type: 'context_edit', id: 'ce1', targetId: 'f1', replacement: null },
      { type: 'message', id: 's1', message: { role: 'assistant', content: [{ type: 'text', text: '重试成功正文' }], stopReason: 'stop' } },
    ]);
    expect(JSON.stringify(out)).not.toContain('Request timed out.');
    expect(out.some((e) => e.kind === 'message' && e.role === 'assistant' && e.text === '重试成功正文')).toBe(true);
    expect(out.some((e) => e.kind === 'custom' && e.customType === 'workflow_step_start')).toBe(true);
  });

  it('manual retry success across user/custom rows removes old failed assistant from reopened timeline', () => {
    const out = normalizeSessionEntries([
      { type: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: '写方案' }] } },
      { type: 'message', id: 'f1', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '400 Bad Request' } },
      { type: 'custom', id: 'c1', customType: 'workflow_step_start', data: { stepId: 'review' } },
      { type: 'message', id: 'u2', message: { role: 'user', content: [{ type: 'text', text: '写方案' }] } },
      { type: 'message', id: 's1', message: { role: 'assistant', content: [{ type: 'text', text: '重试成功正文' }], stopReason: 'stop' } },
    ]);
    expect(JSON.stringify(out)).not.toContain('400 Bad Request');
    expect(out.some((e) => e.kind === 'message' && e.role === 'assistant' && e.text === '重试成功正文')).toBe(true);
  });

  it('maps a compaction event from history into a typed lifecycle entry', () => {
    const next = normalizeSessionEntries([{ type: 'compaction', summary: '已压缩', tokensBefore: 1000 }]);
    expect(next.at(-1)).toMatchObject({ kind: 'event', event: 'compaction' });
  });

  it('does not drop failed/empty assistant messages; keeps errorMessage for visible error bar', () => {
    const failedHistory = normalizeSessionEntries([
      { type: 'message', id: 'm1', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Request timed out.' } },
    ]);
    expect(failedHistory[0]).toMatchObject({ kind: 'message', role: 'assistant', text: '', errorMessage: 'Request timed out.' });
    const emptyHistory = normalizeSessionEntries([
      { type: 'message', id: 'm2', message: { role: 'assistant', content: [], stopReason: 'stop' } },
    ]);
    expect((emptyHistory[0] as any).errorMessage).toContain('空响应');
    // 流式开始/更新不误报空响应；message_end 失败/空响应才保留错误
    let entries = applySurfaceEvent([], { type: 'message_start', message: { role: 'assistant', content: [] } });
    expect(entries.some((e: any) => e.errorMessage)).toBe(false);
    entries = applySurfaceEvent(entries, { type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: '正文' }] } });
    expect(entries[0]).toMatchObject({ kind: 'message', text: '正文' });
    const failedLive = applySurfaceEvent([], { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '400 Bad Request' } });
    expect(failedLive[0]).toMatchObject({ kind: 'message', role: 'assistant', errorMessage: '400 Bad Request' });
    const emptyLive = applySurfaceEvent([], { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'stop' } });
    expect((emptyLive[0] as any).errorMessage).toContain('空响应');
    // 自动重试：失败尝试被 auto_retry_start 清理，重试成功不留错误条
    let retry = applySurfaceEvent([], { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: '写方案' }] } });
    retry = applySurfaceEvent(retry, { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Request timed out.' } });
    expect(retry.some((e: any) => e.errorMessage === 'Request timed out.')).toBe(true);
    retry = applySurfaceEvent(retry, { type: 'auto_retry_start', attempt: 1 });
    expect(retry.some((e: any) => e.kind === 'message' && e.role === 'assistant' && e.errorMessage)).toBe(false);
    retry = applySurfaceEvent(retry, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '重试成功正文' }], stopReason: 'stop' } });
    expect(retry.some((e: any) => e.errorMessage)).toBe(false);
    expect(retry.some((e: any) => e.kind === 'message' && e.role === 'assistant' && e.text === '重试成功正文')).toBe(true);
    // 用户主动停止（aborted）不当错误条目
    const aborted = applySurfaceEvent([], { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'aborted' } });
    expect(aborted.some((e: any) => e.errorMessage)).toBe(false);
  });

  it('maps a live runtime_error event into a typed lifecycle entry', () => {
    const next = applySurfaceEvent([], { type: 'runtime_error', message: 'api rate limit' });
    expect(next.at(-1)).toMatchObject({ kind: 'event', event: 'runtime_error' });
  });

  it('normalizes assistant toolCall and toolResult content into a paired tool entry', () => {
    const out = normalizeSessionEntries([
      { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }] } },
      { type: 'message', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: 'out' }] } },
    ]);
    const tool = out.find((e) => e.kind === 'tool') as any;
    expect(tool).toMatchObject({ kind: 'tool', toolName: 'bash', result: { content: [{ type: 'text', text: 'out' }] } });
  });

  it('drops legacy approval custom rows instead of rendering pending approval cards', () => {
    const out = normalizeSessionEntries([
      { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.ts' } }] } },
      { type: 'custom', id: 'e1', customType: 'approval_required', data: { requestId: 'r1', toolName: 'write', toolCallId: 'c1' } },
      { type: 'custom', id: 'e2', customType: 'approval_resolved', data: { requestId: 'r1', toolName: 'write', status: 'approved', toolCallId: 'c1' } },
      { type: 'message', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'write', content: [{ type: 'text', text: 'ok' }] } },
    ]);
    expect(out.some((e) => e.kind === 'custom' && e.customType.startsWith('approval_'))).toBe(false);
    const tool = out.find((e) => e.kind === 'tool') as any;
    expect(tool.awaitingApproval).toBeFalsy();
    expect(JSON.stringify(out)).not.toContain('等待审批');
  });

  it('pairs toolResult across approval custom rows so history is one card', () => {
    const out = normalizeSessionEntries([
      { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.ts' } }] } },
      { type: 'custom', id: 'e1', customType: 'approval_required', data: { requestId: 'r1', toolName: 'write', status: 'pending', toolCallId: 'c1' } },
      { type: 'custom', id: 'e2', customType: 'approval_resolved', data: { requestId: 'r1', toolName: 'write', status: 'approved', toolCallId: 'c1' } },
      { type: 'message', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'write', content: [{ type: 'text', text: 'ok' }] } },
    ]);
    const tools = out.filter((e) => e.kind === 'tool');
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      kind: 'tool',
      toolName: 'write',
      toolCallId: 'c1',
      result: { content: [{ type: 'text', text: 'ok' }] },
      awaitingApproval: false,
    });
  });

  it('history of two sequential approved writes is two completed cards, not running+done pairs', () => {
    const out = normalizeSessionEntries([
      { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.ts' } }] } },
      { type: 'custom', id: 'e1', customType: 'approval_required', data: { requestId: 'r1', toolName: 'write', status: 'pending', toolCallId: 'c1' } },
      { type: 'custom', id: 'e2', customType: 'approval_resolved', data: { requestId: 'r1', toolName: 'write', status: 'approved', toolCallId: 'c1' } },
      { type: 'message', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'write', content: [{ type: 'text', text: 'a' }] } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c2', name: 'write', arguments: { path: 'b.ts' } }] } },
      { type: 'custom', id: 'e3', customType: 'approval_required', data: { requestId: 'r2', toolName: 'write', status: 'pending', toolCallId: 'c2' } },
      { type: 'custom', id: 'e4', customType: 'approval_resolved', data: { requestId: 'r2', toolName: 'write', status: 'approved', toolCallId: 'c2' } },
      { type: 'message', message: { role: 'toolResult', toolCallId: 'c2', toolName: 'write', content: [{ type: 'text', text: 'b' }] } },
    ]);
    const tools = out.filter((e) => e.kind === 'tool');
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({ toolCallId: 'c1', result: { content: [{ type: 'text', text: 'a' }] }, awaitingApproval: false });
    expect(tools[1]).toMatchObject({ toolCallId: 'c2', result: { content: [{ type: 'text', text: 'b' }] }, awaitingApproval: false });
    const toolCardLabel = (e: (typeof tools)[number]) =>
      e.kind === 'tool' && ('awaitingApproval' in e && e.awaitingApproval ? '等待审批' : e.result ? '完成' : '运行中');
    expect(tools.map(toolCardLabel)).toEqual(['完成', '完成']);
  });

  it('derives done status when all steps completed', () => {
    const entries = normalizeSessionEntries([
      { type: 'custom', customType: 'workflow_step_start', data: { stepId: 'load' } },
      { type: 'custom', customType: 'workflow_step_end', data: { stepId: 'load', status: 'completed' } },
      { type: 'custom', customType: 'workflow_step_start', data: { stepId: 'report' } },
      { type: 'custom', customType: 'workflow_step_end', data: { stepId: 'report', status: 'completed' } },
    ]);
    expect(deriveWorkflowTimeline(entries)).toEqual({ status: 'done', step: 'report' });
  });

  it('derives running when a step started but not finished', () => {
    const entries = normalizeSessionEntries([
      { type: 'custom', customType: 'workflow_step_start', data: { stepId: 'compare' } },
    ]);
    expect(deriveWorkflowTimeline(entries)).toEqual({ status: 'running', step: 'compare' });
  });

  it('extracts the authoritative workflow result from workflow_state', () => {
    const entries = normalizeSessionEntries([
      { type: 'custom', id: 'c1', customType: 'workflow_step_end', data: { stepId: 'report', status: 'completed', output: { title: '报告' } } },
      { type: 'custom', id: 'c2', customType: 'workflow_step_end', data: { stepId: 'compare', status: 'completed', output: [{ 条款: '第1条', 风险: '高' }] } },
    ]);
    expect(extractWorkflowResult(entries)).toMatchObject({ report: { title: '报告' }, compare: [{ 条款: '第1条', 风险: '高' }] });
  });

  it('keeps Pi custom entries in JSONL order with chat messages', () => {
    const out = normalizeSessionEntries([
      { type: 'message', id: 'm1', message: { role: 'user', content: [{ type: 'text', text: '开始' }] } },
      { type: 'custom', id: 'c1', customType: 'workflow_step_start', data: { stepId: 'review' }, timestamp: '2026-09-03T00:00:00Z' },
      { type: 'message', id: 'm2', message: { role: 'assistant', content: [{ type: 'text', text: '{}' }] } },
      { type: 'custom', id: 'c2', customType: 'workflow_step_end', data: { stepId: 'review', status: 'completed', output: { riskFindings: [] } } },
    ]);
    expect(out.map((e) => e.kind)).toEqual(['message', 'custom', 'message', 'custom']);
    expect(out[1]).toMatchObject({ kind: 'custom', id: 'c1', customType: 'workflow_step_start' });
  });

  it('applies live entry_appended the same as a JSONL custom row', () => {
    const next = applySurfaceEvent([], {
      type: 'entry_appended',
      entry: { type: 'custom', id: 'c1', customType: 'workflow_step_start', data: { stepId: 'load' } },
    });
    expect(next[0]).toMatchObject({ kind: 'custom', customType: 'workflow_step_start', data: { stepId: 'load' } });
  });

  it('merges step outputs by stepId', () => {
    const entries = normalizeSessionEntries([
      { type: 'custom', id: 'c1', customType: 'workflow_step_end', data: { stepId: 'review', status: 'completed', output: { riskFindings: [{ id: 'r1' }] } } },
      { type: 'custom', id: 'c2', customType: 'workflow_step_end', data: { stepId: 'report', status: 'completed', output: { title: '报告' } } },
    ]);
    expect(extractWorkflowResult(entries)).toEqual({
      review: { riskFindings: [{ id: 'r1' }] },
      report: { title: '报告' },
    });
  });
});
