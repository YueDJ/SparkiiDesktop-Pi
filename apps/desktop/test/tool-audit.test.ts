import { describe, expect, it, vi } from 'vitest';
import { recordToolAuditEvent } from '../electron/main/security/tool-audit.js';

function harness() {
  const auditEvents: any[] = [];
  const logEntries: any[] = [];
  return {
    auditEvents,
    logEntries,
    audit: { append: vi.fn(async (event: any) => { auditEvents.push(event); return event; }) },
    logger: { log: vi.fn((entry: any) => { logEntries.push(entry); return entry; }) },
  };
}

describe('Main tool audit handler (local guard denials / failures)', () => {
  it('records denied local guard events with complete metadata and no file content', async () => {
    const h = harness();
    await recordToolAuditEvent({
      event: {
        decision: 'denied',
        toolName: 'write',
        toolCallId: 'call-1',
        rawPath: 'input/../outside.txt',
        resolvedPath: 'C:/outside.txt',
        workspaceRoot: 'C:/ws',
        code: 'OUTSIDE_WORKSPACE',
        ruleId: 'tool.guard.outside_workspace',
        // Simulate an accidental extra field from a caller; must be ignored.
        ...({ content: 'TOP-SECRET-BODY', apiKey: 'spk_secret-ticket' } as any),
      },
      sessionId: 's1',
      actor: 'tester',
      profileId: 'bid-writing',
      workspaceRoot: 'C:/ws',
      audit: h.audit,
      logger: h.logger,
    });
    expect(h.auditEvents).toHaveLength(1);
    const event = h.auditEvents[0];
    expect(event).toMatchObject({
      actor: 'tester',
      action: 'tool.local.denied',
      resource: 'write',
      decision: 'denied',
      ruleId: 'tool.guard.outside_workspace',
      sessionId: 's1',
    });
    const payload = JSON.parse(event.payloadSummary);
    expect(payload).toMatchObject({
      toolName: 'write',
      toolCallId: 'call-1',
      rawPath: 'input/../outside.txt',
      resolvedPath: 'C:/outside.txt',
      workspaceRoot: 'C:/ws',
      code: 'OUTSIDE_WORKSPACE',
      ruleId: 'tool.guard.outside_workspace',
    });
    expect(event.payloadSummary).not.toContain('TOP-SECRET-BODY');
    expect(event.payloadSummary).not.toContain('spk_secret-ticket');
    expect(JSON.stringify(h.logEntries)).not.toContain('TOP-SECRET-BODY');
    expect(h.logEntries[0]).toMatchObject({
      level: 'warn',
      msg: 'tool.local.denied',
      ctx: expect.objectContaining({ sessionId: 's1', profileId: 'bid-writing', code: 'OUTSIDE_WORKSPACE' }),
    });
  });

  it('redacts user home segments from external paths in audit payload and logs', async () => {
    const h = harness();
    await recordToolAuditEvent({
      event: {
        decision: 'denied',
        toolName: 'read',
        rawPath: 'C:\\Users\\alice\\Secrets\\note.txt',
        resolvedPath: 'C:\\Users\\alice\\Secrets\\note.txt',
        workspaceRoot: 'C:\\ws',
        code: 'OUTSIDE_WORKSPACE',
        ruleId: 'tool.guard.outside_workspace',
      },
      sessionId: 's3',
      actor: 'tester',
      audit: h.audit,
      logger: h.logger,
    });
    const payload = JSON.parse(h.auditEvents[0].payloadSummary);
    expect(payload.rawPath).toBe('C:\\Users\\<user>\\Secrets\\note.txt');
    expect(payload.resolvedPath).toBe('C:\\Users\\<user>\\Secrets\\note.txt');
    expect(h.auditEvents[0].payloadSummary).not.toContain('alice');
    expect(JSON.stringify(h.logEntries)).not.toContain('alice');
  });

  it('swallows synchronous audit sink failures instead of rejecting', async () => {
    await expect(recordToolAuditEvent({
      event: {
        decision: 'failed',
        toolName: 'read',
        rawPath: 'input/missing.md',
        resolvedPath: 'C:/ws/input/missing.md',
        workspaceRoot: 'C:/ws',
        code: 'ENOENT',
        ruleId: 'tool.execution.failed',
      },
      sessionId: 's4',
      actor: 'tester',
      audit: { append: () => { throw new Error('audit down'); } } as any,
      logger: { log: () => { throw new Error('log down'); } } as any,
    })).resolves.toBeUndefined();
  });

  it('records post-authorization local failures as a distinct failed decision', async () => {
    const h = harness();
    await recordToolAuditEvent({
      event: {
        decision: 'failed',
        toolName: 'read',
        rawPath: 'input/missing.md',
        resolvedPath: 'C:/ws/input/missing.md',
        workspaceRoot: 'C:/ws',
        code: 'ENOENT',
        ruleId: 'tool.execution.failed',
      },
      sessionId: 's2',
      actor: 'tester',
      audit: h.audit,
      logger: h.logger,
    });
    expect(h.auditEvents[0]).toMatchObject({
      action: 'tool.local.failed',
      decision: 'failed',
      ruleId: 'tool.execution.failed',
      resource: 'read',
      sessionId: 's2',
    });
    expect(h.logEntries[0]).toMatchObject({ level: 'info', msg: 'tool.local.failed' });
    expect(JSON.parse(h.auditEvents[0].payloadSummary)).toMatchObject({ code: 'ENOENT' });
  });
});
