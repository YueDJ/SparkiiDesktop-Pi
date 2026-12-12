/**
 * 契约样例对照：字段漂移红在一个地方。
 *
 * fixture：`./fixtures/tender-document/contract-sample.body`（**非真实回包**，手写示例；
 * 来源与抄录日期见同目录 README.md，里面也写了「部署后换成真实回包」的待办）。
 *
 * 三件事合起来才算防住漂移：
 *   1. 解析层「不静默丢字段」——`normalizeDocumentWithReport()` 把没认出来的键带路径返回；
 *   2. fixture 记来源（README.md），契约改了而 fixture 没改时，这段来源说明就是复审的抓手；
 *   3. 客户端不打算用的键必须进 `CLIENT_IGNORES`，理由要回答「该不该用」，不是「用没用」。
 *      「没认出来」和「决定不用」是两件事，不许混。
 *
 * `unmapped` 只在测试里断言：生产归一化路径不写日志（上线后刷「不认识的键」是运维噪声，
 * 该看见它的是写代码的人，测试红会叫他）。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { normalizeDocumentWithReport } from '../src/tender-radar/normalize.js';

const fixtureDir = fileURLToPath(new URL('./fixtures/tender-document/', import.meta.url));
const sample = JSON.parse(readFileSync(`${fixtureDir}contract-sample.body`, 'utf8')) as unknown;

/**
 * 收到了、但决定不用的键：键 → 一句「该不该用」的理由。
 *
 * 写理由的标准（下一个人会把它当契约读）：
 *   好：「排序在服务端完成（`similar.go`），客户端只渲染，不需要 `publishedAt`」
 *   坏：「暂未使用」「预留」「以后再说」—— 半年后没人敢删也没人敢用。
 * 键的空间就是回包里的路径（`source.url` / `pages[0].xxx`）；每条都必须真的出现在样例回包里。
 */
export const CLIENT_IGNORES: Readonly<Record<string, string>> = {
  contentHash:
    '原文版本由服务端保证（/document 只回当前版本的 chunk），客户端不做缓存失效判断；等要在本机缓存原文、需要判「这份缓存是不是同一版」时再用它，那时它就是唯一可行判据',
  'source.name':
    '来源站名今天不进原文区（批注只存段落锛点）；做「原文来自哪里」的溯源行时直接用这个字段，不要从公告 URL 推站名',
  'source.url':
    '「打开来源公告」还没做；做的时候直接用它，别在客户端拼 URL——拼错了就是给别人一个假链接',
  'source.fetchedAt':
    '抓取时间是平台侧事实，客户端的「原文有没有根上这一版」要按 status 说（missing/outdated），不能用这个时间戳推算',
};

const BANNED_REASONS = /暂未使用|暂不使用|预留|以后再说|未实现|TODO/;

function valueAtPath(source: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((current, key) => (current && typeof current === 'object'
    ? (current as Record<string, unknown>)[key]
    : undefined), source);
}

/** `unmapped` 里的每个键都必须已经有结论：已映射（不会出现在 unmapped 里）或显式写进 CLIENT_IGNORES。 */
function undecidedKeys(unmapped: readonly string[], ignores: Readonly<Record<string, string>>): string[] {
  return unmapped.filter((key) => !(key in ignores));
}

describe('document contract sample · no silent field drops', () => {
  it('maps every key in the sample response', () => {
    const { document, unmapped } = normalizeDocumentWithReport(sample);
    expect(undecidedKeys(unmapped, CLIENT_IGNORES)).toEqual([]);
    // 样例确实走到了每个形状：不然后面的「没有 unmapped」只是在一个空对象上绿。
    expect(document.status).toBe('ok');
    expect(document.contentGaps).toEqual([
      { source: 'announcement', ord: 3 },
      { source: 'attachment', attachmentId: 'att-0001', ord: 2 },
    ]);
    expect(document.pages.filter((page) => page.source === 'announcement').map((page) => page.ord)).toEqual([1, 2, 4, 5]);
    const attachment = document.pages.filter((page) => page.attachmentId === 'att-0001');
    expect(attachment.map((page) => page.page)).toEqual([1, 2, 3]);
    expect(attachment.every((page) => page.pageCount === 3 && page.displayName === '招标文件')).toBe(true);
    expect(document.pages.some((page) => page.source === 'attachment_text' && page.page === 0)).toBe(true);
    expect(document.source).toEqual({
      kind: 'archived',
      name: '广州公共资源交易中心',
      url: 'https://example.invalid/notice/demo-tender-001',
      fetchedAt: '2026-12-01T09:30:00Z',
    });
  });

  it('names the key the platform added later instead of swallowing it', () => {
    const { unmapped } = normalizeDocumentWithReport({
      ...sample as Record<string, unknown>,
      parserVersion: '2026-12',
      pages: [{ page: 0, text: '公告', source: 'announcement', paragraph: 1, ord: 1, heading: '一、项目基本情况' }],
    });
    expect(unmapped).toEqual(['parserVersion', 'pages[0].heading']);
    // 没结论时必须红：要么补映射，要么进 CLIENT_IGNORES 并写理由。
    expect(undecidedKeys(unmapped, CLIENT_IGNORES)).toEqual(['parserVersion', 'pages[0].heading']);
    expect(undecidedKeys(unmapped, { 'pages[0].heading': '标题由客户端按段号渲染，服务端 heading 不参与' }))
      .toEqual(['parserVersion']);
  });

  it('reports unknown keys inside content gaps and the document source', () => {
    const { unmapped } = normalizeDocumentWithReport({
      pages: [],
      contentGaps: [{ source: 'announcement', ord: 3, recovered: true }],
      source: { kind: 'evidence', checkedAt: '2026-12-01' },
    });
    expect(unmapped).toEqual(['contentGaps[0].recovered', 'source.checkedAt']);
  });

  it('does not log anything: the report is only a return value', () => {
    // 生产路径上没有任何 console / logger 调用；这里用一个坏回包证明它只是安静地返回。
    const spy = { warn: 0, error: 0, log: 0 };
    const originalWarn = console.warn;
    const originalError = console.error;
    const originalLog = console.log;
    console.warn = () => { spy.warn += 1; };
    console.error = () => { spy.error += 1; };
    console.log = () => { spy.log += 1; };
    try {
      normalizeDocumentWithReport({ pages: [{ page: 0, text: 'x', mystery: 1 }], mystery: 2 });
    } finally {
      console.warn = originalWarn;
      console.error = originalError;
      console.log = originalLog;
    }
    expect(spy).toEqual({ warn: 0, error: 0, log: 0 });
  });
});

describe('document contract sample · CLIENT_IGNORES answers “should we use it”', () => {
  it('requires a reason that can be argued with, not “not used yet”', () => {
    expect(Object.keys(CLIENT_IGNORES).length).toBeGreaterThan(0);
    for (const [key, reason] of Object.entries(CLIENT_IGNORES)) {
      expect(reason.trim().length, `${key} 的理由太短：${reason}`).toBeGreaterThan(15);
      expect(BANNED_REASONS.test(reason), `${key} 的理由是占位话术：${reason}`).toBe(false);
    }
  });

  it('only lists keys the platform really sends', () => {
    // 清单是给下一个人当契约读的，所以不能凭印象写键名：每个键都得在样例回包里真的存在。
    for (const key of Object.keys(CLIENT_IGNORES)) {
      expect(valueAtPath(sample, key), `${key} 不在样例回包里`).toBeDefined();
    }
  });
});
