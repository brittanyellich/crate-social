// Browser test for the FieldNotes migration preview (M1) on /app/vault, in
// Chrome through Playwright, under the enforced /app CSP and Trusted Types.
// Fails on any violation, any write request (a POST to any xrpc path, any
// request to a PDS, or a Crate operation other than the four reads) or any
// unescaped document text. Skipped unless CRATE_PLAYWRIGHT_MODULE is set, and
// failed, not skipped, when CRATE_REQUIRE_BROWSER_TESTS=1 (as in CI).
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

test('migration preview browser tests run where they are required', () => {
  if (!required) return;
  assert.ok(playwright, 'CRATE_REQUIRE_BROWSER_TESTS=1 but CRATE_PLAYWRIGHT_MODULE is not set');
});

// Synthetic identifiers only, built from a prefix.
const viewer = 'did:plc:' + 'a'.repeat(24);
const agent = 'did:plc:' + 'b'.repeat(24);
const outsider = 'did:plc:' + 'd'.repeat(24);
const space = 'at:space/' + viewer + '/social.crate.experimental.documents/demo';
const emptySpace = 'at:space/' + viewer + '/social.crate.experimental.documents/empty';
const excludedSpace = 'at:space/' + viewer + '/social.crate.experimental.documents/skipme';
const odd = '<img src=x onerror="window.__xss=1">.md';
const keys = ['3n4tmyebor7v2', '3n4tmyebor7v3', '3n4tmyebor7v4', '3n4tmyebor7v5'];
const doc = (i, path, authorDid, markdown, extra = {}) => ({
  uri: space + '/' + authorDid + '/social.crate.experimental.document/' + keys[i],
  cid: 'bafy' + 'a'.repeat(55), authorDid, authorHandle: 'someone.example', path, markdown, createdAt: '2026-12-01T00:00:00Z', ...extra,
});
const documents = [
  doc(0, odd, viewer, '# Plan\n\n| a |\n|---|\n| 1 |\n\n<script>window.__xss=2</script> [n](folder/n.md)'),
  doc(1, 'folder/n.md', agent, 'By an agent @friend.example ![x](y.png)'),
  doc(2, 'hidden.md', viewer, 'secret', { hidden: true }),
  doc(3, 'theirs.md', outsider, 'outside'),
];
const operations = {
  list_crates: () => ({ crates: [
    { space, name: 'Demo', mode: 'owned', kind: 'invite', write: true },
    { space: emptySpace, name: 'Empty crate', mode: 'owned', kind: 'invite', write: true },
    { space: excludedSpace, name: 'Skip me', mode: 'owned', kind: 'invite', write: true },
  ] }),
  list_documents: ({ space: wanted }) => ({ documents: wanted === space ? documents.map(({ markdown: _m, ...rest }) => rest) : [], canWrite: true }),
  get_record: ({ uri }) => documents.find(d => d.uri === uri),
  profile: ({ did }) => (did === agent ? { agent: { principals: [{ did: viewer, handle: 'me.example' }] } } : {}),
};

const fakeLibrary = `
export class BrowserOAuthClient {
  static async load() { return new BrowserOAuthClient(); }
  async initCallback() { throw new Error('none'); }
  async initRestore() { return undefined; }
  async signInRedirect() {}
  async dispose() {}
}
`;

async function harness(extra = {}) {
  const env = {
    CRATE_VAULT_READER: '1', CRATE_VAULT_READER_OWNERS: viewer,
    CRATE_MIGRATION_AUTHORS: agent, CRATE_MIGRATION_EXCLUDED_CRATES: excludedSpace, ...extra,
  };
  const viewerOf = async () => ({ did: viewer, handle: 'me.example' });
  const requests = [];
  const app = express();
  app.use((req, _res, next) => { requests.push(req.method + ' ' + req.originalUrl); next(); });
  app.use(express.json());
  app.use(await vaultReaderRoutes({ viewerOf, origin: 'http://127.0.0.1', env }));
  app.get('/api/session', sessionRoute({ viewerOf, profileOf: async () => ({}), agentOf: async () => ({}), canCreateCommunity: false, indexedSearch: false, env }));
  app.post('/api/operations/:name', (req, res) => {
    const handler = operations[req.params.name];
    if (!handler) return res.status(404).json({ error: 'fixture' });
    res.json(handler(req.body ?? {}));
  });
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

test('migration preview: one crate and all crates, zero CSP/TT violations, no writes, text only', { skip }, async () => {
  const { chromium } = await import(pathToFileURL(resolve(playwright)));
  const browser = await chromium.launch({ ...(process.env.CRATE_PLAYWRIGHT_CHANNEL && { channel: process.env.CRATE_PLAYWRIGHT_CHANNEL }) });
  const server = await harness();
  const problems = [];
  const external = [];
  try {
    const context = await browser.newContext();
    await context.addInitScript(watch);
    await context.route('**/app/vault-oauth-client.js', route => route.fulfill({ status: 200, contentType: 'text/javascript', body: fakeLibrary }));
    // Any other host (a PDS, the PLC directory) is recorded and refused.
    await context.route(url => !url.href.startsWith(server.origin), route => {
      external.push(route.request().method() + ' ' + route.request().url());
      return route.abort();
    });
    const page = await context.newPage();
    page.on('pageerror', error => problems.push('pageerror: ' + error));
    page.on('console', message => {
      if (/content security policy|trusted ?type|refused to/i.test(message.text())) problems.push('console: ' + message.text());
    });
    const response = await page.goto(server.origin + '/app/vault');
    assert.match(response.headers()['content-security-policy'], /require-trusted-types-for 'script'; trusted-types crate-markdown/);
    await page.waitForSelector('#migrate-preview:not([hidden])');
    assert.deepEqual(await page.locator('#migrate-crate option').allTextContents(), ['Choose a crate…', 'All crates (2)', 'Demo', 'Empty crate']);
    assert.match(await page.textContent('#migrate-notes'), /Excluded by configuration: Skip me/);
    assert.doesNotMatch(await page.textContent('#migrate-notes'), /Copy is blocked/);

    // One crate.
    await page.selectOption('#migrate-crate', { label: 'Demo' });
    await page.click('#migrate-run');
    await page.waitForFunction(() => document.getElementById('migrate-status').textContent.startsWith('Preview only'));
    assert.equal(await page.locator('#migrate-results .migrate-crate').count(), 1);
    const text = await page.textContent('#migrate-results');
    assert.match(text, /4 docs · 2 to copy · 2 will be skipped/);
    assert.match(text, /Hidden from members: 1/);
    assert.match(text, /By an author outside your org: 1/);
    assert.match(text, /originally by @handle”: 1/);
    assert.match(text, /Tables \(become Markdown code blocks\): 1/);
    assert.match(await page.textContent('#migrate-notes'), /Rich blocks are off/);
    assert.match(text, /\d+ blocks: [^(]*\b1 code\b[^(]*\(rich blocks off\)/);
    assert.doesNotMatch(text, /\d table/);
    assert.ok(text.includes(odd), 'the odd path is shown as text');

    // Rendered HTML: document text is escaped, never markup.
    const html = await page.innerHTML('#migrate-results');
    assert.ok(html.includes('&lt;img src=x onerror="window.__xss=1"&gt;.md'));
    assert.equal(await page.locator('#migrate-results img, #migrate-results script, #migrate-results [onerror]').count(), 0);
    assert.equal(await page.evaluate(() => window.__xss), undefined);

    // All crates: the empty one is shown and labelled.
    await page.selectOption('#migrate-crate', 'all');
    await page.click('#migrate-run');
    await page.waitForFunction(() => document.querySelectorAll('#migrate-results .migrate-crate').length === 2 &&
      document.getElementById('migrate-status').textContent.startsWith('Preview only'));
    assert.equal(await page.textContent('#migrate-results .migrate-crate:nth-child(2) .migrate-empty'), '0 docs, nothing to copy');
    assert.doesNotMatch(await page.content(), /did:plc:/, 'no DID in the DOM');

    await page.waitForTimeout(500);
    assert.deepEqual(await page.evaluate(() => window.__violations), []);
    assert.deepEqual(problems, []);

    // No writes: no request left this origin, nothing touched xrpc, and every
    // POST was one of the four read operations.
    assert.deepEqual(external, []);
    assert.equal(server.requests.filter(r => /xrpc/i.test(r)).length, 0);
    const posts = server.requests.filter(r => !r.startsWith('GET '));
    assert.ok(posts.length > 0);
    for (const post of posts) assert.match(post, /^POST \/api\/operations\/(list_crates|list_documents|get_record|profile)$/);
  } finally {
    await browser.close();
    await server.close();
  }
});

test('migration preview with rich blocks on: the state is shown and the table counts as a table block', { skip }, async () => {
  const { chromium } = await import(pathToFileURL(resolve(playwright)));
  const browser = await chromium.launch({ ...(process.env.CRATE_PLAYWRIGHT_CHANNEL && { channel: process.env.CRATE_PLAYWRIGHT_CHANNEL }) });
  const server = await harness({ CRATE_MIGRATION_RICH_BLOCKS: 'true' });
  const problems = [];
  try {
    const context = await browser.newContext();
    await context.addInitScript(watch);
    await context.route('**/app/vault-oauth-client.js', route => route.fulfill({ status: 200, contentType: 'text/javascript', body: fakeLibrary }));
    await context.route(url => !url.href.startsWith(server.origin), route => route.abort());
    const page = await context.newPage();
    page.on('pageerror', error => problems.push('pageerror: ' + error));
    page.on('console', message => {
      if (/content security policy|trusted ?type|refused to/i.test(message.text())) problems.push('console: ' + message.text());
    });
    await page.goto(server.origin + '/app/vault');
    await page.waitForSelector('#migrate-preview:not([hidden])');
    assert.match(await page.textContent('#migrate-notes'), /Rich blocks are on/);
    await page.selectOption('#migrate-crate', { label: 'Demo' });
    await page.click('#migrate-run');
    await page.waitForFunction(() => document.getElementById('migrate-status').textContent.startsWith('Preview only'));
    assert.equal(await page.textContent('#migrate-status'), 'Preview only. Nothing was copied or changed. Converter local.');
    const text = await page.textContent('#migrate-results');
    assert.match(text, /\d+ blocks: [^(]*\b1 table\b[^(]*\(rich blocks on\)/);
    assert.doesNotMatch(text, /\d code/);
    assert.equal(await page.locator('#migrate-results script, #migrate-results img').count(), 0);
    await page.waitForTimeout(300);
    assert.deepEqual(await page.evaluate(() => window.__violations), []);
    assert.deepEqual(problems, []);
  } finally {
    await browser.close();
    await server.close();
  }
});
