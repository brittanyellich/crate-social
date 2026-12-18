import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import worker, { ROOT_FILES } from './worker.mjs';

const dist = new URL('./dist/', import.meta.url);
execFileSync(process.execPath, [new URL('./build.mjs', import.meta.url).pathname], { stdio: 'ignore' });

const env = {
  LANDING_REVISION: 'test',
  ASSETS: { async fetch(request) {
    try { return new Response(await readFile(new URL('.' + new URL(request.url).pathname, dist))); }
    catch { return new Response('missing', { status: 404 }); }
  } },
};
const get = path => worker.fetch(new Request('https://crate.social' + path), env);

test('serves every icon, the manifest and the sitemap with security headers', async () => {
  for (const path of ROOT_FILES) assert.equal((await get(path)).status, 200, path);
  const ico = Buffer.from(await (await get('/favicon.ico')).arrayBuffer());
  assert.deepEqual([ico.readUInt16LE(2), ico.readUInt16LE(4)], [1, 3], 'favicon.ico holds 16, 32 and 48');
  const manifest = await get('/site.webmanifest');
  assert.equal(manifest.headers.get('content-type'), 'application/manifest+json');
  const icons = (await manifest.json()).icons;
  assert.ok(icons.some(icon => icon.purpose === 'maskable'));
  for (const icon of icons) assert.equal((await get(icon.src)).status, 200, icon.src);
  const home = await get('/');
  assert.equal(home.headers.get('strict-transport-security'), 'max-age=31536000');
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  assert.match(home.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal((await get('/index.html')).headers.get('location'), 'https://crate.social/');
  assert.equal((await get('/docs/')).status, 302);
});

test('the landing page and the app link icons and social previews that exist', async () => {
  const wrangler = await readFile(new URL('./wrangler.jsonc', import.meta.url), 'utf8');
  for (const path of ROOT_FILES) assert.ok(wrangler.includes(`"crate.social${path}"`), 'route for ' + path);
  for (const file of ['../../public/index.html', '../../web/crate-local/index.html']) {
    const html = await readFile(new URL(file, import.meta.url), 'utf8');
    for (const pattern of [/name="description"/, /property="og:image" content="https:\/\/crate\.social\/og-image\.png"/,
      /name="twitter:card" content="summary_large_image"/, /rel="icon" href="\/favicon\.ico"/, /rel="apple-touch-icon"/, /rel="manifest"/]) {
      assert.match(html, pattern, file);
    }
    for (const [, href] of html.matchAll(/(?:href|content)="https?:\/\/crate\.social(\/[^"]+)"|href="(\/(?:favicon|apple|site)[^"]*)"/g)) {
      if (href) assert.ok(ROOT_FILES.includes(href), href);
    }
  }
});

test('the homepage, /llms.txt and the MCP instructions tell agents the same verified facts', async () => {
  const { accessTtl, grantTtl, CRATE, RULES, serverInstructions, maxMcpRequest } = await import('../../scripts/crate-hosted/for-agents.mjs');
  const { maxMarkdownBytes } = await import('../../scripts/crate-hosted/workspace.mjs');
  assert.equal(accessTtl, 60 * 60_000, 'docs say access tokens last 1 hour');
  assert.equal(grantTtl, 90 * 24 * 60 * 60_000, 'docs say a sign-in lasts 90 days');
  assert.equal(maxMarkdownBytes, 512 * 1024, 'docs say 512 KB of Markdown');
  assert.equal(maxMcpRequest, '4mb', 'docs say a 4 MB request body');
  const llms = await get('/llms.txt');
  assert.equal(llms.status, 200);
  assert.equal(llms.headers.get('content-type'), 'text/plain; charset=utf-8');
  const home = await (await get('/')).text();
  assert.match(home, /id="for-agents"/);
  assert.doesNotMatch(home, /<!-- for-agents -->/);
  const instructions = serverInstructions(CRATE, 'agent.example.com');
  for (const text of [await llms.text(), home, instructions]) {
    for (const fact of ['crate://guide/agent', 'get_agent_guide', 'list_crates', '512 KB', '?codemode=false']) assert.ok(text.includes(fact), fact);
  }
  for (const text of [await (await get('/llms.txt')).text(), home]) {
    for (const fact of ['https://crate.social/mcp', 'Dynamic Client Registration (DCR)', 'PKCE (S256)', 'crate', '1 hour', '90 days',
      'https://crate.social/.well-known/oauth-protected-resource/mcp']) assert.ok(text.includes(fact), fact);
  }
  assert.equal(RULES.length, 3);
});

test('unknown paths 404 here instead of reaching the legacy static host', async () => {
  for (const path of ['/admin/', '/_astro/oauth-session.js', '/CNAME', '/client-metadata.json', '/nope']) {
    const response = await get(path);
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff', path);
  }
  const did = await get('/.well-known/atproto-did');
  assert.equal(did.status, 200);
  assert.equal(await did.text(), 'did:plc:z3gqvrsh4rlww5h4yht7sxhf');
  assert.match(await (await get('/robots.txt')).text(), /^User-agent: \*/);
  const routes = await readFile(new URL('./wrangler.jsonc', import.meta.url), 'utf8');
  assert.match(routes, /"pattern": "crate\.social\/\*"/);
});

test('serves security.txt at both paths as plain text', async () => {
  for (const path of ['/.well-known/security.txt', '/security.txt']) {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('Content-Type'), 'text/plain; charset=utf-8', path);
    assert.equal(await response.text(), 'Contact: https://github.com/brittanyellich/crate-social/security/advisories/new\nExpires: 2027-12-18T00:00:00.000Z\nPreferred-Languages: en\nCanonical: https://crate.social/.well-known/security.txt\n', path);
  }
});
