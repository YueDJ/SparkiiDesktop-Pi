import { describe, expect, it } from 'vitest';
import { createSessionApprovalMemory } from '../electron/main/security/approval-memory.js';

describe('SessionApprovalMemory', () => {
  it('remembers ordinary shell per session only', () => {
    const memory = createSessionApprovalMemory();
    expect(memory.allowsShell('s1')).toBe(false);
    memory.grantShell('s1');
    expect(memory.allowsShell('s1')).toBe(true);
    expect(memory.allowsShell('s2')).toBe(false);
    memory.clearSession('s1');
    expect(memory.allowsShell('s1')).toBe(false);
  });

  it('keys tool memory by session + toolName + resourceKey', () => {
    const memory = createSessionApprovalMemory();
    memory.grantTool('s1', 'tender.status', 'tender-1');
    expect(memory.allowsTool('s1', 'tender.status', 'tender-1')).toBe(true);
    expect(memory.allowsTool('s1', 'tender.status', 'tender-2')).toBe(false);
    expect(memory.allowsTool('s2', 'tender.status', 'tender-1')).toBe(false);
    memory.clear();
    expect(memory.allowsTool('s1', 'tender.status', 'tender-1')).toBe(false);
  });
});
