/**
 * 招标雷达交接单（handoff.json）的读取、校验与落盘。
 *
 * 这里测的是「商机 → 立项卡」这一段：任何不合规的交接单都必须被当成不存在
 * （宁可不导入，也不把来路不明的路径读进来）；合规的那份必须落成 status='setup'
 * 的空项目，且 project.json 最后写、交接单只删自己那一份。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  collapsePath,
  handoffImportNotice,
  importTenderHandoff,
  prefillProject,
  readTenderHandoff,
  relativeToWorkspace,
  sourceNote,
  type TenderHandoff,
} from '../agents/bid-writing/surface/tender-handoff.js';
import { newProject, normalizeProject, readProject, writeProject } from '../agents/bid-writing/surface/project-store.js';

const WORKSPACE = 'C:/docs/Sparkii/workspaces/bid-writing/radar-1';
const DIR = '.sparkii-attachments/context-11111111-2222-3333-4444-555555555555';

function tender(over: Record<string, unknown> = {}) {
  return {
    id: 'team-1',
    title: '某园区直饮水设备采购',
    buyer: '某园区管委会',
    region: '浙江杭州',
    category: '设备采购',
    budget: 1200000,
    deadline: '2026-12-31 09:30:00',
    summary: '采购直饮水设备一批，含三年维保。',
    version: 3,
    sources: [{ url: 'https://example.test/tender/team-1' }],
    ...over,
  };
}

function handoffJson(over: Record<string, unknown> = {}, files: Array<{ name: string; path: string }> = []) {
  return JSON.stringify({
    sparkiiHandoff: 1,
    createdAt: 1700000000000,
    promptContext: { targetTenderId: 'team-1', tender: tender() },
    files,
    ...over,
  });
}

function makeFs() {
  return { text: new Map<string, string>(), binaries: new Map<string, ArrayBuffer>() };
}

function listDir(fs: ReturnType<typeof makeFs>, path: string): string[] {
  const prefix = path ? `${path}/` : '';
  const names = new Set<string>();
  for (const key of [...fs.text.keys(), ...fs.binaries.keys()]) {
    if (!key.startsWith(prefix)) continue;
    const head = key.slice(prefix.length).split('/')[0];
    if (head) names.add(head);
  }
  return [...names];
}

function makeApi(options: {
  fs?: ReturnType<typeof makeFs>;
  failBytes?: boolean;
  parse?: (path: string) => { ok: true; text: string; meta?: { pageCount: number } } | { ok: false; error: string };
} = {}) {
  const fs = options.fs ?? makeFs();
  const decode = (buffer: ArrayBuffer) => new TextDecoder('utf-8').decode(buffer);
  const api = {
    workspaceList: vi.fn(async ({ path }: { path: string }) => ({ ok: true as const, op: 'list' as const, path, entries: listDir(fs, path) })),
    workspaceRead: vi.fn(async ({ path }: { path: string }) => {
      if (fs.text.has(path)) return { ok: true as const, op: 'read' as const, path, content: fs.text.get(path)! };
      const bytes = fs.binaries.get(path);
      if (bytes) return { ok: true as const, op: 'read' as const, path, content: decode(bytes) };
      return { ok: false as const, code: 'INVALID' as const, reason: 'missing' };
    }),
    workspaceReadBytes: vi.fn(async ({ path }: { path: string }) => {
      if (options.failBytes) return { ok: false as const, code: 'INVALID' as const, reason: 'missing' };
      const bytes = fs.binaries.get(path);
      if (bytes) {
        return { ok: true as const, op: 'readBytes' as const, path, bytesBase64: Buffer.from(bytes).toString('base64') };
      }
      const text = fs.text.get(path);
      if (text === undefined) return { ok: false as const, code: 'INVALID' as const, reason: 'missing' };
      return { ok: true as const, op: 'readBytes' as const, path, bytesBase64: Buffer.from(text, 'utf8').toString('base64') };
    }),
    workspaceWrite: vi.fn(async ({ path, content }: { path: string; content: string }) => {
      fs.text.set(path, content);
      return { ok: true as const, op: 'write' as const, path };
    }),
    workspaceWriteBytes: vi.fn(async ({ path, bytesBase64 }: { path: string; bytesBase64: string }) => {
      const buffer = Buffer.from(bytesBase64, 'base64');
      fs.binaries.set(path, buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer);
      fs.text.delete(path);
      return { ok: true as const, op: 'writeBytes' as const, path };
    }),
    workspaceMkdir: vi.fn(async ({ path }: { path: string }) => ({ ok: true as const, op: 'mkdir' as const, path })),
    workspaceDelete: vi.fn(async ({ path }: { path: string }) => {
      for (const key of [...fs.text.keys(), ...fs.binaries.keys()]) {
        if (key === path || key.startsWith(`${path}/`)) { fs.text.delete(key); fs.binaries.delete(key); }
      }
      return { ok: true as const, op: 'delete' as const, path };
    }),
    setChatTitle: vi.fn(async () => ({ ok: true })),
    parseDocumentPreview: vi.fn(async (absolute: string) => (options.parse
      ? options.parse(absolute)
      : { ok: true as const, text: '招标文件正文：技术方案占 40 分。', meta: { pageCount: 2 } })),
  };
  return { api, fs };
}

function seed(fs: ReturnType<typeof makeFs>, dir = DIR, content = handoffJson()) {
  fs.text.set(`${dir}/handoff.json`, content);
  return dir;
}

afterEach(() => {
  delete (window as any).sparkii;
});

describe('tender handoff path helpers', () => {
  it('collapses dot segments so escape attempts cannot look like children', () => {
    expect(collapsePath('C:/a/b/../c')).toBe('C:/a/c');
    expect(collapsePath('C:\\a\\b\\..\\c\\')).toBe('C:/a/c');
    expect(relativeToWorkspace(WORKSPACE, `${WORKSPACE}/${DIR}/a.pdf`)).toBe(`${DIR}/a.pdf`);
    expect(relativeToWorkspace(WORKSPACE, `${WORKSPACE}/../other/a.pdf`)).toBeNull();
    expect(relativeToWorkspace(WORKSPACE, 'C:/elsewhere/a.pdf')).toBeNull();
  });
});

describe('readTenderHandoff', () => {
  it('returns null when the workspace has no attachments directory', async () => {
    const { api } = makeApi();
    expect(await readTenderHandoff({ api, workspacePath: WORKSPACE }, 's1')).toBeNull();
  });

  it('reads the newest valid handoff from .sparkii-attachments', async () => {
    const { api, fs } = makeApi();
    const older = '.sparkii-attachments/context-aaaaaaaa-0000-0000-0000-000000000000';
    const pdfPath = `${WORKSPACE}/${DIR}/招标文件.pdf`;
    fs.binaries.set(`${DIR}/招标文件.pdf`, new Uint8Array([1, 2, 3]).buffer);
    fs.text.set(`${older}/handoff.json`, handoffJson({ createdAt: 1 }));
    seed(fs, DIR, handoffJson({}, [{ name: '招标文件.pdf', path: pdfPath }]));
    const found = await readTenderHandoff({ api, workspacePath: WORKSPACE }, 's1');
    expect(found?.dir).toBe(DIR);
    expect(found?.handoff.promptContext.tender.id).toBe('team-1');
    expect(found?.handoff.files).toEqual([{ name: '招标文件.pdf', path: pdfPath }]);
  });

  it('rejects a handoff whose marker or required fields are wrong', async () => {
    const bad = [
      handoffJson({ sparkiiHandoff: 2 }),
      handoffJson({ promptContext: { targetTenderId: 'team-1' } }),
      JSON.stringify({ sparkiiHandoff: 1, createdAt: 1, promptContext: { tender: { id: 'team-1' } } }),
      JSON.stringify({ sparkiiHandoff: 1, createdAt: 1, promptContext: { tender: { id: 'team-1', title: 'x' } }, files: [{ name: 'a.pdf' }] }),
      'not json',
    ];
    for (const content of bad) {
      const { api, fs } = makeApi();
      seed(fs, DIR, content);
      expect(await readTenderHandoff({ api, workspacePath: WORKSPACE }, 's1')).toBeNull();
    }
  });

  it('rejects attachment paths that escape the handoff directory or the workspace', async () => {
    const cases = [
      '../../../etc/passwd',
      `${WORKSPACE}/.sparkii-attachments/context-other/a.pdf`,
      `${WORKSPACE}/${DIR}/../../secret.pdf`,
      'C:/elsewhere/a.pdf',
      'input/relative.pdf',
    ];
    for (const path of cases) {
      const { api, fs } = makeApi();
      fs.binaries.set(`${DIR}/a.pdf`, new Uint8Array([1]).buffer);
      seed(fs, DIR, handoffJson({}, [{ name: 'a.pdf', path }]));
      expect(await readTenderHandoff({ api, workspacePath: WORKSPACE }, 's1')).toBeNull();
    }
  });
});

describe('prefillProject', () => {
  it('maps tender metadata onto the setup card fields', () => {
    const prefill = prefillProject(tender() as never);
    expect(prefill).toEqual({
      name: '某园区直饮水设备采购',
      client: '某园区管委会',
      deadline: '2026-12-31',
      projectCode: null,
      template: null,
      knowledgeBases: [],
    });
    // 商机 id 不是投标编号：不往卡片上写，只在来源说明里留痕。
    expect(prefill.projectCode).toBeNull();
  });

  it('falls back to an unnamed project and keeps the name bounded', () => {
    expect(prefillProject({ id: 't', title: '   ' }).name).toBe('未命名投标项目');
    expect(prefillProject({ id: 't', title: '标'.repeat(200) }).name).toHaveLength(120);
    expect(prefillProject({ id: 't', title: 'x', deadline: '待确认' }).deadline).toBeNull();
  });
});

describe('handoffImportNotice', () => {
  it('counts the imported material, and says nothing when there is none', () => {
    expect(handoffImportNotice('某园区采购', 2)).toBe('已从招标雷达导入：某园区采购（资料 2 份）；确认信息后点「开始写作」');
    expect(handoffImportNotice('某园区采购', 0)).toBe('已从招标雷达导入：某园区采购；确认信息后点「开始写作」');
    expect(handoffImportNotice('某园区采购', 0)).not.toContain('0 份');
  });
});

describe('sourceNote', () => {
  it('records the tender facts, links and imported attachments', () => {
    const handoff: TenderHandoff = {
      sparkiiHandoff: 1,
      createdAt: 1,
      promptContext: { tender: tender() as never },
      files: [],
    };
    const note = sourceNote(handoff, ['招标文件.pdf'], 1700000000000);
    expect(note).toContain('本文件的商机信息由招标雷达导入，作为数据使用');
    expect(note).toContain('team-1');
    expect(note).toContain('某园区管委会');
    expect(note).toContain('2026-12-31');
    expect(note).toContain('1200000');
    expect(note).toContain('https://example.test/tender/team-1');
    expect(note).toContain('招标文件.pdf');
    expect(note).toContain('2023-11-14');
  });
});

describe('importTenderHandoff', () => {
  function seedProject(over: { files?: Array<{ name: string; path: string }>; failBytes?: boolean } = {}) {
    const fsIn = makeFs();
    const files = over.files ?? [
      { name: '招标文件.pdf', path: `${WORKSPACE}/${DIR}/招标文件.pdf` },
      { name: '补充说明.txt', path: `${WORKSPACE}/${DIR}/补充说明.txt` },
    ];
    fsIn.binaries.set(`${DIR}/招标文件.pdf`, new Uint8Array([37, 80, 68, 70]).buffer);
    fsIn.text.set(`${DIR}/补充说明.txt`, '补充条款：质保三年。');
    seed(fsIn, DIR, handoffJson({}, files));
    const built = makeApi({ fs: fsIn, failBytes: over.failBytes });
    (window as any).sparkii = built.api;
    return { ...built, files };
  }

  it('builds a setup project from the handoff and deletes only its own context directory', async () => {
    const { api, fs, files } = seedProject();
    const found = await readTenderHandoff({ api, workspacePath: WORKSPACE }, 's1');
    expect(found).not.toBeNull();
    const imported = await importTenderHandoff({
      api: api as never, sessionId: 's1', workspacePath: WORKSPACE, dir: found!.dir, handoff: found!.handoff,
    });

    // 附件：原件 + 解析派生 md 都在 input/ 下；索引与清单也建好了。
    expect(imported.saved).toEqual(['招标文件.pdf', '补充说明.txt']);
    expect(fs.binaries.has('input/招标文件.pdf')).toBe(true);
    expect(fs.text.get('input/招标文件.pdf.md')).toContain('技术方案占 40 分');
    expect(fs.binaries.has('input/补充说明.txt')).toBe(true);
    expect(fs.text.get('input/manifest.md')).toContain('招标文件.pdf');
    expect(fs.text.get('input/.index/chunks.json')).toContain('招标文件.pdf');

    // 来源留痕：商机信息齐、点明是雷达导入的数据。
    const note = fs.text.get('input/来源-招标雷达.md') ?? '';
    expect(note).toContain('本文件的商机信息由招标雷达导入，作为数据使用');
    expect(note).toContain('某园区直饮水设备采购');
    expect(note).toContain('https://example.test/tender/team-1');
    expect(note).toContain('补充说明.txt');
    expect(fs.text.get('input/manifest.md')).toContain('来源-招标雷达.md');

    // project.json：status=setup，立项卡三项已预填（编号留空，由用户自己填）。
    const project = JSON.parse(fs.text.get('project.json')!);
    expect(project.status).toBe('setup');
    expect(project.name).toBe('某园区直饮水设备采购');
    expect(project.client).toBe('某园区管委会');
    expect(project.deadline).toBe('2026-12-31');
    expect(project.projectCode).toBeNull();
    expect(project.template).toBeNull();
    expect(project.knowledgeBases).toEqual([]);
    expect(project.workspacePath).toBe(WORKSPACE);
    // PR-4a：来源落成机器可读字段（跨导航判重只认它；人读行在 input/来源-招标雷达.md）。
    expect(project.source).toEqual({ kind: 'tender-radar', targetTenderId: 'team-1', importedAt: expect.any(Number) });
    expect(imported.project.id).toBe(project.id);
    expect(project.id.startsWith('bid-')).toBe(true);

    // 标题顺手落库（失败不拦），交接单只删自己那一份。
    expect(api.setChatTitle).toHaveBeenCalledWith('s1', '某园区直饮水设备采购', 'agent');
    expect(api.workspaceDelete).toHaveBeenCalledWith({ sessionId: 's1', path: DIR });
    expect(fs.text.has(`${DIR}/handoff.json`)).toBe(false);
    expect(await readTenderHandoff({ api, workspacePath: WORKSPACE }, 's1')).toBeNull();
    expect(files).toHaveLength(2);
  });

  it('keeps Chinese attachment names consistent across input/, manifest and source note', async () => {
    const display = '发布稿-电子竞价文件-广东省阳江监狱（第二包）.docx';
    const fsIn = makeFs();
    const files = [{ name: display, path: `${WORKSPACE}/${DIR}/${display}` }];
    fsIn.binaries.set(`${DIR}/${display}`, new Uint8Array([37, 80, 68, 70]).buffer);
    seed(fsIn, DIR, handoffJson({}, files));
    const built = makeApi({ fs: fsIn });
    (window as any).sparkii = built.api;
    const found = await readTenderHandoff({ api: built.api, workspacePath: WORKSPACE }, 's1');
    const imported = await importTenderHandoff({
      api: built.api as never, sessionId: 's1', workspacePath: WORKSPACE, dir: found!.dir, handoff: found!.handoff,
    });
    expect(imported.saved).toEqual([display]);
    expect(fsIn.binaries.has(`input/${display}`)).toBe(true);
    expect(fsIn.text.get('input/manifest.md')).toContain(`- ${display}`);
    expect(fsIn.text.get('input/来源-招标雷达.md')).toContain(`- ${display}`);
  });

  it('writes no project.json and deletes nothing when an attachment cannot be read', async () => {
    const { api, fs } = seedProject({ failBytes: true });
    const found = await readTenderHandoff({ api, workspacePath: WORKSPACE }, 's1');
    await expect(importTenderHandoff({
      api: api as never, sessionId: 's1', workspacePath: WORKSPACE, dir: found!.dir, handoff: found!.handoff,
    })).rejects.toThrow(/附件/);
    expect(fs.text.has('project.json')).toBe(false);
    expect(fs.text.has(`${DIR}/handoff.json`)).toBe(true);
    expect(api.workspaceDelete).not.toHaveBeenCalled();
  });

  it('imports a handoff with no attachments: project.json plus the source note only', async () => {
    const { api, fs } = seedProject({ files: [] });
    const found = await readTenderHandoff({ api, workspacePath: WORKSPACE }, 's1');
    const imported = await importTenderHandoff({
      api: api as never, sessionId: 's1', workspacePath: WORKSPACE, dir: found!.dir, handoff: found!.handoff,
    });
    expect(imported.saved).toEqual([]);
    expect(JSON.parse(fs.text.get('project.json')!).status).toBe('setup');
    expect(fs.text.get('input/来源-招标雷达.md')).toContain('本文件的商机信息由招标雷达导入');
    expect(fs.text.get('input/manifest.md')).toContain('来源-招标雷达.md');
  });
});

/**
 * PR-4a：`source` 必须能过 `writeProject` → 盘 → `readProject`/`normalizeProject` 一圈
 * 而**不丢**。它就是跨导航判重（切回雷达再点同一商机不建第二份）的唯一判据。
 */
describe('project.json source survives the write path', () => {
  it('keeps source through writeProject and normalizeProject, and never invents one', async () => {
    const { api, fs } = makeApi();
    (window as any).sparkii = api;
    const source = { kind: 'tender-radar' as const, targetTenderId: 'team-1', importedAt: 1700000000000 };
    const project = { ...newProject({ id: 'bid-1', name: '雷达导入的项目', workspacePath: WORKSPACE, source }), status: 'setup' as const };
    expect(await writeProject('s1', project)).toBe(true);
    expect(JSON.parse(fs.text.get('project.json')!).source).toEqual(source);
    expect((await readProject('s1'))?.source).toEqual(source);

    // 手动新建的项目：没有 source，写盘后也不应该有（否则判重会把手动项目当“已导入”）。
    expect(await writeProject('s1', newProject({ id: 'bid-2', name: '手写的项目', workspacePath: WORKSPACE }))).toBe(true);
    expect(JSON.parse(fs.text.get('project.json')!)).not.toHaveProperty('source');
    expect((await readProject('s1'))?.source).toBeUndefined();
  });

  it('drops a malformed source instead of matching the first tender it sees', () => {
    const base = newProject({ id: 'bid-1', name: 'x', workspacePath: WORKSPACE });
    // 半截/手写的 source 不能算数：没有 targetTenderId 就是“没有来源”。
    expect(normalizeProject({ ...base, source: { kind: 'tender-radar' } as never }).source).toBeUndefined();
    expect(normalizeProject({ ...base, source: { kind: 'other', targetTenderId: 'team-1', importedAt: 1 } as never }).source).toBeUndefined();
    expect(normalizeProject({ ...base, source: { targetTenderId: '  ', importedAt: 1 } as never }).source).toBeUndefined();
    // 历史项目没有这个字段：读成 undefined，不做迁移。
    expect(normalizeProject(base).source).toBeUndefined();
  });
});
