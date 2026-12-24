import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ContractExportSessionLike, ExportProposeInput } from '../electron/main/contract-review/export-service.js';
import { ContractExportService } from '../electron/main/contract-review/export-service.js';
import { hashPayload } from '@sparkii/approval';
import { buildBusinessAction, toMainAdmissionToken } from '../electron/main/security/connector-action-executor.js';
import { createConnectorExportAudit } from '../electron/main/security/action-audit.js';
import { registerContractExportIpc } from '../electron/main/contract-review/export-ipc.js';
import { CONTRACT_IPC_CHANNELS } from '../shared/contract-review/types-config.js';
import {
  fileExists,
  makeDecisionsFile,
  makeFence,
  makePlainStructure,
  makeResult,
  makeReviewItem,
  makeDecision,
  TEST_REVIEW_ID,
  TEST_SESSION_ID,
  TEST_USER_KEY,
  writeReviewFiles,
  findQuoteAnchor,
} from './contract-export-helpers.js';
import { zipText } from './zip-entry.js';

const mocks = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const showSaveDialog = vi.fn(async () => ({ canceled: true }));
  return { handlers, showSaveDialog };
});

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, fn);
    },
  },
  dialog: { showSaveDialog: mocks.showSaveDialog },
}));

const dirs: string[] = [];
afterEach(async () => {
  mocks.handlers.clear();
  mocks.showSaveDialog.mockClear();
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function setupIpc(opts: { userKey?: string; sessionId?: string } = {}) {
  const base = await mkdtemp(join(process.env.TEMP ?? process.env.TMP ?? '/tmp', 'contract-export-ipc-'));
  dirs.push(base);
  const dataDir = join(base, 'data');
  const workspace = join(base, 'workspace');
  await mkdir(dataDir, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const structure = makePlainStructure('第一条 付款\n甲方应于验收后 60 日内付款。');
  const item = makeReviewItem({
    reviewPointId: 'rule:pay-term#cp1',
    ruleId: 'pay-term',
    quote: '验收后 60 日内付款',
    anchor: findQuoteAnchor(structure, '验收后 60 日内付款'),
    proposedText: '验收后 30 日内付款',
    evidence: [{ kind: 'rule', ruleId: 'pay-term', title: '账期上限' }],
    legalBasisStatus: 'not_found',
    legalBasisRefs: [],
  });
  const result = makeResult({ items: [item] });
  const decisions = makeDecisionsFile({
    [item.reviewPointId]: makeDecision({
      reviewPointId: item.reviewPointId,
      status: 'accepted',
      chosenTier: 'must_hold',
      finalText: '验收后 30 日内付款',
      needsLegal: false,
    }),
  });
  const userKey = opts.userKey ?? TEST_USER_KEY;
  const sessionId = opts.sessionId ?? TEST_SESSION_ID;
  await writeReviewFiles({ dataDir, userKey, sessionId, result, decisions });
  const events: string[] = [];
  const sessionRef: ContractExportSessionLike = { id: sessionId, profileId: 'contract-review', workspacePath: workspace };
  const makeProposal = (input: ExportProposeInput) => {
    const payload = input.request.payload as Record<string, unknown>;
    const p = { id: 'proposal-1', requestId: input.request.requestId, profileId: input.profileId, sessionId: input.sessionId, taskId: 'task-1', toolName: 'report.export', targetSystem: 'report', summary: '导出', payload, payloadHash: hashPayload(payload), risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', status: 'approved', createdAt: Date.now() } as any;
    const grant = { taskId: 'task-1', sessionId: input.sessionId, agentId: 'contract-review', profileId: input.profileId, actorId: 'admin', workspaceRoot: input.workspaceRoot, scratchRoot: '/tmp', inputRoots: [], networkDomains: [], externalCapabilities: [], planMode: 'execute', permissionMode: 'ask', unattended: false, createdAt: 1, expiresAt: 9_999_999_999_999, workspaceIdentity: 'ws' } as any;
    return { proposal: p, action: buildBusinessAction(p, grant), grant };
  };
  const fakeExportAudit = createConnectorExportAudit({ audit: { append: async () => ({}) }, actor: () => 'admin', containsValue: () => false });
  const fakeBindSavePath = vi.fn(async () => ({ ok: false as const, error: { code: 'EXPORT_PATH_CANCELED' as const, message: 'contract export does not use save dialog', ruleId: 'report.export.path-canceled' }, kind: 'post-approval-cancel' as const, audited: false }));
  const service = new ContractExportService({
    dataDir,
    resolveUserKey: () => userKey,
    readSession: (id) => (id === sessionId ? sessionRef : undefined),
    fence: makeFence(),
    propose: async (input: ExportProposeInput) => {
      events.push('propose');
      const { proposal, action, grant } = makeProposal(input);
      return {
        decision: { approved: true, status: 'approved', proposalId: 'proposal-1' }, proposal, action, grant,
        state: { assertExecutable: () => true, completeExecution: async () => proposal, failExecution: async () => proposal },
        assertOwner: () => {}, admission: toMainAdmissionToken({ sessionId: input.sessionId, generation: 1 }), release: vi.fn(async () => {}),
      };
    },
    connectorExecutor: {
      executeApprovedExport: async (req) => {
        const payload = req.proposal.payload as Record<string, unknown>;
        const target = String(payload.path ?? '');
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, Buffer.from(String(payload.content ?? ''), 'base64'));
        events.push('write');
        return { ok: true, path: target, canonicalProposalId: req.proposal.id };
      },
    },
    audit: fakeExportAudit, bindSavePath: fakeBindSavePath,
    loadStructure: async () => structure,
  });
  registerContractExportIpc({ exportService: service });
  const handler = mocks.handlers.get(CONTRACT_IPC_CHANNELS.export);
  if (!handler) throw new Error('contract export handler not registered');
  return { base, dataDir, workspace, userKey, sessionId, service, handler, events, sessionRef };
}

describe('contract export IPC handler（权限/归属/路径穿越/固定目录）', () => {
  it('registers only the frozen contractExport channel, and rejects malformed requests', async () => {
    const h = await setupIpc();
    expect(CONTRACT_IPC_CHANNELS.export).toBe('sparkii:contractExport');
    expect([...mocks.handlers.keys()]).toEqual([CONTRACT_IPC_CHANNELS.export]);
    for (const bad of [null, {}, { sessionId: TEST_SESSION_ID, reviewId: TEST_REVIEW_ID, kind: 'pdf', fileName: 'x.docx' }, { sessionId: 1, reviewId: TEST_REVIEW_ID, kind: 'opinion', fileName: 'x.docx' }]) {
      const res = await h.handler({}, bad) as { ok: boolean; error?: { code: string } };
      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe('INVALID_EXPORT_REQUEST');
    }
    expect(h.events).toEqual([]);
  });

  it('rejects reviewId/fileName traversal, cross-session and cross-user before proposal or write', async () => {
    const h = await setupIpc();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ sessionId: TEST_SESSION_ID, reviewId: '../../x', kind: 'opinion', fileName: 'a.docx' }, 'INVALID_REVIEW_ID'],
      [{ sessionId: TEST_SESSION_ID, reviewId: TEST_REVIEW_ID, kind: 'opinion', fileName: '../evil.docx' }, 'EXPORT_FILENAME_INVALID'],
      [{ sessionId: TEST_SESSION_ID, reviewId: TEST_REVIEW_ID, kind: 'opinion', fileName: 'a/b.docx' }, 'EXPORT_FILENAME_INVALID'],
      [{ sessionId: TEST_SESSION_ID, reviewId: TEST_REVIEW_ID, kind: 'opinion', fileName: 'CON.docx' }, 'EXPORT_FILENAME_INVALID'],
      [{ sessionId: 'other-session', reviewId: TEST_REVIEW_ID, kind: 'opinion', fileName: 'a.docx' }, 'SESSION_NOT_FOUND'],
    ];
    for (const [req, code] of cases) {
      const res = await h.handler({}, req) as { ok: boolean; error?: { code: string; message: string } };
      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe(code);
      expect(res.error?.message).not.toMatch(/at |\{"/);
    }
    expect(h.events).toEqual([]);
    expect(existsSync(join(h.workspace, 'output'))).toBe(false);

    // 跨用户：切换到另一个合法 userKey 后看不到 A 的 review
    const h2 = await setupIpc();
    const different = await h2.service.export({
      sessionId: TEST_SESSION_ID,
      reviewId: TEST_REVIEW_ID,
      kind: 'opinion',
      fileName: 'a.docx',
    });
    expect(different.ok).toBe(true); // 同用户路径正常
    expect(h2.events).toContain('propose');
    mocks.handlers.clear();
    // 直接注册一个读取其他 userKey 的服务：review 不可见
    const otherKey = 'fedcba9876543210';
    const serviceOther = new ContractExportService({
      dataDir: h2.dataDir,
      resolveUserKey: () => otherKey,
      readSession: () => h2.sessionRef,
      fence: makeFence(),
      propose: async () => { throw new Error('must not propose'); },
      connectorExecutor: { executeApprovedExport: async () => ({ ok: true, path: '', canonicalProposalId: 'unused' }) },
      audit: createConnectorExportAudit({ audit: { append: async () => ({}) }, actor: () => 'admin', containsValue: () => false }),
      bindSavePath: vi.fn(async () => ({ ok: false as const, error: { code: 'EXPORT_PATH_CANCELED' as const, message: 'unused', ruleId: 'report.export.path-canceled' }, kind: 'post-approval-cancel' as const, audited: false })),
      loadStructure: async () => makePlainStructure('x'),
    });
    registerContractExportIpc({ exportService: serviceOther });
    const handlerOther = mocks.handlers.get(CONTRACT_IPC_CHANNELS.export)!;
    const res = await handlerOther({}, {
      sessionId: TEST_SESSION_ID,
      reviewId: TEST_REVIEW_ID,
      kind: 'opinion',
      fileName: 'a.docx',
    }) as { ok: boolean; error?: { code: string } };
    expect(res.ok).toBe(false);
    expect(['REVIEW_NOT_FOUND', 'REVIEW_FORBIDDEN']).toContain(res.error?.code);
  });

  it('successful IPC export writes only to <workspace>/output/contract-review and never opens a native save dialog', async () => {
    const h = await setupIpc();
    const fileName = '采购合同_意见书.docx';
    const res = await h.handler({}, {
      sessionId: TEST_SESSION_ID,
      reviewId: TEST_REVIEW_ID,
      kind: 'opinion',
      fileName,
    }) as { ok: boolean; fileName: string; targetPath: string };
    expect(res.ok).toBe(true);
    expect(res.fileName).toBe(fileName);
    const expected = resolve(h.workspace, 'output', 'contract-review', fileName);
    expect(res.targetPath).toBe(expected);
    expect(fileExists(expected)).toBe(true);
    expect(h.events).toEqual(['propose', 'write']);
    expect(mocks.showSaveDialog).not.toHaveBeenCalled();
    const xml = zipText(await readFile(expected), 'word/document.xml');
    expect(xml).toContain('合同审查意见书');
  });
});
