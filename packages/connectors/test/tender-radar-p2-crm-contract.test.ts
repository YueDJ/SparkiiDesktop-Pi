import { describe, expect, it } from 'vitest';
import {
  TenderRadarClient,
  TenderRadarError,
  normalizeAccountConflictCurrent,
  normalizeAccountList,
  normalizeAccountObject,
  normalizeContact,
  normalizeContactConflictCurrent,
  normalizeContactList,
  normalizeContactWriteResult,
  normalizeOpportunityConflictCurrent,
  normalizeOpportunityDetail,
  normalizeOpportunityList,
  normalizeOpportunityWriteResult,
  normalizeTender,
  normalizeTenderList,
  normalizeTimelineItem,
  type TenderRadarTransport,
  type TenderRadarTransportRequest,
  type TenderRadarTransportResponse,
} from '../src/tender-radar/index.js';
import { normalizeSource } from '../../../apps/desktop/shared/bid-project/project-store.js';

function ok<T>(data: T, status = 200, headers: Record<string, string> = {}): TenderRadarTransportResponse<T> {
  return { status, headers: { 'content-type': 'application/json', ...headers }, data };
}
function harness(handler: (request: TenderRadarTransportRequest) => Promise<TenderRadarTransportResponse<unknown>>) {
  const requests: TenderRadarTransportRequest[] = [];
  const transport: TenderRadarTransport = {
    request: async <T>(input: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> => {
      requests.push(input);
      return await handler(input) as TenderRadarTransportResponse<T>;
    },
    subscribe: () => (async function* () {})() as AsyncIterable<never>,
  };
  const client = new TenderRadarClient({ transport, generateIdempotencyKey: () => 'generated-key', retryDelayMs: 1 });
  return { client, requests };
}
async function caught(promise: Promise<unknown>): Promise<TenderRadarError> {
  try { await promise; throw new Error('expected rejection'); }
  catch (error) {
    expect(error).toBeInstanceOf(TenderRadarError);
    return error as TenderRadarError;
  }
}

const LIST_ITEM = {
  id: 'opp_1', opportunityId: 'opp_1', primaryTenderId: 'tender_1', tenderId: 'tender_1',
  title: '智慧城市', stage: 'following', paused: true, status: 'paused', archiveState: 'active',
  ownerId: null, ownerName: null, accountId: 'acc_1', accountName: '某客户',
  accountMatch: 'exact_name', creditCodeMissing: true, tenderCount: 1, revision: 501,
  updatedAt: '2026-12-24T18:00:00+08:00',
  pendingDuplicate: true, counts: { total: 1 },
};

const DETAIL = {
  ...LIST_ITEM,
  stageChangedAt: null, archivedAt: null, archiveReason: 'manual', archiveOverride: false,
  account: { id: 'acc_1', name: '某客户', creditCode: null, revision: 12 },
  contacts: [
    { id: 'ct_1', accountId: 'acc_1', name: '李四', title: null, phone: null, email: null, wechat: null, isPrimary: false, note: null, revision: 13, createdAt: '2026-12-24T19:00:00+08:00', updatedAt: '2026-12-24T19:00:00+08:00', is_primary: true },
  ],
  tenders: [
    { id: 'tender_1', title: '智慧城市', isPrimary: true, archiveState: 'active', stage: 'following', paused: true, revision: 501, buyer: 'hidden', deadline: 'hidden', contentVersion: 9 },
  ],
  estimatedAmount: null,
  allowedNextStages: ['bidding', 'bogus', 'bidding'], adminRollbackStages: ['lead'],
  createdAt: '2026-12-01T09:00:00+08:00', updatedAt: '2026-12-24T18:00:00+08:00',
  timeline: [{ id: 'audit-1', kind: 'stage_changed' }],
};

const WRITE_RESULT = {
  id: 'opp_1', opportunityId: 'opp_1', tenderId: 'tender_1', revision: 502,
  contentVersion: 1, attachmentsVersion: 2, archiveState: 'archived', archivedAt: '2026-12-24T20:00:00+08:00',
  archiveReason: 'manual_abandoned', stage: 'following', paused: false, status: 'following',
  allowedNextStages: ['won', 'lost'], adminRollbackStages: [],
  ownerId: null, ownerName: null, accountId: null, accountMatch: null, creditCodeMissing: false,
  title: '智慧城市', updatedAt: '2026-12-24T20:00:00+08:00',
  archiveOverride: true,
};

const OPPORTUNITY_CURRENT = {
  id: 'opp_1', opportunityId: 'opp_1', tenderId: 'tender_1', revision: 502, archiveState: 'archived',
  archivedAt: '2026-12-24T20:00:00+08:00', archiveReason: 'manual', stage: 'following', paused: true, status: 'paused',
  ownerId: 'u1', ownerName: '张三', accountId: null, accountMatch: null, creditCodeMissing: false,
  allowedNextStages: ['won', 'lost', 'bad'], adminRollbackStages: [], updatedAt: '2026-12-24T20:00:00+08:00',
};

const ACCOUNT = {
  id: 'acc_1', name: '某客户', creditCode: null, creditCodeMissing: true, revision: 12,
  aliases: [{ id: 'al_1', alias: '某客户别名' }, { id: 'bad' }],
  createdAt: '2026-12-01T09:00:00+08:00', updatedAt: '2026-12-24T17:30:00+08:00',
  normalized_name: 'must-not-leak', accountMatch: 'exact_name', pendingDuplicate: true, opportunities: [],
};
const ACCOUNT_ITEM = {
  id: 'acc_1', name: '某客户', creditCode: null, creditCodeMissing: true, aliasCount: 2,
  opportunityCount: 0, revision: 12, updatedAt: '2026-12-24T17:30:00+08:00',
  pendingDuplicate: true, accountMatch: 'exact_name', normalized_name: 'x',
};
const CONTACT = {
  id: 'ct_1', accountId: 'acc_1', name: '李四', title: '采购经理', phone: '13800000000',
  email: null, wechat: null, isPrimary: true, note: null, revision: 13,
  createdAt: '2026-12-24T19:00:00+08:00', updatedAt: '2026-12-24T19:00:00+08:00',
  is_primary: false,
};

describe('P2 CRM-A contract · opportunities read/write (contract v1.3)', () => {
  it('listOpportunities sends exact whitelisted query and trims q; invalid q/accountId/mine rejected locally with zero requests', async () => {
    const { client, requests } = harness(async () => ok({ items: [LIST_ITEM], page: { hasMore: false, total: 9 }, counts: { total: 9 } }));
    const page = await client.listOpportunities({ scope: 'active', stage: 'following', accountId: 'acc_1', q: '  智慧城市  ', mine: 1, limit: 20 });
    expect(requests[0]?.query).toEqual({ scope: 'active', stage: 'following', accountId: 'acc_1', q: '智慧城市', mine: 1, limit: 20 });
    expect(page.page).toEqual({ hasMore: false });
    expect(page).not.toHaveProperty('counts');
    expect(page.items[0]).toMatchObject({ id: 'opp_1', opportunityId: 'opp_1', primaryTenderId: 'tender_1', accountName: '某客户', tenderCount: 1 });
    expect(page.items[0]).not.toHaveProperty('pendingDuplicate');
    expect(page.items[0]).not.toHaveProperty('allowedNextStages');
    expect(page.items[0]).not.toHaveProperty('counts');
    // cursor omitted when empty; multi stage passes comma list
    await client.listOpportunities({ scope: 'all', stage: 'following,bidding', cursor: '' });
    expect(requests[1]?.query).toEqual({ scope: 'all', stage: 'following,bidding' });
    // Local blocks: zero extra HTTP requests.
    const before = requests.length;
    expect((await caught(client.listOpportunities({ q: '  ' + 'a'.repeat(129) }))).code).toBe('VALIDATION_ERROR');
    expect((await caught(client.listOpportunities({ accountId: '   ' }))).code).toBe('VALIDATION_ERROR');
    expect((await caught(client.listOpportunities({ accountId: 'a'.repeat(65) }))).code).toBe('VALIDATION_ERROR');
    expect((await caught(client.listOpportunities({ mine: 2 as never }))).code).toBe('VALIDATION_ERROR');
    expect((await caught(client.listOpportunities({ limit: 0 }))).code).toBe('VALIDATION_ERROR');
    expect(requests.length).toBe(before);
  });

  it('normalizeOpportunityList handles array defense/accountId null and never fabricates tenderCount', () => {
    const list = normalizeOpportunityList([{ ...LIST_ITEM, accountId: null, accountName: 'should-clear' }]);
    expect(list.page).toEqual({ hasMore: false });
    expect(list.items[0]?.accountId).toBeNull();
    expect(list.items[0]?.accountName).toBeNull();
    expect(list.items[0]?.ownerId).toBeNull();
    const missingCount = normalizeOpportunityList({ items: [{ ...LIST_ITEM, tenderCount: undefined }], page: { hasMore: false } });
    expect(missingCount.items[0]).not.toHaveProperty('tenderCount');
  });

  it('getOpportunity parses fixed fields, ignores timeline, normalizes legacy archiveReason and account soft-delete projection', async () => {
    const { client, requests } = harness(async () => ok(DETAIL));
    const detail = await client.getOpportunity('opp_1');
    expect(requests[0]?.method).toBe('GET');
    expect(requests[0]?.path).toBe('/v1/opportunities/opp_1');
    expect(detail.archiveReason).toBe('admin');
    expect(detail.allowedNextStages).toEqual(['bidding']);
    expect(detail.adminRollbackStages).toEqual(['lead']);
    expect(detail.tenders[0]).toEqual({ id: 'tender_1', title: '智慧城市', isPrimary: true, archiveState: 'active', stage: 'following', paused: true, revision: 501 });
    expect(detail.contacts[0]?.isPrimary).toBe(false);
    expect(detail.contacts[0]).not.toHaveProperty('is_primary');
    expect(detail).not.toHaveProperty('timeline');
    const projected = normalizeOpportunityDetail({
      ...DETAIL, accountId: null, accountName: null, account: null, accountMatch: null, creditCodeMissing: false, contacts: [],
    });
    expect(projected.accountId).toBeNull();
    expect(projected.account).toBeNull();
    expect(projected.accountName).toBeNull();
    expect(projected.contacts).toEqual([]);
  });

  it('getOpportunityTimeline returns top-level array with audit ids, payload fields, legacy manual->admin, fixed titles and unknown title dropped', async () => {
    const events = [
      { id: 'audit-1', kind: 'stage_changed', occurredAt: '2026-12-24T18:00:00+08:00', title: '阶段变更', edited: false, visibility: 'team', payload: { from: 'lead', to: 'following', pausedFrom: false, pausedTo: false, rollback: false, tenderness: 'x', tenderId: 't_1' } },
      { id: 'audit-2', kind: 'opportunity_archived', occurredAt: '2026-12-24T17:00:00+08:00', title: '商机归档', edited: false, visibility: 'team', payload: { reason: 'manual', previousStage: 'following', archiveStateBefore: 'archived', archiveStateAfter: 'archived', tenderId: 't_1' } },
      { id: 'audit-3', kind: 'opportunity_unarchived', occurredAt: '2026-12-24T16:00:00+08:00', title: '商机恢复', edited: false, visibility: 'team', payload: { previousReason: null, stage: 'following', tenderId: 't_1' } },
      { id: 'audit-4', kind: 'account_linked', occurredAt: '2026-12-24T15:00:00+08:00', title: '关联客户', edited: false, visibility: 'team', payload: { accountId: 'acc_1', accountMatch: 'exact_name', creditCodeMissing: true, previousAccountId: 'acc_0', extra: 1 } },
      { id: 'audit-5', kind: 'stage_changed', occurredAt: '2026-12-24T14:00:00+08:00', title: '  ', edited: false, visibility: 'team', payload: { from: 'following', to: 'following', pausedFrom: false, pausedTo: true, rollback: true, note: 'note', tenderId: 't_1' } },
      { id: 'audit-6', kind: 'mystery-kind', occurredAt: '2026-12-24T13:00:00+08:00', title: '未来事件', edited: false, visibility: 'team' },
    ];
    const { client } = harness(async () => ok(events));
    const timeline = await client.getOpportunityTimeline('opp_1');
    expect(Array.isArray(timeline)).toBe(true);
    expect(timeline.map((event) => event.id)).toEqual(['audit-1', 'audit-2', 'audit-3', 'audit-4', 'audit-5', 'audit-6']);
    expect(timeline[0]?.payload).toEqual({ from: 'lead', to: 'following', pausedFrom: false, pausedTo: false, rollback: false, tenderId: 't_1' });
    expect(timeline[1]?.payload).toMatchObject({ reason: 'admin', archiveStateBefore: 'archived', archiveStateAfter: 'archived' });
    expect(timeline[2]?.payload).toEqual({ previousReason: null, stage: 'following', tenderId: 't_1' });
    expect(timeline[3]?.payload).toEqual({ accountId: 'acc_1', accountMatch: 'exact_name', creditCodeMissing: true, previousAccountId: 'acc_0' });
    expect(timeline[4]?.title).toBe('阶段回退');
    expect(timeline[5]?.title).toBe('其他动态');
    expect(JSON.stringify(timeline)).not.toContain('未来事件');
    expect(normalizeTimelineItem(null)).toBeNull();
  });

  it('write methods: PUT stage with exact headers/body, POST archive, no unarchive client', async () => {
    const { client, requests } = harness(async () => ok(WRITE_RESULT));
    const result = await client.updateOpportunityStage('opp_1', { stage: 'following', note: 'note', revision: 9, ifMatch: 'x', is_primary: true } as never, { ifMatch: 'W/"501"', idempotencyKey: 'key-1' });
    expect(requests[0]).toMatchObject({ method: 'PUT', path: '/v1/opportunities/opp_1/stage', json: { stage: 'following', note: 'note' }, idempotencyKey: 'key-1' });
    expect(requests[0]?.headers?.['If-Match']).toBe('W/"501"');
    expect(result.revision).toBe(502);
    expect(result.archiveReason).toBe('manual_abandoned');
    expect(result).not.toHaveProperty('archiveOverride');
    expect(Object.keys(result).sort()).toEqual([
      'accountId', 'accountMatch', 'adminRollbackStages', 'allowedNextStages', 'archiveReason', 'archiveState',
      'archivedAt', 'attachmentsVersion', 'contentVersion', 'creditCodeMissing', 'id', 'opportunityId', 'ownerId',
      'ownerName', 'paused', 'revision', 'stage', 'status', 'tenderId', 'title', 'updatedAt',
    ].sort());
    await client.archiveOpportunity('opp_1', { reason: 'manual_abandoned' }, { ifMatch: 'W/"501"', idempotencyKey: 'key-2' });
    expect(requests[1]).toMatchObject({ method: 'POST', path: '/v1/opportunities/opp_1/archive', json: { reason: 'manual_abandoned' } });
    expect((client as unknown as Record<string, unknown>).unarchiveOpportunity).toBeUndefined();
    expect((client as unknown as Record<string, unknown>).deleteContact).toBeUndefined();
    const missingKey = await caught(client.updateOpportunityStage('opp_1', { stage: 'following' }, undefined as never));
    expect(missingKey.code).toBe('VALIDATION_ERROR');
    expect(requests.length).toBe(2);
  });

  it('error envelopes: four current shapes, STAGE_TRANSITION_INVALID top-level allowedNextStages, ACCOUNT_CONFLICT preserved, 422 no current', async () => {
    const err = (body: unknown, status: number) => harness(async () => ok({ error: body }, status));
    const opportunity = await caught(err({ code: 'REVISION_CONFLICT', message: '商机已被更新', current: OPPORTUNITY_CURRENT }, 409).client.getOpportunity('opp_1'));
    expect(opportunity.code).toBe('REVISION_CONFLICT');
    expect(opportunity.opportunityCurrent).toMatchObject({ id: 'opp_1', revision: 502, archiveReason: 'admin', allowedNextStages: ['won', 'lost'], paused: true });
    expect(opportunity.current).toBeUndefined();
    const transition = await caught(err({ code: 'STAGE_TRANSITION_INVALID', message: 'stage transition is not allowed', current: OPPORTUNITY_CURRENT, allowedNextStages: ['bidding', 'bad', 'bidding'] }, 409).client.updateOpportunityStage('opp_1', { stage: 'won' }, { ifMatch: 'W/"501"', idempotencyKey: 'k' }));
    expect(transition.code).toBe('STAGE_TRANSITION_INVALID');
    expect(transition.allowedNextStages).toEqual(['bidding']);
    expect(transition.message).not.toContain('bidding');
    expect(transition.opportunityCurrent?.revision).toBe(502);
    const paused = await caught(err({ code: 'PAUSED_REQUIRES_FOLLOWING', message: 'paused is only allowed when stage is following' }, 422).client.updateOpportunityStage('opp_1', { stage: 'lead', paused: true }, { ifMatch: 'W/"501"', idempotencyKey: 'k' }));
    expect(paused.code).toBe('PAUSED_REQUIRES_FOLLOWING');
    expect(paused.opportunityCurrent).toBeUndefined();
    const account = await caught(err({ code: 'REVISION_CONFLICT', message: '资源已被更新', current: { id: 'acc_1', name: '某客户', creditCode: null, revision: 12, updatedAt: '2026-12-24T17:30:00+08:00' } }, 409).client.getAccount('acc_1'));
    expect(account.accountCurrent).toEqual({ id: 'acc_1', name: '某客户', creditCode: null, revision: 12, updatedAt: '2026-12-24T17:30:00+08:00' });
    expect(account.current).toBeUndefined();
    const contact = await caught(err({ code: 'REVISION_CONFLICT', message: '资源已被更新', current: { id: 'ct_1', accountId: 'acc_1', name: '李四', revision: 13, updatedAt: '2026-12-24T19:00:00+08:00', phone: '13800000000' } }, 409).client.listAccountContacts('acc_1'));
    expect(contact.contactCurrent).toEqual({ id: 'ct_1', accountId: 'acc_1', name: '李四', revision: 13, updatedAt: '2026-12-24T19:00:00+08:00' });
    const accountConflict = await caught(err({ code: 'ACCOUNT_CONFLICT', message: 'account name or credit code already exists', current: { id: 'acc_1' } }, 409).client.listAccounts());
    expect(accountConflict.code).toBe('ACCOUNT_CONFLICT');
    expect(accountConflict.accountCurrent).toBeUndefined();
  });

  it('accounts/contacts normalize + query precheck + additive project source/tender', async () => {
    const { client, requests } = harness(async (request) => {
      if (request.path === '/v1/accounts') return ok({ items: [ACCOUNT_ITEM], page: { hasMore: true, cursor: 'c2', total: 3 } });
      if (request.path === '/v1/accounts/acc_1') return ok(ACCOUNT);
      if (request.path === '/v1/accounts/acc_1/contacts' && request.method === 'GET') return ok({ items: [CONTACT], page: { hasMore: false, cursor: 'ignored' } });
      if (request.path === '/v1/accounts/acc_1/contacts' && request.method === 'POST') return ok(CONTACT, 201);
      if (request.path === '/v1/contacts/ct_1') return ok(CONTACT);
      return ok({});
    });
    const list = await client.listAccounts({ q: '  某公司  ', limit: 20 });
    expect(requests[0]?.query).toEqual({ q: '某公司', limit: 20 });
    expect(list.page).toEqual({ hasMore: true, cursor: 'c2' });
    expect(list.items[0]).toEqual({ id: 'acc_1', name: '某客户', creditCode: null, creditCodeMissing: true, aliasCount: 2, opportunityCount: 0, revision: 12, updatedAt: '2026-12-24T17:30:00+08:00' });
    expect(list.items[0]).not.toHaveProperty('accountMatch');
    expect(list.items[0]).not.toHaveProperty('pendingDuplicate');
    const before = requests.length;
    expect((await caught(client.listAccounts({ q: 'a'.repeat(129) }))).code).toBe('VALIDATION_ERROR');
    expect(requests.length).toBe(before);
    const account = await client.getAccount('acc_1');
    expect(account).toMatchObject({ id: 'acc_1', creditCodeMissing: true, aliases: [{ id: 'al_1', alias: '某客户别名' }] });
    expect(account).not.toHaveProperty('normalized_name');
    expect(account).not.toHaveProperty('accountMatch');
    expect(account).not.toHaveProperty('aliasCount');
    const contacts = await client.listAccountContacts('acc_1');
    expect(requests.at(-1)?.query).toEqual({ limit: 50 });
    expect(contacts.page).toEqual({ hasMore: false });
    expect(contacts.items[0]).toMatchObject({ isPrimary: true, email: null, title: '采购经理' });
    await client.listAccountContacts('acc_1', { cursor: 'c2' });
    expect(requests.at(-1)?.query).toEqual({ limit: 50, cursor: 'c2' });
    const created = await client.createAccountContact('acc_1', { name: '李四', title: '采购经理', isPrimary: true, is_primary: true } as never, { ifMatch: 'W/"12"', idempotencyKey: 'contact-key' });
    expect(requests.at(-1)).toMatchObject({ method: 'POST', path: '/v1/accounts/acc_1/contacts', json: { name: '李四', title: '采购经理', isPrimary: true }, idempotencyKey: 'contact-key' });
    expect(requests.at(-1)?.headers?.['If-Match']).toBe('W/"12"');
    expect(created.name).toBe('李四');
    const patched = await client.updateContact('ct_1', { name: '李四', title: null, phone: '' }, { ifMatch: 'W/"13"', idempotencyKey: 'patch-key' });
    expect(requests.at(-1)).toMatchObject({ method: 'PATCH', path: '/v1/contacts/ct_1', json: { name: '李四', title: null, phone: '' } });
    expect(patched.id).toBe('ct_1');
    // Account list omits cursor when empty, detail/contact normalizers strip extras.
    expect(normalizeAccountList(ACCOUNT_ITEM as never)).toEqual({ items: [], page: { hasMore: false } });
    expect(normalizeAccountObject(ACCOUNT)).not.toHaveProperty('opportunities');
    expect(normalizeContact({ ...CONTACT, is_primary: true })).toMatchObject({ isPrimary: true });
    // Platform fields are displayed verbatim (no extra trim); blank stays null; missing contact write result is not fabricated.
    expect(normalizeContact({ ...CONTACT, phone: '  13800000000  ', title: '   ', email: '' })).toMatchObject({ phone: '  13800000000  ', title: null, email: null });
    expect(normalizeContactWriteResult({ id: 'ct_missing_account' })).toBeNull();
    // Missing write-result keys are omitted instead of fabricated as 0/empty.
    const partialWrite = normalizeOpportunityWriteResult({ id: 'opp_1', opportunityId: 'opp_1' });
    expect(partialWrite).not.toHaveProperty('revision');
    expect(partialWrite).not.toHaveProperty('contentVersion');
    expect(partialWrite).not.toHaveProperty('attachmentsVersion');
    expect(partialWrite).not.toHaveProperty('stage');
    expect(normalizeContactList({ items: [CONTACT], page: { hasMore: false, cursor: 'ignored' } }).page).toEqual({ hasMore: false });
    // Errors current normalizers keep shape separation.
    expect(normalizeAccountConflictCurrent({ id: 'acc_1', name: 'x', creditCode: null, revision: 1, updatedAt: 't' })).toBeDefined();
    expect(normalizeContactConflictCurrent({ id: 'ct_1', accountId: 'acc_1', name: 'x', revision: 1, updatedAt: 't' })).toBeDefined();
    expect(normalizeOpportunityConflictCurrent(OPPORTUNITY_CURRENT)?.archiveReason).toBe('admin');
  });

  it('ProjectSource opportunityId round-trip (old projects untouched) and tender additive list/detail split', () => {
    const source = normalizeSource({ kind: 'tender-radar', targetTenderId: 't_1', importedAt: 5, opportunityId: '  opp_1  ', accountId: 'acc_1' });
    expect(source).toMatchObject({ targetTenderId: 't_1', opportunityId: 'opp_1', accountId: 'acc_1' });
    expect(normalizeSource({ kind: 'tender-radar', targetTenderId: 't_1', importedAt: 5 })).not.toHaveProperty('opportunityId');
    expect(normalizeSource({ kind: 'tender-radar', targetTenderId: 't_1', importedAt: 5, opportunityId: '   ' })).not.toHaveProperty('opportunityId');
    const listRow = normalizeTenderList({
      items: [{ id: 't_1', title: 't', opportunityId: 'opp_1', stage: 'following', paused: true, allowedNextStages: ['bidding'], accountId: 'acc_1', accountMatch: 'created', creditCodeMissing: true }],
    })[0]!;
    expect(listRow).toMatchObject({ opportunityId: 'opp_1', stage: 'following', paused: true });
    expect(listRow).not.toHaveProperty('allowedNextStages');
    expect(listRow).not.toHaveProperty('accountId');
    const detail = normalizeTender({ id: 't_1', title: 't', opportunityId: 'opp_1', stage: 'bidding', paused: false, allowedNextStages: ['submitted'], adminRollbackStages: ['lead'], accountId: null, accountMatch: null, creditCodeMissing: false });
    expect(detail).toMatchObject({ opportunityId: 'opp_1', stage: 'bidding', allowedNextStages: ['submitted'], accountId: null, accountMatch: null });
  });
});
