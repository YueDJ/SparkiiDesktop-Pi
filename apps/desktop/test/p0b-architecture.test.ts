import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(__dirname, '..', '..', '..');
const read = (rel: string) => readFileSync(resolve(root, rel), 'utf8');
function callSiteCount(source: string, needle: string): number {
  return source.split('\n').filter((line) => line.includes(needle) && !line.trimStart().startsWith('//')).length;
}

describe('P0b-A5/A13 final architecture', () => {
  it('broker.route call sites are exactly the three business confirmations', () => {
    const ipc = read('apps/desktop/electron/main/ipc.ts');
    const workflow = read('apps/desktop/electron/main/workflow.ts');
    const proposeContext = read('apps/desktop/electron/main/contract-review/propose-context.ts');
    expect(callSiteCount(ipc, 'broker.route(')).toBe(1);
    expect(callSiteCount(workflow, 'broker.route(')).toBe(1);
    expect(callSiteCount(proposeContext, 'broker.route(')).toBe(1);
    expect(callSiteCount(ipc, 'broker.route(') + callSiteCount(workflow, 'broker.route(') + callSiteCount(proposeContext, 'broker.route(')).toBe(3);
  });

  it('gate.submit only appears in workflow createBroker.request and broker.request whitelist holds', () => {
    const ipc = read('apps/desktop/electron/main/ipc.ts');
    const workflow = read('apps/desktop/electron/main/workflow.ts');
    const executor = read('apps/desktop/electron/main/security/connector-action-executor.ts');
    const bind = read('apps/desktop/electron/main/security/export-bind.ts');
    expect(callSiteCount(ipc, '.gate.submit(')).toBe(0);
    expect(callSiteCount(workflow, '.gate.submit(')).toBe(1);
    expect(callSiteCount(ipc, 'broker.request(')).toBe(1);
    expect(callSiteCount(workflow, 'this.request(')).toBe(1);
    expect(callSiteCount(executor, 'deps.broker.request(')).toBe(1);
    expect(bind).not.toContain('broker.request(');
  });

  it('legacy propose and connectorRead tool routing are removed', () => {
    const pi = read('packages/agent-host/src/pi-runtime-tools.ts');
    const sdk = read('packages/agent-host/src/pi-sdk-runtime.ts');
    const registry = read('packages/agent-host/src/tool-registry.ts');
    const ipc = read('apps/desktop/electron/main/ipc.ts');
    const workflow = read('apps/desktop/electron/main/workflow.ts');
    expect(pi).not.toContain('opts.propose');
    expect(pi).not.toContain('connectorRead');
    expect(sdk).not.toContain('proposeFromTool');
    expect(sdk).not.toContain('connectorReadFromTool');
    expect(registry).not.toContain('propose:');
    expect(ipc).not.toContain('bindProposalRequests');
    expect(ipc).not.toContain('handleMemoryToolAction');
    expect(ipc).not.toContain('P0B_UNIFIED_TOOLS');
    expect(workflow).not.toMatch(/\bonProposal\(/);
    expect(workflow).not.toContain('connectorWriteProposal');
    expect(existsSync(resolve(root, 'apps/desktop/electron/main/security/p0b-rollout.ts'))).toBe(false);
  });

  it('legacy proposal envelope rejects migrated tools; reportConnector retired handler is not registered', () => {
    const registry = read('apps/desktop/electron/main/connector-registry.ts');
    expect(registry).not.toContain('reportConnector');
    const report = read('packages/connectors/src/report/index.ts');
    expect(report).toContain('CONNECTOR_HANDLER_RETIRED');
    const ipc = read('apps/desktop/electron/main/ipc.ts');
    expect(ipc).toContain('rejectLegacyProposalEnvelope');
    expect(ipc).toContain("code: 'TOOL_ROUTE_MIGRATED'");
    expect(ipc).toContain('tool.local.unaccounted');
    expect(ipc).toMatch(/supervisor\.onProposal\(/);
    expect(read('packages/agent-host/src/pi-runtime-supervisor.ts')).toContain('TOOL_ROUTE_MIGRATED');
  });
});
