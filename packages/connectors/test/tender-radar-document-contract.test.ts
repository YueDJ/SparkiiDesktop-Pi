/**
 * 契约样例对照：字段漂移红在一个地方。
 *
 * fixture：`./fixtures/tender-document/contract-sample.body`，取自 **`main`** 的
 * `docs/design/desktop-login/contract-v1-detail-delivery.md` §1 / §1.1 / §1.2 / §1.3 / §1.4
 * （`SparkiiRAG` 仓库），抄录日期 2026-12-12。它是**契约里的示例回包，不是生产抓包**——
 * 部署后要按同目录 README 的 TODO 换成真实脱敏回包。
 *
 * 三件事合起来才算防住漂移：
 *   1. 解析层「不静默丢字段」——`normalizeDocumentWithReport()` 把没认出来的键带路径返回；
 *   2. fixture 记来源（同目录 README.md），契约改了而 fixture 没改时，这段来源说明就是复审的抓手；
 *   3. 客户端不打算用的键必须进 `CLIENT_IGNORES`，理由要回答「该不该用」，不是「用没用」。
 *      「没认出来」和「决定不用」是两件事，不许混。
 *
 * `unmapped` 只在测试里断言：生产归一化路径不写日志（上线后刷「不认识的键」是运维噪声，
 * 该看见它的是写代码的人，测试红会叫他）。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { normalizeDocument, normalizeDocumentWithReport } from '../src/tender-radar/normalize.js';

const fixtureDir = fileURLToPath(new URL('./fixtures/tender-document/', import.meta.url));
const sample = JSON.parse(readFileSync(`${fixtureDir}contract-sample.body`, 'utf8')) as unknown;

/**
 * 收到了、但决定不用的键：键 → 一句「该不该用」的理由。
 *
 * 写理由的标准（下一个人会把它当契约读）：
 *   好：「排序在服务端完成（`similar.go`），客户端只渲染，不需要 `publishedAt`」
 *   坏：「暂未使用」「预留」「以后再说」—— 半年后没人敢删也没人敢用。
 * 键的空间就是回包里的路径（`pages[0].xxx` / `source.url`），每条都必须真的出现在样例回包里。
 */
export const CLIENT_IGNORES: Readonly<Record<string, string>> = {
  contentHash:
    '原文版本由服务端保证（本接口只回当前版本的 chunk，契约 §1.4），客户端不做缓存失效判断；等要在本机缓存原文、需要判「这份缓存是不是同一版」时再用它，那时它是唯一可行判据',
};

const BANNED_REASONS = /暂未使用|暂不使用|预留|以后再说|未实现|TODO/;

/** `unmapped` 里的每个键都必须已经有结论：已映射（不会出现在 unmapped 里）或显式写进 CLIENT_IGNORES。 */
function undecidedKeys(unmapped: readonly string[], ignores: Readonly<Record<string, string>>): string[] {
  return unmapped.filter((key) => !(key in ignores));
}

function valueAtPath(source: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((current, key) => (current && typeof current === 'object'
    ? (current as Record<string, unknown>)[key]
    : undefined), source);
}

describe('document contract sample · no silent field drops', () => {
  it('maps every key in the contract sample', () => {
    const { document, unmapped } = normalizeDocumentWithReport(sample);
    expect(undecidedKeys(unmapped, CLIENT_IGNORES)).toEqual([]);
    // 样例确实走到了每种形状：不然后面的「没有 unmapped」只是在一个空对象上绿。
    expect(document.status).toBe('ok');
    expect(document.contentHash).toContain('sha256:');
    expect(document.pages.map((page) => page.source)).toEqual(['announcement', 'attachment', 'attachment_text']);
    // 一条 pages = 一个 chunk；ord 每组各自从 1 开始，不能当全局序号用（契约 §1）。
    expect(document.pages.map((page) => page.ord)).toEqual([1, 17, 8]);
    expect(document.pages[0]).toEqual({ page: 0, text: '公告正文。', source: 'announcement', ord: 1, paragraph: 1 });
    expect(document.pages[1]).toEqual({
      page: 3, text: '投标人应具备……', source: 'attachment', attachmentId: 'demo-attachment-001', pageCount: 6, ord: 17, displayName: '评分办法',
    });
    // 契约：attachment_text 没有附件行，所以不带 attachmentId / pageCount。
    expect(document.pages[2]).toEqual({ page: 0, text: '上游把附件转换出来的纯文本……', source: 'attachment_text', ord: 8 });
    // contentGaps 的 paragraph 是可选的：缺口前后段落锚点对不上时平台就不给（契约 §1.3）。
    expect(document.contentGaps).toEqual([
      { source: 'announcement', ord: 3, paragraph: 2 },
      { source: 'attachment', attachmentId: 'demo-attachment-001', ord: 12 },
    ]);
  });

  it('keeps the three contract states of status apart', () => {
    // 契约 §1.4：missing / outdated 都给 pages: []，客户端不能拿它当 ok 处理。
    for (const status of ['missing', 'outdated'] as const) {
      const { document, unmapped } = normalizeDocumentWithReport({ tenderId: 'T1', status, pages: [], contentGaps: [] });
      expect(document.status).toBe(status);
      expect(document.pages).toEqual([]);
      expect(document.contentGaps).toEqual([]);
      expect(unmapped).toEqual([]);
    }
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

  it('treats a missing contentGaps field as an older server, not as a contract state', () => {
    // 契约只有两种状态：`[]`（比过、没缺口）与非空。字段缺失只该出现在老服务端回包里，
    // 客户端保留它只为兼容；两种状态在这里必须能被区分开（`[]` ≠ 缺失）。
    expect(normalizeDocument({ pages: [] }).contentGaps).toBeUndefined();
    expect(normalizeDocument({ pages: [], contentGaps: [] }).contentGaps).toEqual([]);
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
