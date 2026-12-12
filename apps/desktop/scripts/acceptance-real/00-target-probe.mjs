// Scenario 0: target reachability without an account or the app.
// Proves the base URL is a live platform (healthz + public_key + a platform 401 envelope)
// before any scenario launches Electron. Works for the local stack and --target=remote.
import { check, platformUrl, reportChecks, say, targetIsRemote } from './lib.mjs';

const base = platformUrl;
say(`target base: ${base} (${targetIsRemote ? 'remote' : 'local'})`);

async function get(path) {
  try {
    const response = await fetch(`${base}${path}`, { redirect: 'error' });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { status: response.status, json, text };
  } catch (error) {
    return { status: 0, json: null, text: error instanceof Error ? error.message : String(error) };
  }
}

const health = await get('/api/v1/system/healthz');
say(`healthz: ${health.status} ${health.text.slice(0, 120)}`);
check('healthz 200', health.status === 200, String(health.status));

const key = await get('/api/v1/client/login/public_key');
const pem = key.json && typeof key.json.pem === 'string' ? key.json.pem : '';
say(`public_key: ${key.status} algorithm=${key.json?.algorithm || '-'} pem=${pem.length} chars`);
check('public_key 200', key.status === 200, String(key.status));
check('public_key carries a PEM', pem.includes('BEGIN PUBLIC KEY'), String(pem.length));

const bootstrap = await get('/api/v1/client/bootstrap');
const envelopeCode = Number(bootstrap.json?.code);
say(`bootstrap without credentials: ${bootstrap.status} code=${Number.isFinite(envelopeCode) ? envelopeCode : '-'}`);
check('bootstrap answers the platform 401 envelope', bootstrap.status === 401 && envelopeCode === 401, `${bootstrap.status}/${envelopeCode}`);

reportChecks('00-target-probe');
