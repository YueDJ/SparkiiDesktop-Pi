import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MAIN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'electron', 'main');

describe('tool proposal bridge audit ownership', () => {
  it('marks every runtime onProposal / memory propose bridge as engine-action', () => {
    const ipc = readFileSync(join(MAIN_DIR, 'ipc.ts'), 'utf8');
    expect(ipc).toContain("propose: (proposal) => broker.route({ ...proposal, auditMode: 'engine-action' }");
    expect(ipc).toContain("broker.route({ ...request, auditMode: 'engine-action' }");
    const workflow = readFileSync(join(MAIN_DIR, 'workflow.ts'), 'utf8');
    expect(workflow).toContain("broker.route({ ...req, auditMode: 'engine-action' }");
    expect(workflow).toContain("auditMode: 'engine-action'");
  });
});
