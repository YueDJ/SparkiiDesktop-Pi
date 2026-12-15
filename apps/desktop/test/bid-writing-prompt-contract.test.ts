import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const AGENT_DIR = join(HERE, '..', 'agents', 'bid-writing', 'agent');
const read = (rel: string) => readFileSync(join(AGENT_DIR, rel), 'utf8');

describe('bid-writing system prompt and skills contracts (actual files, no guessing, failures)', () => {
  it('system prompt requires ls/manifest check, no-attachment wording and honest failure reporting', () => {
    const md = read('prompts/system.md');
    expect(md).toContain('ls');
    expect(md).toContain('input/manifest.md');
    expect(md).toContain('无正式招标文件');
    expect(md).toContain('待正式招标文件确认');
    expect(md).toContain('不得编造评分办法、资格条件、废标条款或格式要求');
    expect(md).toMatch(/isError/);
    expect(md).toMatch(/ENOENT/);
    expect(md).toMatch(/EISDIR/);
    expect(md).toMatch(/不得声称该操作已完成/);
    expect(md).toMatch(/只报告真实成功的结果/);
  });

  it('requirements_extract starts with ls/manifest, allows no-attachment source note and forbids fabrication', () => {
    const md = read('skills/requirements_extract/SKILL.md');
    expect(md).toContain('步骤 0');
    expect(md).toContain('先看实际资料，不猜文件名');
    expect(md).toContain('ls');
    expect(md).toContain('input/manifest.md');
    expect(md).toContain('只有 `manifest.md`、`来源-招标雷达.md`');
    expect(md).toContain('不得引用不存在的 `input/招标文件.md`、`input/requirements.md`、`input/补充需求.md`');
    expect(md).toContain('待正式招标文件确认');
    expect(md).toContain('不得新建');
    expect(md).toMatch(/不许编造/);
    expect(md).toContain('工具失败不得声称完成');
  });

  it('outline and requirement_check avoid fixed-file assumptions and fake lists', () => {
    const outline = read('skills/outline/SKILL.md');
    expect(outline).toContain('ls');
    expect(outline).toContain('input/manifest.md');
    expect(outline).toContain('无正式招标文件');
    expect(outline).toContain('按公告/品类常规草稿，待招标文件确认');
    expect(outline).toContain('不得声称完成');

    const check = read('skills/requirement_check/SKILL.md');
    expect(check).toContain('不猜固定文件名');
    expect(check).toContain('不要硬生成假清单');
    expect(check).toContain('待正式招标文件/资料补充后再提取');
    expect(check).toContain('不得声称已写回');
    expect(check).toContain('实际存在的来源文件');
  });

  it('chapter_draft inspects actual files and only cites existing ones', () => {
    const md = read('skills/chapter_draft/SKILL.md');
    expect(md).toContain('先用 `ls`');
    expect(md).toContain('input/manifest.md');
    expect(md).toContain('不保证存在');
    expect(md).toContain('不存在固定命名的资料时不要引用或编造来源');
    expect(md).toContain('不得声称该章已写入或已完成');
  });
});
