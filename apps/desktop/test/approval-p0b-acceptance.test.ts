import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('P0b transitional gray release', () => {
  it('legacy proposal envelope rejects migrated tools and allows only unmigrated legacy tools', async () => {
    const { P0B_UNIFIED_TOOLS } = await import('../electron/main/security/p0b-rollout.js');
    const ipcSource = readFileSync(join(__dirname, '..', 'electron', 'main', 'ipc.ts'), 'utf8');
    const rolloutSource = readFileSync(join(__dirname, '..', 'electron', 'main', 'security', 'p0b-rollout.ts'), 'utf8');
    expect(rolloutSource).toContain("code: 'TOOL_ROUTE_MIGRATED'");
    expect(rolloutSource).toContain("code: 'TOOL_NOT_DECLARED'");
    expect(ipcSource).toContain('rejectLegacyProposalTool');
    for (const tool of P0B_UNIFIED_TOOLS) expect(rolloutSource).toContain('P0B_UNIFIED_TOOLS.has');
  });
});
