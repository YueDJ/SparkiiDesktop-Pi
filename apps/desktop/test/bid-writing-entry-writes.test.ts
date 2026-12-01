/**
 * F3 的"这一拍写了哪些文件"识别层（`entry-writes.ts`）。
 *
 * 集成测试（`bid-writing-reload-reads.test.tsx`）证明读次数降下来了；
 * 这里钉住识别本身：路径归一化、各种写工具的入参形状、读工具不许误判、
 * 以及时间线被快照整份替换时扫描游标的退化行为。
 */
import { describe, it, expect } from 'vitest';
import {
  collectEntryWrites,
  newEntriesSince,
  normalizeWorkspacePath,
  scanCursorOf,
  type TimelineLike,
} from '../agents/bid-writing/surface/entry-writes.js';

const write = (id: string, path: unknown, toolName = 'write'): TimelineLike => ({
  id,
  kind: 'tool',
  toolName,
  input: { path },
  result: { ok: true },
});

describe('entry-writes 识别智能体写入', () => {
  it('认 write/edit 工具的相对路径，并映射成章节文件名', () => {
    const out = collectEntryWrites([
      write('1', 'output/manuscript/01-投标函.md'),
      write('2', 'output/manuscript/02-技术方案.md', 'edit_file'),
    ]);
    expect([...out.chapterFiles].sort()).toEqual(['01-投标函.md', '02-技术方案.md']);
    expect(out.projectJson).toBe(false);
    expect(out.unattributed).toBe(false);
  });

  it('project.json 被写 → 标记出来（大纲/状态可能要重读）', () => {
    expect(collectEntryWrites([write('1', 'project.json')]).projectJson).toBe(true);
  });

  it('读工具不算写：read/list/search 一律不触发重读', () => {
    const out = collectEntryWrites([
      { id: '1', kind: 'tool', toolName: 'read_file', input: { path: 'output/manuscript/01-投标函.md' } },
      { id: '2', kind: 'tool', toolName: 'list_directory', input: { path: 'output' } },
      { id: '3', kind: 'tool', toolName: 'search', input: { query: '投标函' } },
    ]);
    expect(out.paths.size).toBe(0);
    expect(out.chapterFiles.size).toBe(0);
    expect(out.unattributed).toBe(false);
  });

  it('写失败（isError）不触发重读：磁盘没变', () => {
    const failed: TimelineLike = { ...write('1', 'output/manuscript/01-投标函.md'), isError: true };
    expect(collectEntryWrites([failed]).paths.size).toBe(0);
  });

  it('写工具但认不出路径 → unattributed（调用方退回整本对账）', () => {
    const out = collectEntryWrites([{ id: '1', kind: 'tool', toolName: 'write_file', input: {} }]);
    expect(out.unattributed).toBe(true);
  });

  it('绝对路径与 apply_patch 的补丁头也能定位到章节', () => {
    expect(normalizeWorkspacePath('C:\\w\\p\\output\\manuscript\\03-商务响应.md'))
      .toBe('output/manuscript/03-商务响应.md');
    expect(normalizeWorkspacePath('./output/manuscript/03-商务响应.md'))
      .toBe('output/manuscript/03-商务响应.md');
    const patched = collectEntryWrites([{
      id: '1',
      kind: 'tool',
      toolName: 'apply_patch',
      input: { patch: '*** Begin Patch\n*** Update File: output/manuscript/03-商务响应.md\n' },
    }]);
    expect([...patched.chapterFiles]).toEqual(['03-商务响应.md']);
  });

  it('扫描游标：只取新增条目；时间线被替换时退化为整份扫描', () => {
    const entries: TimelineLike[] = [{ id: 'a', kind: 'message' }, { id: 'b', kind: 'message' }];
    const cursor = scanCursorOf(entries);
    expect(newEntriesSince(entries, cursor)).toEqual({ entries: [], reset: false });

    const grown = [...entries, write('c', 'output/manuscript/01.md')];
    const next = newEntriesSince(grown, cursor);
    expect(next.reset).toBe(false);
    expect(next.entries).toHaveLength(1);

    // 压缩/重开快照：数组变短且末条 id 变了 → 整份重扫（宁可多读一次，不漏写入）。
    const replaced: TimelineLike[] = [write('z', 'output/manuscript/02.md')];
    expect(newEntriesSince(replaced, cursor)).toEqual({ entries: replaced, reset: true });
  });
});
