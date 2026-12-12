// Acceptance 13 + 14, server half (no Electron): run the real authorization matrix with the
// two temporary accounts, without creating any data.
//
//   13  no radar member + not admin  -> /v1/* is 403 FORBIDDEN (except /me)
//   14  radar_member sales           -> /v1/tenders 200; tenant.update 403; share/upload do
//                                      NOT 403 (invalid bodies are used so nothing is created)
//
// The client half — one 403 copy ('无权限', no role name) and no pre-check — is locked by
// unit tests (tender-radar-polish.test.tsx, external-service-registration).
import { account, check, platformUrl, reportChecks, say } from './lib.mjs';
import { createPublicKey, publicEncrypt, constants, randomUUID } from 'node:crypto';

const sales = account('sales');
const plain = account('plain');
if (!sales.email || !sales.password || !plain.email || !plain.password) {
  say('SKIP: set PLATFORM_ACCOUNTS_FILE roles "sales" and "plain" (or PLATFORM_SALES_* / PLATFORM_PLAIN_*).');
  process.exit(0);
}

const base = platformUrl;
async function login({ email, password }) {
  const pk = await (await fetch(`${base}/api/v1/client/login/public_key`)).json();
  const inner = Buffer.from(password, 'utf8').toString('base64');
  const enc = publicEncrypt({ key: createPublicKey(pk.pem), padding: constants.RSA_PKCS1_PADDING }, Buffer.from(inner)).toString('base64');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch(`${base}/api/v1/client/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email, password: enc, device_name: 'acceptance-permissions',
        device_id: randomUUID(), client_version: '0.1.7',
      }),
    });
    const body = await response.json().catch(() => null);
    if (body?.code === 107 && attempt === 0) {
      say('   107 rate limit: waiting 60s before retrying (not a failure)');
      await new Promise((resolve) => setTimeout(resolve, 60_000));
      continue;
    }
    return body?.data?.token || null;
  }
  return null;
}

async function call(token, method, path, json) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'x-client-version': '0.1.7',
      ...(json !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  const body = await response.json().catch(() => null);
  return { status: response.status, code: body?.error?.code ?? body?.code };
}

const salesToken = await login(sales);
const plainToken = await login(plain);
check('sales logged in', Boolean(salesToken));
check('plain logged in', Boolean(plainToken));
if (!salesToken || !plainToken) {
  reportChecks('17-permissions');
  process.exit(0);
}

// 13: no radar_member -> the whole /v1/* surface is 403 (except /me).
const plainTenders = await call(plainToken, 'GET', '/v1/tenders');
say('plain GET /v1/tenders:', JSON.stringify(plainTenders));
check('plain account gets 403 on /v1/tenders', plainTenders.status === 403, JSON.stringify(plainTenders));
check('plain 403 uses the radar FORBIDDEN code', plainTenders.code === 'FORBIDDEN', String(plainTenders.code));

const plainTenant = await call(plainToken, 'PUT', '/v1/config/tenant', {});
say('plain PUT /v1/config/tenant:', JSON.stringify(plainTenant));
check('plain account gets 403 on tenant.update', plainTenant.status === 403, JSON.stringify(plainTenant));

// 14: radar_member sales -> reads 200, tenant.update 403, share/upload not 403.
const salesTenders = await call(salesToken, 'GET', '/v1/tenders');
say('sales GET /v1/tenders:', JSON.stringify(salesTenders));
check('sales reads /v1/tenders (200)', salesTenders.status === 200, JSON.stringify(salesTenders));

const salesTenant = await call(salesToken, 'PUT', '/v1/config/tenant', {});
say('sales PUT /v1/config/tenant:', JSON.stringify(salesTenant));
check('sales gets 403 on tenant.update (CanConfigure)', salesTenant.status === 403, JSON.stringify(salesTenant));
check('sales tenant 403 is FORBIDDEN (same bit as "no membership")', salesTenant.code === 'FORBIDDEN', String(salesTenant.code));

// Invalid bodies: prove there is no client-visible role gate before the network, and that
// the server rejects on content (400/422), never on permission — without creating records.
const upload = await call(salesToken, 'POST', '/v1/uploads', {});
say('sales POST /v1/uploads (invalid body):', JSON.stringify(upload));
check('share/upload path does not 403 for a member', upload.status !== 403, JSON.stringify(upload));

const share = await call(salesToken, 'POST', '/v1/opportunities', {});
say('sales POST /v1/opportunities (invalid body):', JSON.stringify(share));
check('opportunity share does not 403 for a member', share.status !== 403, JSON.stringify(share));
check('invalid bodies are rejected on content, not permission',
  [400, 422].includes(upload.status) && [400, 422].includes(share.status),
  `upload=${upload.status} share=${share.status}`);

reportChecks('17-permissions');
