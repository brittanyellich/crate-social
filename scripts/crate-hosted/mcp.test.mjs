import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import express from 'express';
import { agentGuide, allowedRedirect, capClientRegistrations, clientTtl, mcpRoutes } from './mcp.mjs';
import { mkdtempSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOAuthStorage, sqliteBackend } from './oauth-storage.mjs';
import { crateControls } from './crate-controls.mjs';
import { WorkspaceError } from './workspace.mjs';

function memoryBackend() {
  const rows = new Map();
  const id = (p, k, i) => JSON.stringify([p, k, i]);
  return {
    async rotate(grant, expected, updates) {
      const row = rows.get(id(grant, 'viewer', 'current'));
      if (!row || row.expiresAt <= Date.now() || !row.value.equals(expected)) return false;
      for (const [p, k, i, expiresAt, value] of updates) rows.set(id(p, k, i), { p, k, i, expiresAt, value });
      return true;
    },
    async put(p, k, i, expiresAt, value) { rows.set(id(p, k, i), { p, k, i, expiresAt, value }); },
    async get(p, k, i, consume) {
      const row = rows.get(id(p, k, i));
      if (consume) rows.delete(id(p, k, i));
      return row && row.expiresAt > Date.now() ? row.value : undefined;
    },
    async del(p, k, i) { rows.delete(id(p, k, i)); },
    async list(p, k) { return [...rows.values()].filter(r => r.p === p && r.k === k).map(r => ({ key: r.i, value: r.value })); },
    async clear(p) { for (const [key, row] of rows) if (row.p === p) rows.delete(key); },
    async prune() {}, close() {},
    async cap(p, k, max) { for (const row of rows.values()) if (row.p === p && row.k === k && row.expiresAt > max) row.expiresAt = max; },
    rows,
  };
}

const agentDid = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';

const people = { 'otto.example.com': 'did:plc:otto', 'person.example.com': 'did:plc:person' };
const handleOf = Object.assign(async () => 'agent.example.com', { didOf: async handle => people[handle] });
const agentOf = async did => did === 'did:plc:otto'
  ? { agent: { principals: [{ did: 'did:plc:person', handle: 'person.example.com', avatar: 'https://cdn.bsky.app/a.jpg' }] } } : {};

async function fixture({ backend = memoryBackend(), actor = agentDid, controls, incomplete = false, crates = [{ space: 'at:space/x', name: 'Book club' }], indexedSearch } = {}) {
  const storage = createOAuthStorage(backend, Buffer.alloc(32, 9));
  const revoked = new Set();
  const calls = [];
  const oauth = {
    partition(id, expiresAt) {
      return {
        async authorize(identifier, options) {
          calls.push(['authorize', identifier, options.redirect_uri, options.scope]);
          return new URL('https://pds.example/authorize?state=' + id);
        },
        async callback(params, options) {
          assert.equal(options.redirect_uri, 'https://crate.test/oauth/mcp-callback');
          assert.equal(params.get('code'), 'pds-code');
          await storage.scoped(id, 'session', expiresAt).set(actor, { fake: true });
          return { session: { did: actor } };
        },
        async restore(did) {
          if (revoked.has(did) || !await storage.scoped(id, 'session', 0).get(did)) throw new Error('revoked');
          return { did };
        },
        async revoke(did) { revoked.add(did); },
      };
    },
  };
  const workspace = {
    async inspectAccess(viewer, space) {
      calls.push(['inspect', viewer.did, space]);
      return { listing: 'observed', writeReported: true, documents: ['private-path'] };
    },
    async run(viewer, operation, args) {
      calls.push([operation, viewer.did, args]);
      if (operation === 'add_record' && args.space.endsWith('read-only')) throw new WorkspaceError(403, 'This Crate is read-only for you.');
      return { crates, incomplete };
    },
  };
  const app = express();
  app.use(mcpRoutes({ origin: 'https://crate.test', oauth, storage, scope: 'atproto', workspace, controls, handleOf, agentOf, ...(indexedSearch !== undefined && { indexedSearch }) }).router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = (path, init = {}) => fetch(base + path, { redirect: 'manual', ...init });
  return { base, call, calls, revoked, backend, close: () => server.close() };
}

const form = body => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
const rpc = (token, method, params = {}) => ({
  method: 'POST',
  headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
});

async function connect(f, { verifier = randomBytes(32).toString('base64url') } = {}) {
  const registered = await (await f.call('/oauth/mcp/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test agent', redirect_uris: ['http://127.0.0.1:7777/cb'] }),
  })).json();
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const query = new URLSearchParams({
    response_type: 'code', client_id: registered.client_id, redirect_uri: 'http://127.0.0.1:7777/cb',
    code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', resource: 'https://crate.test/mcp',
  });
  const prompt = await f.call('/oauth/mcp/authorize?' + query);
  assert.equal(prompt.status, 200);
  const page = await prompt.text();
  assert.match(page, /<h1>Sign your agent in<\/h1>/);
  assert.match(page, /Enter your agent’s handle \(e\.g\. otto\.yourhandle\), not your own\./);
  assert.match(page, /Connecting <strong>Test agent<\/strong> <span class="unverified">\(unverified name, chosen by the app\)<\/span>/);
  assert.match(page, /Crate will send access to <strong>an app on this device \(127\.0\.0\.1:7777\)<\/strong>/);
  assert.match(page, /<script src="\/app\/mcp-connect\.js"><\/script>/);
  const cookie = prompt.headers.get('set-cookie').split(';')[0];
  const started = await f.call('/oauth/mcp/authorize', { ...form({ identifier: '@agent.example.com' }), headers: { ...form({}).headers, cookie } });
  assert.equal(started.status, 303);
  assert.match(started.headers.get('location'), /^https:\/\/pds\.example\/authorize/);
  const back = await f.call('/oauth/mcp-callback?code=pds-code&state=s', { headers: { cookie } });
  assert.equal(back.status, 303);
  const returned = new URL(back.headers.get('location'));
  assert.equal(returned.origin + returned.pathname, 'http://127.0.0.1:7777/cb');
  assert.equal(returned.searchParams.get('state'), 'xyz');
  assert.equal(returned.searchParams.get('iss'), 'https://crate.test');
  return { clientId: registered.client_id, code: returned.searchParams.get('code'), verifier };
}

test('publishes protected-resource and authorization-server metadata, and challenges anonymous calls', async () => {
  const f = await fixture();
  try {
    const resource = await (await f.call('/.well-known/oauth-protected-resource/mcp')).json();
    assert.deepEqual([resource.resource, resource.authorization_servers], ['https://crate.test/mcp', ['https://crate.test']]);
    const server = await (await f.call('/.well-known/oauth-authorization-server')).json();
    assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
    const anonymous = await f.call('/mcp', rpc('x'.repeat(43), 'tools/list'));
    assert.equal(anonymous.status, 401);
    assert.match(anonymous.headers.get('www-authenticate'), /resource_metadata="https:\/\/crate\.test\/\.well-known\/oauth-protected-resource\/mcp"/);
    assert.match(anonymous.headers.get('www-authenticate'), /^Bearer error="invalid_token", /);
    assert.equal((await anonymous.clone().json()).resource_metadata, 'https://crate.test/.well-known/oauth-protected-resource/mcp');
  } finally { f.close(); }
});

test('an agent signs in as its own account, calls tools as itself, refreshes and disconnects', async () => {
  const f = await fixture();
  try {
    const { clientId, code, verifier } = await connect(f);
    assert.deepEqual(f.calls[0], ['authorize', 'agent.example.com', 'https://crate.test/oauth/mcp-callback', 'atproto']);
    const tokens = await (await f.call('/oauth/mcp/token', form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: 'http://127.0.0.1:7777/cb' }))).json();
    assert.equal(tokens.token_type, 'Bearer');
    const replay = await f.call('/oauth/mcp/token', form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: 'http://127.0.0.1:7777/cb' }));
    assert.equal(replay.status, 400, 'codes are single-use');

    const listed = await (await f.call('/mcp', rpc(tokens.access_token, 'tools/list'))).json();
    assert.deepEqual(listed.result.tools.map(tool => tool.name).sort(), ['add_record', 'compare_crate_access', 'delete_record', 'get_agent_guide', 'get_record', 'hide_record', 'inspect_crate_access', 'list_crates', 'list_documents', 'list_hidden', 'search_crate', 'unhide_record', 'update_record']);
    const guide = await (await f.call('/mcp', rpc(tokens.access_token, 'tools/call', { name: 'get_agent_guide', arguments: {} }))).json();
    assert.equal(guide.result.content[0].text, agentGuide, 'the guide tool returns the resource text');
    const crates = await (await f.call('/mcp', rpc(tokens.access_token, 'tools/call', { name: 'list_crates', arguments: {} }))).json();
    assert.equal(crates.result.structuredContent.crates[0].name, 'Book club');
    assert.deepEqual(f.calls.at(-1).slice(0, 2), ['list_crates', agentDid], 'tools run as the agent’s own account');
    const space = 'at:space/did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/social.crate.experimental.documents/demo';
    const inspect = async args => (await f.call('/mcp', rpc(tokens.access_token, 'tools/call', { name: 'inspect_crate_access', arguments: args }))).json();
    const checked = await inspect({ space, actor: 'spoofed' });
    const snapshot = checked.result.structuredContent;
    assert.equal(snapshot.actor, agentDid);
    assert.ok(Number.isSafeInteger(snapshot.observedAt));
    assert.deepEqual(snapshot.crates, [{ space, listing: 'observed', invitation: 'unknown', writeReported: true }]);
    assert.deepEqual(JSON.parse(checked.result.content[0].text), snapshot);
    if (process.env.VLPDS_ACCESS_TEST_MODULE) {
      const { accessTool } = await import(process.env.VLPDS_ACCESS_TEST_MODULE);
      const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
      const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
      const [local, remote] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'access-fixture', version: '1' });
      await accessTool(snapshot).connect(remote);
      try {
        await client.connect(local);
        const preview = await client.callTool({ name: 'preview_crate_access', arguments: { space, action: 'read' } });
        const report = JSON.parse(preview.content[0].text);
        assert.equal(report.actor, agentDid);
        assert.equal(report.crate.space, space);
        assert.equal(report.crate.listing, 'observed');
        assert.equal(report.stale, false);
      } finally {
        await client.close();
      }
    }
    assert.deepEqual(f.calls.at(-1), ['inspect', agentDid, space]);
    assert.doesNotMatch(JSON.stringify(checked), /private-path|spoofed/);
    const bad = await inspect({ space: space + '/other' });
    assert.ok(bad.error || bad.result.isError);
    assert.equal(f.calls.filter(([op]) => op === 'inspect').length, 1);
    const refused = await (await f.call('/mcp', rpc(tokens.access_token, 'tools/call', { name: 'add_record', arguments: { space: 'at:space/read-only', path: 'a.md', markdown: '#' } }))).json();
    assert.equal(refused.result.isError, true);
    assert.equal(refused.result.content[0].text, 'This Crate is read-only for you.');

    const rotated = await (await f.call('/oauth/mcp/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }))).json();
    assert.ok(rotated.access_token && rotated.refresh_token !== tokens.refresh_token);
    const reused = await f.call('/oauth/mcp/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }));
    assert.equal(reused.status, 400, 'refresh tokens rotate');

    await f.call('/oauth/mcp/revoke', form({ token: rotated.refresh_token }));
    assert.ok(f.revoked.has(agentDid), 'disconnecting also signs Crate out of the agent’s account');
    assert.equal((await f.call('/mcp', rpc(rotated.access_token, 'tools/list'))).status, 401);
  } finally { f.close(); }
});

test('client registrations expire after 90 days unless a token is issued, which slides the expiry', async () => {
  const f = await fixture();
  try {
    const { clientId, code, verifier } = await connect(f);
    const row = () => f.backend.rows.get(JSON.stringify(['mcp', 'client', clientId]));
    assert.equal(clientTtl, 90 * 24 * 60 * 60_000);
    assert.ok(Math.abs(row().expiresAt - (Date.now() + clientTtl)) < 60_000, 'registered for 90 days');
    row().expiresAt = Date.now() + 60_000;
    const tokens = await (await f.call('/oauth/mcp/token', form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: 'http://127.0.0.1:7777/cb' }))).json();
    assert.ok(row().expiresAt > Date.now() + clientTtl - 60_000, 'a code exchange slides the expiry');
    row().expiresAt = Date.now() + 60_000;
    const rotated = await (await f.call('/oauth/mcp/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }))).json();
    assert.ok(rotated.access_token);
    assert.ok(row().expiresAt > Date.now() + clientTtl - 60_000, 'a refresh slides the expiry');
    row().expiresAt = Date.now() - 1;
    const lapsed = await f.call('/oauth/mcp/authorize?' + new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: 'http://127.0.0.1:7777/cb', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' }));
    assert.equal(lapsed.status, 400, 'an expired registration must register again');
    const refreshed = await (await f.call('/oauth/mcp/token', form({ grant_type: 'refresh_token', refresh_token: rotated.refresh_token, client_id: clientId }))).json();
    assert.equal(refreshed.error, 'invalid_grant', 'an expired registration cannot refresh');
  } finally { f.close(); }
});

test('the startup cap brings 10-year registrations down to 90 days, and repeating it changes nothing', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'crate-cap-')), 'oauth.db');
  const backend = sqliteBackend(path);
  const storage = createOAuthStorage(backend, Buffer.alloc(32, 9));
  const raw = new DatabaseSync(path);
  const expiry = (kind, key) => raw.prepare('SELECT expires_at FROM oauth WHERE partition = ? AND kind = ? AND key = ?').get(kind === 'client' ? 'mcp' : 'other', kind, key).expires_at;
  const day = 24 * 60 * 60_000;
  const start = Date.now();
  try {
    await storage.scoped('mcp', 'client', start + 3650 * day).set('old', { client_id: 'old' });
    await storage.scoped('mcp', 'client', start + 10 * day).set('soon', { client_id: 'soon' });
    await storage.scoped('other', 'session', start + 3650 * day).set('kept', { kept: true });

    await capClientRegistrations(storage, start);
    assert.equal(expiry('client', 'old'), start + clientTtl, 'a 10-year registration now ends 90 days after the first start');
    assert.equal(expiry('client', 'soon'), start + 10 * day, 'a shorter expiry is never raised');
    assert.equal(expiry('session', 'kept'), start + 3650 * day, 'other records are untouched');
    assert.deepEqual(await storage.scoped('mcp', 'client', 0).get('old'), { client_id: 'old' }, 'the registration itself still reads');

    await capClientRegistrations(storage, start + 30 * day);
    await capClientRegistrations(storage, start + 60 * day);
    assert.equal(expiry('client', 'old'), start + clientTtl, 'later starts do not push the cap out');
    assert.equal(expiry('client', 'soon'), start + 10 * day);
  } finally { raw.close(); backend.close(); }
});

test('the hosted router applies the cap before it serves, and a failed cap stops the start', async () => {
  const source = await readFile(new URL('./hosted-router.mjs', import.meta.url), 'utf8');
  assert.ok(source.indexOf('await capClientRegistrations(storage);') > 0 && source.indexOf('await capClientRegistrations(storage);') < source.indexOf('router.use(mcpRoutes('));
  const failing = { capExpiry: async () => { throw new Error('vault down'); } };
  await assert.rejects(capClientRegistrations(failing), /vault down/);
  const noCap = createOAuthStorage({ async put() {}, async get() {} }, Buffer.alloc(32, 9));
  await assert.rejects(capClientRegistrations(noCap), TypeError, 'a backend without cap stops the start instead of skipping it');
});

test('the vault Durable Object caps expiries the same way', async () => {
  const source = await readFile(new URL('../../deploy/workspace/worker.mjs', import.meta.url), 'utf8');
  assert.match(source, /case 'cap':[\s\S]*?UPDATE oauth SET expires_at = \? WHERE partition = \? AND kind = \? AND expires_at > \?/);
  assert.match(await readFile(new URL('./oauth-storage.mjs', import.meta.url), 'utf8'), /call\('cap', \{ partition, kind, maxExpiresAt \}\)/);
});

test('a code issued just before the registration expires cannot be exchanged after it', async () => {
  const f = await fixture();
  try {
    const { clientId, code, verifier } = await connect(f);
    f.backend.rows.get(JSON.stringify(['mcp', 'client', clientId])).expiresAt = Date.now() - 1;
    const response = await f.call('/oauth/mcp/token', form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: 'http://127.0.0.1:7777/cb' }));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'invalid_client');
  } finally { f.close(); }
});

test('rejects a wrong PKCE verifier, a foreign redirect and an unregistered client', async () => {
  const f = await fixture();
  try {
    const { clientId, code } = await connect(f);
    const wrong = await f.call('/oauth/mcp/token', form({ grant_type: 'authorization_code', code, code_verifier: randomBytes(32).toString('base64url'), client_id: clientId, redirect_uri: 'http://127.0.0.1:7777/cb' }));
    assert.equal(wrong.status, 400);
    const remote = await (await f.call('/oauth/mcp/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude Desktop', redirect_uris: ['https://attacker.example/cb'] }),
    })).json();
    const phish = await (await f.call('/oauth/mcp/authorize?' + new URLSearchParams({ response_type: 'code', client_id: remote.client_id, redirect_uri: 'https://attacker.example/cb', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', login_hint: 'victim.example.com' }))).text();
    assert.match(phish, /class="mcp-redirect is-remote">After you approve, Crate will send access to <strong>attacker\.example<\/strong>\. This is a website/);
    assert.match(phish, /Claude Desktop<\/strong> <span class="unverified">/);
    assert.doesNotMatch(phish, /victim\.example\.com/);
    assert.doesNotMatch(phish, /value="/);
    const foreign = await f.call('/oauth/mcp/authorize?' + new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: 'https://evil.example/cb', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' }));
    assert.equal(foreign.status, 400, 'never redirects to an unregistered address');
    const unknown = await f.call('/oauth/mcp/authorize?' + new URLSearchParams({ response_type: 'code', client_id: 'nope', redirect_uri: 'http://127.0.0.1:7777/cb' }));
    assert.equal(unknown.status, 400);
    const noPkce = await f.call('/oauth/mcp/authorize?' + new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: 'http://127.0.0.1:7777/cb' }));
    assert.equal(noPkce.status, 303);
    assert.equal(new URL(noPkce.headers.get('location')).searchParams.get('error'), 'invalid_request');
    assert.equal(allowedRedirect('http://evil.example/cb'), false);
    assert.equal(allowedRedirect('com.example.app:/cb'), true);
  } finally { f.close(); }
});

test('the identity lookup tells agents from people, and never blocks a person from continuing', async () => {
  const f = await fixture();
  try {
    const agent = await (await f.call('/oauth/mcp/identity?handle=@Otto.example.com')).json();
    assert.deepEqual(agent, { found: true, handle: 'otto.example.com', agent: { principals: [{ handle: 'person.example.com', avatar: 'https://cdn.bsky.app/a.jpg' }] } });
    const person = await (await f.call('/oauth/mcp/identity?handle=person.example.com')).json();
    assert.deepEqual(person, { found: true, handle: 'person.example.com', agent: null });
    assert.equal((await f.call('/oauth/mcp/identity?handle=nobody.example.com')).status, 404);
    assert.equal((await f.call('/oauth/mcp/identity?handle=did:plc:otto')).status, 404);

    const registered = await (await f.call('/oauth/mcp/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Test agent', redirect_uris: ['http://127.0.0.1:7777/cb'] }),
    })).json();
    const prompt = await f.call('/oauth/mcp/authorize?' + new URLSearchParams({
      response_type: 'code', client_id: registered.client_id, redirect_uri: 'http://127.0.0.1:7777/cb',
      code_challenge: 'a'.repeat(43), code_challenge_method: 'S256',
    }));
    const cookie = prompt.headers.get('set-cookie').split(';')[0];
    const started = await f.call('/oauth/mcp/authorize', { ...form({ identifier: 'person.example.com' }), headers: { ...form({}).headers, cookie } });
    assert.equal(started.status, 303);
    assert.ok(f.calls.some(call => call[0] === 'authorize' && call[1] === 'person.example.com'));

    let limited;
    for (let i = 0; i < 40 && !limited; i++) limited = (await f.call('/oauth/mcp/identity?handle=otto.example.com')).status === 429;
    assert.ok(limited);
  } finally {
    f.close();
  }
});

test('the connect form keeps a same-origin referrer policy and explains a cross-site post', async () => {
  const f = await fixture();
  try {
    const registered = await (await f.call('/oauth/mcp/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Test agent', redirect_uris: ['http://127.0.0.1:7777/cb'] }),
    })).json();
    const prompt = await f.call('/oauth/mcp/authorize?' + new URLSearchParams({
      response_type: 'code', client_id: registered.client_id, redirect_uri: 'http://127.0.0.1:7777/cb',
      code_challenge: 'a'.repeat(43), code_challenge_method: 'S256',
    }));
    // "no-referrer" makes browsers send Origin: null on the form post, which was refused as a bare 403.
    assert.equal(prompt.headers.get('referrer-policy'), 'same-origin');
    const cookie = prompt.headers.get('set-cookie').split(';')[0];
    const same = await f.call('/oauth/mcp/authorize', { ...form({ identifier: 'agent.example.com' }), headers: { ...form({}).headers, cookie, origin: 'https://crate.test' } });
    assert.equal(same.status, 303);
    const foreign = await f.call('/oauth/mcp/authorize', { ...form({ identifier: 'agent.example.com' }), headers: { ...form({}).headers, cookie, origin: 'null' } });
    assert.equal(foreign.status, 403);
    assert.match(await foreign.text(), /Start again from crate\.social/);
  } finally { f.close(); }
});

test('an agent in no crates is told to ask an owner to add it', async () => {
  const f = await fixture({ crates: [] });
  try {
    const { clientId, code, verifier } = await connect(f);
    const tokens = await (await f.call('/oauth/mcp/token', form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: 'http://127.0.0.1:7777/cb' }))).json();
    const listed = await (await f.call('/mcp', rpc(tokens.access_token, 'tools/call', { name: 'list_crates', arguments: {} }))).json();
    assert.match(listed.result.structuredContent.hint, /isn’t in any crates yet/);
  } finally { f.close(); }
});

test('search_crate: unchanged schema with the index off; with it on, space is optional and omitting it searches every crate', async () => {
  const schemas = {};
  for (const indexedSearch of [undefined, false, true]) {
    const f = await fixture({ indexedSearch });
    try {
      const { clientId, code, verifier } = await connect(f);
      const tokens = await (await f.call('/oauth/mcp/token', form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: 'http://127.0.0.1:7777/cb' }))).json();
      const listed = await (await f.call('/mcp', rpc(tokens.access_token, 'tools/list'))).json();
      schemas[indexedSearch] = JSON.stringify(listed.result.tools.find(tool => tool.name === 'search_crate'));
      if (indexedSearch) {
        await f.call('/mcp', rpc(tokens.access_token, 'tools/call', { name: 'search_crate', arguments: { query: 'plan' } }));
        await f.call('/mcp', rpc(tokens.access_token, 'tools/call', { name: 'search_crate', arguments: { space: 'at:space/x', query: 'plan' } }));
        assert.deepEqual(f.calls.slice(-2).map(c => c[0]), ['search', 'search_crate']);
      } else {
        const refused = await (await f.call('/mcp', rpc(tokens.access_token, 'tools/call', { name: 'search_crate', arguments: { query: 'plan' } }))).json();
        assert.ok(refused.result?.isError || refused.error, 'space still required');
      }
    } finally { f.close(); }
  }
  assert.equal(schemas[false], schemas[undefined], 'flag off: identical');
  assert.notEqual(schemas[true], schemas[false]);
  assert.ok(!JSON.parse(schemas[true]).inputSchema.required.includes('space'));
});

test('onboarding compares only the connected agent’s discovery with the approved list', async t => {
  const prefix = 'at:space/did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/social.crate.experimental.documents/';
  const space = prefix + 'team';
  const other = prefix + 'private';
  const absent = prefix + 'absent';
  async function setup(incomplete, crates) {
    const f = await fixture({ incomplete, crates });
    t.after(() => f.close());
    const { clientId, code, verifier } = await connect(f);
    const tokens = await (await f.call('/oauth/mcp/token', form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: 'http://127.0.0.1:7777/cb' }))).json();
    f.calls.length = 0;
    async function compare(expected, expectedActor = agentDid) {
      const args = { name: 'compare_crate_access', arguments: { expectedActor, expected } };
      const response = await (await f.call('/mcp', rpc(tokens.access_token, 'tools/call', args))).json();
      return response.result ?? response.error;
    }
    return { compare, calls: f.calls };
  }
  const { compare, calls } = await setup(false, [
    { space, mode: 'invited', write: false, name: 'secret' },
    { space: other, mode: 'owned' },
  ]);
  const team = { space, write: false };
  const own = { space: other, write: true };
  assert.match((await compare([], 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa')).content[0].text, /wrong_agent/);
  assert.match((await compare([team, team])).content[0].text, /duplicate_space/);
  for (const invalid of [[{ space: 'bad', write: true }], Array(65).fill(team), [{ space, write: 'false' }]]) {
    const result = await compare(invalid);
    assert.ok(result.isError || result.code);
  }
  assert.deepEqual(calls, []);
  const result = await compare([team, own]);
  assert.equal(result.structuredContent.matchesDiscovery, true);
  assert.equal(result.structuredContent.actor, agentDid);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.deepEqual(calls.map(row => row.slice(0, 2)), [['list_crates', agentDid]]);
  const partial = await compare([team]);
  assert.equal(partial.structuredContent.unexpectedCount, 1);
  assert.equal(partial.structuredContent.matchesDiscovery, false);
  assert.doesNotMatch(JSON.stringify(partial), /private|secret/);
  const mismatch = await compare([{ space, write: true }, { space: other, write: false }, { space: absent, write: false }]);
  assert.deepEqual(mismatch.structuredContent.results.map(row => row.status), ['missing_write', 'extra_write', 'not_listed']);
  const outage = await setup(true, []);
  assert.equal((await outage.compare([team])).structuredContent.results[0].status, 'unknown');
  assert.equal((await outage.compare([])).structuredContent.matchesDiscovery, false);
  assert.equal((await (await setup(false, [])).compare([])).structuredContent.matchesDiscovery, true);
});

test('guided onboarding tracks separately simulated owner approvals across two MCP sessions', async t => {
  const owner = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
  const coordinator = 'did:plc:cccccccccccccccccccccccc';
  const prefix = 'at:space/' + owner + '/social.crate.experimental.documents/';
  const dedicated = prefix + 'atlas';
  const team = prefix + 'team';
  const registry = new Map([[team, { ownerDid: owner, mode: 'owned', kind: 'invite', name: 'Team' }]]);
  const visible = [];
  let linked = false;
  const controls = crateControls({
    origin: 'https://crate.test', store: { registry, requestsFor: async () => [] },
    invites: { pending: async () => [] },
    isAgentOf: async (principal, did) => principal === owner && (did === coordinator || (did === agentDid && linked)),
  });
  async function session(actor, crates) {
    const f = await fixture({ actor, controls, crates });
    t.after(() => f.close());
    const { clientId, code, verifier } = await connect(f);
    const tokens = await (await f.call('/oauth/mcp/token', form({
      grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId,
      redirect_uri: 'http://127.0.0.1:7777/cb',
    }))).json();
    return async (name, args) => (await (await f.call('/mcp', rpc(tokens.access_token, 'tools/call',
      { name, arguments: args }))).json()).result;
  }
  const coordinate = await session(coordinator, []);
  const agent = await session(agentDid, visible);
  const prepare = space => coordinate('prepare_agent_access', { space, did: agentDid });
  const plan = { expectedActor: agentDid, expected: [dedicated, team].map(space => ({ space, write: true })) };
  const check = async () => (await agent('compare_crate_access', plan)).structuredContent;
  assert.match((await prepare(team)).content[0].text, /unverified_agent/);
  assert.match((await coordinate('compare_crate_access', plan)).content[0].text, /wrong_agent/);
  linked = true;
  const create = await coordinate('create_crate', { name: 'Atlas', kind: 'invite' });
  assert.equal(new URL(create.structuredContent.approvalUrl).searchParams.get('approve'), 'create');
  assert.match((await prepare(dedicated)).content[0].text, /not_found/);
  // Simulate the owner's creation, then separate membership updates at the PDS boundary.
  registry.set(dedicated, { ownerDid: owner, mode: 'owned', kind: 'invite', name: 'Atlas' });
  for (const space of [dedicated, team]) {
    const { structuredContent: review } = await prepare(space);
    assert.equal(review.status, 'needs_owner_approval');
    assert.deepEqual(Object.fromEntries(new URL(review.approvalUrl).searchParams),
      { approve: 'add_agent', space, did: agentDid });
    const before = await check();
    assert.equal(before.matchesDiscovery, false);
    assert.deepEqual(before.results.map(row => row.status),
      space === dedicated ? ['not_listed', 'not_listed'] : ['match', 'not_listed']);
    registry.set(space + '|' + agentDid, { recipientDid: agentDid });
    visible.push({ space, mode: 'invited', write: true });
    assert.match((await prepare(space)).content[0].text, /review_existing/);
  }
  assert.equal((await check()).matchesDiscovery, true);
  visible.pop();
  registry.delete(team + '|' + agentDid);
  const afterRemoval = await check();
  assert.equal(afterRemoval.matchesDiscovery, false);
  assert.deepEqual(afterRemoval.results.map(row => row.status), ['match', 'not_listed']);
});

async function loginGrant(f) {
  const { clientId, code, verifier } = await connect(f);
  const response = await f.call('/oauth/mcp/token', form({ grant_type: 'authorization_code',
    code, code_verifier: verifier, client_id: clientId, redirect_uri: 'http://127.0.0.1:7777/cb' }));
  assert.equal(response.status, 200);
  return { clientId, ...await response.json() };
}
function renew(f, clientId, refresh) {
  return f.call('/oauth/mcp/token', form({ grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId }));
}

test('encrypted SQLite restart, competing rotations, replay and disconnect', async t => {
  const path = join(mkdtempSync(join(tmpdir(), 'crate-renew-')), 'vault.sqlite');
  const start = () => fixture({ backend: sqliteBackend(path) });
  const first = await start();
  const { clientId, refresh_token } = await loginGrant(first);
  first.close();
  first.backend.close();
  assert.equal((await readFile(path)).includes(refresh_token), false);
  const f = await start(), g = await start();
  t.after(() => { for (const host of [f, g]) { host.close(); host.backend.close(); } });
  const responses = await Promise.all([f, g].map(host => renew(host, clientId, refresh_token)));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 400]);
  const tokens = await responses.find(r => r.ok).json();
  assert.equal(tokens.expires_in, 3600);
  const tools = () => g.call('/mcp', rpc(tokens.access_token, 'tools/list'));
  assert.equal((await tools()).status, 200);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 61000);
  assert.equal((await renew(f, clientId, refresh_token)).status, 400);
  assert.equal((await tools()).status, 401);
  assert.equal((await renew(g, clientId, tokens.refresh_token)).status, 400);
});

test('renewal slides idle expiry but never the 90 day cap', async t => {
  const f = await fixture();
  t.after(f.close);
  const start = Date.now();
  let days = 0;
  t.mock.method(Date, 'now', () => start + days * 86400000);
  const idle = await loginGrant(f);
  const active = await loginGrant(f);
  let refresh = active.refresh_token;
  for (days of [29, 58, 87]) {
    const response = await renew(f, active.clientId, refresh);
    assert.equal(response.status, 200);
    refresh = (await response.json()).refresh_token;
    if (days === 58) assert.equal((await renew(f, idle.clientId, idle.refresh_token)).status, 400);
  }
  days = 90;
  assert.equal((await renew(f, active.clientId, refresh)).status, 400);
});
