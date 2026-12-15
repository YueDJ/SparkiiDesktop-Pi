import { describe, expect, it, vi } from 'vitest';
import {
  buildStartWritingPrompt,
  collectWorkspaceListing,
  filterWorkspaceEntries,
  MAX_LIST_CHARS,
  NO_LISTING_FALLBACK,
  type WorkspaceListing,
} from '../shared/bid-project/start-prompt.js';

function baseListing(over: Partial<WorkspaceListing> = {}): WorkspaceListing {
  return {
    root: ['input', 'output', 'project.json'],
    input: ['manifest.md', '来源-招标雷达.md'],
    manuscript: [],
    ...over,
  };
}

describe('start writing prompt — actual workspace listing and no-attachment wording', () => {
  it('filters .sparkii, hidden index files and temp entries', () => {
    expect(filterWorkspaceEntries([
      '.sparkii', '.SPARKII', '.index', '.hidden', '~$招标.docx', 'a.tmp', 'input', 'manifest.md', 'input',
    ])).toEqual(['input', 'manifest.md']);
  });

  it('lists actual relative paths and states no formal tender document when input only has metadata', () => {
    const prompt = buildStartWritingPrompt({
      projectName: '某园区直饮水设备采购',
      client: '某管委会',
      deadline: '2026-12-31',
      knowledgeBaseNames: [],
      listing: baseListing(),
    });
    expect(prompt).toContain('- project.json');
    expect(prompt).toContain('- input/manifest.md');
    expect(prompt).toContain('- input/来源-招标雷达.md');
    expect(prompt).toContain('无正式招标文件');
    expect(prompt).toContain('待正式招标文件确认');
    expect(prompt).toContain('不得编造评分办法、资格条件、废标条款或格式要求');
    expect(prompt).toContain('不得引用或读取不存在的 input/招标文件.md、input/requirements.md、input/补充需求.md');
    expect(prompt).not.toContain('- input/requirements.md');
    expect(prompt).toContain('也没有补充需求文件 input/requirements.md');
    expect(prompt).not.toMatch(/[A-Za-z]:\\|\/Users\//);
    expect(prompt).toContain('ls');
  });

  it('handles wizard-filled supplement requirements.md without contradiction in the no-attachment branch', () => {
    const prompt = buildStartWritingPrompt({
      projectName: '向导无附件已填补充需求',
      knowledgeBaseNames: [],
      setupReq: '重点突出技术方案',
      listing: baseListing({
        input: ['manifest.md', '来源-招标雷达.md', 'requirements.md'],
      }),
    });
    expect(prompt).toContain('- input/requirements.md');
    expect(prompt).toContain('清单中存在准备阶段填写的补充需求 input/requirements.md：请阅读它');
    expect(prompt).toContain('重点突出技术方案');
    expect(prompt).toContain('无正式招标文件');
    expect(prompt).not.toContain('也没有补充需求文件 input/requirements.md');
    expect(prompt).not.toContain('不得引用或读取不存在的 input/招标文件.md、input/requirements.md、input/补充需求.md');
    expect(prompt).toContain('不得引用或读取不存在的 input/招标文件.md、input/补充需求.md');
  });

  it('tells the model to read existing requirements.json before modifying in the no-attachment branch', () => {
    const prompt = buildStartWritingPrompt({
      projectName: '重开无附件项目',
      knowledgeBaseNames: [],
      listing: baseListing({
        input: ['manifest.md', '来源-招标雷达.md', 'requirements.md', 'requirements.json'],
      }),
    });
    expect(prompt).toContain('- input/requirements.json');
    expect(prompt).toContain('实际清单中已存在 input/requirements.json：请先读取它再按需合并修改');
    expect(prompt).not.toContain('需要时可创建 input/requirements.json');
  });

  it('does not treat source notes, readme/notes, or extensionless folders as formal tender documents', () => {
    const prompt = buildStartWritingPrompt({
      projectName: '非正式文件噪声',
      knowledgeBaseNames: [],
      listing: baseListing({
        input: ['manifest.md', '来源-招标雷达.md', '来源-公告备份.txt', 'notes.md', 'readme.md', 'attachments'],
      }),
    });
    expect(prompt).toContain('无正式招标文件');
    expect(prompt).not.toContain('input/ 下存在正式招标资料');
  });

  it('lists actual originals and parsed .md when formal materials exist; only mentions requirements.md if present', () => {
    const withAttachments = buildStartWritingPrompt({
      projectName: '有附件项目',
      knowledgeBaseNames: ['公司库'],
      listing: baseListing({
        root: ['input', 'project.json'],
        input: ['manifest.md', '来源-招标雷达.md', '招标文件.pdf', '招标文件.pdf.md', 'requirements.md'],
        manuscript: ['01-投标函.md'],
      }),
    });
    expect(withAttachments).toContain('input/招标文件.pdf');
    expect(withAttachments).toContain('input/招标文件.pdf.md');
    expect(withAttachments).toContain('input/requirements.md');
    expect(withAttachments).toContain('output/manuscript/01-投标函.md');
    expect(withAttachments).not.toContain('无正式招标文件');

    const withoutReq = buildStartWritingPrompt({
      projectName: '有附件无补充需求',
      knowledgeBaseNames: [],
      listing: baseListing({
        input: ['manifest.md', '招标公告.txt'],
      }),
    });
    expect(withoutReq).toContain('当前不存在 input/requirements.md');
    expect(withoutReq).not.toContain('- input/requirements.md');
  });

  it('degrades to the fixed ls fallback when no listing is available', () => {
    const prompt = buildStartWritingPrompt({
      projectName: '无清单项目',
      knowledgeBaseNames: [],
      listing: null,
    });
    expect(prompt).toContain(NO_LISTING_FALLBACK);
    expect(prompt).toContain('无正式招标文件');
    expect(prompt).toContain('isError');
    expect(prompt).toContain('不得声称该操作已完成');
  });

  it('limits listing count/length', () => {
    const many = Array.from({ length: 80 }, (_, i) => `file-${i}.md`);
    const prompt = buildStartWritingPrompt({
      projectName: '长清单',
      knowledgeBaseNames: [],
      listing: baseListing({ input: many }),
    });
    const listingBlock = prompt.split('发送前工作区实际清单')[1]?.split('当前 input/')[0] ?? '';
    expect(listingBlock).toContain('清单已截断');
    expect(listingBlock.length).toBeLessThan(MAX_LIST_CHARS + 500);
  });
});

describe('collectWorkspaceListing', () => {
  it('collects root, input and optional manuscript entries', async () => {
    const api = {
      workspaceList: vi.fn(async ({ path }: { sessionId: string; path: string }) => {
        if (path === '.') return { ok: true, op: 'list', path, entries: ['input', 'output', 'project.json', '.sparkii'] };
        if (path === 'input') return { ok: true, op: 'list', path, entries: ['manifest.md', '.index', '~$x.docx'] };
        if (path === 'output/manuscript') return { ok: true, op: 'list', path, entries: ['01-投标函.md'] };
        return { ok: false, code: 'INVALID', reason: 'none' };
      }),
    };
    const listing = await collectWorkspaceListing(api as never, 's1');
    expect(listing).toEqual({
      root: ['input', 'output', 'project.json'],
      input: ['manifest.md'],
      manuscript: ['01-投标函.md'],
    });
  });

  it('returns null when workspaceList fails or throws (fallback path)', async () => {
    expect(await collectWorkspaceListing({} as never, 's1')).toBeNull();
    expect(await collectWorkspaceListing({
      workspaceList: vi.fn(async () => ({ ok: false, code: 'DENIED', reason: 'x' })),
    } as never, 's1')).toBeNull();
    expect(await collectWorkspaceListing({
      workspaceList: vi.fn(async () => { throw new Error('boom'); }),
    } as never, 's1')).toBeNull();
    expect(await collectWorkspaceListing({
      workspaceList: vi.fn(async ({ path }: any) => path === '.'
        ? { ok: true, op: 'list', path, entries: ['project.json'] }
        : { ok: false, code: 'INVALID', reason: 'missing input' }),
    } as never, 's1')).toBeNull();
  });
});
