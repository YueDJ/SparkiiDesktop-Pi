import { describe, expect, it } from 'vitest';
import { handleToolExecutionEnd, unaccountedToolAuditEvent } from '../src/tool-audit.js';

describe('unaccounted tool execution audit', () => {
  it('returns an audit event for an errored call that never entered execute', () => {
    const event = unaccountedToolAuditEvent(
      { toolCallId: 'call-1', toolName: 'unknown_tool', isError: true, result: { errorCode: 'UNKNOWN_TOOL' } },
      new Set(),
    );
    expect(event).toEqual({
      decision: 'unaccounted',
      toolName: 'unknown_tool',
      toolCallId: 'call-1',
      code: 'UNKNOWN_TOOL',
      ruleId: 'tool.execution.unaccounted',
    });
  });

  it('does not emit for known tools that entered execute or non-error events', () => {
    expect(unaccountedToolAuditEvent(
      { toolCallId: 'call-1', toolName: 'write', isError: true, result: { error: 'boom' } },
      new Set(['call-1']),
    )).toBeUndefined();
    expect(unaccountedToolAuditEvent(
      { toolCallId: 'call-2', toolName: 'unknown_tool', isError: false },
      new Set(),
    )).toBeUndefined();
  });

  it('falls back to safe metadata for missing toolName/code', () => {
    const event = unaccountedToolAuditEvent({ isError: true }, new Set());
    expect(event).toEqual({
      decision: 'unaccounted',
      toolName: 'unknown-tool',
      code: 'UNACCOUNTED_TOOL_CALL',
      ruleId: 'tool.execution.unaccounted',
    });
  });

  it('handleToolExecutionEnd judges before deleting: known errored tool is never counted as unaccounted', () => {
    const entered = new Set(['call-known']);
    const event = handleToolExecutionEnd(
      { toolCallId: 'call-known', toolName: 'write', isError: true, result: { code: 'TOOL_EXECUTION_FAILED' } },
      entered,
    );
    expect(event).toBeUndefined();
    expect(entered.has('call-known')).toBe(false);

    const unknown = handleToolExecutionEnd(
      { toolCallId: 'call-unknown', toolName: 'unknown_tool', isError: true },
      entered,
    );
    expect(unknown).toMatchObject({ decision: 'unaccounted', toolName: 'unknown_tool' });
  });
});
