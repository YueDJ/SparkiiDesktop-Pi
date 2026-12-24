import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createAuditExporter } from '../src/audit/audit-export.js';

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

describe('audit export', () => {
  it('downloads exactly the filtered jsonl passed by AuditView', () => {
    const download = vi.fn();
    const exportAudit = createAuditExporter(download, () => new Date('2026-12-24T08:00:00.000Z'));
    const filtered = '{"id":"1","actor":"agent-a","decision":"denied"}\n';
    exportAudit(filtered);
    expect(download).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledWith('sparkii-audit-2026-12-24.jsonl', filtered);
  });

  it('App audit export path never calls api.diagnostics()', () => {
    const source = readFileSync(join(SRC_DIR, 'App.tsx'), 'utf8');
    expect(source).not.toContain('api.diagnostics()');
    expect(source).toContain('createAuditExporter(downloadText)');
  });
});
