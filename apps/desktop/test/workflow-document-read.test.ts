import { describe, expect, it, vi } from 'vitest';
import { executeDocumentRead } from '../electron/main/document-read.js';
import { runTool } from '../electron/main/workflow.js';

vi.mock('../electron/main/document-read.js', () => ({
  executeDocumentRead: vi.fn(async () => ({ ok: true, data: { text: 'x', engine: 'native' } })),
}));

describe('workflow document.read', () => {
  it('routes runTool document.read to executeDocumentRead', async () => {
    const rt = {
      profileOf: () => ({ profile: { manifest: { name: 'contract-review', displayName: '合同审核' } } }),
      subject: { userId: 'tester' },
    };
    const out = await runTool(
      rt as any,
      {} as any,
      'document.read',
      { documents: ['/tmp/a.docx'] },
      's1',
      'contract-review',
    );
    expect(executeDocumentRead).toHaveBeenCalledWith(
      { documents: ['/tmp/a.docx'] },
      expect.objectContaining({
        profileId: 'contract-review',
        sessionId: 's1',
        actor: 'tester',
        agentDisplayName: '合同审核',
      }),
    );
    expect(out).toEqual({ ok: true, data: { text: 'x', engine: 'native' } });
  });

  it('strips images from workflow document.read output (never enters workflow JSONL/state)', async () => {
    const base64 = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=';
    vi.mocked(executeDocumentRead).mockResolvedValueOnce({
      ok: true,
      data: { text: '已附上页图', engine: 'vision', meta: { fileName: '29f.pdf', pageCount: 5 } },
      images: [{ page: 1, total: 5, mimeType: 'image/jpeg', data: base64, width: 1, height: 1, bytes: 3 }],
    });
    const rt = {
      profileOf: () => ({ profile: { manifest: { name: 'contract-review', displayName: '合同审核' } } }),
      subject: { userId: 'tester' },
    };
    const out = await runTool(
      rt as any,
      {} as any,
      'document.read',
      { documents: ['/tmp/a.pdf'] },
      's1',
      'contract-review',
    );
    expect(JSON.stringify(out)).not.toContain(base64);
    expect((out as { images?: unknown }).images).toBeUndefined();
    expect(JSON.stringify(out)).toContain('vision');
    expect(executeDocumentRead).toHaveBeenLastCalledWith(
      { documents: ['/tmp/a.pdf'] },
      expect.objectContaining({ supportsVision: false }),
    );
  });
});
