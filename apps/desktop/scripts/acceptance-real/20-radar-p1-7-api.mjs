// Real-machine acceptance for tender-radar P1-7 against a test deployment.
// Credentials are supplied at runtime via --creds-file or env vars; nothing secret is printed or written.
// Test data ids/revisions/audit ids are printed as a sanitized JSON summary so cleanup can be scheduled.
import { readFileSync } from 'node:fs';
import { createPublicKey, randomUUID, publicEncrypt, constants } from 'node:crypto';

const args = process.argv.slice(2);
const credsFileArg = args.indexOf('--creds-file');
// Whitelist-only environment copy: never clone the full process.env into a script object.
const ENV_KEYS = new Set([
  'BASE_URL', 'RADAR_TEST_BASE_URL', 'ALLOW_TEST_HOST',
  'TEST_ADMIN_EMAIL', 'TEST_ADMIN_PASSWORD', 'TEST_ADMIN_ID',
  'TEST_MEMBER_EMAIL', 'TEST_MEMBER_PASSWORD', 'TEST_MEMBER_ID',
  'SAMPLE_ARCHIVED_CLAIMED_BY_MEMBER', 'SAMPLE_ARCHIVED_CLAIMED_BY_ADMIN',
  'SAMPLE_ARCHIVED_UNCLAIMED', 'SAMPLE_WITH_ATTACHMENTS',
]);
const creds = {};
for (const key of ENV_KEYS) {
  if (typeof process.env[key] === 'string') creds[key] = process.env[key];
}
if (credsFileArg >= 0) {
  const file = args[credsFileArg + 1];
  if (!file) throw new Error('missing --creds-file path');
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*?)(?:\s+#.*)?$/.exec(line.trim());
    if (match && ENV_KEYS.has(match[1])) creds[match[1]] = match[2].trim();
  }
}
const base = (creds.RADAR_TEST_BASE_URL || creds.BASE_URL || '').replace(/\/$/, '');
if (!base) throw new Error('BASE_URL missing');
// Hard safety boundary: refuse production and any non-whitelisted host BEFORE login/write requests.
const PROD_HOST = '113.46.158.86';
const ALLOWED_HOSTS = new Set(['1.94.55.61', ...(creds.ALLOW_TEST_HOST ?? '').split(',').map((host) => host.trim()).filter(Boolean)]);
let targetUrl;
try { targetUrl = new URL(base); } catch { throw new Error('BASE_URL is not a valid URL'); }
if (!['http:', 'https:'].includes(targetUrl.protocol)) throw new Error('BASE_URL must be http(s)');
if (targetUrl.hostname === PROD_HOST || !ALLOWED_HOSTS.has(targetUrl.hostname)) {
  console.error(`[radar-p1-7] refusing target host (not a whitelisted test host): ${targetUrl.hostname}`);
  process.exit(3);
}
console.error(`[radar-p1-7] validated test host: ${targetUrl.host}`);
const CONFLICT_KEYS = ['id', 'revision', 'contentVersion', 'attachmentsVersion', 'archiveState', 'archivedAt', 'archiveReason', 'deadline', 'followUpStatus', 'claimedBy', 'title', 'updatedAt', 'deletedAt'].sort();
const checks = [];
const mutations = { annotations: [], feedback: null, archive: [], status: null, claim: null, tenderRevisions: {} };
const attach = (name, pass, detail) => checks.push({ name, pass: Boolean(pass), detail });
const hasLifecycle6 = (body, expectedArchive) => Boolean(body) && typeof body.revision === 'number' && Number.isSafeInteger(body.revision)
  && typeof body.contentVersion === 'number' && typeof body.attachmentsVersion === 'number'
  && (body.archiveState === 'active' || body.archiveState === 'archived')
  && Object.prototype.hasOwnProperty.call(body, 'archivedAt')
  && Object.prototype.hasOwnProperty.call(body, 'archiveReason')
  && (expectedArchive === undefined || body.archiveState === expectedArchive);

async function login(email, password, deviceName) {
  const keyRes = await fetch(base + '/api/v1/client/login/public_key');
  const keyJson = await keyRes.json();
  const pem = keyJson.pem ?? keyJson.data?.pem;
  if (!pem) throw new Error('login public key unavailable');
  const inner = Buffer.from(password, 'utf8').toString('base64');
  const encrypted = publicEncrypt({ key: createPublicKey(pem), padding: constants.RSA_PKCS1_PADDING }, Buffer.from(inner, 'utf8')).toString('base64');
  const res = await fetch(base + '/api/v1/client/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: encrypted, device_name: deviceName, device_id: randomUUID(), client_version: '1.1.0' }),
  });
  const body = await res.json();
  if (body.code !== 0 || !body.data?.token) throw new Error(`login failed code=${body.code}`);
  return { token: body.data.token, userId: body.data.user?.id ?? null };
}

function auth(token) { return { Authorization: `Bearer ${token}` }; }
async function readJson(token, path, headers = {}) {
  const res = await fetch(base + path, { headers: { ...auth(token), ...headers } });
  let body = null;
  const text = await res.text();
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, headers: res.headers, body };
}
async function writeJson(token, method, path, { body, headers = {}, idempotencyKey, ifMatch } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...auth(token), 'content-type': 'application/json',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      ...(ifMatch ? { 'If-Match': ifMatch } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, headers: res.headers, body: json };
}
function errCode(response) { return response.body?.error?.code ?? response.body?.data?.errorCode ?? null; }
function platformCode(response) { return typeof response.body?.code === 'number' ? response.body.code : null; }
function timelineAuditIds(events) {
  return events.filter((event) => typeof event.id === 'string' && event.id.startsWith('audit-')).map((event) => event.id);
}
function decodedCursor(cursor) {
  if (typeof cursor !== 'string') return '';
  try { return Buffer.from(cursor, 'base64').toString('utf8'); } catch { return cursor; }
}
const isOffsetCursor = (cursor) => /^o:\d+$/.test(decodedCursor(cursor));

try {
  const adminLogin = await login(creds.TEST_ADMIN_EMAIL, creds.TEST_ADMIN_PASSWORD, 'p1-7-admin');
  const memberLogin = await login(creds.TEST_MEMBER_EMAIL, creds.TEST_MEMBER_PASSWORD, 'p1-7-member');
  const admin = adminLogin.token;
  const member = memberLogin.token;
  const adminUserId = adminLogin.userId;

  const me = await readJson(admin, '/v1/me');
  const meMember = await readJson(member, '/v1/me');
  const caps = me.body?.capabilities ?? {};
  attach('capabilities all true (admin)', caps.lifecycle === true && caps.delta === true && caps.annotations === true && caps.writeIdempotency === true, caps);
  attach('capabilities all true (member)', meMember.body?.capabilities?.lifecycle === true && meMember.body?.capabilities?.delta === true && meMember.body?.capabilities?.annotations === true && meMember.body?.capabilities?.writeIdempotency === true, meMember.body?.capabilities);

  const SAMPLE_ARCHIVED = creds.SAMPLE_ARCHIVED_CLAIMED_BY_MEMBER;
  const SAMPLE_ATTACH = creds.SAMPLE_WITH_ATTACHMENTS;

  // ── Read paths ──────────────────────────────────────────────────────────
  const activeList = await readJson(admin, '/v1/tenders?limit=5&archiveState=active');
  const activeEtag = activeList.headers.get('etag');
  attach('list active 200 + counts/page/items', activeList.status === 200 && Array.isArray(activeList.body?.items) && activeList.body?.page && activeList.body?.counts, { status: activeList.status, count: activeList.body?.items?.length, etag: Boolean(activeEtag) });
  const firstActive = activeList.body?.items?.[0] ?? {};
  attach('list omits withdrawn annotationCount/claimedByName', Array.isArray(activeList.body?.items) && activeList.body.items.every((item) => !('annotationCount' in item) && !('claimedByName' in item)), { firstKeys: Object.keys(firstActive).filter((k) => /annotation|claimedBy/.test(k)) });
  const active304 = activeEtag ? await readJson(admin, '/v1/tenders?limit=5&archiveState=active', { 'If-None-Match': activeEtag }) : null;
  attach('list ETag conditional -> 304', active304?.status === 304, { status: active304?.status });
  const offsetList = await readJson(admin, '/v1/tenders?limit=5&archiveState=active');
  attach('legacy/offset cursor o:N for active window (opaque base64)', isOffsetCursor(offsetList.body?.page?.cursor), { decodedCursor: decodedCursor(offsetList.body?.page?.cursor) });

  const archivedList = await readJson(admin, '/v1/tenders?limit=10&archiveState=archived');
  attach('list archived 200 all archived + keyset cursor shape', archivedList.status === 200 && Array.isArray(archivedList.body?.items) && archivedList.body.items.length > 0 && archivedList.body.items.every((item) => item.archiveState === 'archived') && !isOffsetCursor(archivedList.body?.page?.cursor), { count: archivedList.body?.items?.length, hasCursor: Boolean(archivedList.body?.page?.cursor), decodedCursor: decodedCursor(archivedList.body?.page?.cursor) });

  const detailActive = await readJson(admin, `/v1/tenders/${SAMPLE_ATTACH}`);
  const detailActiveEtag = detailActive.headers.get('etag');
  const activeBody = detailActive.body ?? {};
  attach('active detail lifecycle fields present', detailActive.status === 200 && typeof activeBody.revision === 'number' && typeof activeBody.contentVersion === 'number' && typeof activeBody.attachmentsVersion === 'number' && activeBody.archiveState === 'active' && 'archivedAt' in activeBody && 'archiveReason' in activeBody, { revision: activeBody.revision, attachmentsVersion: activeBody.attachmentsVersion });
  const detail304 = detailActiveEtag ? await readJson(admin, `/v1/tenders/${SAMPLE_ATTACH}`, { 'If-None-Match': detailActiveEtag }) : null;
  attach('detail ETag conditional -> 304', detail304?.status === 304, { status: detail304?.status });
  const detailArchived = await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}`);
  attach('sample detail read 200 + lifecycle fields', detailArchived.status === 200 && typeof detailArchived.body?.revision === 'number' && hasLifecycle6(detailArchived.body), { revision: detailArchived.body?.revision, archiveState: detailArchived.body?.archiveState, archiveOverride: detailArchived.body?.archiveOverride });

  const timeline0 = await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}/timeline`);
  attach('timeline top-level array', timeline0.status === 200 && Array.isArray(timeline0.body), { len: Array.isArray(timeline0.body) ? timeline0.body.length : null, kinds: Array.isArray(timeline0.body) ? [...new Set(timeline0.body.map((event) => event.kind))] : [] });

  const document = await readJson(admin, `/v1/tenders/${SAMPLE_ATTACH}/document`);
  attach('document status ok + pages', document.status === 200 && document.body?.status === 'ok' && document.body?.pages?.length > 0, { pages: document.body?.pages?.length, sources: [...new Set((document.body?.pages ?? []).map((page) => page.source))] });

  const attId = activeBody.attachments?.[0]?.id;
  const attRes = attId ? await fetch(base + `/v1/tenders/${SAMPLE_ATTACH}/attachments/${attId}`, { headers: auth(admin) }) : null;
  const attBytes = attRes ? new Uint8Array(await attRes.arrayBuffer()).length : 0;
  attach('attachment bytes GET', Boolean(attRes) && attRes.status === 200 && attBytes > 0, { status: attRes?.status, bytes: attBytes });

  const annList0 = await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}/annotations?limit=100`);
  attach('annotations list shape', annList0.status === 200 && Array.isArray(annList0.body?.items) && annList0.body?.page, { status: annList0.status, items: annList0.body?.items?.length });

  const searchQ = await readJson(admin, '/v1/tenders?q=' + encodeURIComponent('吉林大学') + '&limit=10&archiveState=all');
  attach('search q(title) 200', searchQ.status === 200 && Array.isArray(searchQ.body?.items) && searchQ.body.items.every((item) => item.title.includes('吉林大学')), { count: searchQ.body?.items?.length });
  const searchBuyer = await readJson(admin, '/v1/tenders?buyer=' + encodeURIComponent('吉林大学第一医院') + '&limit=10&archiveState=all');
  attach('search buyer 200 + filtered', searchBuyer.status === 200 && searchBuyer.body?.items?.every((item) => item.buyer === '吉林大学第一医院'), { count: searchBuyer.body?.items?.length });
  const searchDates = await readJson(admin, '/v1/tenders?deadlineFrom=2020-01-01&deadlineTo=2030-12-31&limit=10&archiveState=all');
  attach('search deadlineFrom/To YYYY-MM-DD 200', searchDates.status === 200 && Array.isArray(searchDates.body?.items), { count: searchDates.body?.items?.length });
  const searchKeyset = await readJson(admin, '/v1/tenders?archiveState=archived&limit=2');
  attach('keyset cursor not offset o:N', searchKeyset.status === 200 && !isOffsetCursor(searchKeyset.body?.page?.cursor), { status: searchKeyset.status, hasCursor: Boolean(searchKeyset.body?.page?.cursor), decodedCursor: decodedCursor(searchKeyset.body?.page?.cursor) });

  // Delta first full pagination (read-only). Pagination token is passed as `since` (contract §6.1).
  // Every failure path (non-200, missing nextCursor, >12 pages, exception) records a failed check.
  let deltaPages = 0;
  let deltaSince = null;
  const deltaItems = [];
  let deltaRemoved = 0;
  let deltaFirstHasToken = false;
  let deltaLastHasToken = false;
  let deltaDone = false;
  let deltaFailure = null;
  try {
    while (!deltaDone && !deltaFailure && deltaPages < 12) {
      const query = new URLSearchParams({ limit: '100', archiveState: 'active', includeReject: '0' });
      if (deltaSince) query.set('since', deltaSince);
      const page = await readJson(admin, '/v1/tenders/delta?' + query.toString());
      if (page.status !== 200) {
        deltaFailure = { status: page.status, code: errCode(page) };
        break;
      }
      deltaPages += 1;
      if (deltaPages === 1) deltaFirstHasToken = typeof page.body?.syncToken === 'string' && page.body.syncToken.length > 0;
      deltaItems.push(...(page.body?.items ?? []));
      deltaRemoved += page.body?.removed?.length ?? 0;
      if (page.body?.hasMore === true) {
        const nextCursor = page.body?.nextCursor;
        if (typeof nextCursor !== 'string' || !nextCursor) {
          deltaFailure = { reason: 'hasMore=true without nextCursor', pages: deltaPages };
          break;
        }
        deltaSince = nextCursor;
        continue;
      }
      deltaLastHasToken = typeof page.body?.syncToken === 'string' && page.body.syncToken.length > 0;
      deltaDone = true;
    }
    if (!deltaDone && !deltaFailure) deltaFailure = { reason: 'delta exceeded 12 pages', pages: deltaPages };
  } catch (error) {
    deltaFailure = { reason: 'exception', message: error instanceof Error ? error.message : String(error) };
  }
  const deltaUnique = new Set(deltaItems.map((item) => item.id)).size;
  const activeTotal = typeof activeList.body?.page?.total === 'number' ? activeList.body.page.total : null;
  attach('delta first full multi-page + token only at end', deltaDone && !deltaFailure
    && deltaPages >= 2
    && deltaItems.length > 0 && deltaUnique === deltaItems.length
    && deltaRemoved === 0
    && !deltaFirstHasToken && deltaLastHasToken
    && activeTotal !== null && deltaUnique === activeTotal, {
    pages: deltaPages, items: deltaItems.length, unique: deltaUnique, removed: deltaRemoved,
    firstHasToken: deltaFirstHasToken, lastHasToken: deltaLastHasToken, activeTotal,
    ...(deltaFailure ? { failure: deltaFailure } : {}),
  });

  const newsLegacy = await readJson(admin, '/v1/news');
  const newsPage = await readJson(admin, '/v1/news?limit=5');
  attach('news legacy array vs parameterized page', newsLegacy.status === 200 && Array.isArray(newsLegacy.body) && newsPage.status === 200 && Array.isArray(newsPage.body?.items), { legacy: Array.isArray(newsLegacy.body) ? newsLegacy.body.length : null, page: newsPage.body?.items?.length });

  // ── Write paths on archived sample ──────────────────────────────────────
  const ts = Date.now();
  let preDetail = await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}`);
  const initialSample = { revision: preDetail.body?.revision, archiveState: preDetail.body?.archiveState };
  // Always execute the admin archive call (no conditional attach): if the sample is already
  // archived/manual/override=false the endpoint is an idempotent no-op that still returns the 6 fields.
  const preArchive = await writeJson(admin, 'POST', `/api/v1/radar/admin/tenders/${SAMPLE_ARCHIVED}/archive`, { body: {}, ifMatch: `W/"${preDetail.body?.revision}"`, idempotencyKey: `p1-7-pre-archive-${ts}` });
  const preData = preArchive.body?.data ?? {};
  const preArchiveMutation = { id: SAMPLE_ARCHIVED, action: 'pre-archive', beforeRevision: preDetail.body?.revision ?? null, afterRevision: preData.revision ?? null, auditId: null };
  if (typeof preData.revision === 'number' && preData.revision !== preDetail.body?.revision) mutations.archive.push(preArchiveMutation);
  attach('admin archive creates/keeps archived sample state (+6 lifecycle fields)', platformCode(preArchive) === 0 && preData.archiveState === 'archived' && preData.archiveReason === 'manual' && preData.archiveOverride === false && hasLifecycle6(preData, 'archived'), { http: preArchive.status, code: platformCode(preArchive), beforeRevision: preDetail.body?.revision, afterRevision: preData.revision, wasAlreadyArchived: initialSample.archiveState === 'archived' });
  if (initialSample.archiveState !== 'archived') {
    preDetail = await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}`);
    const preArchiveTimeline = await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}/timeline`);
    const preArchiveAudit = (preArchiveTimeline.body ?? []).find((event) => event.kind === 'archived' && typeof event.id === 'string' && event.id.startsWith('audit-'));
    if (preArchiveAudit) preArchiveMutation.auditId = preArchiveAudit.id;
  }
  let rev = preDetail.body?.revision;
  const initialArchived = { id: SAMPLE_ARCHIVED, revision: initialSample.revision, archiveState: initialSample.archiveState, archiveOverride: preDetail.body?.archiveOverride };
  attach('archived detail shape before writes (manual, override=false)', preDetail.status === 200 && preDetail.body?.archiveState === 'archived' && preDetail.body?.archiveReason === 'manual' && preDetail.body?.archiveOverride === false, { revision: rev, archiveOverride: preDetail.body?.archiveOverride });

  const archivedClaim = await writeJson(admin, 'POST', `/v1/tenders/${SAMPLE_ARCHIVED}/claim`, { body: {}, ifMatch: `W/"${rev}"`, idempotencyKey: `p1-7-claim-archived-${ts}` });
  const claimCurrent = archivedClaim.body?.error?.current ?? {};
  const claimCurrentKeys = Object.keys(claimCurrent).sort();
  attach('archived claim -> 409 TENDER_ARCHIVED with exact 13-key current (no claimedByName)', archivedClaim.status === 409 && errCode(archivedClaim) === 'TENDER_ARCHIVED' && claimCurrent.revision === rev && claimCurrentKeys.length === 13 && JSON.stringify(claimCurrentKeys) === JSON.stringify(CONFLICT_KEYS) && !('claimedByName' in claimCurrent), { status: archivedClaim.status, code: errCode(archivedClaim), currentKeys: claimCurrentKeys });

  const adminMissingKey = await writeJson(admin, 'POST', `/api/v1/radar/admin/tenders/${SAMPLE_ARCHIVED}/archive`, { body: {}, ifMatch: `W/"${rev}"` });
  attach('admin archive requires Idempotency-Key', platformCode(adminMissingKey) === 400 && adminMissingKey.body?.data?.errorCode === 'VALIDATION_ERROR', { http: adminMissingKey.status, code: platformCode(adminMissingKey), errorCode: adminMissingKey.body?.data?.errorCode });
  const adminMissingIfMatch = await writeJson(admin, 'POST', `/api/v1/radar/admin/tenders/${SAMPLE_ARCHIVED}/archive`, { body: {}, idempotencyKey: `p1-7-missing-ifmatch-${ts}` });
  attach('admin archive requires If-Match', platformCode(adminMissingIfMatch) === 400 && adminMissingIfMatch.body?.data?.errorCode === 'PRECONDITION_REQUIRED', { http: adminMissingIfMatch.status, code: platformCode(adminMissingIfMatch), errorCode: adminMissingIfMatch.body?.data?.errorCode });

  const annCreateKey = `p1-7-ann-create-${ts}`;
  const annBody = `P1-7 真机验收批注 ${ts}`;
  const annCreate = await writeJson(admin, 'POST', `/v1/tenders/${SAMPLE_ARCHIVED}/annotations`, { body: { body: annBody, visibility: 'team' }, ifMatch: `W/"${rev}"`, idempotencyKey: annCreateKey });
  const ann = annCreate.body ?? {};
  const annMutation = { id: ann.id, action: 'create+update+delete', createRevision: ann.revision ?? null, updateRevision: null, deleteRevision: null, archiveState: 'archived' };
  mutations.annotations.push(annMutation);
  attach('annotation create on archived tender (201 + 6 lifecycle fields)', (annCreate.status === 201 || annCreate.status === 200) && typeof ann.id === 'string' && hasLifecycle6(annCreate.body, 'archived'), { status: annCreate.status, id: ann.id, revision: ann.revision, keys: Object.keys(annCreate.body ?? {}) });
  if (typeof ann.revision === 'number') rev = ann.revision;
  const annReplay = await writeJson(admin, 'POST', `/v1/tenders/${SAMPLE_ARCHIVED}/annotations`, { body: { body: annBody, visibility: 'team' }, ifMatch: `W/"${rev - 1}"`, idempotencyKey: annCreateKey });
  attach('annotation create idempotent replay same id/revision + 6 fields', (annReplay.status === 200 || annReplay.status === 201) && annReplay.body?.id === ann.id && annReplay.body?.revision === ann.revision && hasLifecycle6(annReplay.body, 'archived'), { status: annReplay.status, replayed: annReplay.headers.get('idempotent-replayed') === 'true', sameId: annReplay.body?.id === ann.id });

  const revBeforeMember = (await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}`)).body?.revision;
  const memberPatch = await writeJson(member, 'PATCH', `/v1/annotations/${ann.id}`, { body: { body: 'member edit attempt' }, ifMatch: `W/"${rev}"`, idempotencyKey: `p1-7-member-edit-${ts}` });
  const revAfterMember = (await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}`)).body?.revision;
  attach('member cannot edit admin annotation (403 FORBIDDEN, revision unchanged)', memberPatch.status === 403 && errCode(memberPatch) === 'FORBIDDEN' && revAfterMember === revBeforeMember, { status: memberPatch.status, code: errCode(memberPatch), revisionBefore: revBeforeMember, revisionAfter: revAfterMember });

  const annPatch = await writeJson(admin, 'PATCH', `/v1/annotations/${ann.id}`, { body: { body: `P1-7 真机验收批注（已编辑） ${ts}` }, ifMatch: `W/"${rev}"`, idempotencyKey: `p1-7-ann-update-${ts}` });
  attach('annotation update 200 + editedAt + revision + 6 lifecycle fields', annPatch.status === 200 && Boolean(annPatch.body?.editedAt) && typeof annPatch.body?.revision === 'number' && annPatch.body.revision > rev && hasLifecycle6(annPatch.body, 'archived'), { status: annPatch.status, revision: annPatch.body?.revision });
  if (typeof annPatch.body?.revision === 'number') rev = annPatch.body.revision;
  annMutation.updateRevision = annPatch.body?.revision ?? null;
  const annDelete = await writeJson(admin, 'DELETE', `/v1/annotations/${ann.id}`, { ifMatch: `W/"${rev}"`, idempotencyKey: `p1-7-ann-delete-${ts}` });
  attach('annotation delete 200 + deletedAt + 6 lifecycle fields', annDelete.status === 200 && typeof annDelete.body?.revision === 'number' && Boolean(annDelete.body?.deletedAt) && hasLifecycle6(annDelete.body, 'archived'), { status: annDelete.status, revision: annDelete.body?.revision });
  if (typeof annDelete.body?.revision === 'number') rev = annDelete.body.revision;
  annMutation.deleteRevision = annDelete.body?.revision ?? null;

  const sourceLocalId = `p1-7-import-${ts}`;
  const importBody = { items: [{ tenderId: SAMPLE_ARCHIVED, sourceLocalId, body: `P1-7 真机验收导入 ${ts}`, createdAt: new Date().toISOString() }] };
  const importKey = `p1-7-import-${ts}`;
  const imported = await writeJson(admin, 'POST', '/v1/annotations/import', { body: importBody, idempotencyKey: importKey });
  const importedItem = imported.body?.importedItems?.[0];
  const importedRev = imported.body?.tenderRevisions?.find((row) => row.tenderId === SAMPLE_ARCHIVED)?.revision;
  const importMutation = { id: importedItem?.id ?? null, action: 'import+delete', sourceLocalId, createRevision: importedRev ?? null, deleteRevision: null };
  mutations.annotations.push(importMutation);
  attach('import 200 importedItems + per-tender revision + 6 lifecycle fields', imported.status === 200 && imported.body?.imported === 1 && importedItem?.sourceLocalId === sourceLocalId && typeof importedItem?.tenderId === 'string' && typeof importedRev === 'number' && hasLifecycle6(imported.body, 'archived'), { status: imported.status, imported: imported.body?.imported, revision: importedRev });
  if (typeof importedRev === 'number') rev = importedRev;
  const importReplay = await writeJson(admin, 'POST', '/v1/annotations/import', { body: importBody, idempotencyKey: importKey });
  attach('import same key replay keeps same id + 6 lifecycle fields', importReplay.status === 200 && importReplay.body?.importedItems?.[0]?.id === importedItem?.id && hasLifecycle6(importReplay.body, 'archived'), { status: importReplay.status, replayed: importReplay.headers.get('idempotent-replayed') === 'true' });
  const importDup = await writeJson(admin, 'POST', '/v1/annotations/import', { body: importBody, idempotencyKey: `p1-7-import-dup-${ts}` });
  // Duplicate import is a skipped-only response on the platform (no full write lifecycle echo);
  // 6-field assertions apply to successful write responses, not this no-op duplicate branch.
  attach('import duplicate sourceLocalId -> skipped duplicate(existingId)', importDup.status === 200 && importDup.body?.imported === 0 && importDup.body?.skipped?.[0]?.reason === 'duplicate' && importDup.body?.skipped?.[0]?.existingId === importedItem?.id, { status: importDup.status, skipped: importDup.body?.skipped?.[0]?.reason, keys: Object.keys(importDup.body ?? {}) });
  const curDetailBeforeDelete = await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}`);
  const curRevBeforeDelete = curDetailBeforeDelete.body?.revision ?? rev;
  const importedDelete = typeof importedItem?.id === 'string'
    ? await writeJson(admin, 'DELETE', `/v1/annotations/${importedItem.id}`, { ifMatch: `W/"${curRevBeforeDelete}"`, idempotencyKey: `p1-7-import-delete-${ts}` })
    : null;
  attach('imported annotation delete 200 + 6 lifecycle fields', typeof importedItem?.id === 'string' && importedDelete !== null && importedDelete.status === 200 && typeof importedDelete.body?.revision === 'number' && hasLifecycle6(importedDelete.body, 'archived'), { status: importedDelete?.status ?? null, revision: importedDelete?.body?.revision ?? null });
  if (typeof importedDelete?.body?.revision === 'number') rev = importedDelete.body.revision;
  importMutation.deleteRevision = importedDelete?.body?.revision ?? null;

  // ── Archived status backfill (must run while still archived) -> unarchive -> restore status ──
  const beforeStatus = preDetail.body?.followUp?.status ?? 'new';
  const statusArchived = await writeJson(admin, 'POST', `/v1/tenders/${SAMPLE_ARCHIVED}/status`, { body: { status: 'won', note: `p1-7-archived-result-${ts}` }, ifMatch: `W/"${rev}"`, idempotencyKey: `p1-7-status-archived-${ts}` });
  attach('archived row status backfill (won) 200 + 6 lifecycle fields', statusArchived.status === 200 && statusArchived.body?.status === 'won' && typeof statusArchived.body?.revision === 'number' && statusArchived.body.revision > rev && hasLifecycle6(statusArchived.body, 'archived'), { status: statusArchived.status, revision: statusArchived.body?.revision, keys: Object.keys(statusArchived.body ?? {}) });
  if (typeof statusArchived.body?.revision === 'number') rev = statusArchived.body.revision;

  const beforeUnarchiveRev = rev;
  const unarchive = await writeJson(admin, 'POST', `/api/v1/radar/admin/tenders/${SAMPLE_ARCHIVED}/unarchive`, { body: {}, ifMatch: `W/"${rev}"`, idempotencyKey: `p1-7-unarchive-${ts}` });
  const unarchiveData = unarchive.body?.data ?? {};
  attach('admin unarchive: active + override=true + revision bump + 6 lifecycle fields', platformCode(unarchive) === 0 && unarchiveData.archiveState === 'active' && unarchiveData.archiveOverride === true && unarchiveData.revision > beforeUnarchiveRev && hasLifecycle6(unarchiveData, 'active'), { http: unarchive.status, code: platformCode(unarchive), revisionBefore: beforeUnarchiveRev, revisionAfter: unarchiveData.revision, archiveOverride: unarchiveData.archiveOverride });
  if (typeof unarchiveData.revision === 'number') rev = unarchiveData.revision;
  const unarchiveMutation = { id: SAMPLE_ARCHIVED, action: 'unarchive', beforeRevision: beforeUnarchiveRev, afterRevision: rev, auditId: null };
  mutations.archive.push(unarchiveMutation);

  const afterUnarchiveTimeline = await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}/timeline`);
  const restoredEvents = (afterUnarchiveTimeline.body ?? []).filter((event) => event.kind === 'restored');
  const restoredAudit = restoredEvents.map((event) => event.id).find((id) => id.startsWith('audit-')) ?? null;
  unarchiveMutation.auditId = restoredAudit;

  const statusRestore = await writeJson(admin, 'POST', `/v1/tenders/${SAMPLE_ARCHIVED}/status`, { body: { status: beforeStatus, note: '' }, ifMatch: `W/"${rev}"`, idempotencyKey: `p1-7-status-restore-${ts}` });
  attach('active status restore 200 + 6 lifecycle fields', statusRestore.status === 200 && statusRestore.body?.status === beforeStatus && typeof statusRestore.body?.revision === 'number' && statusRestore.body.revision > rev && hasLifecycle6(statusRestore.body, 'active'), { status: statusRestore.status, restoresTo: beforeStatus, revision: statusRestore.body?.revision });
  if (typeof statusRestore.body?.revision === 'number') rev = statusRestore.body.revision;
  mutations.status = { id: SAMPLE_ARCHIVED, beforeStatus, archivedWrite: { status: 'won', revision: statusArchived.body?.revision ?? null }, restore: { status: beforeStatus, revision: statusRestore.body?.revision ?? null } };

  // Active sample claim/release round trip.
  const claimDetail = await readJson(admin, `/v1/tenders/${SAMPLE_ATTACH}`);
  const claimRev = claimDetail.body?.revision;
  const claimStart = await writeJson(admin, 'POST', `/v1/tenders/${SAMPLE_ATTACH}/claim`, { body: {}, ifMatch: `W/"${claimRev}"`, idempotencyKey: `p1-7-claim-${ts}` });
  attach('claim active tender 200 + owner + revision + 6 lifecycle fields', claimStart.status === 200 && claimStart.body?.userId === adminUserId && typeof claimStart.body?.revision === 'number' && claimStart.body.revision > claimRev && hasLifecycle6(claimStart.body, 'active'), { status: claimStart.status, revision: claimStart.body?.revision, owner: claimStart.body?.userId ?? null, keys: Object.keys(claimStart.body ?? {}) });
  let claimRevAfter = claimStart.body?.revision ?? claimRev;
  const release = await writeJson(admin, 'DELETE', `/v1/tenders/${SAMPLE_ATTACH}/claim`, { ifMatch: `W/"${claimRevAfter}"`, idempotencyKey: `p1-7-release-${ts}` });
  attach('release claim 200 + revision + 6 lifecycle fields', release.status === 200 && typeof release.body?.revision === 'number' && hasLifecycle6(release.body, 'active'), { status: release.status, revision: release.body?.revision, keys: Object.keys(release.body ?? {}) });
  claimRevAfter = release.body?.revision ?? claimRevAfter;
  const claimFinal = await readJson(admin, `/v1/tenders/${SAMPLE_ATTACH}`);
  attach('claim released state restored (no current claim)', claimFinal.body?.claim == null || !claimFinal.body?.claim?.userId, { revision: claimFinal.body?.revision, claim: claimFinal.body?.claim?.userId ?? null });
  const claimTimeline = await readJson(admin, `/v1/tenders/${SAMPLE_ATTACH}/timeline`);
  const claimEvents = (claimTimeline.body ?? []).filter((event) => event.kind === 'claimed' || event.kind === 'released').slice(0, 2).map((event) => event.id);
  mutations.claim = { id: SAMPLE_ATTACH, beforeRevision: claimRev, claimRevision: claimStart.body?.revision ?? null, releaseRevision: release.body?.revision ?? null, afterRevision: claimFinal.body?.revision ?? claimRevAfter, timelineEventIds: claimEvents };

  // Feedback on a tender with a succeeded team analysis.
  const withDetail = await readJson(admin, '/v1/tenders?hasDetail=true&limit=1&archiveState=all');
  const feedbackTender = withDetail.body?.items?.[0];
  const analysisId = feedbackTender?.analysisSummary?.analysisId;
  let fRev = null;
  let feedback = null;
  let feedbackEvent = null;
  if (feedbackTender && analysisId) {
    const fDetail = await readJson(admin, `/v1/tenders/${feedbackTender.id}`);
    fRev = fDetail.body?.revision ?? null;
    feedback = await writeJson(admin, 'POST', `/v1/analyses/${analysisId}/feedback`, { body: { verdict: 'worthwhile', reason: '值得' }, ifMatch: `W/"${fRev}"`, idempotencyKey: `p1-7-feedback-${ts}` });
    const timeline = await readJson(admin, `/v1/tenders/${feedbackTender.id}/timeline`);
    feedbackEvent = (timeline.body ?? []).find((event) => event.kind === 'feedback'
      && (event.id === `feedback-${feedback.body?.feedbackId}` || event.payload?.feedbackId === feedback.body?.feedbackId)) ?? null;
    mutations.feedback = { tenderId: feedbackTender.id, analysisId, feedbackId: feedback.body?.feedbackId ?? null, revisionBefore: fRev, revisionAfter: feedback.body?.revision ?? null, timelineEventId: feedbackEvent?.id ?? null };
  }
  attach('feedback write 200 + feedbackId/revision/timeline event + 6 lifecycle fields', Boolean(feedbackTender && analysisId && feedback) && feedback.status === 200 && typeof feedback.body?.feedbackId === 'string' && feedback.body.feedbackId.length > 0 && Boolean(feedbackEvent) && typeof feedback.body?.revision === 'number' && typeof fRev === 'number' && feedback.body.revision > fRev && hasLifecycle6(feedback.body, 'active'), { status: feedback?.status ?? null, revision: feedback?.body?.revision ?? null, feedbackId: feedback?.body?.feedbackId ?? null, timelineEvent: feedbackEvent?.id ?? null, sampleFound: Boolean(feedbackTender && analysisId), keys: Object.keys(feedback?.body ?? {}) });

  // Leave the sample active after unarchive (archiveOverride=true is the contract semantics of
  // unarchive; do NOT archive it again — that was a P1-7 acceptance-script mistake corrected after
  // PlatformOwner review).
  const finalDetail = await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}`);
  attach('sample left active after unarchive (override=true, reason/archivedAt cleared, 6 fields)', finalDetail.body?.archiveState === 'active' && finalDetail.body?.archiveOverride === true && finalDetail.body?.archiveReason == null && finalDetail.body?.archivedAt == null && hasLifecycle6(finalDetail.body, 'active'), { revision: finalDetail.body?.revision, archiveState: finalDetail.body?.archiveState, archiveOverride: finalDetail.body?.archiveOverride });
  const finalActiveList = await readJson(admin, '/v1/tenders?archiveState=active&limit=100');
  const finalArchivedList = await readJson(admin, '/v1/tenders?archiveState=archived&limit=20');
  attach('final lists reflect active sample (active contains / archived excludes)', finalActiveList.status === 200 && finalActiveList.body?.items?.some((item) => item.id === SAMPLE_ARCHIVED) && finalArchivedList.status === 200 && !(finalArchivedList.body?.items ?? []).some((item) => item.id === SAMPLE_ARCHIVED), { activeCount: finalActiveList.body?.items?.length, archivedCount: finalArchivedList.body?.items?.length });
  mutations.tenderRevisions[SAMPLE_ARCHIVED] = { initial: initialArchived.revision, preArchiveState: initialArchived.archiveState, final: finalDetail.body?.revision };
  mutations.tenderRevisions[SAMPLE_ATTACH] = { initial: detailActive.body?.revision, final: claimFinal.body?.revision };

  const timelineFinal = await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}/timeline`);
  const events = Array.isArray(timelineFinal.body) ? timelineFinal.body : [];
  const kinds = [...new Set(events.map((event) => event.kind))];
  const annEvents = events.filter((event) => event.kind === 'annotation' && ann.id && event.id === `annotation-${ann.id}`);
  const auditIds = timelineAuditIds(events).slice(-4);
  const archiveAudit = events.filter((event) => (event.kind === 'archived' || event.kind === 'restored') && event.id?.startsWith('audit-')).slice(0, 2);
  attach('final timeline has annotation deleted payload + restored audit id', annEvents.some((event) => event.payload?.deleted === true) && archiveAudit.some((event) => event.kind === 'restored') && kinds.includes('restored'), { kinds, annotationDeleted: annEvents.some((event) => event.payload?.deleted === true), archiveAuditIds: archiveAudit.map((event) => event.id) });
  const restoredEvent = archiveAudit.find((event) => event.kind === 'restored');
  if (restoredEvent) unarchiveMutation.auditId = restoredEvent.id;
  mutations.archiveAuditIds = archiveAudit.map((event) => event.id);
  mutations.timelineAuditIdsTail = auditIds;

  // ── Permission boundary as member ──────────────────────────────────────
  const revBeforeMemberAdmin = (await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}`)).body?.revision;
  const memberAdmin = await writeJson(member, 'POST', `/api/v1/radar/admin/tenders/${SAMPLE_ARCHIVED}/archive`, { body: {}, ifMatch: `W/"${revBeforeMemberAdmin}"`, idempotencyKey: `p1-7-member-admin-${ts}` });
  const revAfterMemberAdmin = (await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}`)).body?.revision;
  attach('member denied admin archive (no state change)', platformCode(memberAdmin) !== 0 && revAfterMemberAdmin === revBeforeMemberAdmin, { http: memberAdmin.status, code: platformCode(memberAdmin), errorCode: memberAdmin.body?.data?.errorCode, revisionUnchanged: revAfterMemberAdmin === revBeforeMemberAdmin });

  const memberAnnList = await readJson(member, `/v1/tenders/${SAMPLE_ARCHIVED}/annotations?limit=100`);
  attach('member can read annotations list (soft-deleted rows hidden)', memberAnnList.status === 200 && Array.isArray(memberAnnList.body?.items) && memberAnnList.body.items.every((item) => item.deletedAt === undefined), { status: memberAnnList.status, visible: memberAnnList.body?.items?.length });

  const failed = checks.filter((check) => !check.pass);
  const summary = {
    baseHost: new URL(base).host,
    executedAt: new Date().toISOString(),
    totalChecks: checks.length,
    passed: checks.length - failed.length,
    failed: failed.map((check) => check.name),
    checks,
    mutations,
    note: 'No credentials or tokens are included. Soft-deleted annotations/feedback rows require DB cleanup by owner using the ids above; archived sample is left active (archiveOverride=true) after unarchive.',
  };
  console.log(JSON.stringify(summary, null, 2));
  process.exitCode = failed.length ? 1 : 0;
} catch (error) {
  console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error), checks, mutations }, null, 2));
  process.exitCode = 2;
}
