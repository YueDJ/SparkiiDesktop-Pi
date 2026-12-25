import { describe, it, expect } from "vitest";
import {
  commandEnvelope,
  responseEnvelope,
  eventEnvelope,
  readyEnvelope,
  contentPolicyErrorEnvelope,
} from "../src/pi-runtime-transport.js";

describe("pi runtime transport envelopes", () => {
  it("builds each remaining envelope with the correct direction", () => {
    expect(commandEnvelope("r1", { type: "abort" })).toMatchObject({
      direction: "main-to-runtime",
      id: "r1",
      command: { type: "abort" },
    });
    expect(responseEnvelope("r1", { id: "r1", type: "response", command: "abort", success: true })).toMatchObject({
      direction: "runtime-to-main",
    });
    expect(eventEnvelope({ type: "agent_start" })).toMatchObject({ direction: "runtime-to-main" });
    expect(readyEnvelope()).toMatchObject({ direction: "runtime-to-main", ready: true });
    expect(contentPolicyErrorEnvelope({ code: "x", message: "y" }, 2)).toMatchObject({
      direction: "runtime-to-main", sessionGeneration: 2, contentPolicyError: { code: "x" },
    });
  });
});

import type { ProposalDecision } from '../src/pi-runtime-transport.js';
it('allows pre-submit denials without proposalId and carries rejection fields', () => {
  const buildDecision = (): ProposalDecision => ({ approved: false, status: 'denied', cancelReason: 'owner-inactive', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked', reason: 'owner inactive' });
  const d = buildDecision();
  expect(d.proposalId).toBeUndefined();
  expect(d).toMatchObject({ approved: false, status: 'denied', cancelReason: 'owner-inactive', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked', reason: 'owner inactive' });
  const legacy: ProposalDecision = { approved: false, status: 'denied', proposalId: 'p1' };
  expect(legacy.proposalId).toBe('p1');
});
