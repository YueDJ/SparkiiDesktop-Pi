/**
 * `/v1/tenders/:id/similar` 的客户端契约：
 *   - 只请求 `kind=award`：搜索型同类（`kind=tender`）没有 UI 入口，也就不拉回来；
 *   - `basis` 三态解码：**缺失**(老服务端) → `undefined`、`[]`(平台确认没命中) → `[]`、有值 → `{key,band,fit?}`；
 *   - 未知 key 丢掉（不发明维度名），未知 band 保留（渲染层走中性词）；`fit` 只做诊断，不参与任何计算；
 *   - 数组顺序 = 服务端顺序，客户端不排序（`similar.go` 已经在服务端排好）。
 */
import { describe, expect, it } from 'vitest';
import {
  TenderRadarClient,
  createTenderRadarMockTransport,
  normalizeSimilarCase,
  normalizeSimilarCases,
  type TenderRadarTransport,
  type TenderRadarTransportRequest,
  type TenderRadarTransportResponse,
} from '../src/index.js';

function ok<T>(data: T, status = 200): TenderRadarTransportResponse<T> {
  return { status, headers: { 'content-type': 'application/json' }, data };
}

function harness(handler: (request: TenderRadarTransportRequest) => Promise<TenderRadarTransportResponse<unknown>>) {
  const requests: TenderRadarTransportRequest[] = [];
  const request = async <T>(input: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> => {
    requests.push(input);
    return await handler(input) as TenderRadarTransportResponse<T>;
  };
  const transport = {
    request: <T>(input: TenderRadarTransportRequest) => request(input),
    subscribe: async function* () { yield { data: {} }; },
  } as TenderRadarTransport;
  const client = new TenderRadarClient({ transport, retryDelayMs: 1 });
  return { client, requests };
}

describe('similar awards · request shape', () => {
  it('asks the platform for award rows only, one page of 20', async () => {
    const { client, requests } = harness(async () => ok({ items: [], page: { hasMore: false, total: 0 } }));

    expect(await client.getSimilarCases('T-1')).toEqual([]);

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: 'GET', path: '/v1/tenders/T-1/similar' });
    expect(requests[0].query).toEqual({ kind: 'award', limit: 20 });
    // 搜索型同类没有入口，就不该出现在参数里（服务端不该白干这份活）。
    expect(requests[0].query).not.toHaveProperty('kind', 'tender');
  });

  it('passes the cursor through instead of re-requesting the first page', async () => {
    const { client, requests } = harness(async () => ok({ items: [], page: { hasMore: false, total: 20, cursor: 'p2' } }));

    await client.getSimilarCases('T-1', { cursor: 'p2', limit: 5 });

    expect(requests[0].query).toEqual({ kind: 'award', limit: 5, cursor: 'p2' });
  });

  it('keeps the server order instead of sorting by similarity', async () => {
    const { client } = harness(async () => ok({
      // 刻意让 similarity 升序、awardedAt 降序：任何客户端排序都会改掉这个顺序。
      items: [
        { id: 'low', kind: 'award', title: '低分新标', similarity: 0.4, summary: '', awardedAt: '2026-01-01T00:00:00Z' },
        { id: 'mid', kind: 'award', title: '中分旧标', similarity: 0.6, summary: '', awardedAt: '2024-01-01T00:00:00Z' },
      ],
      page: { hasMore: false, total: 2 },
    }));

    expect((await client.getSimilarCases('T-1')).map((row) => row.id)).toEqual(['low', 'mid']);
  });
});

describe('similar awards · basis decoding', () => {
  const decode = (basis: unknown) => normalizeSimilarCase({
    id: 'c1', kind: 'award', title: '同类中标', similarity: 0.8, summary: '', basis,
  });

  it('keeps key/band/fit as the platform sends them', () => {
    const row = decode([
      { key: 'category', band: 'same_family', fit: 1 },
      { key: 'region', band: 'same_province', fit: 0.6 },
      { key: 'amount', band: 'far', fit: 0.3 },
    ]);
    expect(row?.basis).toEqual([
      { key: 'category', band: 'same_family', fit: 1 },
      { key: 'region', band: 'same_province', fit: 0.6 },
      { key: 'amount', band: 'far', fit: 0.3 },
    ]);
  });

  it('distinguishes a missing basis from an empty one', () => {
    // 缺失 = 老服务端没给（我们不知道）；`[]` = 平台说没有任何维度命中。
    expect(normalizeSimilarCase({ id: 'c1', kind: 'award', title: 'x', similarity: 1, summary: '' })).not.toHaveProperty('basis');
    expect(decode([])?.basis).toEqual([]);
  });

  it('drops an unknown key but keeps an unknown band for the wording table', () => {
    const row = decode([
      { key: 'scale', band: 'huge' },
      { key: 'category', band: 'brand_new_band' },
      { key: 'amount', band: 'close', fit: Number.NaN },
    ]);
    expect(row?.basis).toEqual([
      { key: 'category', band: 'brand_new_band' },
      { key: 'amount', band: 'close' },
    ]);
  });

  it('decodes the page envelope and ignores a non-array basis field', () => {
    const rows = normalizeSimilarCases({
      items: [{ id: 'c1', kind: 'award', title: '同类中标', similarity: 0.8, summary: '', basis: 'category' }],
      page: { hasMore: true, total: 9 },
    });
    expect(rows).toHaveLength(1);
    // 形状不对就当没给：不猜、不把字符串拆成维度。
    expect(rows[0]).not.toHaveProperty('basis');
  });
});

describe('similar awards · demo transport', () => {
  it('answers with award rows in the platform page shape', async () => {
    const client = new TenderRadarClient({ transport: createTenderRadarMockTransport() });
    const rows = await client.getSimilarCases('demo-tender-012');
    expect(rows.map((row) => row.kind)).toEqual(['award']);
    expect(rows[0].basis?.map((entry) => entry.band)).toEqual(['overlap', 'same_province', 'near']);
  });
});

/**
 * `page.total` 是「按相似度序的全部历史条数」：界面要说「共 N 条」。
 * 缺失 = 老服务端没给（`undefined`），**不许**拿已返回的行数充当前——那会把「只拿到一页」
 * 说成「一共就这么些」。回包直接是数组（老形状）时同样没有 `total`。
 */
describe('similar awards · page total', () => {
  it('carries the platform total next to the rows', async () => {
    const { client } = harness(async () => ok({
      items: [{ id: 'c1', kind: 'award', title: '同类中标', similarity: 0.9, summary: '' }],
      page: { cursor: 'bzoyMA', hasMore: true, total: 197 },
    }));

    const page = await client.getSimilarCasesPage('T-1');
    expect(page.items.map((row) => row.id)).toEqual(['c1']);
    expect(page.total).toBe(197);
    expect(page.hasMore).toBe(true);
    expect(page.cursor).toBe('bzoyMA');
  });

  it('leaves the total undefined when the platform does not count the history', async () => {
    const arrayShaped = await new TenderRadarClient({ transport: {
      request: async <_T>() => ok([{ id: 'c1', kind: 'award', title: '老形状', similarity: 0.5, summary: '' }] as unknown as _T),
      subscribe: async function* () { yield { data: {} }; },
    } as TenderRadarTransport }).getSimilarCasesPage('T-1');

    expect(arrayShaped.items).toHaveLength(1);
    // 一页 1 条 ≠ 全部 1 条。
    expect(arrayShaped).not.toHaveProperty('total');
  });

  it('reads a numeric total sent as a string without inventing one', async () => {
    const { client } = harness(async () => ok({ items: [], page: { hasMore: false, total: '37' } }));
    expect((await client.getSimilarCasesPage('T-1')).total).toBe(37);
  });
});
