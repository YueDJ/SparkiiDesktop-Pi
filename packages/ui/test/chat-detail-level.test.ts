import { describe, expect, it } from 'vitest';
import { isFoldedToolCall } from '../src/patterns/chat-detail-level.js';

const message = { kind: 'message', id: 'm1', role: 'assistant', text: 'hi', streaming: false } as const;
const tool = (over: Record<string, unknown> = {}) => ({ kind: 'tool', id: 't1', toolName: 'bash', input: {}, ...over }) as never;

describe('isFoldedToolCall', () => {
  it('folds ordinary finished tools only in the minimal level', () => {
    expect(isFoldedToolCall(tool({ result: { ok: true } }), 'minimal')).toBe(true);
    expect(isFoldedToolCall(tool({ result: { ok: true } }), 'standard')).toBe(false);
    expect(isFoldedToolCall(tool({ result: { ok: true } }), 'debug')).toBe(false);
  });

  it('keeps messages out of the folded summary', () => {
    expect(isFoldedToolCall(message as never, 'minimal')).toBe(false);
  });

  it('never folds a tool that still needs the user', () => {
    expect(isFoldedToolCall(tool({ awaitingApproval: true }), 'minimal')).toBe(false);
    expect(isFoldedToolCall(tool({ result: { exitCode: 1 } }), 'minimal')).toBe(false);
  });
});
