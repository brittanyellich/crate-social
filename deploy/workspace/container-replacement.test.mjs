// Run against `wrangler dev` with ALLOW_TEST_HOOKS=true and the generated .dev.vars.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createOAuthStorage, remoteBackend } from '../../scripts/crate-hosted/oauth-storage.mjs';

const base = process.env.CRATE_WORKSPACE_DEV_URL ?? 'http://127.0.0.1:19880';
const vars = Object.fromEntries((await readFile(new URL('.dev.vars', import.meta.url), 'utf8'))
  .split('\n').filter(Boolean).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
const storage = createOAuthStorage(remoteBackend(base + '/__test/vault'), Buffer.from(vars.CRATE_OAUTH_STORAGE_KEY, 'base64'));
const app = process.env.CRATE_APP_URL ?? base;
// node:http rather than fetch, because fetch does not let callers set Host.
const get = (path, cookie) => new Promise((resolve, reject) => {
  request(app + path, { headers: { Host: 'crate.social', ...(cookie && { Cookie: cookie }) } }, response => {
    let body = '';
    response.on('data', chunk => body += chunk).on('end', () =>
      resolve({ status: response.statusCode, text: async () => body, json: async () => JSON.parse(body) }));
  }).on('error', reject).end();
});

const sid = randomBytes(32).toString('base64url');
const did = 'did:plc:crate2replace2fixture222';
const expiresAt = Date.now() + 3_600_000;
await storage.scoped(sid, 'viewer', expiresAt).set('current', { did, handle: 'fixture.test', expiresAt });
await storage.scoped(sid, 'session', expiresAt).set(did, {
  dpopJwk: { ...generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }), alg: 'ES256' },
  authMethod: { method: 'private_key_jwt', kid: 'local-1' },
  tokenSet: { iss: 'https://issuer.test', sub: did, aud: 'https://pds.test', scope: 'atproto',
    access_token: 'a', refresh_token: 'r', token_type: 'DPoP', expires_at: new Date(expiresAt).toISOString() },
});

assert.equal((await get('/oauth/client-metadata.json')).status, 200);
assert.equal((await get('/api/session', '__Host-crate_sid=' + randomBytes(32).toString('base64url'))).status, 401);
// The fixture issuer is deliberately unreachable, so a found session reaches
// token restore and fails with 503; a missing session is a clean 401. The full
// sign-in and refresh path is covered by browser-oauth.test.mjs with this vault.
const found = async () => (await get('/api/session', '__Host-crate_sid=' + sid)).status;
assert.equal(await found(), 503);
assert.equal((await fetch(base + '/__test/replace-container', { method: 'POST' })).status, 204);
assert.equal(await found(), 503, 'container still finds the session after forced replacement');
assert.equal((await storage.scoped(sid, 'viewer', 0).get('current')).did, did);

// Single-use state through the Durable Object: concurrent reads, one winner.
const flow = randomBytes(32).toString('base64url');
await storage.scoped(flow, 'state', Date.now() + 60_000).set('s', { ok: true });
const reads = await Promise.all([1, 2, 3, 4].map(() => storage.scoped(flow, 'state', 0).get('s')));
assert.equal(reads.filter(Boolean).length, 1);
await storage.clear(sid);
assert.equal(await found(), 401);
console.log('PASS container -> outbound intercept -> OAuthVault DO; stored session survives forced replacement; state consumed once.');
