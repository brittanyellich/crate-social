// Browser tests for the vault reader page, in Chrome through Playwright, with
// the PDS, space host and PLC directory mocked here and the OAuth library
// replaced by a fake that keeps its session in the same IndexedDB database.
// Skipped unless CRATE_PLAYWRIGHT_MODULE points at playwright's index.mjs
// (CRATE_PLAYWRIGHT_CHANNEL=chrome uses the installed Chrome), and failed,
// not skipped, when CRATE_REQUIRE_BROWSER_TESTS=1. CI pins Playwright in
// scripts/browser-tests (.github/workflows/vault-e2e.yml).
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
// CI sets CRATE_REQUIRE_BROWSER_TESTS=1: there a missing Playwright is a
// failure, never a skip.
const required = process.env.CRATE_REQUIRE_BROWSER_TESTS === '1';
const skip = playwright || required ? false : 'set CRATE_PLAYWRIGHT_MODULE to run the browser tests';

test('browser tests run where they are required', () => {
  if (!required) return;
  assert.ok(playwright, 'CRATE_REQUIRE_BROWSER_TESTS=1 but CRATE_PLAYWRIGHT_MODULE is not set');
});

// Synthetic identifiers only.
const viewer = 'did:plc:' + 'a'.repeat(24);
const friend = 'did:plc:' + 'c'.repeat(24);
const stranger = 'did:plc:' + 'd'.repeat(24);
const vault = 'at:space/' + viewer + '/ink.fieldnotes.vault/self';
const pds = 'https://pds.example';
const scope = 'atproto space:ink.fieldnotes.vault?authority=' + viewer + '&action=read';
const marker = 'FIXTURE-MARKER-Q7';
const blockKeys = ['blkrkey0001', 'blkrkey0002', 'blkrkey0003', 'blkrkey0004'];

const facet = (text, part, feature) => {
  const start = Buffer.byteLength(text.slice(0, text.indexOf(part)));
  return { index: { byteStart: start, byteEnd: start + Buffer.byteLength(part) }, features: [{ $type: 'ink.fieldnotes.facet#' + feature.type, ...feature }] };
};
const block = (rkey, page, pos, value) => ({ collection: 'ink.fieldnotes.block', rkey, cid: 'bafy' + rkey, value: { $type: 'ink.fieldnotes.block', page, pos, ...value } });
const mentions = '@me and @friend and ' + stranger;
const xssTexts = [
  '<script>window.__xss = 1</script>', '<img src=x onerror="window.__xss = 2">', '[x](javascript:window.__xss=3)',
  '<a href="javascript:window.__xss=4">a</a>', '<svg onload="window.__xss=5">', '<iframe srcdoc="<script>parent.__xss=6</script>">',
  '&lt;script&gt;window.__xss=7&lt;/script&gt;', '<javascript:window.__xss=8>', '[y](data:text/html,<script>parent.__xss=9</script>)',
];
const records = {
  'ink.fieldnotes.info': [{ collection: 'ink.fieldnotes.info', rkey: 'self', cid: 'bafyinfo', value: { $type: 'ink.fieldnotes.info', name: 'Field journal', createdAt: '2026-12-01T00:00:00Z' } }],
  'ink.fieldnotes.page': [
    { collection: 'ink.fieldnotes.page', rkey: 'garden', cid: 'bafyp1', value: { $type: 'ink.fieldnotes.page', title: 'Garden plan' } },
    { collection: 'ink.fieldnotes.page', rkey: friend, cid: 'bafyp3', value: { $type: 'ink.fieldnotes.page', title: 'About ' + friend } },
    { collection: 'ink.fieldnotes.page', rkey: 'corpus', cid: 'bafyp2', value: { $type: 'ink.fieldnotes.page', title: '<img src=x onerror="window.__xss=10">Corpus' } },
    { collection: 'ink.fieldnotes.page', rkey: 'chat', cid: 'bafym', value: { $type: 'ink.fieldnotes.message', text: 'a chat message ' + marker } },
  ],
  'ink.fieldnotes.block': [
    block(blockKeys[0], 'garden', 'a', { text: marker + ' tomatoes', kind: 'heading1' }),
    block(blockKeys[1], 'garden', 'b', { text: mentions, facets: [
      facet(mentions, '@me', { type: 'mention', did: viewer }), facet(mentions, '@friend', { type: 'mention', did: friend }),
      facet(mentions, stranger, { type: 'mention', did: stranger }),
    ] }),
    block('typeddid', 'garden', 'bb', { text: 'typed ' + friend + ' plainly' }),
    block('linkdid', 'garden', 'bd', { text: 'about them', facets: [facet('about them', 'them', { type: 'pageLink', page: friend, block: friend })] }),
    block(friend, friend, 'a', { text: 'a page whose key looks like an identity' }),
    block('codedid', 'garden', 'bc', { kind: 'code', text: 'x = "' + stranger + '"' }),
    block('todo1', 'garden', 'be', { kind: 'todo', text: 'sow seeds' }),
    block('todo2', 'garden', 'bf', { kind: 'todo', text: 'buy compost', checked: true }),
    block(blockKeys[2], 'garden', 'c', { text: 'see corpus', facets: [facet('see corpus', 'corpus', { type: 'pageLink', page: 'corpus' })] }),
    block(blockKeys[3], 'corpus', 'a', { kind: 'code', lang: '"><svg onload=window.__xss=11>', text: '</code><script>window.__xss=12</script>' }),
    ...xssTexts.map((text, i) => block('xss' + i, 'corpus', 'b' + i, { text, facets: [
      facet(text, text.slice(0, 3), { type: 'link', uri: i % 2 ? 'javascript:window.__xss=13' : 'https://ok.example/" onmouseover="window.__xss=14' }),
    ] })),
    { collection: 'ink.fieldnotes.block', rkey: 'msg', cid: 'bafymsg', value: { $type: 'ink.fieldnotes.message', page: 'garden', pos: 'z', text: 'chat ' + marker } },
  ],
};

// The fake OAuth library: its session lives in the library's IndexedDB
// database, as the real one's does, and the PDS it talks to is mocked below.
const fakeLibrary = `
const dbName = '@atproto-oauth-client';
const openDb = () => new Promise((resolve, reject) => {
  const request = indexedDB.open(dbName, 1);
  request.onupgradeneeded = () => request.result.createObjectStore('session');
  request.onsuccess = () => { request.result.onversionchange = () => request.result.close(); resolve(request.result); };
  request.onerror = () => reject(request.error);
});
const tx = (db, mode, fn) => new Promise((resolve, reject) => {
  const t = db.transaction('session', mode);
  const result = fn(t.objectStore('session'));
  t.oncomplete = () => resolve(result.result);
  t.onerror = () => reject(t.error);
});
const pds = ${JSON.stringify(pds)};
const makeSession = did => ({
  did,
  getTokenInfo: async () => ({ sub: did, aud: pds + '/', scope: ${JSON.stringify(scope)} }),
  fetchHandler: (path, init = {}) => fetch(new URL(path, pds), { ...init, headers: { ...(init.headers ?? {}), authorization: 'DPoP fixture-access' } }),
  getTokenSet: async () => ({ access_token: 'fixture-access' }),
  server: { request: async () => { if (!(await fetch(pds + '/oauth/revoke', { method: 'POST' })).ok) throw new Error('refused'); } },
  signOut: () => fetch(pds + '/oauth/revoke', { method: 'POST' }).then(() => {}),
});
export class BrowserOAuthClient {
  static async load() { const client = new BrowserOAuthClient(); client.db = await openDb(); return client; }
  async initCallback() {
    await tx(this.db, 'readwrite', store => store.put({ did: ${JSON.stringify(viewer)} }, 'current'));
    if (new URLSearchParams(location.search).has('error')) throw new Error('access_denied');
    return { session: makeSession(${JSON.stringify(viewer)}) };
  }
  async initRestore() {
    const saved = await tx(this.db, 'readonly', store => store.get('current'));
    return saved ? { session: makeSession(saved.did) } : undefined;
  }
  async restore(did) { return makeSession(did); }
  async signInRedirect() {}
  async dispose() { this.db.close(); }
}
`;

// Runs in every page before its own scripts: records storage, cache and
// service worker use, CSP violations, and the order in which it sends a
// sign-out broadcast and deletes databases.
const watch = () => {
  const seen = { setItem: [], idbOpen: [], cachesOpen: [], serviceWorker: [], violations: [], signOutOrder: [] };
  window.__seen = seen;
  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) { seen.setItem.push((this === sessionStorage ? 'session:' : '') + key); return setItem.call(this, key, value); };
  const open = IDBFactory.prototype.open;
  IDBFactory.prototype.open = function (name, ...rest) { seen.idbOpen.push(name); return open.call(this, name, ...rest); };
  if (self.CacheStorage) {
    const cacheOpen = CacheStorage.prototype.open;
    CacheStorage.prototype.open = function (name) { seen.cachesOpen.push(name); return cacheOpen.call(this, name); };
  }
  if (navigator.serviceWorker) {
    const register = navigator.serviceWorker.register.bind(navigator.serviceWorker);
    navigator.serviceWorker.register = (...args) => { seen.serviceWorker.push(String(args[0])); return register(...args); };
  }
  document.addEventListener('securitypolicyviolation', event => seen.violations.push(event.violatedDirective + ' ' + event.blockedURI));
  const postMessage = BroadcastChannel.prototype.postMessage;
  BroadcastChannel.prototype.postMessage = function (data) { if (data?.type === 'signOut') seen.signOutOrder.push('broadcast'); return postMessage.call(this, data); };
  const deleteDatabase = IDBFactory.prototype.deleteDatabase;
  IDBFactory.prototype.deleteDatabase = function (name) { seen.signOutOrder.push('delete ' + name); return deleteDatabase.call(this, name); };
};

async function harness({ vaultReader = true } = {}) {
  const env = { CRATE_VAULT_READER: '1', CRATE_VAULT_READER_OWNERS: vaultReader ? viewer : '' };
  const viewerOf = async () => ({ did: viewer, handle: 'me.example' });
  const app = express();
  const appRequests = [];
  app.use(express.text({ type: () => true }));
  app.use((req, _res, next) => {
    appRequests.push({ url: req.originalUrl, method: req.method, headers: JSON.stringify(req.headers), body: typeof req.body === 'string' ? req.body : '' });
    next();
  });
  let port;
  app.use(await vaultReaderRoutes({ viewerOf, origin: 'http://127.0.0.1', env }));
  app.get('/api/session', sessionRoute({ viewerOf, profileOf: async () => ({}), agentOf: async () => ({}), canCreateCommunity: false, indexedSearch: false, env }));
  app.all('/api/*rest', (_req, res) => res.status(503).json({ error: 'fixture' }));
  const markdownIt = await readFile(new URL('../crate-local/node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs', import.meta.url));
  app.get('/assets/markdown-it.js', (_req, res) => res.type('text/javascript').send(markdownIt));
  const index = (await readFile(new URL('../../web/crate-local/index.html', import.meta.url), 'utf8')).replace('<body>', '<body data-auth-mode="atproto">');
  app.get('/app/', (_req, res) => res.type('html').send(index));
  app.use('/app', express.static(new URL('../../web/crate-local/', import.meta.url).pathname, { index: false }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = server.address().port;
  return { origin: 'http://127.0.0.1:' + port, appRequests, close: () => new Promise(r => server.close(r)) };
}

// The PDS (also the space host) and PLC directory, checking what real ones
// would: the delegation token, the credential's key, and every signature.
async function mockNetwork(context, origin) {
  const authority = await Secp256k1Keypair.create();
  const issued = { delegations: [], credentials: [] };
  const spaceRequests = [];
  const revoked = [];
  const cors = { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'authorization, atproto-space-audience, signature, signature-input, content-type', 'access-control-allow-methods': 'GET, POST' };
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
    if (name === '/oauth/revoke') {
      revoked.push(Date.now());
      return json(route, {});
    }
    if (name === 'com.atproto.space.listSpaces') return json(route, { spaces: [{ space: vault }] });
    if (name === 'com.atproto.space.getDelegationToken') {
      assert.equal(params.space, vault);
      const token = 'delegation-fixture-' + issued.delegations.length;
      issued.delegations.push(token);
      return json(route, { token });
    }
    if (name === 'com.atproto.space.authorizeSpaceSync') {
      const body = JSON.parse(request.postData());
      assert.ok(issued.delegations.includes(body.delegationToken));
      const credential = await createSpaceCredential({ iss: viewer, sub: vault, keyId: body.credentialKey, keypair: authority });
      issued.credentials.push(credential);
      return json(route, { credential });
    }
    const headers = await request.allHeaders();
    const token = headers.authorization?.replace(/^Atproto-Space-Credential /, '');
    assert.ok(issued.credentials.includes(token), 'a credential this host issued');
    await verifyCredentialSig(headers, JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).cnf.kid);
    assert.equal(params.space, vault);
    assert.ok(['ink.fieldnotes.page', 'ink.fieldnotes.block', 'ink.fieldnotes.info'].includes(params.collection), 'never asks for ' + params.collection);
    spaceRequests.push({ name, collection: params.collection, at: Date.now() });
    if (name === 'com.atproto.space.listRecords') return json(route, { records: records[params.collection] });
    if (name === 'com.atproto.space.getRecord') {
      // As vlpds does: under a space credential, getRecord needs a MAC requested.
      if (!headers['accept-signature']) return json(route, { error: 'InvalidSpaceMac' }, 400);
      const found = records[params.collection].find(r => r.rkey === params.rkey);
      return found ? json(route, { uri: vault + '/' + viewer + '/' + params.collection + '/' + params.rkey, cid: found.cid, value: found.value }) : json(route, { error: 'RecordNotFound' }, 400);
    }
    return json(route, { error: 'unexpected' }, 400);
  });
  return { issued, spaceRequests, revoked };
}

async function withBrowser(options, fn) {
  const { chromium } = await import(pathToFileURL(resolve(playwright)));
  const browser = await chromium.launch({ ...(process.env.CRATE_PLAYWRIGHT_CHANNEL && { channel: process.env.CRATE_PLAYWRIGHT_CHANNEL }) });
  const server = await harness(options);
  try {
    const context = await browser.newContext();
    await context.addInitScript(watch);
    await context.route('**/app/vault-oauth-client.js', route => route.fulfill({ status: 200, contentType: 'text/javascript', body: fakeLibrary }));
    const network = await mockNetwork(context, server.origin);
    const pageErrors = [];
    context.on('page', page => page.on('pageerror', error => pageErrors.push(String(error))));
    await fn({ context, origin: server.origin, network, appRequests: server.appRequests, pageErrors });
  } finally {
    await browser.close();
    await server.close();
  }
}

const seen = page => page.evaluate(() => window.__seen);

async function connect(context, origin) {
  const page = await context.newPage();
  await page.goto(origin + '/oauth/vault-callback?code=fixture&state=s&iss=' + encodeURIComponent(pds));
  await page.waitForSelector('#vault-pages button');
  return page;
}

test('the reader lists the vault, renders a page safely, and keeps content off Crate and out of storage', { skip }, async () => {
  await withBrowser({}, async ({ context, origin, network, appRequests, pageErrors }) => {
    const page = await connect(context, origin);
    assert.equal(new URL(page.url()).pathname, '/app/vault', 'callback URL replaced');
    assert.equal(await page.inputValue('#vault-choice'), '0');
    assert.equal(await page.textContent('#vault-choice option:checked'), 'Field journal');
    assert.deepEqual(await page.locator('#vault-pages button').allTextContents(), ['<img src=x onerror="window.__xss=10">Corpus', 'About a collaborator', 'Garden plan']);
    await page.click('text=Garden plan');
    await page.waitForSelector('#vault-view h1');
    assert.match(await page.textContent('#vault-view h2'), new RegExp(marker));
    assert.deepEqual(await page.locator('#vault-view mark.vault-mention').allTextContents(), ['@me.example'], 'the viewer’s own handle, highlighted');
    const paragraph = await page.textContent('#vault-view p');
    assert.match(paragraph, /@me\.example and @friend and a collaborator/, 'others show their typed text, never a DID');
    assert.doesNotMatch(await page.content(), /did:[a-z]+:/i, 'no DID anywhere in the DOM');
    assert.doesNotMatch(await page.content(), /chat message|chat FIXTURE/, 'messages never reach the page');
    // FieldNotes todo blocks: read-only checkboxes, as in the main app.
    assert.deepEqual(await page.$$eval('#vault-view .task-list-item', items => items.map(item => {
      const box = item.querySelector('input.task-checkbox');
      box.click();
      return [item.textContent.trim(), box.type, box.disabled, box.checked];
    })), [['sow seeds', 'checkbox', true, false], ['buy compost', 'checkbox', true, true]]);
    if (process.env.CRATE_VAULT_SCREENSHOTS) await page.screenshot({ path: resolve(process.env.CRATE_VAULT_SCREENSHOTS, 'vault-reader.png'), fullPage: true, caret: 'initial' });

    // In-page link to the corpus page: the XSS corpus, through the reassembler.
    // By name: the garden page links to another page first, and has a <pre> too.
    await page.click('#vault-view a[href^="#vault-page-"]:text-is("corpus")');
    await page.waitForSelector('#vault-view h1:has-text("Corpus")');
    const audit = await page.evaluate(() => {
      const root = document.getElementById('vault-view');
      const allowed = new Set(['H1', 'H2', 'H3', 'P', 'BR', 'PRE', 'CODE', 'A', 'EM', 'STRONG', 'S', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'HR', 'INPUT', 'MARK']);
      return {
        xss: window.__xss,
        tags: [...root.querySelectorAll('*')].map(e => e.tagName).filter(t => !allowed.has(t)),
        handlers: [...root.querySelectorAll('*')].flatMap(e => [...e.attributes].map(a => a.name)).filter(n => n.startsWith('on') || n === 'style' || n === 'srcdoc'),
        hrefs: [...root.querySelectorAll('a')].map(a => a.getAttribute('href')),
      };
    });
    assert.equal(audit.xss, undefined);
    assert.deepEqual(audit.tags, []);
    assert.deepEqual(audit.handlers, []);
    assert.ok(audit.hrefs.some(href => href.startsWith('https://ok.example/')), 'the corpus links were rendered');
    for (const href of audit.hrefs) assert.match(href, /^(https:\/\/ok\.example\/%22%20onmouseover=%22window\.__xss=14|#vault-page-)/);

    const { setItem, idbOpen, cachesOpen, serviceWorker, violations } = await seen(page);
    assert.deepEqual([...new Set(setItem)], ['crate-vault-grant'], 'the opt-in key only');
    assert.deepEqual([...new Set(idbOpen)], ['@atproto-oauth-client'], 'the OAuth database only');
    assert.deepEqual(cachesOpen, []);
    assert.deepEqual(serviceWorker, []);
    assert.deepEqual(violations, [], 'no Trusted Types or CSP violation');
    assert.deepEqual(pageErrors, []);
    assert.equal(await page.evaluate(async () => (await caches.keys()).length), 0);

    const secrets = [marker, ...blockKeys, 'tomatoes', 'Field journal', 'Garden plan', ...network.issued.delegations, ...network.issued.credentials];
    assert.ok(network.issued.delegations.length && network.issued.credentials.length);
    for (const request of appRequests) for (const secret of secrets) {
      assert.ok(!(request.url + request.headers + request.body).includes(secret), request.method + ' ' + request.url + ' carries ' + secret.slice(0, 20));
    }
  });
});

test('Trusted Types: only crate-markdown, no default policy, raw HTML refused; renderer corpus and table classes', { skip }, async () => {
  await withBrowser({}, async ({ context, origin }) => {
    const page = await connect(context, origin);
    const result = await page.evaluate(async () => {
      const outcome = fn => { try { fn(); return 'allowed'; } catch (error) { return error.name; } };
      const scratch = document.createElement('div');
      const checks = {
        rawHtml: outcome(() => { scratch.innerHTML = '<b>x</b>'; }),
        defaultPolicy: outcome(() => trustedTypes.createPolicy('default', { createHTML: s => s })),
        otherPolicy: outcome(() => trustedTypes.createPolicy('other', { createHTML: s => s })),
      };
      // Violation events arrive asynchronously; let the deliberate ones land first.
      await new Promise(r => setTimeout(r, 100));
      const deliberate = window.__seen.violations.splice(0).length;
      const [{ renderVaultPage, vaultRenderer }, { default: MarkdownIt }, { taskLists }] = await Promise.all([import('/app/vault-render.js'), import('/assets/markdown-it.js'), import('/app/markdown-rules.js')]);
      const corpus = [
        '<script>window.__xss=1</script>', '[a](javascript:window.__xss=2)', '[a](JaVaScRiPt:window.__xss=3)', '[a](  javascript:window.__xss=4)',
        '[a](data:text/html;base64,PHNjcmlwdD5wYXJlbnQuX194c3M9NTwvc2NyaXB0Pg==)', '![x](javascript:window.__xss=6)', '<javascript:window.__xss=7>',
        '[a](vbscript:msgbox)', '[a]: javascript:window.__xss=8\n\n[a]', '<img src=x onerror=window.__xss=9>', '[a](&#106;avascript:window.__xss=10)',
        '[a](https://ok.example/x "t\\" onmouseover=\\"window.__xss=11")', '[a](#vault-mention-guess-x)', '<a href="https://ok.example" onclick="window.__xss=12">a</a>',
        '| l | c | r |\n|:-|:-:|-:|\n| 1 | 2 | 3 |',
        '- [x] <img src=x onerror=window.__xss=13> [a](javascript:window.__xss=14)\n- [ ] " checked onclick="window.__xss=15',
      ].join('\n\n');
      const root = document.createElement('article');
      document.body.append(root);
      renderVaultPage({ root, markdown: corpus, md: vaultRenderer(MarkdownIt, [taskLists]), mentionPrefix: '#vault-mention-real-', isPageLink: href => href.startsWith('#vault-page-') });
      const all = [...root.querySelectorAll('*')];
      return {
        checks,
        deliberate,
        xss: window.__xss,
        tags: [...new Set(all.map(e => e.tagName))].sort(),
        attrs: [...new Set(all.flatMap(e => [...e.attributes].map(a => a.name)))].sort(),
        hrefs: [...root.querySelectorAll('a')].map(a => a.getAttribute('href')),
        cells: [...root.querySelectorAll('th, td')].map(c => c.className),
        violations: [...window.__seen.violations],
      };
    });
    assert.equal(result.checks.rawHtml, 'TypeError', 'a plain string into innerHTML is refused');
    assert.equal(result.checks.defaultPolicy, 'TypeError', 'no default policy may be created');
    assert.equal(result.checks.otherPolicy, 'TypeError', 'no other policy may be created');
    assert.equal(result.deliberate, 3, 'each refusal was reported as a violation');
    assert.equal(result.xss, undefined);
    assert.deepEqual(result.tags, ['A', 'INPUT', 'LI', 'P', 'TABLE', 'TBODY', 'TD', 'TH', 'THEAD', 'TR', 'UL']);
    assert.deepEqual(result.attrs, ['checked', 'class', 'disabled', 'href', 'referrerpolicy', 'rel', 'target', 'title', 'type']);
    assert.deepEqual(result.hrefs, ['https://ok.example/x'], 'raw HTML anchors stay text');
    assert.deepEqual(result.cells, ['align-left', 'align-center', 'align-right', 'align-left', 'align-center', 'align-right']);
    assert.deepEqual(result.violations, [], 'the renderer itself causes no violation');
  });
});

test('sign-out in another tab: broadcast before delete, content cleared, no further space requests', { skip }, async () => {
  await withBrowser({}, async ({ context, origin, network }) => {
    const reader = await connect(context, origin);
    await reader.click('text=Garden plan');
    await reader.waitForSelector('#vault-view h1');
    const other = await context.newPage();
    await other.goto(origin + '/app/vault');
    await other.waitForSelector('#vault-pages button');
    const before = network.spaceRequests.length;
    // What Crate's sign-out runs (web/crate-local/crate.js endVaultReader).
    await other.evaluate(() => import('/app/reader-store.js').then(store => store.endReaderSession({})));
    await reader.waitForFunction(() => document.getElementById('vault-view').childElementCount === 0 && !document.getElementById('vault-consent').hidden);
    // The order in the tab that signs out: another tab may hear the broadcast
    // only after the deletion has finished.
    assert.deepEqual((await seen(other)).signOutOrder, ['broadcast', 'delete @atproto-oauth-client', 'delete crate-vault-migrate-oauth']);
    await reader.waitForFunction(async () => (await indexedDB.databases()).length === 0);
    assert.equal(await reader.evaluate(() => localStorage.getItem('crate-vault-grant')), null);
    for (const id of ['vault-pages', 'vault-view', 'vault-warnings', 'vault-choice']) assert.equal(await reader.locator('#' + id + ' > *').count(), 0, id);
    assert.equal(await reader.isVisible('#vault-connected'), false);
    assert.doesNotMatch(await reader.content(), new RegExp(marker + '|Garden plan|Field journal'));
    await reader.waitForTimeout(300);
    assert.equal(network.spaceRequests.length, before, 'no space request after sign-out');
    assert.deepEqual((await seen(reader)).violations, []);
  });
});

test('local sign-out revokes at the PDS and clears; a callback that throws leaves nothing behind', { skip }, async () => {
  await withBrowser({}, async ({ context, origin, network }) => {
    const page = await connect(context, origin);
    await page.click('#vault-signout');
    await page.waitForFunction(() => document.getElementById('vault-status').textContent.includes('revoked'));
    assert.equal(network.revoked.length, 1);
    assert.equal(await page.locator('#vault-view > *').count(), 0);
    assert.deepEqual(await page.evaluate(async () => (await indexedDB.databases()).map(db => db.name)), []);

    const failed = await context.newPage();
    await failed.goto(origin + '/oauth/vault-callback?error=access_denied&state=s');
    await failed.waitForFunction(() => document.getElementById('vault-status').textContent.includes('not granted'));
    assert.equal(new URL(failed.url()).pathname + new URL(failed.url()).search, '/app/vault', 'callback URL and its parameters replaced');
    await failed.waitForFunction(async () => (await indexedDB.databases()).length === 0);
    assert.deepEqual(await failed.evaluate(() => Object.keys(localStorage)), []);
    assert.equal(await failed.isVisible('#vault-consent'), true);
  });
});

for (const vaultReader of [false, true]) {
  test('main app: the vault entry is ' + (vaultReader ? 'a plain link when the flag is on' : 'absent when the flag is off') + ', and no vault code loads', { skip }, async () => {
    await withBrowser({ vaultReader }, async ({ context, origin, appRequests }) => {
      const page = await context.newPage();
      await page.goto(origin + '/app/');
      await page.waitForFunction(() => !document.getElementById('workspace').hidden);
      assert.equal(await page.isVisible('#vault-link'), vaultReader);
      if (vaultReader) assert.equal(await page.getAttribute('#vault-link', 'href'), '/app/vault');
      await page.waitForTimeout(200);
      assert.deepEqual(appRequests.filter(r => /\/app\/vault|vault-|oauth-client/.test(r.url)).map(r => r.url), []);
    });
  });
}
