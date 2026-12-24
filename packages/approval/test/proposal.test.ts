import { describe, it, expect } from 'vitest';
import { DEFAULT_APPROVAL_TIMEOUT_MS, createProposal, transition, canonicalJson, hashPayload, toPreviewLines } from '../src/proposal.js';

describe('proposal', () => {
  it('freezes payload hash at creation', () => {
    const p = createProposal({ requestId: 'r1', toolName: 'report.export', targetSystem: 'report', summary: 'x', payload: { title: 'r' }, risk: 'write' }, { profileId: 'p1', sessionId: 's1' });
    expect(p.status).toBe('pending');
    expect(p.payloadHash).toBe(hashPayload({ title: 'r' }));
  });
  it('canonical json is key-order independent', () => {
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
  });
  it('rejects illegal transition denied→executed', () => {
    const p = transition(createProposal({ requestId: 'r1', toolName: 't', targetSystem: 's', summary: '', payload: {}, risk: 'write' }, { profileId: 'p', sessionId: 's' }), 'denied');
    expect(() => transition(p, 'executed')).toThrow();
  });
  it('copies preview from the request and keeps it out of the payload hash', () => {
    const payload = { path: 'a.txt', content: 'hi' };
    const preview = { kind: 'diff' as const, lines: ['+hi'] };
    const withPreview = createProposal(
      { requestId: 'r1', toolName: 'write', targetSystem: 'general', summary: '写入 a.txt', preview, payload, risk: 'write' },
      { profileId: 'p', sessionId: 's' },
    );
    const otherPreview = createProposal(
      { requestId: 'r1', toolName: 'write', targetSystem: 'general', summary: '写入 a.txt', preview: { kind: 'text', lines: ['other'] }, payload, risk: 'write' },
      { profileId: 'p', sessionId: 's' },
    );
    expect(withPreview.preview).toEqual(preview);
    expect(withPreview.payload).toEqual(payload);
    expect(withPreview.payloadHash).toBe(hashPayload(payload));
    expect(withPreview.payloadHash).toBe(otherPreview.payloadHash);
  });
  it('splits preview text and drops a trailing empty line', () => {
    expect(toPreviewLines('a\nb\n')).toEqual(['a', 'b']);
  });

  it('copies requestId onto the proposal without hashing it', () => {
    const payload = { path: 'a.txt' };
    const p = createProposal(
      { requestId: 'r42', toolName: 'write', targetSystem: 'general', summary: 'x', payload, risk: 'write' },
      { profileId: 'p', sessionId: 's' },
    );
    expect(p.requestId).toBe('r42');
    expect(p.payloadHash).toBe(hashPayload(payload));
  });

  it('copies P0 proposal metadata and parent links', () => {
    const p = createProposal({
      requestId: 'r1', toolName: 'write', targetSystem: 'platform:fs.write', summary: 'write',
      payload: { path: 'a.txt' }, risk: 'write', executionMode: 'caller',
      capability: 'fs.write', resourceKind: 'path', memoryEligible: null,
      highRiskCategory: 'credentials', parentProposalId: 'p-parent', parentActionId: 'a-parent',
      timeoutMs: 60_000,
    }, { profileId: 'general', sessionId: 's1' });
    expect(p).toMatchObject({
      capability: 'fs.write',
      resourceKind: 'path',
      memoryEligible: null,
      highRiskCategory: 'credentials',
      parentProposalId: 'p-parent',
      parentActionId: 'a-parent',
      timeoutMs: 60_000,
    });
    expect(DEFAULT_APPROVAL_TIMEOUT_MS).toBe(300_000);
    expect(hashPayload(p.payload)).toBe(p.payloadHash);
  });

  it('defaults execution to the proposal executor and supports caller execution', () => {
    const base = {
      requestId: 'r1',
      toolName: 'write',
      targetSystem: 'platform',
      summary: 'write',
      payload: { path: 'a' },
      risk: 'write' as const,
    };
    expect(createProposal(base, { profileId: 'p', sessionId: 's' }).executionMode)
      .toBe('proposal');
    expect(createProposal(
      { ...base, executionMode: 'caller' },
      { profileId: 'p', sessionId: 's' },
    ).executionMode).toBe('caller');
  });
});
