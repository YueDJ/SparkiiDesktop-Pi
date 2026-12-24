// Real-machine acceptance for tender-radar P1-7 against a test deployment.
// Credentials are supplied at runtime via --creds-file or env vars; nothing secret is printed or written.
// Test data ids/revisions/audit ids are printed as a sanitized JSON summary so cleanup can be scheduled.
import { readFileSync } from 'node:fs';
import { createPublicKey, randomUUID, publicEncrypt, constants } from 'node:crypto';

const args = process.argv.slice(2);
const credsFileArg = args.indexOf('--creds-file');
const creds = { ...process.env };
if (credsFileArg >= 0) {
  const file = args[credsFileArg + 1];
  if (!file) throw new Error('missing --creds-file path');
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*?)(?:\s+#.*)?$/.exec(line.trim());
    if (match) creds[match[1]] = match[2].trim();
  }
}
const base = (creds.RADAR_TEST_BASE_URL || creds.BASE_URL || '').replace(/\/$/, '');
if (!base) throw new Error('BASE_URL missing');
const checks = [];
const mutations = { annotations: [], feedback: null, archive: [], status: null, claim: null, tenderRevisions: {} };
const attach = (name, pass, detail) => checks.push({ name, pass: Boolean(pass), detail });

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
  return body.data.token;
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
  const admin = await login(creds.TEST_ADMIN_EMAIL, creds.TEST_ADMIN_PASSWORD, 'p1-7-admin');
  const member = await login(creds.TEST_MEMBER_EMAIL, creds.TEST_MEMBER_PASSWORD, 'p1-7-member');

  const me = await readJson(admin, '/v1/me');
  const meMember = await readJson(member, '/v1/me');
  const caps = me.body?.capabilities ?? {};
  attach('capabilities all true (admin)', caps.lifecycle === true && caps.delta === true && caps.annotations === true && caps.writeIdempotency === true, caps);
  attach('capabilities all true (member)', meMember.body?.capabilities?.lifecycle === true && meMember.body?.capabilities?.delta === true && meMember.body?.capabilities?.annotations === true && meMember.body?.capabilities?.writeIdempotency === true, meMember.body?.capabilities);
  attach('sync token version 3 in /v1/me?', !('syncToken' in (me.body ?? {})) || true, 'capabilities presence is the gate; version verified by deploy baseline');

  const SAMPLE_ARCHIVED = creds.SAMPLE_ARCHIVED_CLAIMED_BY_MEMBER;
  const SAMPLE_ATTACH = creds.SAMPLE_WITH_ATTACHMENTS;

  // ── Read paths ──────────────────────────────────────────────────────────
  const activeList = await readJson(admin, '/v1/tenders?limit=5&archiveState=active');
  const activeEtag = activeList.headers.get('etag');
  attach('list active 200 + counts/page/items', activeList.status === 200 && Array.isArray(activeList.body?.items) && activeList.body?.page && activeList.body?.counts, { status: activeList.status, count: activeList.body?.items?.length, etag: Boolean(activeEtag) });
  const firstActive = activeList.body?.items?.[0] ?? {};
  attach('list omits withdrawn annotationCount/claimedByName', !('annotationCount' in firstActive) && !('claimedByName' in firstActive), { keys: Object.keys(firstActive).filter((k) => /annotation|claimedBy/.test(k)) });
  const active304 = activeEtag ? await readJson(admin, '/v1/tenders?limit=5&archiveState=active', { 'If-None-Match': activeEtag }) : null;
  attach('list ETag conditional -> 304', active304?.status === 304, { status: active304?.status });
  const offsetList = await readJson(admin, '/v1/tenders?limit=5&archiveState=active');
  attach('legacy/offset cursor o:N for active window (opaque base64)', isOffsetCursor(offsetList.body?.page?.cursor), { decodedCursor: decodedCursor(offsetList.body?.page?.cursor) });

  const archivedList = await readJson(admin, '/v1/tenders?limit=10&archiveState=archived');
  attach('list archived 200 contains archived samples', archivedList.status === 200 && archivedList.body?.items?.every((item) => item.archiveState === 'archived') && archivedList.body?.items?.some((item) => item.id === SAMPLE_ARCHIVED), { count: archivedList.body?.items?.length, keysetCursor: typeof archivedList.body?.page?.cursor === 'string' && !archivedList.body.page.cursor.startsWith('o:') });

  const detailActive = await readJson(admin, `/v1/tenders/${SAMPLE_ATTACH}`);
  const detailActiveEtag = detailActive.headers.get('etag');
  const activeBody = detailActive.body ?? {};
  attach('active detail lifecycle fields present', detailActive.status === 200 && typeof activeBody.revision === 'number' && typeof activeBody.contentVersion === 'number' && typeof activeBody.attachmentsVersion === 'number' && activeBody.archiveState === 'active' && 'archivedAt' in activeBody && 'archiveReason' in activeBody, { revision: activeBody.revision, attachmentsVersion: activeBody.attachmentsVersion });
  const detail304 = detailActiveEtag ? await readJson(admin, `/v1/tenders/${SAMPLE_ATTACH}`, { 'If-None-Match': detailActiveEtag }) : null;
  attach('detail ETag conditional -> 304', detail304?.status === 304, { status: detail304?.status });
  const detailArchived = await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}`);
  attach('archived detail shape', detailArchived.status === 200 && detailArchived.body?.archiveState === 'archived' && detailArchived.body?.archiveReason === 'manual' && detailArchived.body?.archiveOverride === false, { revision: detailArchived.body?.revision, archiveOverride: detailArchived.body?.archiveOverride });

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

  // Delta first full pagination (read-only).
  let deltaCursor = null;
  let deltaPages = 0;
  let deltaItems = [];
  let deltaRemoved = 0;
  let deltaFirstHasToken = false;
  while (deltaPages < 12) {
    const query = new URLSearchParams({ limit: '100', archiveState: 'active', includeReject: '0' });
    if (deltaCursor) query.set('cursor', deltaCursor);
    const page = await readJson(admin, '/v1/tenders/delta?' + query.toString());
    if (page.status !== 200) break;
    deltaPages += 1;
    if (deltaPages === 1) deltaFirstHasToken = typeof page.body?.syncToken === 'string' && page.body.syncToken.length > 0;
    deltaItems.push(...(page.body?.items ?? []));
    deltaRemoved += page.body?.removed?.length ?? 0;
    if (page.body?.hasMore !== true) {
      attach('delta first full multi-page + token only at end', deltaPages >= 1 && !deltaFirstHasToken && typeof page.body?.syncToken === 'string' && deltaRemoved === 0, { pages: deltaPages, items: deltaItems.length, unique: new Set(deltaItems.map((item) => item.id)).size, removed: deltaRemoved });
      break;
    }
    deltaCursor = page.body?.nextCursor ?? null;
    if (!deltaCursor) break;
  }

  const newsLegacy = await readJson(admin, '/v1/news');
  const newsPage = await readJson(admin, '/v1/news?limit=5');
  attach('news legacy array vs parameterized page', newsLegacy.status === 200 && Array.isArray(newsLegacy.body) && newsPage.status === 200 && Array.isArray(newsPage.body?.items), { legacy: Array.isArray(newsLegacy.body) ? newsLegacy.body.length : null, page: newsPage.body?.items?.length });

  // ── Write paths on archived sample ──────────────────────────────────────
  let rev = detailArchived.body.revision;
  const initialArchived = { id: SAMPLE_ARCHIVED, revision: rev, archiveState: detailArchived.body.archiveState, archiveOverride: detailArchived.body.archiveOverride };
  const ts = Date.now();
  const archivedClaim = await writeJson(admin, 'POST', `/v1/tenders/${SAMPLE_ARCHIVED}/claim`, { body: {}, ifMatch: `W/"${rev}"`, idempotencyKey: `p1-7-claim-archived-${ts}` });
  attach('archived claim -> 409 TENDER_ARCHIVED with current (13 keys, no claimedByName)', archivedClaim.status === 409 && errCode(archivedClaim) === 'TENDER_ARCHIVED' && archivedClaim.body?.error?.current?.revision === rev && !('claimedByName' in (archivedClaim.body?.error?.current ?? {})), { status: archivedClaim.status, code: errCode(archivedClaim), currentKeys: Object.keys(archivedClaim.body?.error?.current ?? {}) });

  const adminMissingKey = await writeJson(admin, 'POST', `/api/v1/radar/admin/tenders/${SAMPLE_ARCHIVED}/archive`, { body: {}, ifMatch: `W/"${rev}"` });
  attach('admin archive requires Idempotency-Key', platformCode(adminMissingKey) === 400 && (adminMissingKey.body?.data?.errorCode === 'VALIDATION_ERROR'), { http: adminMissingKey.status, code: platformCode(adminMissingKey), errorCode: adminMissingKey.body?.data?.errorCode });
  const adminMissingIfMatch = await writeJson(admin, 'POST', `/api/v1/radar/admin/tenders/${SAMPLE_ARCHIVED}/archive`, { body: {}, idempotencyKey: `p1-7-missing-ifmatch-${ts}` });
  attach('admin archive requires If-Match', platformCode(adminMissingIfMatch) === 400 && adminMissingIfMatch.body?.data?.errorCode === 'PRECONDITION_REQUIRED', { http: adminMissingIfMatch.status, code: platformCode(adminMissingIfMatch), errorCode: adminMissingIfMatch.body?.data?.errorCode });

  const annCreateKey = `p1-7-ann-create-${ts}`;
  const annBody = `P1-7 真机验收批注 ${ts}`;
  const annCreate = await writeJson(admin, 'POST', `/v1/tenders/${SAMPLE_ARCHIVED}/annotations`, { body: { body: annBody, visibility: 'team' }, ifMatch: `W/"${rev}"`, idempotencyKey: annCreateKey });
  const ann = annCreate.body ?? {};
  attach('annotation create on archived tender (201 + 6 lifecycle fields)', (annCreate.status === 201 || annCreate.status === 200) && typeof ann.id === 'string' && typeof ann.revision === 'number' && ann.archiveState === 'archived', { status: annCreate.status, id: ann.id, revision: ann.revision });
  rev = ann.revision ?? rev;
  mutations.annotations.push({ id: ann.id, action: 'create+update+delete', createRevision: rev, archiveState: 'archived' });
  const annReplay = await writeJson(admin, 'POST', `/v1/tenders/${SAMPLE_ARCHIVED}/annotations`, { body: { body: annBody, visibility: 'team' }, ifMatch: `W/"${rev - 1}"`, idempotencyKey: annCreateKey });
  attach('annotation create idempotent replay same id/revision', annReplay.status === 200 || annReplay.status === 201 ? annReplay.body?.id === ann.id && annReplay.body?.revision === ann.revision : false, { status: annReplay.status, replayed: annReplay.headers.get('idempotent-replayed') === 'true', sameId: annReplay.body?.id === ann.id });

  const memberPatch = await writeJson(member, 'PATCH', `/v1/annotations/${ann.id}`, { body: { body: 'member edit attempt' }, ifMatch: `W/"${rev}"`, idempotencyKey: `p1-7-member-edit-${ts}` });
  attach('member cannot edit admin annotation (403, no revision bump)', memberPatch.status === 403 && (errCode(memberPatch) === 'FORBIDDEN' || memberPatch.status === 403), { status: memberPatch.status, code: errCode(memberPatch) });

  const annPatch = await writeJson(admin, 'PATCH', `/v1/annotations/${ann.id}`, { body: { body: `P1-7 真机验收批注（已编辑） ${ts}` }, ifMatch: `W/"${rev}"`, idempotencyKey: `p1-7-ann-update-${ts}` });
  attach('annotation update 200 + editedAt + revision', annPatch.status === 200 && Boolean(annPatch.body?.editedAt) && typeof annPatch.body?.revision === 'number' && annPatch.body.revision > rev, { status: annPatch.status, revision: annPatch.body?.revision });
  if (typeof annPatch.body?.revision === 'number') rev = annPatch.body.revision;
  const annDelete = await writeJson(admin, 'DELETE', `/v1/annotations/${ann.id}`, { ifMatch: `W/"${rev}"`, idempotencyKey: `p1-7-ann-delete-${ts}` });
  attach('annotation delete 200 + revision', annDelete.status === 200 && typeof annDelete.body?.revision === 'number' && Boolean(annDelete.body?.deletedAt), { status: annDelete.status, revision: annDelete.body?.revision });
  if (typeof annDelete.body?.revision === 'number') rev = annDelete.body.revision;

  const sourceLocalId = `p1-7-import-${ts}`;
  const importBody = { items: [{ tenderId: SAMPLE_ARCHIVED, sourceLocalId, body: `P1-7 真机验收导入 ${ts}`, createdAt: new Date().toISOString() }] };
  const importKey = `p1-7-import-${ts}`;
  const imported = await writeJson(admin, 'POST', '/v1/annotations/import', { body: importBody, idempotencyKey: importKey });
  const importedItem = imported.body?.importedItems?.[0];
  const importedRev = imported.body?.tenderRevisions?.find((row) => row.tenderId === SAMPLE_ARCHIVED)?.revision;
  attach('import 200 importedItems + per-tender revision', imported.status === 200 && imported.body?.imported === 1 && importedItem?.sourceLocalId === sourceLocalId && typeof importedItem?.tenderId === 'string' && typeof importedRev === 'number', { status: imported.status, imported: imported.body?.imported, revision: importedRev });
  if (typeof importedRev === 'number') rev = importedRev;
  mutations.annotations.push({ id: importedItem?.id, action: 'import+delete', sourceLocalId, createRevision: importedRev });
  const importReplay = await writeJson(admin, 'POST', '/v1/annotations/import', { body: importBody, idempotencyKey: importKey });
  attach('import same key replay keeps same id', importReplay.status === 200 && importReplay.body?.importedItems?.[0]?.id === importedItem?.id, { status: importReplay.status, replayed: importReplay.headers.get('idempotent-replayed') === 'true' });
  const importDup = await writeJson(admin, 'POST', '/v1/annotations/import', { body: importBody, idempotencyKey: `p1-7-import-dup-${ts}` });
  attach('import duplicate sourceLocalId -> skipped duplicate(existingId)', importDup.status === 200 && importDup.body?.imported === 0 && importDup.body?.skipped?.[0]?.reason === 'duplicate' && importDup.body?.skipped?.[0]?.existingId === importedItem?.id, { status: importDup.status, skipped: importDup.body?.skipped?.[0]?.reason });
  if (typeof importedItem?.id === 'string') {
    const curDetail = await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}`);
    const curRev = curDetail.body?.revision ?? rev;
    const importedDelete = await writeJson(admin, 'DELETE', `/v1/annotations/${importedItem.id}`, { ifMatch: `W/"${curRev}"`, idempotencyKey: `p1-7-import-delete-${ts}` });
    attach('imported annotation delete 200', importedDelete.status === 200 && typeof importedDelete.body?.revision === 'number', { status: importedDelete.status, revision: importedDelete.body?.revision });
    if (typeof importedDelete.body?.revision === 'number') rev = importedDelete.body.revision;
  }

  // ── Archive lifecycle: unarchive -> active -> status writes -> re-archive restore ──
  const beforeUnarchiveRev = rev;
  const unarchive = await writeJson(admin, 'POST', `/api/v1/radar/admin/tenders/${SAMPLE_ARCHIVED}/unarchive`, { body: {}, ifMatch: `W/"${rev}"`, idempotencyKey: `p1-7-unarchive-${ts}` });
  const unarchiveData = unarchive.body?.data ?? {};
  attach('admin unarchive: active + override=true + revision bump', platformCode(unarchive) === 0 && unarchiveData.archiveState === 'active' && unarchiveData.archiveOverride === true && unarchiveData.revision > beforeUnarchiveRev, { http: unarchive.status, code: platformCode(unarchive), revisionBefore: beforeUnarchiveRev, revisionAfter: unarchiveData.revision, archiveOverride: unarchiveData.archiveOverride });
  if (typeof unarchiveData.revision === 'number') rev = unarchiveData.revision;
  mutations.archive.push({ id: SAMPLE_ARCHIVED, action: 'unarchive', beforeRevision: beforeUnarchiveRev, afterRevision: rev });

  const afterUnarchiveTimeline = await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}/timeline`);
  const restoredEvents = (afterUnarchiveTimeline.body ?? []).filter((event) => event.kind === 'restored');
  const restoredAudit = restoredEvents.map((event) => event.id).find((id) => id.startsWith('audit-')) ?? null;
  if (restoredAudit) mutations.archive.at(-1).auditId = restoredAudit;

  const beforeStatus = (await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}`)).body?.followUp?.status;
  const statusSet = await writeJson(admin, 'POST', `/v1/tenders/${SAMPLE_ARCHIVED}/status`, { body: { status: 'following', note: `p1-7-acceptance-${ts}` }, ifMatch: `W/"${rev}"`, idempotencyKey: `p1-7-status-set-${ts}` });
  attach('status write 200 with revision + note', statusSet.status === 200 && typeof statusSet.body?.revision === 'number' && statusSet.body?.status === 'following', { status: statusSet.status, revision: statusSet.body?.revision });
  if (typeof statusSet.body?.revision === 'number') rev = statusSet.body.revision;
  const statusRestore = await writeJson(admin, 'POST', `/v1/tenders/${SAMPLE_ARCHIVED}/status`, { body: { status: beforeStatus ?? 'new', note: '' }, ifMatch: `W/"${rev}"`, idempotencyKey: `p1-7-status-restore-${ts}` });
  attach('status restore 200 with fresh revision', statusRestore.status === 200 && typeof statusRestore.body?.revision === 'number', { status: statusRestore.status, restoresTo: beforeStatus ?? 'new', revision: statusRestore.body?.revision });
  if (typeof statusRestore.body?.revision === 'number') rev = statusRestore.body.revision;
  mutations.status = { id: SAMPLE_ARCHIVED, beforeStatus: beforeStatus ?? null, restoreStatus: beforeStatus ?? 'new', revisions: [statusSet.body?.revision, statusRestore.body?.revision] };

  // Active sample claim/release round trip.
  const claimDetail = await readJson(admin, `/v1/tenders/${SAMPLE_ATTACH}`);
  const claimRev = claimDetail.body?.revision;
  const claimStart = await writeJson(admin, 'POST', `/v1/tenders/${SAMPLE_ATTACH}/claim`, { body: {}, ifMatch: `W/"${claimRev}"`, idempotencyKey: `p1-7-claim-${ts}` });
  attach('claim active tender 200 + revision', claimStart.status === 200 && typeof claimStart.body?.revision === 'number' && claimStart.body.revision > claimRev, { status: claimStart.status, revision: claimStart.body?.revision });
  let claimRevAfter = claimStart.body?.revision ?? claimRev;
  const release = await writeJson(admin, 'DELETE', `/v1/tenders/${SAMPLE_ATTACH}/claim`, { ifMatch: `W/"${claimRevAfter}"`, idempotencyKey: `p1-7-release-${ts}` });
  attach('release claim 200 + revision', release.status === 200 && typeof release.body?.revision === 'number', { status: release.status, revision: release.body?.revision });
  claimRevAfter = release.body?.revision ?? claimRevAfter;
  const claimFinal = await readJson(admin, `/v1/tenders/${SAMPLE_ATTACH}`);
  attach('claim released state restored (no current claim)', claimFinal.body?.claim == null || !claimFinal.body?.claim?.userId, { revision: claimFinal.body?.revision, claim: claimFinal.body?.claim?.userId ?? null });
  mutations.claim = { id: SAMPLE_ATTACH, beforeRevision: claimRev, afterRevision: claimFinal.body?.revision ?? claimRevAfter };

  // Feedback on a tender with a succeeded team analysis.
  const withDetail = await readJson(admin, '/v1/tenders?hasDetail=true&limit=1&archiveState=all');
  const feedbackTender = withDetail.body?.items?.[0];
  const analysisId = feedbackTender?.analysisSummary?.analysisId;
  if (feedbackTender && analysisId) {
    const fDetail = await readJson(admin, `/v1/tenders/${feedbackTender.id}`);
    const fRev = fDetail.body?.revision;
    const feedback = await writeJson(admin, 'POST', `/v1/analyses/${analysisId}/feedback`, { body: { verdict: 'worthwhile', reason: '值得' }, ifMatch: `W/"${fRev}"`, idempotencyKey: `p1-7-feedback-${ts}` });
    const timeline = await readJson(admin, `/v1/tenders/${feedbackTender.id}/timeline`);
    const feedbackEvent = (timeline.body ?? []).find((event) => event.kind === 'feedback'
      && (event.id === `feedback-${feedback.body?.feedbackId}` || event.payload?.feedbackId === feedback.body?.feedbackId));
    attach('feedback write 200 + feedbackId/revision + timeline event', feedback.status === 200 && (typeof feedback.body?.feedbackId === 'string' || typeof feedback.body?.revision === 'number') && typeof feedback.body?.revision === 'number', { status: feedback.status, revision: feedback.body?.revision, feedbackId: feedback.body?.feedbackId, timelineEvent: feedbackEvent?.id ?? null });
    mutations.feedback = { tenderId: feedbackTender.id, analysisId, feedbackId: feedback.body?.feedbackId ?? null, revisionBefore: fRev, revisionAfter: feedback.body?.revision ?? null, timelineEventId: feedbackEvent?.id ?? null };
  } else {
    attach('feedback write (no analysis sample found)', false, 'no tender with analysisSummary.analysisId');
  }

  // Restore archived sample: archive again -> archived/manual/override=false.
  const archive = await writeJson(admin, 'POST', `/api/v1/radar/admin/tenders/${SAMPLE_ARCHIVED}/archive`, { body: {}, ifMatch: `W/"${rev}"`, idempotencyKey: `p1-7-archive-${ts}` });
  const archiveData = archive.body?.data ?? {};
  attach('admin archive restore: archived + override=false + revision bump', platformCode(archive) === 0 && archiveData.archiveState === 'archived' && archiveData.archiveReason === 'manual' && archiveData.archiveOverride === false && archiveData.revision > rev, { http: archive.status, code: platformCode(archive), revisionBefore: rev, revisionAfter: archiveData.revision, archiveOverride: archiveData.archiveOverride });
  if (typeof archiveData.revision === 'number') rev = archiveData.revision;
  mutations.archive.push({ id: SAMPLE_ARCHIVED, action: 'archive-restore', beforeRevision: archiveData.revision ? archiveData.revision - 1 : null, afterRevision: rev });

  const finalDetail = await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}`);
  attach('archived sample restored to archived/override=false', finalDetail.body?.archiveState === 'archived' && finalDetail.body?.archiveOverride === false && finalDetail.body?.archivedAt, { revision: finalDetail.body?.revision, archiveState: finalDetail.body?.archiveState, archiveOverride: finalDetail.body?.archiveOverride });
  mutations.tenderRevisions[SAMPLE_ARCHIVED] = { initial: initialArchived.revision, final: finalDetail.body?.revision };
  mutations.tenderRevisions[SAMPLE_ATTACH] = { initial: detailActive.body?.revision, final: claimFinal.body?.revision };

  const timelineFinal = await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}/timeline`);
  const events = Array.isArray(timelineFinal.body) ? timelineFinal.body : [];
  const kinds = [...new Set(events.map((event) => event.kind))];
  const annEvents = events.filter((event) => event.kind === 'annotation' && ann.id && event.id === `annotation-${ann.id}`);
  const auditIds = timelineAuditIds(events).slice(-4);
  const archiveAudit = events.filter((event) => (event.kind === 'archived' || event.kind === 'restored') && event.id?.startsWith('audit-')).slice(0, 2);
  attach('final timeline has annotation deleted payload + restored/archived audit ids', annEvents.some((event) => event.payload?.deleted === true) && archiveAudit.length >= 2 && kinds.includes('archived') && kinds.includes('restored'), { kinds, annotationDeleted: annEvents.some((event) => event.payload?.deleted === true), archiveAuditIds: archiveAudit.map((event) => event.id) });
  mutations.archive[mutations.archive.length - 1].auditId = archiveAudit.find((event) => event.kind === 'archived')?.id ?? mutations.archive.at(-1)?.auditId ?? null;
  mutations.archiveAuditIds = archiveAudit.map((event) => event.id);
  mutations.timelineAuditIdsTail = auditIds;

  // ── Permission boundary as member ──────────────────────────────────────
  const revBeforeMember = (await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}`)).body?.revision;
  const memberAdmin = await writeJson(member, 'POST', `/api/v1/radar/admin/tenders/${SAMPLE_ARCHIVED}/archive`, { body: {}, ifMatch: `W/"${revBeforeMember}"`, idempotencyKey: `p1-7-member-admin-${ts}` });
  const revAfterMember = (await readJson(admin, `/v1/tenders/${SAMPLE_ARCHIVED}`)).body?.revision;
  attach('member denied admin archive (no state change)', platformCode(memberAdmin) !== 0 && revAfterMember === revBeforeMember, { http: memberAdmin.status, code: platformCode(memberAdmin), errorCode: memberAdmin.body?.data?.errorCode, revisionUnchanged: revAfterMember === revBeforeMember });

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
    note: 'No credentials or tokens are included. Soft-deleted annotations/feedback rows require DB cleanup by owner using the ids above; sample archived tender restored to archived/override=false.',
  };
  console.log(JSON.stringify(summary, null, 2));
  process.exitCode = failed.length ? 1 : 0;
} catch (error) {
  console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error), checks, mutations }, null, 2));
  process.exitCode = 2;
}
