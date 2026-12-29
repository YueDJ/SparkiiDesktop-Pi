import { describe, expect, it } from 'vitest';
import { TaskGrantRegistry, type TaskGrant } from '@sparkii/approval';
import {
  bindApprovalMemoryToGrantRevocations,
  createSessionApprovalMemory,
} from '../electron/main/security/approval-memory.js';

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

  it('lists grants and revokes individual shell/tool grants deterministically', () => {
    const memory = createSessionApprovalMemory();
    memory.grantShell('s1');
    memory.grantTool('s1', 'tender.status', 't1');
    memory.grantTool('s2', 'doc.read', 'd1');
    const list = memory.list();
    expect(list).toHaveLength(3);
    expect(list).toContainEqual({ sessionId: 's1', kind: 'shell' });
    expect(list).toContainEqual({ sessionId: 's1', kind: 'tool', toolName: 'tender.status', resourceKey: 't1' });
    expect(memory.revokeShell('s1')).toBe(true);
    expect(memory.allowsShell('s1')).toBe(false);
    expect(memory.allowsTool('s1', 'tender.status', 't1')).toBe(true);
    expect(memory.revoke({ sessionId: 's1', kind: 'tool', toolName: 'tender.status', resourceKey: 't1' })).toBe(true);
    expect(memory.allowsTool('s1', 'tender.status', 't1')).toBe(false);
    expect(memory.allowsTool('s2', 'doc.read', 'd1')).toBe(true);
  });

  it('uses delimited keys so clearSession does not wipe a longer session id or collide tool keys', () => {
    const memory = createSessionApprovalMemory();
    memory.grantShell('session-1');
    memory.grantTool('session-10', 'tender.status', 'tender-1');
    memory.grantTool('session-1', 'ab', 'c');
    memory.grantTool('session-1', 'a', 'bc');
    memory.clearSession('session-1');
    expect(memory.allowsShell('session-1')).toBe(false);
    expect(memory.allowsTool('session-10', 'tender.status', 'tender-1')).toBe(true);
    expect(memory.allowsTool('session-1', 'ab', 'c')).toBe(false);
    expect(memory.allowsTool('session-1', 'a', 'bc')).toBe(false);
  });

  it('clears session memory on grant revocation but preserves it across prompt replacement', () => {
    const registry = new TaskGrantRegistry();
    const memory = createSessionApprovalMemory();
    bindApprovalMemoryToGrantRevocations(registry, memory);
    const makeGrant = (taskId: string, sessionId: string): TaskGrant => ({
      taskId,
      sessionId,
      agentId: 'general',
      profileId: 'general',
      actorId: 'u1',
      unattended: false,
      planMode: 'execute',
      permissionMode: 'ask',
      workspaceRoot: 'C:/ws',
      workspaceIdentity: 'dir:1',
      inputRoots: [],
      scratchRoot: 'C:/scratch/t1',
      networkDomains: [],
      externalCapabilities: [],
      createdAt: 1,
      expiresAt: Date.now() + 60_000,
    });
    registry.start(makeGrant('task-1', 'session-1'));
    memory.grantShell('session-1');
    memory.grantTool('session-10', 'tool', 'r');
    registry.start(makeGrant('task-2', 'session-1'));
    expect(memory.allowsShell('session-1')).toBe(true);
    registry.revoke('session-1', 'session-ended');
    expect(memory.allowsShell('session-1')).toBe(false);
    expect(memory.allowsTool('session-10', 'tool', 'r')).toBe(true);
  });
});
