import { readIpcSource } from './ipc-source-helper.js';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MAIN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'electron', 'main');

describe('tool proposal bridge audit ownership', () => {
  it('retires the legacy proposal bridge and marks business routes explicitly', () => {
    const ipc = readIpcSource();
    expect(ipc).not.toContain("propose: (proposal) => broker.route(");
    expect(ipc).toContain('rejectLegacyProposalEnvelope');
    expect(ipc).toContain("auditMode: 'business-proposal'");
    const workflow = readFileSync(join(MAIN_DIR, 'workflow.ts'), 'utf8');
    expect(workflow).toContain("auditMode: 'business-proposal'");
    expect(workflow).not.toContain("auditMode: 'engine-action'");
  });
});
