/**
 * `GET /v1/usage` 的 `dailyAnalysis`（契约 `contract-v1.md` §14.2）。
 *
 * 这一层只做一件事：把平台字段原样解码成数字，**不解释语义**。
 * - `limit = 0` 是合法值（表示不限），不许当成「缺字段」丢掉——否则界面会说不出「不限」；
 * - `resetAt` 可选（老回包没有）；
 * - 部署前的回包整块 `dailyAnalysis` 都不存在：解码后同样不存在，界面据此**不显示次数**。
 *
 * 成员 `/v1/usage` 现在 200（只含 `dailyAnalysis`）；未放行账号仍 403。权限属于界面口径，
 * 不在这里判（`/v1/usage` 的权限本来就不归解码层管）。
 */
import { describe, expect, it } from 'vitest';
import { TenderRadarClient, normalizeUsage, type TenderRadarTransport, type TenderRadarTransportResponse } from '../src/index.js';

function harness(data: unknown) {
  const requests: string[] = [];
  const transport = {
    request: async <T>(request: { path: string }): Promise<TenderRadarTransportResponse<T>> => {
      requests.push(request.path);
      return { status: 200, headers: {}, data } as TenderRadarTransportResponse<T>;
    },
    subscribe: async function* () { yield { data: {} }; },
  } as TenderRadarTransport;
  return { client: new TenderRadarClient({ transport }), requests };
}

const BASE = {
  periodStart: '2026-12-01T00:00:00+08:00',
  periodEnd: '2027-01-01T00:00:00+08:00',
  budget: { amount: 500, currency: 'CNY' },
  used: { amount: 42.5, currency: 'CNY' },
  automaticUsage: { used: 0, limit: 0 },
  perTender: [],
};

describe('usage · dailyAnalysis', () => {
  it('keeps limit=0 as a real value (unlimited) instead of dropping the block', async () => {
    const { client } = harness({
      ...BASE,
      dailyAnalysis: { used: 0, limit: 0, resetAt: '2026-12-15T00:00:00+08:00' },
    });

    const usage = await client.getUsage();
    expect(usage.dailyAnalysis).toEqual({ used: 0, limit: 0, resetAt: '2026-12-15T00:00:00+08:00' });
  });

  it('decodes used/limit and keeps resetAt optional', async () => {
    const { client } = harness({ ...BASE, dailyAnalysis: { used: 5, limit: 5 } });
    expect((await client.getUsage()).dailyAnalysis).toEqual({ used: 5, limit: 5 });
  });

  it('leaves the block absent before the platform ships it', async () => {
    const { client } = harness(BASE);
    const usage = await client.getUsage();
    // 缺失就是缺失：补一个 {used:0,limit:0} 出来界面就会说「不限」，而平台根本没这么说。
    expect(usage).not.toHaveProperty('dailyAnalysis');
  });

  it('drops the block when the numbers are not numbers', () => {
    const usage = normalizeUsage({ ...BASE, dailyAnalysis: { used: 'many', limit: 'lots' } });
    expect(usage).not.toHaveProperty('dailyAnalysis');
    // 其它字段原样透传，解码层不改写不认识的键。
    expect(usage.automaticUsage).toEqual({ used: 0, limit: 0 });
  });
});
