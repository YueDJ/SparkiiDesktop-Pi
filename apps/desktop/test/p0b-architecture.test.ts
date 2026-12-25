import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const src = (rel: string) => readFileSync(join(__dirname, '..', '..', '..', rel), 'utf8');

function callSiteCount(source: string, needle: string): number {
  return source.split('\n').filter((line) => line.includes(needle) && !line.trimStart().startsWith('//')).length;
}

describe('P0b architecture baseline (transitional)', () => {
  it('broker.route call sites are the three business confirmations plus guarded transitional bindProposalRequests', () => {
    const ipc = src('apps/desktop/electron/main/ipc.ts');
    const workflow = src('apps/desktop/electron/main/workflow.ts');
    expect(callSiteCount(workflow, 'broker.route(')).toBe(2);
    expect(callSiteCount(ipc, 'broker.route(')).toBeGreaterThanOrEqual(2);
    expect(ipc).toContain('rejectLegacyProposalTool');
    expect(workflow).toContain('rejectLegacyProposalTool');
    const proposeContext = src('apps/desktop/electron/main/contract-review/propose-context.ts');
    expect(callSiteCount(proposeContext, 'broker.route(')).toBe(1);
    const ipcBindStart = ipc.indexOf('const bindProposalRequests');
    const ipcBind = ipc.slice(ipcBindStart, ipc.indexOf('const startSessionTask', ipcBindStart));
    expect(ipcBind).toContain('rejectLegacyProposalTool');
    const wfProposalStart = workflow.indexOf('slot.supervisor.onProposal');
    const wfProposal = workflow.slice(wfProposalStart, workflow.indexOf('workflowAdmission =', wfProposalStart));
    expect(wfProposal).toContain('rejectLegacyProposalTool');
  });

  it('gate.submit only appears in workflow createBroker.request', () => {
    const ipc = src('apps/desktop/electron/main/ipc.ts');
    const workflow = src('apps/desktop/electron/main/workflow.ts');
    expect(callSiteCount(ipc, '.gate.submit(')).toBe(0);
    expect(callSiteCount(workflow, '.gate.submit(')).toBe(1);
  });

  it('broker.request external whitelist is requestApproval + requestSecondaryExportConfirmation helper + business route', () => {
    const ipc = src('apps/desktop/electron/main/ipc.ts');
    const workflow = src('apps/desktop/electron/main/workflow.ts');
    const executor = src('apps/desktop/electron/main/security/connector-action-executor.ts');
    const bind = src('apps/desktop/electron/main/security/export-bind.ts');
    expect(callSiteCount(ipc, 'broker.request(')).toBe(1);
    expect(callSiteCount(workflow, 'this.request(')).toBe(1);
    expect(callSiteCount(executor, 'deps.broker.request(')).toBe(1);
    expect(bind).not.toContain('broker.request(');
  });
});
