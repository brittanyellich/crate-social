// Browser test for the migration's write grant (M2) on /app/vault, in Chrome
// through Playwright, under the enforced /app CSP and Trusted Types. The real
// grant module runs against a fake OAuth library and PDS: it keeps a grant
// that is exactly what was asked for, revokes one that is not, and "Cancel /
// revoke" clears the session from the PDS, memory and IndexedDB. Fails on any
// violation or any record write. Skipped unless CRATE_PLAYWRIGHT_MODULE is
// set, and failed, not skipped, when CRATE_REQUIRE_BROWSER_TESTS=1 (as in CI).
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { sessionRoute } from './session-route.mjs';
import { vaultReaderRoutes } from './vault-routes.mjs';

const playwright = process.env.CRATE_PLAYWRIGHT_MODULE;
const required = process.env.CRATE_REQUIRE_BROWSER_TESTS === '1';
const skip = playwright || required ? false : 'set CRATE_PLAYWRIGHT_MODULE to run the browser tests';

test('migration grant browser tests run where they are required', () => {
  if (!required) return;
  assert.ok(playwright, 'CRATE_REQUIRE_BROWSER_TESTS=1 but CRATE_PLAYWRIGHT_MODULE is not set');
});

// Synthetic identifiers only.
const viewer = 'did:plc:' + 'a'.repeat(24);
const agent = 'did:plc:' + 'b'.repeat(24);
const excludedSpace = 'at:space/' + viewer + '/social.crate.experimental.documents/skipme';
const pds = 'https://pds.example';

// The reader stays signed out. The migrate client's library: its stores are
// the ones the grant module hands it (its own IndexedDB database), and its
// DPoP key is a real non-extractable CryptoKeyPair, as the real one's is.
const fakeLibrary = (tokenScope, sub) => `
import { migrateScope, migrateCallbackPath, migrateMetadataPath } from '/app/vault-migrate-grant.js';
export class BrowserOAuthClient {
  static async load() { return new BrowserOAuthClient(); }
  async initCallback() { throw new Error('none'); }
  async initRestore() { return undefined; }
  async restore() { return undefined; }
  async signInRedirect() {}
  async dispose() {}
}
export const WebcryptoKey = { fromKeypair: async (keyPair, kid) => ({ kid, cryptoKeyPair: keyPair }) };
const owner = ${JSON.stringify(viewer)};
export class OAuthClient {
  static async fetchMetadata({ clientId }) {
    const skey = clientId.split('/')[5];
    const origin = location.origin;
    return { client_id: origin + migrateMetadataPath(skey), redirect_uris: [origin + migrateCallbackPath(skey)], scope: migrateScope(skey) };
  }
  constructor(options) { this.options = options; }
  async authorize() { throw new Error('not in this test'); }
  async callback(params) {
    if (params.get('code') !== 'fixture-code') throw new Error('bad code');
    const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    await this.options.sessionStore.set(${JSON.stringify(sub)}, { dpopKey: { kid: 'k1', cryptoKeyPair: keyPair }, tokenSet: { sub: ${JSON.stringify(sub)} } });
    return { session: this.session() };
  }
  session() {
    const store = this.options.sessionStore;
    const sub = ${JSON.stringify(sub)};
    return {
      did: sub,
      getTokenInfo: async () => ({ sub, scope: ${JSON.stringify(tokenScope)} }),
      getTokenSet: async () => ({ sub, access_token: 'fixture-access' }),
      // As the library's server agent: throws on a network error or non-2xx.
      server: { request: async (endpoint, { token }) => {
        if (endpoint !== 'revocation') throw new Error('unexpected');
        const response = await fetch(${JSON.stringify(pds)} + '/oauth/revoke', { method: 'POST', body: 'token=' + token });
        if (!response.ok) throw new Error('revocation refused');
      } },
      signOut: async () => {
        try { await fetch(${JSON.stringify(pds)} + '/oauth/revoke', { method: 'POST', body: 'token=fixture-access' }); }
        finally { await store.del(sub); }
      },
    };
  }
  async restore(did) {
    if (!(await this.options.sessionStore.get(did))) throw new Error('no session');
    return this.session();
  }
  async revoke(did) { await this.session().signOut(); }
}
`;

async function harness(env) {
  const viewerOf = async () => ({ did: viewer, handle: 'me.example' });
  const requests = [];
  const app = express();
  app.use((req, _res, next) => { requests.push(req.method + ' ' + req.originalUrl); next(); });
  app.use(express.json());
  app.use(await vaultReaderRoutes({ viewerOf, origin: 'http://127.0.0.1', env }));
  app.get('/api/session', sessionRoute({ viewerOf, profileOf: async () => ({}), agentOf: async () => ({}), canCreateCommunity: false, indexedSearch: false, env }));
  app.post('/api/operations/list_crates', (_req, res) => res.json({ crates: [] }));
  app.all('/api/*rest', (_req, res) => res.status(503).json({ error: 'fixture' }));
  const markdownIt = await readFile(new URL('../crate-local/node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs', import.meta.url));
  app.get('/assets/markdown-it.js', (_req, res) => res.type('text/javascript').send(markdownIt));
  app.use('/app', express.static(new URL('../../web/crate-local/', import.meta.url).pathname, { index: false }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { origin: 'http://127.0.0.1:' + server.address().port, requests, close: () => new Promise(r => server.close(r)) };
}

const watch = () => {
  window.__violations = [];
  document.addEventListener('securitypolicyviolation', event => window.__violations.push(event.violatedDirective + ' ' + event.blockedURI));
};

// Every key in the migrate client's database, or null if it does not exist.
const migrateKeys = () => new Promise(resolve => {
  indexedDB.databases().then(dbs => {
    if (!dbs.some(db => db.name === 'crate-vault-migrate-oauth')) return resolve(null);
    const request = indexedDB.open('crate-vault-migrate-oauth');
    request.onsuccess = () => {
      const db = request.result;
      const keys = db.transaction('kv').objectStore('kv').getAllKeys();
      keys.onsuccess = () => { db.close(); resolve(keys.result); };
    };
  });
});

async function run({ tokenScope, sub = viewer, ready = true, revokeStatus = 200 }, fn) {
  const { chromium } = await import(pathToFileURL(resolve(playwright)));
  const browser = await chromium.launch({ ...(process.env.CRATE_PLAYWRIGHT_CHANNEL && { channel: process.env.CRATE_PLAYWRIGHT_CHANNEL }) });
  const env = {
    CRATE_VAULT_READER: '1', CRATE_VAULT_READER_OWNERS: viewer,
    CRATE_MIGRATION_AUTHORS: agent, ...(ready && { CRATE_MIGRATION_EXCLUDED_CRATES: excludedSpace }),
  };
  const server = await harness(env);
  const problems = [];
  const external = [];
  try {
    const context = await browser.newContext();
    await context.addInitScript(watch);
    await context.route('**/app/vault-oauth-client.js', route => route.fulfill({ status: 200, contentType: 'text/javascript', body: fakeLibrary(tokenScope, sub) }));
    await context.route(url => !url.href.startsWith(server.origin), route => {
      const request = route.request();
      external.push(request.method() + ' ' + request.url());
      if (request.url() === pds + '/oauth/revoke') {
        if (revokeStatus === 'unreachable') return route.abort('connectionrefused');
        return route.fulfill({ status: revokeStatus, headers: { 'access-control-allow-origin': server.origin, 'content-type': 'application/json' }, body: '{}' });
      }
      return route.abort();
    });
    const page = await context.newPage();
    page.on('pageerror', error => problems.push('pageerror: ' + error));
    page.on('console', message => {
      if (/content security policy|trusted ?type|refused to/i.test(message.text())) problems.push('console: ' + message.text());
    });
    await fn({ page, server, env, external });
    await page.waitForTimeout(300);
    assert.deepEqual(await page.evaluate(() => window.__violations), []);
    assert.deepEqual(problems, []);
    // No record write, anywhere.
    for (const request of [...external, ...server.requests]) {
      assert.doesNotMatch(request, /createRecord|putRecord|deleteRecord|applyWrites|xrpc/i, request);
    }
  } finally {
    await browser.close();
    await server.close();
  }
}

const echoed = 'atproto space:ink.fieldnotes.vault?authority=' + viewer + '&skey=vault1&collection=ink.fieldnotes.block&collection=ink.fieldnotes.page&action=create';

test('blocked configuration: the consent button stays disabled and says why', { skip }, async () => {
  await run({ tokenScope: echoed, ready: false }, async ({ page, server, external }) => {
    await page.goto(server.origin + '/app/vault');
    await page.waitForSelector('#migrate-preview:not([hidden])');
    assert.match(await page.textContent('#migrate-notes'), /Copy is blocked until the exclusion and author lists are set and valid\./);
    assert.equal(await page.isDisabled('#migrate-grant-allow'), true);
    assert.deepEqual(external, []);
  });
});

test('grant: an exact grant is kept until Cancel / revoke, which clears it from the PDS and storage', { skip }, async () => {
  await run({ tokenScope: echoed }, async ({ page, server, external }) => {
    const response = await page.goto(server.origin + '/oauth/vault-migrate/vault1/callback#code=fixture-code&state=s1');
    assert.match(response.headers()['content-security-policy'], /require-trusted-types-for 'script'; trusted-types crate-markdown/);
    await page.waitForFunction(() => /Copy access granted/.test(document.getElementById('migrate-grant-status').textContent));
    assert.equal(new URL(page.url()).pathname, '/app/vault', 'the callback URL is not left behind');
    assert.equal(new URL(page.url()).hash, '');
    assert.equal((await page.evaluate(migrateKeys)).length, 1);
    assert.ok(!(await page.evaluate(() => indexedDB.databases())).some(db => db.name === '@atproto-oauth-client'), 'the reader’s store is untouched');
    assert.match(await page.textContent('#migrate-grant'), /Crate will add copies of your Crate documents to your FieldNotes vault as new pages\. It can't change or delete anything already in your vault\. Your Crate originals stay\. Crate's server never sees the content\./);
    assert.match(await page.textContent('#migrate-grant'), /FieldNotes asks once per vault\./);

    await page.click('#migrate-grant-revoke');
    await page.waitForFunction(() => document.getElementById('migrate-grant-status').textContent === 'Copy access was revoked.');
    assert.deepEqual(external, ['POST ' + pds + '/oauth/revoke']);
    assert.deepEqual(await page.evaluate(migrateKeys), []);
  });
});

test('grant: a widened grant or another account is revoked at once and nothing is kept', { skip }, async () => {
  for (const [tokenScope, sub] of [
    [echoed.replace('action=create', 'action=create&action=delete'), viewer],
    [echoed + ' transition:generic', viewer],
    [echoed.replace('skey=vault1', 'skey=vault2'), viewer],
    [echoed, agent],
  ]) {
    await run({ tokenScope, sub }, async ({ page, server, external }) => {
      await page.goto(server.origin + '/oauth/vault-migrate/vault1/callback#code=fixture-code&state=s1');
      await page.waitForFunction(() => /not the create-only access Crate asked for, so nothing was kept\. Copy access was revoked\./.test(document.getElementById('migrate-grant-status').textContent));
      assert.deepEqual(external, ['POST ' + pds + '/oauth/revoke'], tokenScope);
      assert.deepEqual(await page.evaluate(migrateKeys), [], tokenScope);
    });
  }
});

const failedText = "Removed from this browser. If 'Crate copy to FieldNotes' still shows in your PDS's connected apps, revoke it there.";

test('Cancel / revoke: a PDS that answers 500 or cannot be reached is reported, and the grant is still wiped here', { skip }, async () => {
  for (const revokeStatus of [500, 'unreachable']) {
    await run({ tokenScope: echoed, revokeStatus }, async ({ page, server, external }) => {
      await page.goto(server.origin + '/oauth/vault-migrate/vault1/callback#code=fixture-code&state=s1');
      await page.waitForFunction(() => /Copy access granted/.test(document.getElementById('migrate-grant-status').textContent));
      await page.click('#migrate-grant-revoke');
      await page.waitForFunction(() => !/Revoking/.test(document.getElementById('migrate-grant-status').textContent));
      assert.equal(await page.textContent('#migrate-grant-status'), failedText, String(revokeStatus));
      assert.deepEqual(external, ['POST ' + pds + '/oauth/revoke']);
      assert.deepEqual(await page.evaluate(migrateKeys), []);
    });
  }
});

test('Crate sign-out: what it runs reports revoked or failed by the PDS’s answer, and clears the grant either way', { skip }, async () => {
  for (const [revokeStatus, expected] of [[200, 'Copy access was revoked.'], [500, failedText], ['unreachable', failedText]]) {
    await run({ tokenScope: echoed, revokeStatus }, async ({ page, server }) => {
      await page.goto(server.origin + '/oauth/vault-migrate/vault1/callback#code=fixture-code&state=s1');
      await page.waitForFunction(() => /Copy access granted/.test(document.getElementById('migrate-grant-status').textContent));
      // What Crate's sign-out runs (web/crate-local/crate.js endVaultReader), then the text its sign-in page shows.
      const text = await page.evaluate(async did => {
        const store = await import('/app/reader-store.js');
        const outcome = await store.endReaderSession({ revoke: () => import('/app/vault-app.js').then(app => app.revokeStoredSession({ viewerDid: did })) });
        return store.copyAccessText[outcome];
      }, viewer);
      assert.equal(text, expected, String(revokeStatus));
      assert.equal(await page.evaluate(migrateKeys), null, 'the migrate database is gone');
    });
  }
});
