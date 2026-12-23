// Browser test for the migration's copy run (M3) on /app/vault, in Chrome
// through Playwright, under the enforced /app CSP and Trusted Types. The real
// reader, preview, grant and run modules run against a fake OAuth library and
// a mock PDS shaped like vlpds: createRecord (OAuth/DPoP, create-only,
// RecordAlreadyExists) and listRecords under a space credential. Fails on any
// violation, any write but a page or block create in the granted vault, any
// skipped doc written, any document content sent to Crate's server or the
// console, or a missing revoke before verification. Skipped unless
// CRATE_PLAYWRIGHT_MODULE is set, and failed, not skipped, when
// CRATE_REQUIRE_BROWSER_TESTS=1 (as in CI).
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { Secp256k1Keypair } from '@atproto/crypto';
import { createSpaceCredential, verifyCredentialSig } from '@atproto/space';
import { sessionRoute } from './session-route.mjs';
import { vaultReaderRoutes } from './vault-routes.mjs';

const playwright = process.env.CRATE_PLAYWRIGHT_MODULE;
const required = process.env.CRATE_REQUIRE_BROWSER_TESTS === '1';
const skip = playwright || required ? false : 'set CRATE_PLAYWRIGHT_MODULE to run the browser tests';

test('migration run browser tests run where they are required', () => {
  if (!required) return;
  assert.ok(playwright, 'CRATE_REQUIRE_BROWSER_TESTS=1 but CRATE_PLAYWRIGHT_MODULE is not set');
});

// Synthetic identifiers only.
const viewer = 'did:plc:' + 'a'.repeat(24);
const agent = 'did:plc:' + 'b'.repeat(24);
const outsider = 'did:plc:' + 'd'.repeat(24);
const skey = 'self';
const vault = 'at:space/' + viewer + '/ink.fieldnotes.vault/' + skey;
const space = 'at:space/' + viewer + '/social.crate.experimental.documents/demo';
const excludedSpace = 'at:space/' + viewer + '/social.crate.experimental.documents/skipme';
const pds = 'https://pds.example';
const readScope = 'atproto space:ink.fieldnotes.vault?authority=' + viewer + '&action=read';
const writeScope = 'atproto space:ink.fieldnotes.vault?authority=' + viewer + '&skey=' + skey + '&collection=ink.fieldnotes.block&collection=ink.fieldnotes.page&action=create';
const marker = 'CONTENT-MARKER-Z4';
const keys = ['3n4tmyebor7v2', '3n4tmyebor7v3', '3n4tmyebor7v4', '3n4tmyebor7v5'];
const doc = (i, path, authorDid, markdown, extra = {}) => ({
  uri: space + '/' + authorDid + '/social.crate.experimental.document/' + keys[i],
  cid: 'bafy' + 'a'.repeat(55), authorDid, authorHandle: 'agent.example', path, markdown, createdAt: '2026-12-01T00:00:00Z', ...extra,
});
const documents = [
  doc(0, 'plan.md', viewer, '# Plan ' + marker + '\n\nSee [n](notes/sub/n.md).\n\n<script>window.__xss=2</script>'),
  doc(1, 'notes/sub/n.md', agent, 'By an agent ' + marker),
  doc(2, 'private/hidden.md', viewer, 'HIDDEN-' + marker, { hidden: true }),
  doc(3, 'theirs.md', outsider, 'OUTSIDE-' + marker),
];
const operations = {
  list_crates: () => ({ crates: [
    { space, name: 'Demo', mode: 'owned', kind: 'invite', write: true },
    { space: excludedSpace, name: 'Skip me', mode: 'owned', kind: 'invite', write: true },
  ] }),
  list_documents: ({ space: wanted }) => ({ documents: wanted === space ? documents.map(({ markdown: _m, ...rest }) => rest) : [], canWrite: true }),
  get_record: ({ uri }) => documents.find(d => d.uri === uri),
  profile: () => ({}),
};

// The reader is restored (its grant recorded below); the migrate client keeps
// its session in the store the grant module gives it, with a real
// non-extractable key, and sends DPoP-authorized requests to the PDS.
const fakeLibrary = `
import { migrateScope, migrateCallbackPath, migrateMetadataPath } from '/app/vault-migrate-grant.js';
const pds = ${JSON.stringify(pds)};
const viewer = ${JSON.stringify(viewer)};
const readerSession = {
  did: viewer,
  getTokenInfo: async () => ({ sub: viewer, aud: pds + '/', scope: ${JSON.stringify(readScope)} }),
  fetchHandler: (path, init = {}) => fetch(new URL(path, pds), { ...init, headers: { ...(init.headers ?? {}), authorization: 'DPoP reader-access' } }),
  getTokenSet: async () => ({ access_token: 'reader-access' }),
  server: { request: async (endpoint, { token }) => {
    const response = await fetch(pds + '/oauth/revoke', { method: 'POST', body: 'token=' + token });
    if (!response.ok) throw new Error('revocation refused');
  } },
  signOut: async () => {},
};
export class BrowserOAuthClient {
  static async load() { return new BrowserOAuthClient(); }
  async initCallback() { throw new Error('none'); }
  async initRestore() { return { session: readerSession }; }
  async restore() { return readerSession; }
  async signInRedirect() {}
  async dispose() {}
}
export const WebcryptoKey = { fromKeypair: async (keyPair, kid) => ({ kid, cryptoKeyPair: keyPair }) };
export class OAuthClient {
  static async fetchMetadata({ clientId }) {
    const skey = clientId.split('/')[5];
    return { client_id: location.origin + migrateMetadataPath(skey), redirect_uris: [location.origin + migrateCallbackPath(skey)], scope: migrateScope(skey) };
  }
  constructor(options) { this.options = options; }
  // Consent: straight back to this vault's callback, as the PDS redirects.
  async authorize() { return new URL(location.origin + migrateCallbackPath('${skey}') + '#code=fixture-code&state=s1'); }
  // A code is redeemed once, as at a real authorization server.
  async callback(params) {
    if (params.get('code') !== 'fixture-code') throw new Error('bad code');
    if (localStorage.getItem('fixture-code-used')) throw new Error('code already used');
    localStorage.setItem('fixture-code-used', '1');
    const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    await this.options.sessionStore.set(viewer, { dpopKey: { kid: 'k1', cryptoKeyPair: keyPair }, tokenSet: { sub: viewer } });
    return { session: this.session() };
  }
  session() {
    const store = this.options.sessionStore;
    return {
      did: viewer,
      // The exact scope for this client's vault.
      getTokenInfo: async () => ({ sub: viewer, scope: ${JSON.stringify(writeScope)}.replace('skey=${skey}&', 'skey=' + this.options.clientMetadata.client_id.split('/')[5] + '&') }),
      getTokenSet: async () => ({ sub: viewer, access_token: 'migrate-access' }),
      // As the library's server agent: throws on a network error or non-2xx.
      server: { request: async (endpoint, { token }) => {
        if (endpoint !== 'revocation') throw new Error('unexpected');
        const response = await fetch(pds + '/oauth/revoke', { method: 'POST', body: 'token=' + token });
        if (!response.ok) throw new Error('revocation refused');
      } },
      fetchHandler: (path, init = {}) => fetch(new URL(path, pds), { ...init, headers: { ...(init.headers ?? {}), authorization: 'DPoP migrate-access' } }),
      signOut: async () => {
        try { await fetch(pds + '/oauth/revoke', { method: 'POST', body: 'token=migrate-access' }); }
        finally { await store.del(viewer); }
      },
    };
  }
  async restore(did) {
    if (!(await this.options.sessionStore.get(did))) throw new Error('no session');
    return this.session();
  }
  async revoke() { await this.session().signOut(); }
}
`;

async function harness() {
  const env = {
    CRATE_VAULT_READER: '1', CRATE_VAULT_READER_OWNERS: viewer,
    CRATE_MIGRATION_AUTHORS: agent, CRATE_MIGRATION_EXCLUDED_CRATES: excludedSpace,
  };
  const viewerOf = async () => ({ did: viewer, handle: 'me.example' });
  const requests = [];
  const app = express();
  app.use(express.text({ type: () => true }));
  app.use((req, _res, next) => {
    requests.push({ line: req.method + ' ' + req.originalUrl, body: typeof req.body === 'string' ? req.body : '' });
    next();
  });
  app.use(await vaultReaderRoutes({ viewerOf, origin: 'http://127.0.0.1', env, revision: 'c0ffee1' }));
  app.get('/api/session', sessionRoute({ viewerOf, profileOf: async () => ({}), agentOf: async () => ({}), canCreateCommunity: false, indexedSearch: false, env }));
  app.post('/api/operations/:name', (req, res) => {
    const handler = operations[req.params.name];
    if (!handler) return res.status(404).json({ error: 'fixture' });
    res.json(handler(JSON.parse(req.body || '{}')));
  });
  app.all('/api/*rest', (_req, res) => res.status(503).json({ error: 'fixture' }));
  const markdownIt = await readFile(new URL('../crate-local/node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs', import.meta.url));
  app.get('/assets/markdown-it.js', (_req, res) => res.type('text/javascript').send(markdownIt));
  app.use('/app', express.static(new URL('../../web/crate-local/', import.meta.url).pathname, { index: false }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { origin: 'http://127.0.0.1:' + server.address().port, requests, close: () => new Promise(r => server.close(r)) };
}

// The PDS and space host, as vlpds answers (src/xrpc/space.rs): createRecord
// takes the OAuth (DPoP) session, repo = caller, a create of page or block in
// the granted vault only, 400 RecordAlreadyExists for a taken rkey; reads
// take a space credential this host issued.
async function mockPds(context, origin, { revokeStatus = 200, vaultName = 'Field journal', onRevoke, onCreate } = {}) {
  const authority = await Secp256k1Keypair.create();
  const delegations = [], credentials = [];
  const stored = new Map();
  const events = [];
  const cors = { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'authorization, atproto-space-audience, signature, signature-input, content-type, dpop', 'access-control-allow-methods': 'GET, POST' };
  const json = (route, body, status = 200) => route.fulfill({ status, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  await context.route('https://plc.directory/**', route => json(route, {
    id: viewer, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: pds }],
  }));
  await context.route(pds + '/**', async route => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const url = new URL(request.url());
    const name = url.pathname.replace('/xrpc/', '');
    const params = Object.fromEntries(url.searchParams);
    const headers = await request.allHeaders();
    events.push(request.method() + ' ' + name + (params.collection ? ' ' + params.collection : ''));
    if (name === '/oauth/revoke' && onRevoke) await onRevoke(request.postData());
    if (name === '/oauth/revoke') return revokeStatus === 200 ? json(route, {}) : json(route, { error: 'server_error' }, revokeStatus);
    if (name === 'com.atproto.space.createRecord') {
      assert.equal(request.method(), 'POST');
      assert.equal(headers.authorization, 'DPoP migrate-access', 'the migrate grant, never the reader’s');
      const body = JSON.parse(request.postData());
      assert.equal(body.repo, viewer);
      assert.equal(body.space, vault);
      assert.ok(['ink.fieldnotes.page', 'ink.fieldnotes.block'].includes(body.collection), body.collection);
      assert.equal(body.record.$type, body.collection);
      assert.match(body.rkey, /^[2-7a-z]{13}$/);
      const id = body.collection + '/' + body.rkey;
      if (await onCreate?.(events.filter(e => e.includes('createRecord')).length) === 'limited') {
        return route.fulfill({ status: 429, headers: { ...cors, 'access-control-expose-headers': 'retry-after', 'retry-after': '30' }, body: '{}' });
      }
      if (stored.has(id)) return json(route, { error: 'RecordAlreadyExists', message: 'Record already exists' }, 400);
      stored.set(id, body.record);
      return json(route, { uri: vault + '/' + viewer + '/' + id, cid: 'bafyfixture' });
    }
    if (name === 'com.atproto.space.listSpaces') return json(route, { spaces: [{ space: vault }] });
    if (name === 'com.atproto.space.getDelegationToken') {
      const token = 'delegation-fixture-' + delegations.length;
      delegations.push(token);
      return json(route, { token });
    }
    if (name === 'com.atproto.space.authorizeSpaceSync') {
      const body = JSON.parse(request.postData());
      assert.ok(delegations.includes(body.delegationToken));
      const credential = await createSpaceCredential({ iss: viewer, sub: vault, keyId: body.credentialKey, keypair: authority });
      credentials.push(credential);
      return json(route, { credential });
    }
    const token = headers.authorization?.replace(/^Atproto-Space-Credential /, '');
    assert.ok(credentials.includes(token), 'reads use a space credential');
    await verifyCredentialSig(headers, JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).cnf.kid);
    if (name === 'com.atproto.space.listRecords') {
      if (params.collection === 'ink.fieldnotes.info') {
        return json(route, { records: [{ collection: 'ink.fieldnotes.info', rkey: 'self', cid: 'bafyinfo', value: { $type: 'ink.fieldnotes.info', name: vaultName } }] });
      }
      return json(route, { records: [...stored].filter(([id]) => id.startsWith(params.collection + '/'))
        .map(([id, value]) => ({ uri: vault + '/' + viewer + '/' + id, collection: params.collection, rkey: id.split('/')[1], cid: 'bafyfixture', value })) });
    }
    return json(route, { error: 'unexpected' }, 400);
  });
  return { stored, events };
}

const watch = () => {
  window.__violations = [];
  document.addEventListener('securitypolicyviolation', event => window.__violations.push(event.violatedDirective + ' ' + event.blockedURI));
  localStorage.setItem('crate-vault-grant', JSON.stringify({ expiresAt: new Date(Date.now() + 864e5).toISOString() }));
};

const revokedText = 'Copy access was revoked.';
const failedText = "Removed from this browser. If 'Crate copy to FieldNotes' still shows in your PDS's connected apps, revoke it there.";

async function copyRun({ revokeStatus = 200, expected = revokedText } = {}) {
  const { chromium } = await import(pathToFileURL(resolve(playwright)));
  const browser = await chromium.launch({ ...(process.env.CRATE_PLAYWRIGHT_CHANNEL && { channel: process.env.CRATE_PLAYWRIGHT_CHANNEL }) });
  const server = await harness();
  const problems = [];
  const consoleText = [];
  try {
    const context = await browser.newContext();
    await context.addInitScript(watch);
    await context.addInitScript(([key, value]) => localStorage.setItem(key, value), ['crate-migrate-vaults', JSON.stringify({ [space]: vault })]);
    await context.route('**/app/vault-oauth-client.js', route => route.fulfill({ status: 200, contentType: 'text/javascript', body: fakeLibrary }));
    const network = await mockPds(context, server.origin, { revokeStatus });
    const page = await context.newPage();
    page.on('pageerror', error => problems.push('pageerror: ' + error));
    page.on('console', message => {
      consoleText.push(message.text());
      if (/content security policy|trusted ?type|refused to/i.test(message.text())) problems.push('console: ' + message.text());
    });
    // Back from consent for this vault.
    await page.goto(server.origin + '/oauth/vault-migrate/' + skey + '/callback#code=fixture-code&state=s1');
    await page.waitForFunction(() => /Copy access granted/.test(document.getElementById('migrate-grant-status').textContent));
    // The one crate mapped to the granted vault is previewed again.
    await page.waitForFunction(() => /Next: review the copy\./.test(document.getElementById('migrate-next').textContent));
    await page.click('#migrate-copy-review');
    await page.waitForFunction(() => !document.getElementById('migrate-copy-start').disabled);
    assert.match(await page.textContent('#migrate-copy-confirm'), /^Copy “Demo” into the vault “Field journal”: 2 docs as 4 pages \(2 folder pages\) and \d+ blocks; 2 docs skipped\.$/);
    assert.equal(network.stored.size, 0, 'nothing written before the confirm');

    await page.click('#migrate-copy-start');
    await page.waitForFunction(() => !/^Copying/.test(document.getElementById('migrate-copy-status').textContent));
    // The converter build is in the text the owner keeps.
    assert.equal(await page.textContent('#migrate-copy-status'), 'Copy finished. ' + expected + ' Converter c0ffee1.');
    const counts = Object.fromEntries((await page.locator('#migrate-copy-counts li').allTextContents()).map(line => [line.slice(0, line.lastIndexOf(': ')), line.slice(line.lastIndexOf(': ') + 2)]));
    assert.equal(counts.Created, String(network.stored.size));
    assert.deepEqual([counts['Already present'], counts.Failed, counts['Skipped: hidden'], counts['Skipped: outside author'], counts['Docs verified'], counts['Docs mismatched'], counts['Docs unverified'],
      counts['Folder pages verified'], counts['Folder pages mismatched'], counts['Folder pages unverified']],
      ['0', '0', '1', '1', '2', '0', '0', '2', '0', '0']);

    // Folder pages: notes > sub > n, written parents first; none for the
    // skipped doc's folder.
    const pages = [...network.stored].filter(([id]) => id.startsWith('ink.fieldnotes.page/')).map(([id, value]) => ({ rkey: id.split('/')[1], value }));
    const titled = title => pages.find(p => p.value.title === title);
    assert.equal(pages.length, 4);
    assert.equal(titled('private'), undefined, 'no page for a folder whose docs are all skipped');
    assert.equal(titled('notes').value.parent, undefined);
    assert.equal(titled('sub').value.parent, titled('notes').rkey);
    assert.equal(pages.find(p => p.value.parent === titled('sub').rkey)?.value.title, 'n');
    assert.equal(titled('Plan ' + marker).value.parent, undefined);
    const order = [...network.stored.keys()];
    assert.ok(order.indexOf('ink.fieldnotes.page/' + titled('notes').rkey) < order.indexOf('ink.fieldnotes.page/' + titled('sub').rkey));
    assert.ok(order.indexOf('ink.fieldnotes.page/' + titled('sub').rkey) < order.indexOf('ink.fieldnotes.page/' + titled('n').rkey));

    // Writes: page and block creates only, then the revoke, then the reads.
    const writes = network.events.filter(e => e.includes('createRecord'));
    assert.equal(writes.length, network.stored.size);
    const revokeAt = network.events.indexOf('POST /oauth/revoke');
    const lastWrite = network.events.lastIndexOf(writes.at(-1));
    const verifyReads = network.events.map((e, i) => [e, i]).filter(([e, i]) => i > lastWrite && /listRecords ink\.fieldnotes\.(page|block)/.test(e));
    assert.ok(revokeAt > lastWrite, 'revoked after writing');
    assert.equal(verifyReads.length, 2);
    assert.ok(verifyReads.every(([, i]) => i > revokeAt), 'revoked before verifying');
    assert.equal(network.events.filter(e => /putRecord|deleteRecord|applyWrites|getRecord/.test(e)).length, 0);
    const written = JSON.stringify([...network.stored.values()]);
    assert.doesNotMatch(written, /HIDDEN-|OUTSIDE-/, 'skipped docs are never written');
    assert.match(written, /Originally by @agent\.example in Crate\./);
    assert.doesNotMatch(written, /did:/);
    assert.equal(await page.evaluate(() => window.__xss), undefined);

    // The migrate store is empty after the run.
    const keysLeft = await page.evaluate(() => new Promise(done => {
      const request = indexedDB.open('crate-vault-migrate-oauth');
      request.onsuccess = () => {
        const all = request.result.transaction('kv').objectStore('kv').getAllKeys();
        all.onsuccess = () => { request.result.close(); done(all.result.length); };
      };
    }));
    assert.equal(keysLeft, 0);

    // Content never reached Crate's server or the console.
    for (const { line, body } of server.requests) {
      assert.doesNotMatch(line + body, new RegExp(marker), line);
      if (!line.startsWith('GET ')) assert.match(line, /^POST \/api\/operations\/(list_crates|list_documents|get_record|profile)$/);
    }
    for (const text of consoleText) assert.doesNotMatch(text, new RegExp(marker));

    await page.waitForTimeout(300);
    assert.deepEqual(await page.evaluate(() => window.__violations), []);
    assert.deepEqual(problems, []);
  } finally {
    await browser.close();
    await server.close();
  }
}

test('copy run: one crate, create-only, revoked before verifying, verified; no content to Crate or the console', { skip }, () => copyRun());

test('copy run: a PDS that refuses the revocation (500) is reported as such; the grant is still wiped here', { skip }, () =>
  copyRun({ revokeStatus: 500, expected: failedText }));

test('a stored write grant from an earlier page load is revoked and wiped at load', { skip }, async () => {
  const { chromium } = await import(pathToFileURL(resolve(playwright)));
  const browser = await chromium.launch({ ...(process.env.CRATE_PLAYWRIGHT_CHANNEL && { channel: process.env.CRATE_PLAYWRIGHT_CHANNEL }) });
  const server = await harness();
  try {
    const context = await browser.newContext();
    await context.addInitScript(watch);
    await context.route('**/app/vault-oauth-client.js', route => route.fulfill({ status: 200, contentType: 'text/javascript', body: fakeLibrary }));
    const network = await mockPds(context, server.origin);
    const page = await context.newPage();
    await page.goto(server.origin + '/oauth/vault-migrate/' + skey + '/callback#code=fixture-code&state=s1');
    await page.waitForFunction(() => /Copy access granted/.test(document.getElementById('migrate-grant-status').textContent));
    assert.equal(network.events.filter(e => e === 'POST /oauth/revoke').length, 0);
    // A later load (not this vault's consent coming back) finds it and ends it.
    await page.goto(server.origin + '/app/vault');
    await page.waitForSelector('#migrate-preview:not([hidden])');
    await page.waitForFunction(() => new Promise(done => {
      const request = indexedDB.open('crate-vault-migrate-oauth');
      request.onsuccess = () => {
        const all = request.result.transaction('kv').objectStore('kv').getAllKeys();
        all.onsuccess = () => { request.result.close(); done(all.result.length === 0); };
      };
    }));
    assert.equal(network.events.filter(e => e === 'POST /oauth/revoke').length, 1);
    assert.equal(network.stored.size, 0);
    await page.waitForFunction(() => /earlier visit was ended\. Copy access was revoked\./.test(document.getElementById('migrate-grant-status').textContent));
  } finally {
    await browser.close();
    await server.close();
  }
});

const storedKeys = page => page.evaluate(() => new Promise(done => {
  const request = indexedDB.open('crate-vault-migrate-oauth');
  request.onsuccess = () => {
    const all = request.result.transaction('kv').objectStore('kv').getAllKeys();
    all.onsuccess = () => { request.result.close(); done(all.result.length); };
  };
}));

// The owner's real path, with nothing stored beforehand: preview, Allow
// copying, the PDS redirect back to the callback, then Review and Copy now
// with no other click. The crate maps to the vault named like it.
test('real flow: preview, allow, back from consent, review and copy with no extra clicks', { skip }, async () => {
  const { chromium } = await import(pathToFileURL(resolve(playwright)));
  const browser = await chromium.launch({ ...(process.env.CRATE_PLAYWRIGHT_CHANNEL && { channel: process.env.CRATE_PLAYWRIGHT_CHANNEL }) });
  const server = await harness();
  const problems = [];
  try {
    const context = await browser.newContext();
    await context.addInitScript(watch);
    await context.route('**/app/vault-oauth-client.js', route => route.fulfill({ status: 200, contentType: 'text/javascript', body: fakeLibrary }));
    const network = await mockPds(context, server.origin, { vaultName: 'Demo' });
    const page = await context.newPage();
    page.on('pageerror', error => problems.push('pageerror: ' + error));
    page.on('console', message => { if (/content security policy|trusted ?type|refused to/i.test(message.text())) problems.push('console: ' + message.text()); });

    const next = () => page.textContent('#migrate-next');
    const waitNext = text => page.waitForFunction(t => document.getElementById('migrate-next').textContent === t, text);
    await page.goto(server.origin + '/app/vault');
    await page.waitForSelector('#migrate-preview:not([hidden])');
    // One crate picker, for the preview and the copy.
    assert.equal(await page.locator('#migrate-preview select').count(), 1);
    assert.equal(await page.locator('#migrate-copy-crate, #migrate-grant-vault').count(), 0);
    await waitNext('Next: choose a crate.');
    await page.selectOption('#migrate-crate', { label: 'Demo' });
    await waitNext('Next: preview Demo.');
    assert.equal(await page.isDisabled('#migrate-grant-allow'), true);
    assert.equal(await page.isDisabled('#migrate-copy-review'), true);
    await page.click('#migrate-run');
    await page.waitForFunction(() => /Preview only/.test(document.getElementById('migrate-status').textContent));
    // The target is shown and stored; the next step names it.
    await waitNext('Next: allow copying to Demo.');
    assert.equal(await page.textContent('#migrate-grant-allow'), 'Allow copying to Demo');
    assert.equal(await page.locator('#migrate-results select option:checked').textContent(), 'Demo');
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('crate-migrate-vaults'))), { [space]: vault });
    await Promise.all([page.waitForURL('**/app/vault'), page.click('#migrate-grant-allow')]);

    // Back from consent: the grant is kept, the preview list is back and the
    // copy step is set up for this crate and vault.
    await page.waitForFunction(() => /Copy access granted/.test(document.getElementById('migrate-grant-status').textContent));
    await page.waitForFunction(() => /Preview only/.test(document.getElementById('migrate-status').textContent));
    assert.ok(await page.locator('#migrate-results select').count() >= 1, 'the preview list with its target vault is shown');
    assert.equal(await page.locator('#migrate-crate option:checked').textContent(), 'Demo');
    await waitNext('Next: review the copy.');

    // Preview again: the code is not redeemed twice and the grant survives.
    await page.click('#migrate-run');
    await page.waitForFunction(() => /Preview only/.test(document.getElementById('migrate-status').textContent));
    assert.match(await page.textContent('#migrate-grant-status'), /Copy access granted/);
    assert.equal(await storedKeys(page) > 0, true, 'the grant is still stored');
    assert.equal(network.events.filter(e => e === 'POST /oauth/revoke').length, 0);

    // A target changed after Review undoes the review.
    await page.click('#migrate-copy-review');
    await page.waitForFunction(() => !document.getElementById('migrate-copy-start').disabled);
    await page.selectOption('#migrate-results select', '');
    assert.equal(await page.isDisabled('#migrate-copy-start'), true);
    await page.click('#migrate-copy-review');
    await page.waitForFunction(() => /Choose a target vault/.test(document.getElementById('migrate-copy-status').textContent));
    assert.equal(await page.isDisabled('#migrate-copy-start'), true);
    await page.selectOption('#migrate-results select', { label: 'Demo' });

    await waitNext('Next: review the copy.');
    await page.click('#migrate-copy-review');
    await page.waitForFunction(() => !document.getElementById('migrate-copy-start').disabled);
    assert.equal(await next(), 'Next: copy now.');
    assert.match(await page.textContent('#migrate-copy-confirm'), /^Copy “Demo” into the vault “Demo”: 2 docs as 4 pages/);
    assert.equal(network.stored.size, 0);
    await page.click('#migrate-copy-start');
    await page.waitForFunction(() => !/^Copying/.test(document.getElementById('migrate-copy-status').textContent));
    assert.equal(await page.textContent('#migrate-copy-status'), 'Copy finished. ' + revokedText + ' Converter c0ffee1.');
    assert.equal(await next(), 'Done: Demo: Copy finished.');

    const writes = network.events.filter(e => e.includes('createRecord'));
    assert.ok(writes.length > 0);
    assert.equal(writes.length, network.stored.size);
    assert.ok([...network.stored.keys()].every(id => /^ink\.fieldnotes\.(page|block)\//.test(id)));
    assert.equal(network.events.filter(e => /putRecord|deleteRecord|applyWrites/.test(e)).length, 0);
    const revokeAt = network.events.indexOf('POST /oauth/revoke');
    assert.ok(revokeAt > network.events.lastIndexOf(writes.at(-1)));
    assert.ok(network.events.slice(revokeAt).some(e => /listRecords ink\.fieldnotes\.page/.test(e)), 'verified after the revoke');
    assert.equal(await storedKeys(page), 0);
    await page.waitForTimeout(300);
    assert.deepEqual(await page.evaluate(() => window.__violations), []);
    assert.deepEqual(problems, []);
  } finally {
    await browser.close();
    await server.close();
  }
});

test('a grant that comes back for a vault not in the owner’s list is revoked at the PDS, not kept', { skip }, async () => {
  const { chromium } = await import(pathToFileURL(resolve(playwright)));
  const browser = await chromium.launch({ ...(process.env.CRATE_PLAYWRIGHT_CHANNEL && { channel: process.env.CRATE_PLAYWRIGHT_CHANNEL }) });
  const server = await harness();
  try {
    const context = await browser.newContext();
    await context.addInitScript(watch);
    await context.route('**/app/vault-oauth-client.js', route => route.fulfill({ status: 200, contentType: 'text/javascript', body: fakeLibrary }));
    const network = await mockPds(context, server.origin);
    const page = await context.newPage();
    await page.goto(server.origin + '/oauth/vault-migrate/notlisted/callback#code=fixture-code&state=s1');
    await page.waitForFunction(() => /not one of yours/.test(document.getElementById('migrate-grant-status').textContent));
    assert.match(await page.textContent('#migrate-grant-status'), /Copy access was revoked\./);
    assert.equal(network.events.filter(e => e === 'POST /oauth/revoke').length, 1);
    assert.equal(await storedKeys(page), 0);
    assert.equal(network.stored.size, 0);
  } finally {
    await browser.close();
    await server.close();
  }
});

// Sign-out while a copy runs. `at` is where the copy is held: the run's
// configuration fetch, its second write, or a rate-limit wait. `by` is who
// signs out: this reader page, a reader page in another tab, or Crate.
const failedSignOut = "Signed out of FieldNotes. Removed from this browser. If 'Crate vault reader' or 'Crate copy to FieldNotes' still shows in your PDS's connected apps, revoke it there.";
const stoppedText = 'Copy stopped because you signed out. One write may still land.';
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

async function signOutDuringCopy({ at = 'write', by = 'here', revokeStatus = 200, revokeHangs, check }) {
  const { chromium } = await import(pathToFileURL(resolve(playwright)));
  const browser = await chromium.launch({ ...(process.env.CRATE_PLAYWRIGHT_CHANNEL && { channel: process.env.CRATE_PLAYWRIGHT_CHANNEL }) });
  const server = await harness();
  const problems = [];
  const reached = deferred(), release = deferred();
  const revoked = [];
  try {
    const context = await browser.newContext();
    await context.addInitScript(watch);
    await context.addInitScript(([key, value]) => localStorage.setItem(key, value), ['crate-migrate-vaults', JSON.stringify({ [space]: vault })]);
    await context.route('**/app/vault-oauth-client.js', route => route.fulfill({ status: 200, contentType: 'text/javascript', body: fakeLibrary }));
    const network = await mockPds(context, server.origin, {
      revokeStatus,
      onRevoke: async body => { revoked.push(body); if (body === revokeHangs) await new Promise(() => {}); },
      onCreate: async n => {
        if (n !== 2) return undefined;
        reached.resolve();
        if (at === 'limited') return 'limited';
        if (at === 'write') await release.promise;
        return undefined;
      },
    });
    // The other tab is open before the copy access exists.
    let other;
    if (by !== 'here') {
      other = await context.newPage();
      await other.goto(server.origin + (by === 'reader tab' ? '/app/vault' : '/app/doc-links.js'));
      if (by === 'reader tab') await other.waitForFunction(() => !document.getElementById('migrate-preview').hidden && document.getElementById('vault-choice').childElementCount > 1);
    }
    const page = await context.newPage();
    page.on('pageerror', error => problems.push('pageerror: ' + error));
    await page.goto(server.origin + '/oauth/vault-migrate/' + skey + '/callback#code=fixture-code&state=s1');
    await page.waitForFunction(() => /Next: review the copy\./.test(document.getElementById('migrate-next').textContent));
    await page.click('#migrate-copy-review');
    await page.waitForFunction(() => !document.getElementById('migrate-copy-start').disabled);
    if (at === 'config') await page.route('**/app/vault-migration-config', async route => { reached.resolve(); await release.promise; await route.continue().catch(() => {}); });
    // Everything the two status lines ever say from here on.
    await page.evaluate(() => {
      window.__said = [];
      for (const id of ['vault-status', 'migrate-copy-status', 'migrate-next']) {
        new MutationObserver(() => window.__said.push(id + ': ' + document.getElementById(id).textContent)).observe(document.getElementById(id), { childList: true, characterData: true, subtree: true });
      }
    });
    await page.click('#migrate-copy-start');
    await reached.promise;
    if (at === 'limited') await page.waitForTimeout(300);
    const started = Date.now();
    let copyAccess;
    if (by === 'here') await page.click('#vault-signout');
    else if (by === 'reader tab') await other.click('#vault-signout');
    else copyAccess = await other.evaluate(did => import('/app/reader-store.js').then(store => store.endReaderSession({ revoke: () => import('/app/vault-app.js').then(app => app.revokeStoredSession({ viewerDid: did })) })), viewer);
    // The page says the copy stopped while the write is still out.
    await page.waitForFunction(text => document.getElementById('migrate-copy-status').textContent.startsWith(text), stoppedText);
    await page.waitForTimeout(200);
    release.resolve();
    const signedOut = by === 'reader tab' ? other : page;
    await signedOut.waitForFunction(() => /^Signed out/.test(document.getElementById('vault-status').textContent), undefined, { timeout: 15000 });
    await page.waitForTimeout(1000);
    const writes = network.events.filter(e => e.includes('createRecord')).length;
    assert.equal(writes, at === 'config' ? 0 : 2, 'no write starts after the sign-out');
    assert.equal(network.stored.size, { config: 0, limited: 1, write: 2 }[at]);
    const text = id => page.textContent('#' + id);
    const said = await page.evaluate(() => window.__said);
    assert.ok(said.every(line => !/Copy finished/.test(line)), said.join('\n'));
    const stop = said.findIndex(line => line.startsWith('migrate-copy-status: Copy stopped'));
    assert.ok(stop !== -1 && said.slice(stop).every(line => !/: Copying/.test(line)), 'no progress after the stop');
    assert.equal(await page.isDisabled('#migrate-copy-start'), true);
    assert.equal(await page.isDisabled('#migrate-copy-review'), true);
    await check({ page, other, signedOut, text, said, revoked, copyAccess, took: Date.now() - started, network });
    assert.deepEqual(await page.evaluate(() => window.__violations), []);
    assert.deepEqual(problems, []);
  } finally {
    release.resolve();
    await browser.close();
    await server.close();
  }
}
const bothRevoked = revoked => assert.deepEqual([...new Set(revoked)].sort(), ['token=migrate-access', 'token=reader-access']);

for (const at of ['config', 'write', 'limited']) {
  test('sign-out during a copy (' + at + '): it stops, both accesses are revoked, and the page says so', { skip }, () => signOutDuringCopy({ at, check: async ({ page, text, revoked }) => {
    assert.equal(await text('vault-status'), 'Signed out of FieldNotes. Access was revoked.');
    assert.ok((await text('migrate-copy-status')).startsWith(stoppedText + ' ' + revokedText));
    bothRevoked(revoked);
    assert.equal(revoked.length, 2, 'each revoked once');
    assert.deepEqual(await page.evaluate(async () => (await indexedDB.databases()).map(db => db.name)), []);
  } }));
}

test('sign-out during a copy: a refused revocation is never called revoked', { skip }, () => signOutDuringCopy({ revokeStatus: 500, check: async ({ text, said }) => {
  assert.equal(await text('vault-status'), failedSignOut);
  assert.ok((await text('migrate-copy-status')).startsWith(stoppedText + ' ' + failedText));
  assert.ok(said.every(line => !/was revoked/.test(line)), said.join('\n'));
} }));

for (const token of ['token=reader-access', 'token=migrate-access']) {
  test('sign-out during a copy: a revocation that never answers (' + token + ') ends as unconfirmed', { skip }, () => signOutDuringCopy({ revokeHangs: token, check: async ({ text, took }) => {
    assert.equal(await text('vault-status'), failedSignOut);
    assert.ok(took >= 5000 && took < 12000, String(took));
  } }));
}

test('reader sign-out in another tab stops the copy here, and that tab revokes its access', { skip }, () => signOutDuringCopy({ by: 'reader tab', check: async ({ other, text, revoked }) => {
  assert.equal(await text('vault-status'), 'Signed out of FieldNotes in another tab.');
  assert.ok((await text('migrate-copy-status')).startsWith(stoppedText));
  assert.doesNotMatch(await text('migrate-copy-status'), /revoked/);
  assert.equal(await other.textContent('#vault-status'), 'Signed out of FieldNotes. Access was revoked.');
  bothRevoked(revoked);
} }));

for (const [status, expected] of [[200, 'revoked'], [500, 'failed']]) {
  test('Crate sign-out during a copy stops it and reports the copy access as ' + expected, { skip }, () => signOutDuringCopy({ by: 'crate', revokeStatus: status, check: async ({ text, copyAccess, revoked }) => {
    assert.equal(copyAccess, expected);
    assert.equal(await text('vault-status'), 'Signed out of FieldNotes in another tab.');
    assert.ok((await text('migrate-copy-status')).startsWith(stoppedText));
    assert.doesNotMatch(await text('migrate-copy-status'), /revoked/);
    assert.ok(revoked.includes('token=migrate-access'));
  } }));
}
