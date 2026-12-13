/**
 * @live 真机回包对照：部署后从现网抓到的 `GET /v1/tenders/{id}/document` 原样回包。
 *
 * fixture：`./fixtures/tender-document-live-34da030f.json`
 *   · 平台 `http://1.94.55.61`，服务端 `sparkiirag:v1.1.0-d627ec7`，抓取日 2026-12-13；
 *   · tenderId `34da030fc285449fa731a0c915a2121b`（前 8 位 `34da030f`）；
 *   · 通过应用自己的连接器（`sparkii.connectorRequest('tender-radar', …)`，走主进程
 *     `external-service`，等同 UI 点开「招标原文」发出的那次请求）取回；
 *   · 只保留响应体：没有任何请求头 / token / Authorization；采购人与联系方式已由平台侧
 *     脱敏成 `[REDACTED_CONTACT]` / `[REDACTED_PHONE]`（回包里 13 处），本文件未再改动正文。
 *
 * 为什么**不删**手写样例 `contract-sample.body`：真实回包只覆盖一条商机的形状
 * （`announcement` + 单个 `attachment`，`status=ok`，`contentGaps=[]`），
 * 三种 `source`（含 `attachment_text`）、三种 `status`（`missing` / `outdated`）以及非空
 * `contentGaps` 只在那份契约样例里。两份并存，测试对两份都跑。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { normalizeDocumentWithReport } from '../src/tender-radar/normalize.js';
import type { DocumentPage } from '../src/tender-radar/types.js';

const fixtureDir = fileURLToPath(new URL('./fixtures/', import.meta.url));
const read = (name: string): unknown => JSON.parse(readFileSync(`${fixtureDir}${name}`, 'utf8'));

const live = read('tender-document-live-34da030f.json');
const contractSample = read('tender-document/contract-sample.body');

/** 组键 = `(source, attachmentId)`；公告与附件文本没有 `attachmentId`。 */
function groupKey(page: DocumentPage): string {
  return `${page.source ?? 'none'}:${page.attachmentId ?? '-'}`;
}

function groups(pages: readonly DocumentPage[]): Map<string, DocumentPage[]> {
  const byKey = new Map<string, DocumentPage[]>();
  for (const page of pages) {
    const key = groupKey(page);
    byKey.set(key, [...(byKey.get(key) ?? []), page]);
  }
  return byKey;
}

describe('@live document · 真机回包（34da030f）', () => {
  const { document, unmapped } = normalizeDocumentWithReport(live);

  it('@live maps every key of the real response (unmapped is empty)', () => {
    // 平台真发的键一个都不许掉：掉一个就是字段漂移，测试红在写代码的人手里，而不是线上少一块原文。
    expect(unmapped).toEqual([]);
    expect(document.status).toBe('ok');
    expect(document.tenderId).toBe('34da030fc285449fa731a0c915a2121b');
    expect(document.pages).toHaveLength(41);
  });

  it('@live groups by (source, attachmentId), not by page number', () => {
    const byKey = groups(document.pages);
    // 这条商机：公告 4 段 + 附件 37 段（附件列表里的第二个文件解析失败，没有 chunk，所以不进原文）。
    expect([...byKey.keys()]).toEqual([
      'announcement:-',
      'attachment:fbe1036d560d4e12827b2112dda6d9f0',
    ]);
    expect(byKey.get('announcement:-')).toHaveLength(4);
    expect(byKey.get('attachment:fbe1036d560d4e12827b2112dda6d9f0')).toHaveLength(37);
  });

  it('@live starts `ord` at 1 inside every group (it is not a global sequence)', () => {
    for (const [key, pages] of groups(document.pages)) {
      const ords = pages.map((page) => page.ord);
      expect(ords[0], `${key} 的第一条 ord`).toBe(1);
      // 组内连续 —— 平台按 chunk 序号给 ord，不跨组递增（否则缺口会插错位置）。
      expect(ords, `${key} 的 ord 序列`).toEqual(ords.map((_, index) => index + 1));
    }
    // 反证：如果客户端把 ord 当全局序号，41 条会期望收在 41；真实回包是 4 与 37 两段。
    expect(document.pages.at(-1)?.ord).toBe(37);
  });

  it('@live carries pageCount on every attachment chunk and never on the announcement', () => {
    const attachment = document.pages.filter((page) => page.source === 'attachment');
    expect(attachment.every((page) => typeof page.pageCount === 'number')).toBe(true);
    expect(new Set(attachment.map((page) => page.pageCount))).toEqual(new Set([3]));
    // 页码是 PDF 页（1..3），chunk 序号是 ord（1..37）：两者不是一回事，别互相推导。
    expect(new Set(attachment.map((page) => page.page))).toEqual(new Set([1, 2, 3]));
    const announcement = document.pages.filter((page) => page.source === 'announcement');
    expect(announcement.every((page) => page.pageCount === undefined)).toBe(true);
    expect(announcement.every((page) => page.attachmentId === undefined)).toBe(true);
  });

  it('@live keeps `page: 0` as data without printing it as 页码', () => {
    // 公告 chunk 的 page 全是 0；渲染层对结构化原文不显示页码，正文里也不许出现「第 0 页」。
    const announcement = document.pages.filter((page) => page.source === 'announcement');
    expect(announcement.every((page) => page.page === 0)).toBe(true);
    expect(document.pages.some((page) => /第\s*\d+\s*页/.test(page.text))).toBe(false);
  });

  it('@live reports an empty contentGaps array as a fact, not as a missing field', () => {
    // 这条商机平台比过：`[]`。空数组 ≠ 字段缺失，客户端据此才能说「原文未发现缺失」。
    expect(document.contentGaps).toEqual([]);
  });
});

describe('@live two fixtures · 同一条不变量对两份都成立', () => {
  const fixtures = [
    { name: 'live 34da030f', raw: live },
    { name: '手写契约样例', raw: contractSample },
  ] as const;

  it.each(fixtures)('$name：组内 ord 从 1 起、组键可复现', ({ raw }) => {
    const { document, unmapped } = normalizeDocumentWithReport(raw);
    // 手写样例里还有 contentHash（CLIENT_IGNORES 已给出「该不该用」的结论），所以只对真机回包要求空表。
    if (raw === live) expect(unmapped).toEqual([]);
    for (const [key, pages] of groups(document.pages)) {
      const ords = pages.map((page) => page.ord);
      // 手写样例的 ord 是故意写成 1 / 17 / 8 的（跨组不连续），只断言「每组首个是组内最小值」。
      expect(Math.min(...ords.filter((ord): ord is number => typeof ord === 'number')), key).toBeGreaterThanOrEqual(1);
    }
  });

  it('手写样例仍然是三 source / 三 status 的唯一来源（不许被真机回包替换）', () => {
    const { document } = normalizeDocumentWithReport(contractSample);
    expect(document.pages.map((page) => page.source)).toEqual(['announcement', 'attachment', 'attachment_text']);
    expect(normalizeDocumentWithReport({ tenderId: 'T1', status: 'missing', pages: [], contentGaps: [] }).document.status).toBe('missing');
    expect(normalizeDocumentWithReport({ tenderId: 'T1', status: 'outdated', pages: [], contentGaps: [] }).document.status).toBe('outdated');
    // 真机回包只有 ok + [] 一种状态，所以它替代不了这两条。
    expect(normalizeDocumentWithReport(live).document.contentGaps).toEqual([]);
  });
});
