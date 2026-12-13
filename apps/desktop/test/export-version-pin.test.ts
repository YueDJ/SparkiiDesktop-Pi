/**
 * I8 / §9-⑥：导出携带期望版本；编译期产物版本变化必须失败列清单。
 *
 * 「屏幕上有、导出缺」与「导出用旧字节冒充新图」都由这一条挡住。
 */
import { describe, it, expect } from 'vitest';
import { compileDocx } from '../electron/main/security/docx-compile-service.js';
import { versionOf } from '../electron/main/artifacts/version.js';
import { describeExportBlock } from '../agents/bid-writing/surface/export-sections.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9nYQAAAABJRU5ErkJggg==',
  'base64',
);

const SECTIONS = [{ title: '7 实施', number: 7, markdown: '![流程](figures/ops.png)' }];

describe('导出期版本钉住', () => {
  it('期望版本与实际字节不符 ⇒ VERSION_CHANGED，列出 {ref, version}', async () => {
    const r = await compileDocx(
      SECTIONS,
      [{ ref: 'figures/ops.png', data: PNG, expectedVersion: '0000000000000000' }],
      '投标文件',
    );
    expect(r.ok).toBe(false);
    expect(r.code).toBe('VERSION_CHANGED');
    expect(r.docx).toBeUndefined();
    expect(r.changes).toEqual([{
      ref: 'figures/ops.png',
      version: versionOf(PNG),
      expectedVersion: '0000000000000000',
    }]);
  });

  it('期望版本一致 ⇒ 正常导出（版本不是摆设）', async () => {
    const r = await compileDocx(
      SECTIONS,
      [{ ref: 'figures/ops.png', data: PNG, expectedVersion: versionOf(PNG) }],
      '投标文件',
    );
    expect(r.ok).toBe(true);
    expect(r.docx).toBeDefined();
  });

  it('闸门响应能变成可复制清单（哪张图、期望/实际版本）', async () => {
    const r = await compileDocx(
      SECTIONS,
      [{ ref: 'figures/ops.png', data: PNG, expectedVersion: 'aaaaaaaaaaaaaaaa' }],
      '投标文件',
    );
    const notice = describeExportBlock(r, SECTIONS);
    expect(notice?.title).toContain('1 张图版本已变');
    expect(notice?.payload).toContain('figures/ops.png');
    expect(notice?.payload).toContain(versionOf(PNG));
    expect(notice?.payload).toContain('aaaaaaaaaaaaaaaa');
  });
});
