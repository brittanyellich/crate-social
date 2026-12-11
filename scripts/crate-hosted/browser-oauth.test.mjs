import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { buildAtprotoLoopbackClientMetadata, NodeOAuthClient, requestLocalLock } from '@atproto/oauth-client-node';
import { browserOAuthRoutes, hostedClientMetadata } from './browser-oauth.mjs';
import { createOAuthStorage, openOAuthStorage, remoteBackend } from './oauth-storage.mjs';
import { createDiscovery } from './discovery.mjs';
import { discoveryRoutes } from './discovery-routes.mjs';
import { prepareKitDiscovery } from './kit-discovery-fixture.mjs';

const binary = process.env.CRATE_VLPDS_BIN;
const playwright = process.env.CRATE_PLAYWRIGHT_MODULE;
const descriptor = process.env.CRATE_OAUTH_KIT_DESCRIPTOR;
assert.ok((binary || descriptor) && playwright,
  'Set CRATE_PLAYWRIGHT_MODULE and CRATE_VLPDS_BIN or CRATE_OAUTH_KIT_DESCRIPTOR');
const kit = descriptor ? await prepareKitDiscovery(descriptor, process.env.AAK_KIT_ROOT) : undefined;
const { chromium } = await import(pathToFileURL(resolve(playwright)));
const pdsPort = Number(process.env.CRATE_OAUTH_PDS_PORT ?? 18766);
const appPort = Number(process.env.CRATE_OAUTH_APP_PORT ?? 18767);
const pds = kit?.pds ?? 'http://127.0.0.1:' + pdsPort;
const origin = 'http://127.0.0.1:' + appPort;
const directory = await mkdtemp(join(tmpdir(), 'crate-oauth-check-'));
const path = join(directory, 'oauth.sqlite');
const key = randomBytes(32);
const handle = kit?.account.handle ?? 'browser.example.com';
const password = kit?.account.password ?? 'local-fixture-' + randomBytes(12).toString('hex');
assert.throws(() => hostedClientMetadata(origin, 'atproto'), /HTTPS/);
const metadata = buildAtprotoLoopbackClientMetadata({
  redirect_uris: [origin + '/oauth/callback'],
  scope: 'atproto',
});
const hosted = hostedClientMetadata('https://crate.example', 'atproto');
assert.equal(hosted.token_endpoint_auth_method, 'private_key_jwt');
assert.deepEqual(hosted.redirect_uris, ['https://crate.example/oauth/callback']);

const pdsProcess = kit ? undefined : spawn(binary, [
  '--memory', '--listen', '127.0.0.1:' + pdsPort, '--public-url', pds,
  '--handle-domain', 'example.com', '--dev-mode', '--no-rate-limits', '--plc-mode', 'unregistered',
], { cwd: directory, stdio: 'ignore' });
let browser, server, storage, did, didDoc, mcp;
let renewals = 0;
const sdkFetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin === 'https://plc.directory' && decodeURIComponent(url.pathname) === '/' + did) return Response.json(didDoc);
  assert.equal(url.origin, pds, 'test OAuth requests stay on the disposable issuer');
  if (url.pathname === '/oauth/token') {
    const body = input instanceof Request ? await input.clone().text() : String(init?.body);
    if (new URLSearchParams(body).get('grant_type') === 'refresh_token') renewals++;
  }
  return fetch(input, init);
};

// CRATE_OAUTH_VAULT_URL points the same flow at the Cloudflare OAuthVault
// Durable Object (through the workspace Worker's local test bridge).
const vault = process.env.CRATE_OAUTH_VAULT_URL;
const replaceContainer = process.env.CRATE_REPLACE_CONTAINER_URL;

async function startApp() {
  storage = vault ? createOAuthStorage(remoteBackend(vault), key) : openOAuthStorage(path, key);
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  if (kit) {
    app.use(express.json());
    kit.installMcp(app);
  }
  const oauth = browserOAuthRoutes({
    origin, metadata, storage,
    client: stores => new NodeOAuthClient({
      clientMetadata: metadata, ...stores, allowHttp: true,
      handleResolver: { resolve: async input => input === handle ? did : null },
      fetch: sdkFetch, requestLock: requestLocalLock,
    }),
  });
  app.use(oauth.router);
  app.use(discoveryRoutes({
    viewer: async req => {
      const actor = await oauth.viewer(req);
      return kit ? kit.forGroupHost(actor) : actor;
    },
    discovery: kit?.discovery ?? createDiscovery({
      groupHosts: [],
      entries: [{
        name: 'Invited Notes',
        space: 'at:space/did:plc:owner/social.crate.experimental.documents/notes',
        mode: 'invited',
        recipientDid: did,
      }],
      credentials: session => async () => { assert.equal(session.did, did); },
    }),
  }));
  app.get('/app/', async (req, res) => {
    const viewer = await oauth.viewer(req);
    if (!viewer) {
      return res.send('<form method="post" action="/oauth/login"><label>Handle <input name="identifier"></label><button>Sign in</button></form>');
    }
    res.json({ did: viewer.did, handle: viewer.handle });
  });
  app.post('/test/refresh', async (req, res) => {
    const viewer = await oauth.viewer(req);
    if (!viewer) return res.sendStatus(401);
    const result = await viewer.session.getTokenInfo(true);
    res.json({ did: result.sub });
  });
  server = app.listen(appPort, '127.0.0.1');
  await once(server, 'listening');
}

async function stopApp() {
  await new Promise((done, reject) => server.close(error => error ? reject(error) : done()));
  server = undefined;
  storage.close();
  storage = undefined;
}

try {
  let ready = false;
  for (let attempt = 0; attempt < 100 && !ready; attempt++) {
    if (pdsProcess && pdsProcess.exitCode !== null) throw new Error('Disposable PDS exited during startup');
    ready = await fetch(pds + '/xrpc/_health').then(response => response.ok, () => false);
    if (!ready) await delay(100);
  }
  assert.ok(ready, 'Disposable PDS unavailable');
  if (kit) {
    did = kit.account.did;
  } else {
    const created = await fetch(pds + '/xrpc/com.atproto.server.createAccount', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ handle, password, email: 'browser@example.test' }),
  });
    assert.equal(created.status, 200);
    ({ did } = await created.json());
  }
  const resolved = await fetch(pds + '/xrpc/com.atproto.identity.resolveDid?did=' + encodeURIComponent(did));
  ({ didDoc } = await resolved.json());
  assert.equal(didDoc.id, did);

  await startApp();
  browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage();
  await page.goto(origin + '/app/');
  await page.getByLabel('Handle').fill(handle);
  const loginResponse = page.waitForResponse(response => response.url() === origin + '/oauth/login');
  await page.getByRole('button', { name: 'Sign in' }).click();
  const login = await loginResponse;
  assert.equal(login.status(), 303, login.status() === 303 ? '' : await login.text());
  await page.waitForURL(url => url.origin === pds);
  await page.locator('input[name="identifier"]').fill(handle);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('form:has(input[name="password"])').evaluate(form => form.requestSubmit());
  const callback = page.waitForRequest(request => new URL(request.url()).pathname === '/oauth/callback');
  await page.getByRole('button', { name: 'Allow', exact: true }).click();
  await page.waitForURL(origin + '/app/');
  assert.deepEqual(JSON.parse(await page.locator('body').innerText()), { did, handle });
  assert.equal((await fetch((await callback).url())).status, 400);
  assert.equal((await page.request.post(origin + '/oauth/logout')).status(), 403);

  const cookies = await page.context().storageState();
  await browser.close();
  browser = undefined;
  await stopApp();
  if (replaceContainer) assert.equal((await fetch(replaceContainer, { method: 'POST' })).status, 204);
  await startApp();
  browser = await chromium.launch({ channel: 'chrome' });
  const restored = await browser.newPage({ storageState: cookies });
  await restored.goto(origin + '/app/');
  assert.equal(JSON.parse(await restored.locator('body').innerText()).did, did);
  const authorized = await restored.request.get(origin + '/api/crates');
  assert.equal(authorized.status(), 200);
  assert.deepEqual((await authorized.json()).crates.map(crate => crate.name),
    kit ? ['Team Weekly Plan', 'Invited Notes'] : ['Invited Notes']);
  if (kit) {
    mcp = await kit.connectMcp(origin);
    async function mcpCrates() {
      const result = await mcp.callTool({ name: 'list_crates', arguments: {} });
      assert.ok(!result.isError);
      return result.structuredContent.crates.map(crate => crate.name);
    }
    assert.deepEqual(await mcpCrates(), ['Team Weekly Plan', 'Invited Notes']);
    await kit.removeGroup();
    const afterGroup = await restored.request.get(origin + '/api/crates');
    assert.deepEqual((await afterGroup.json()).crates.map(crate => crate.name), ['Invited Notes']);
    assert.deepEqual(await mcpCrates(), ['Invited Notes']);
    await kit.removeInvite();
    const afterInvite = await restored.request.get(origin + '/api/crates');
    assert.deepEqual(await afterInvite.json(), { crates: [], incomplete: false });
    assert.deepEqual(await mcpCrates(), []);
  }
  assert.equal((await fetch(origin + '/api/crates')).status, 401);
  const sid = (await restored.context().cookies()).find(cookie => cookie.name === 'crate_sid_fixture').value;
  const storedRefresh = async () => (await storage.scoped(sid, 'session', 0).get(did)).tokenSet.refresh_token;
  const before = await storedRefresh();
  const refreshed = await restored.request.post(origin + '/test/refresh');
  assert.equal(refreshed.status(), 200);
  assert.equal((await refreshed.json()).did, did);
  assert.ok(renewals > 0, 'Forced refresh went to the disposable issuer');
  const rotated = await storedRefresh();
  assert.notEqual(rotated, before, 'Refresh rotated the stored refresh token');
  const concurrent = await Promise.all([1, 2, 3].map(() => restored.request.post(origin + '/test/refresh')));
  assert.deepEqual(concurrent.map(response => response.status()), [200, 200, 200]);
  assert.notEqual(await storedRefresh(), rotated, 'Serialized concurrent refreshes kept a valid rotated token');
  assert.equal((await restored.request.post(origin + '/test/refresh')).status(), 200);

  assert.equal((await restored.request.post(origin + '/oauth/logout', { headers: { Origin: origin } })).status(), 204);
  await restored.reload();
  await restored.getByRole('button', { name: 'Sign in' }).waitFor();
  console.log('PASS real ATProto OAuth on loopback (' + (vault ? 'Durable Object vault' : 'SQLite file') + '): expected DID, once-only callback, restart, rotated and serialized refresh, authenticated discovery route, sign-out.');
} finally {
  await mcp?.close();
  await browser?.close();
  if (server) await stopApp();
  if (pdsProcess?.exitCode === null && pdsProcess.pid) {
    pdsProcess.kill();
    await once(pdsProcess, 'exit');
  }
  await rm(directory, { recursive: true, force: true });
}
