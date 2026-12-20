import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { Secp256k1Keypair } from '@atproto/crypto';
import { createSpaceCredential, verifyCredentialSig } from '@atproto/space';
import { SpaceRef } from '@atproto/syntax';
import {
  ALLOWED, VaultFetchError, getVaultReader, maxResponseBytes, parseVaultSpace, plcDirectory, readCapped,
} from './vault-fetch.mjs';
import { libraryResolvers } from './vault-app.mjs';

// Synthetic identifiers only.
const viewer = 'did:plc:' + 'a'.repeat(24);
const other = 'did:plc:' + 'b'.repeat(24);
const webDid = 'did:' + 'web:vault.example';
const pds = 'https://pds.example';
const vault = 'at:space/' + viewer + '/ink.fieldnotes.vault/self';
const json = (body, init = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init });
const didDoc = (endpoint = pds, extra = {}) => ({ id: viewer, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: endpoint }], ...extra });
const page = (rkey, collection = 'ink.fieldnotes.page') => ({ collection, rkey, cid: 'bafy' + rkey, value: { $type: collection, title: rkey } });

// A PDS and space host for the viewer, which check what a real one would: the
// space ref, the delegation token, and the signature on every credential use.
async function mockNetwork({ doc = didDoc(), records = {}, getRecordBody, override } = {}) {
  const authority = await Secp256k1Keypair.create();
  const log = [];
  const delegations = [];
  let credentialTtl = 600;
  const session = {
    did: viewer,
    getTokenInfo: async () => ({ sub: viewer, aud: pds + '/', scope: 'atproto' }),
    fetchHandler: async (path, init) => {
      log.push('delegation ' + path);
      const url = new URL(path, pds);
      assert.equal(url.pathname, '/xrpc/com.atproto.space.getDelegationToken');
      assert.deepEqual([...url.searchParams], [['space', vault]]);
      assert.equal(init.method, 'GET');
      const token = 'delegation.' + delegations.length + '.token';
      delegations.push(token);
      return json({ token });
    },
  };
  const fetch = async (input, init) => {
    const url = new URL(input);
    log.push(init.method + ' ' + url.origin + url.pathname + (url.search ? ' ' + url.searchParams.get('collection') : ''));
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.equal(init.mode, 'cors');
    if (override) {
      const response = await override(url, init);
      if (response) return response;
    }
    // As plc.directory serves it (checked live): application/did+ld+json.
    if (url.href === plcDirectory + '/' + viewer) return json(doc, { headers: { 'content-type': 'application/did+ld+json; charset=utf-8' } });
    assert.equal(url.origin, pds, 'only the viewer’s PDS is contacted');
    if (url.pathname === '/xrpc/com.atproto.space.authorizeSpaceSync') {
      const body = JSON.parse(init.body);
      assert.deepEqual(Object.keys(body).sort(), ['credentialKey', 'delegationToken', 'space']);
      assert.equal(body.space, vault);
      assert.equal(body.delegationToken, delegations.at(-1));
      assert.match(body.credentialKey, /^did:key:zDn/, 'a P-256 did:key');
      const credential = await createSpaceCredential({ iss: viewer, sub: vault, keyId: body.credentialKey, keypair: authority, expiresInSec: credentialTtl });
      return json({ credential });
    }
    const headers = init.headers;
    assert.equal(headers['atproto-space-audience'], viewer);
    const token = headers.authorization.replace(/^Atproto-Space-Credential /, '');
    const { cnf } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
    await verifyCredentialSig(headers, cnf.kid);
    const params = Object.fromEntries(url.searchParams);
    assert.equal(params.space, vault);
    assert.equal(params.repo, viewer);
    assert.ok(ALLOWED.includes(params.collection), 'never asks for ' + params.collection);
    if (url.pathname === '/xrpc/com.atproto.space.listRecords') {
      const all = records[params.collection] ?? [];
      const start = params.cursor ? Number(params.cursor) : 0;
      const end = start + 2;
      return json({ records: all.slice(start, end), ...(end < all.length && { cursor: String(end) }) });
    }
    if (url.pathname === '/xrpc/com.atproto.space.getRecord') {
      return json(getRecordBody?.(params) ?? { uri: vault + '/' + viewer + '/' + params.collection + '/' + params.rkey, cid: 'bafy', value: { $type: params.collection, title: 't' } });
    }
    throw new Error('unexpected ' + url.href);
  };
  return { session, fetch, log, delegations, setTtl: ttl => { credentialTtl = ttl; } };
}

test('parseVaultSpace agrees with @atproto/syntax and refuses look-alikes', () => {
  assert.deepEqual(parseVaultSpace(vault), { did: viewer, type: 'ink.fieldnotes.vault', skey: 'self', ref: vault });
  assert.equal(SpaceRef.parse(vault).toString(), vault);
  for (const value of [
    vault + '/', vault + '?x=1', vault + '#x', vault + '/' + viewer + '/ink.fieldnotes.page/a',
    'at:space/' + viewer + '/ink.fieldnotes.vault', 'at:space/' + viewer + '/ink.fieldnotes.vaults/self', 'at:space/' + viewer + '/ink.fieldnotes.vault.x/self',
    'at:space/' + viewer + '/INK.fieldnotes.vault/self', 'at://' + viewer + '/ink.fieldnotes.vault/self', 'AT:SPACE/' + viewer + '/ink.fieldnotes.vault/self',
    'at:space/' + webDid + '/ink.fieldnotes.vault/self', 'at:space/' + viewer.toUpperCase() + '/ink.fieldnotes.vault/self',
    'at:space/did%3Aplc%3A' + 'a'.repeat(24) + '/ink.fieldnotes.vault/self', 'at:space/' + viewer + '/ink.fieldnotes.vault/%73elf', 'at:space/' + viewer + '/ink.fieldnotes.vault/..',
    ' ' + vault, vault + ' ', 'xat:space/' + viewer + '/ink.fieldnotes.vault/self', undefined, null, {},
  ]) assert.equal(parseVaultSpace(value), null, String(value));
});

test('lists an allowed collection through the delegation token and a signed space credential', async () => {
  const net = await mockNetwork({ records: { 'ink.fieldnotes.page': [page('a'), page('b'), page('c')] } });
  const reader = await getVaultReader({ session: net.session, viewerDid: viewer, space: vault, fetch: net.fetch });
  assert.equal(reader.space, vault);
  const records = await reader.listRecords(vault, 'ink.fieldnotes.page');
  assert.deepEqual(records.map(r => r.rkey), ['a', 'b', 'c']);
  assert.deepEqual(net.log, [
    'GET ' + plcDirectory + '/' + viewer,
    'delegation /xrpc/com.atproto.space.getDelegationToken?space=' + encodeURIComponent(vault),
    'POST ' + pds + '/xrpc/com.atproto.space.authorizeSpaceSync',
    'GET ' + pds + '/xrpc/com.atproto.space.listRecords ink.fieldnotes.page',
    'GET ' + pds + '/xrpc/com.atproto.space.listRecords ink.fieldnotes.page',
  ]);
  const record = await reader.getRecord(vault, 'ink.fieldnotes.block', 'k1');
  assert.deepEqual(record, { collection: 'ink.fieldnotes.block', rkey: 'k1', cid: 'bafy', value: { $type: 'ink.fieldnotes.block', title: 't' } });
  assert.equal(net.delegations.length, 1, 'the credential is reused while valid');
});

test('other spaces, including look-alikes, are refused before any request', async () => {
  const net = await mockNetwork();
  const reader = await getVaultReader({ session: net.session, viewerDid: viewer, space: vault, fetch: net.fetch });
  const before = net.log.length;
  for (const space of [
    'at:space/' + viewer + '/ink.fieldnotes.vault/other', vault + 'x', 'at:space/' + other + '/ink.fieldnotes.vault/self', vault + '/', vault + '?a=b',
    'at:space/' + viewer + '/ink.fieldnotes.vault/%73elf', 'at:space/' + viewer + '/social.crate.experimental.documents/self', undefined,
  ]) {
    await assert.rejects(reader.listRecords(space, 'ink.fieldnotes.page'), { code: 'space' }, String(space));
    await assert.rejects(reader.getRecord(space, 'ink.fieldnotes.page', 'a'), { code: 'space' }, String(space));
  }
  assert.equal(net.log.length, before, 'nothing was sent');
  for (const [space, viewerDid] of [['at:space/' + other + '/ink.fieldnotes.vault/self', viewer], [vault, other], ['at:space/' + webDid + '/ink.fieldnotes.vault/self', viewer], [vault + '/', viewer]]) {
    await assert.rejects(getVaultReader({ session: net.session, viewerDid, space, fetch: net.fetch }), { code: 'space' });
  }
  assert.equal(net.log.length, before);
});

test('disallowed collections throw before any request; message is never requested', async () => {
  const net = await mockNetwork();
  const reader = await getVaultReader({ session: net.session, viewerDid: viewer, space: vault, fetch: net.fetch });
  const before = net.log.length;
  assert.deepEqual(ALLOWED, ['ink.fieldnotes.page', 'ink.fieldnotes.block', 'ink.fieldnotes.info']);
  for (const collection of ['ink.fieldnotes.message', 'ink.fieldnotes.chat', 'ink.fieldnotes.pages', 'ink.fieldnotes.page ', 'INK.fieldnotes.page', '*', '', undefined, 'app.bsky.feed.post']) {
    await assert.rejects(reader.listRecords(vault, collection), { code: 'collection' }, String(collection));
    await assert.rejects(reader.getRecord(vault, collection, 'a'), { code: 'collection' }, String(collection));
  }
  assert.equal(net.log.length, before, 'no request, not even for a delegation token');
});

test('mixed records are dropped before the parser sees them', async () => {
  const mixed = [
    page('a'), page('m', 'ink.fieldnotes.message'), { ...page('x'), value: { $type: 'ink.fieldnotes.message' } },
    { ...page('y'), collection: 'ink.fieldnotes.block' }, { ...page('z'), rkey: '../z' }, page('b'), null, 'text', { ...page('c'), value: null },
  ];
  const net = await mockNetwork({
    records: { 'ink.fieldnotes.page': mixed },
    getRecordBody: params => params.rkey === 'wrong-space'
      ? { uri: 'at:space/' + viewer + '/ink.fieldnotes.vault/other/' + viewer + '/ink.fieldnotes.page/wrong-space', cid: 'c', value: { $type: 'ink.fieldnotes.page' } }
      : { uri: vault + '/' + viewer + '/ink.fieldnotes.page/' + params.rkey, cid: 'c', value: { $type: 'ink.fieldnotes.message' } },
  });
  const parsed = [];
  const parse = record => { parsed.push(record); return { parsed: record.rkey }; };
  const reader = await getVaultReader({ session: net.session, viewerDid: viewer, space: vault, fetch: net.fetch, parse });
  assert.deepEqual(await reader.listRecords(vault, 'ink.fieldnotes.page'), [{ parsed: 'a' }, { parsed: 'b' }]);
  assert.deepEqual(parsed.map(r => r.rkey), ['a', 'b']);
  assert.equal(await reader.getRecord(vault, 'ink.fieldnotes.page', 'wrong-type'), null);
  assert.equal(await reader.getRecord(vault, 'ink.fieldnotes.page', 'wrong-space'), null);
  assert.equal(parsed.length, 2, 'dropped records never reach the parser');
});

function streamed(size, { declare = false } = {}) {
  let sent = 0;
  const reads = { count: 0, cancelled: false };
  const body = new ReadableStream({
    pull(controller) {
      reads.count++;
      const chunk = Math.min(64 * 1024, size - sent);
      if (chunk <= 0) return controller.close();
      controller.enqueue(new Uint8Array(chunk).fill(0x20));
      sent += chunk;
    },
    cancel() { reads.cancelled = true; },
  });
  const headers = { 'content-type': 'application/json', ...(declare && { 'content-length': String(size) }) };
  return { response: new Response(body, { headers }), reads };
}

test('the 512 KB cap is enforced on the bytes, before JSON.parse', async () => {
  assert.equal(maxResponseBytes, 512 * 1024);
  const parseJson = text => { parseJson.calls++; return JSON.parse(text); };
  parseJson.calls = 0;
  const over = streamed(maxResponseBytes + 1);
  await assert.rejects(readCapped(over.response, parseJson), { code: 'too_large' });
  assert.equal(over.reads.cancelled, true, 'the rest of the body is not read');
  const declared = streamed(10 * 1024 * 1024, { declare: true });
  await assert.rejects(readCapped(declared.response, parseJson), { code: 'too_large' });
  assert.equal(declared.reads.count <= 1, true, 'a declared oversize body is refused unread');
  assert.equal(parseJson.calls, 0);
  const padded = '{"records":[]}'.padEnd(maxResponseBytes, ' ');
  assert.deepEqual(await readCapped(json(padded), parseJson), { records: [] });
  assert.equal(parseJson.calls, 1);
  await assert.rejects(readCapped(new Response('{}', { headers: { 'content-type': 'text/html' } }), parseJson), { code: 'bad_response' });
  await assert.rejects(readCapped(new Response(new Uint8Array([0x22, 0xff, 0x22]), { headers: { 'content-type': 'application/json' } }), parseJson), { code: 'bad_response' });

  const net = await mockNetwork({ override: url => url.pathname.endsWith('listRecords') ? streamed(maxResponseBytes * 2).response : undefined });
  parseJson.calls = 0;
  const reader = await getVaultReader({ session: net.session, viewerDid: viewer, space: vault, fetch: net.fetch, parseJson });
  const parsedBefore = parseJson.calls;
  await assert.rejects(reader.listRecords(vault, 'ink.fieldnotes.page'), { code: 'too_large' });
  assert.equal(parseJson.calls, parsedBefore + 2, 'only the delegation and credential responses were parsed');
});

test('custom, non-https or unknown PDS hosts and CORS failures hard-fail with a code only', async () => {
  for (const doc of [
    didDoc('https://elsewhere.example'), didDoc('http://pds.example'), didDoc('https://pds.example/xrpc'), didDoc('https://user:pw@pds.example'),
    didDoc('https://pds.example:8443'), didDoc('https://pds.example?x'), { ...didDoc(), id: other },
    { id: viewer, service: [...didDoc().service, { id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://elsewhere.example' }] },
    { id: viewer, service: [{ id: '#atproto_pds', type: 'Other', serviceEndpoint: pds }] }, { id: viewer },
  ]) {
    const net = await mockNetwork({ doc });
    await assert.rejects(getVaultReader({ session: net.session, viewerDid: viewer, space: vault, fetch: net.fetch }), { code: 'host' }, JSON.stringify(doc));
    assert.equal(net.log.filter(line => !line.includes(plcDirectory)).length, 0, 'nothing sent to any other host');
  }
  const secret = 'body text that must not leak';
  const cors = await mockNetwork({ override: url => { if (url.pathname.endsWith('listRecords')) throw new TypeError('Failed to fetch ' + secret); } });
  const reader = await getVaultReader({ session: cors.session, viewerDid: viewer, space: vault, fetch: cors.fetch });
  const error = await reader.listRecords(vault, 'ink.fieldnotes.page').catch(e => e);
  assert.ok(error instanceof VaultFetchError);
  assert.equal(error.code, 'network');
  assert.equal(error.message, 'network');
  assert.equal(error.cause, undefined);
  const refusing = await mockNetwork({ override: url => url.pathname.endsWith('getRecord') ? json({ error: 'RecordNotFound', message: secret }, { status: 400 }) : undefined });
  const reader2 = await getVaultReader({ session: refusing.session, viewerDid: viewer, space: vault, fetch: refusing.fetch });
  const refused = await reader2.getRecord(vault, 'ink.fieldnotes.page', 'a').catch(e => e);
  assert.deepEqual({ code: refused.code, status: refused.status, message: refused.message }, { code: 'http', status: 400, message: 'http' });
  assert.ok(!JSON.stringify(refused).includes(secret) && !String(refused.stack).includes(secret));
});

test('a session for another account, or a credential not bound to this key or space, is refused', async () => {
  const net = await mockNetwork();
  await assert.rejects(getVaultReader({ session: { ...net.session, did: other }, viewerDid: viewer, space: vault, fetch: net.fetch }), { code: 'did' });
  await assert.rejects(getVaultReader({ session: { ...net.session, getTokenInfo: async () => ({ sub: other, aud: pds }) }, viewerDid: viewer, space: vault, fetch: net.fetch }), { code: 'did' });
  const authority = await Secp256k1Keypair.create();
  for (const claims of [{ keyId: 'did:key:zDnaeWrongKeyxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' }, { sub: 'at:space/' + viewer + '/ink.fieldnotes.vault/other' }, { iss: other }, ...[[1, 2], [Math.floor(Date.now() / 1000) + 100, Math.floor(Date.now() / 1000) + 50], [Math.floor(Date.now() / 1000) - 10, Math.floor(Date.now() / 1000) + 7200], [Math.floor(Date.now() / 1000) + 60, Math.floor(Date.now() / 1000) + 600], [Math.floor(Date.now() / 1000) - 600, Math.floor(Date.now() / 1000) - 1], [Math.floor(Date.now() / 1000), 'x']].map(([iat, exp]) => ({ times: { iat, exp } }))]) {
    const bad = await mockNetwork({
      override: async (url, init) => {
        if (!url.pathname.endsWith('authorizeSpaceSync')) return undefined;
        const body = JSON.parse(init.body);
        if (claims.times) {
          const header = Buffer.from(JSON.stringify({ typ: 'atproto-space-credential+jwt' })).toString('base64url');
          return json({ credential: header + '.' + Buffer.from(JSON.stringify({ iss: viewer, sub: vault, cnf: { kid: body.credentialKey }, ...claims.times })).toString('base64url') + '.x' });
        }
        return json({ credential: await createSpaceCredential({ iss: claims.iss ?? viewer, sub: claims.sub ?? vault, keyId: claims.keyId ?? body.credentialKey, keypair: authority }) });
      },
    });
    const reader = await getVaultReader({ session: bad.session, viewerDid: viewer, space: vault, fetch: bad.fetch });
    await assert.rejects(reader.listRecords(vault, 'ink.fieldnotes.page'), { code: 'credential' }, JSON.stringify(claims));
    assert.ok(!bad.log.some(line => line.includes('listRecords')), 'no record request with a bad credential');
  }
});

test('credentials are renewed after expiry or a 401, with a fresh delegation token', async () => {
  let clock = Date.parse('2026-12-20T12:00:00Z');
  let refuseOnce = false;
  const net = await mockNetwork({ override: url => {
    if (refuseOnce && url.pathname.endsWith('getRecord')) {
      refuseOnce = false;
      return json({ error: 'AuthRequired' }, { status: 401 });
    }
  } });
  const reader = await getVaultReader({ session: net.session, viewerDid: viewer, space: vault, fetch: net.fetch, now: () => clock });
  clock = Date.now();
  await reader.getRecord(vault, 'ink.fieldnotes.page', 'a');
  assert.equal(net.delegations.length, 1);
  clock += 560 * 1000; // past the renewal margin, before expiry
  await reader.getRecord(vault, 'ink.fieldnotes.page', 'a');
  assert.equal(net.delegations.length, 2, 'expired credential refetched');
  clock = Date.now();
  refuseOnce = true;
  await reader.getRecord(vault, 'ink.fieldnotes.page', 'a');
  assert.equal(net.delegations.length, 3, 'a refused credential is refetched once');
});

test('delegation tokens, credentials and keys are never persisted', async () => {
  const writes = [];
  const spy = name => new Proxy({}, { get: (_t, prop) => (...args) => { writes.push(name + '.' + String(prop)); return null; } });
  const saved = Object.fromEntries(['localStorage', 'sessionStorage', 'indexedDB', 'caches'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of Object.keys(saved)) Object.defineProperty(globalThis, name, { value: spy(name), configurable: true, writable: true });
  try {
    const net = await mockNetwork({ records: { 'ink.fieldnotes.info': [page('i', 'ink.fieldnotes.info')] } });
    const reader = await getVaultReader({ session: net.session, viewerDid: viewer, space: vault, fetch: net.fetch });
    await reader.listRecords(vault, 'ink.fieldnotes.info');
    await reader.getRecord(vault, 'ink.fieldnotes.info', 'i');
    assert.deepEqual(writes, []);
    assert.deepEqual(Object.keys(reader).sort(), ['close', 'getRecord', 'listRecords', 'space'], 'nothing secret is exposed on the reader');
    assert.ok(!JSON.stringify(reader).includes('delegation'));
  } finally {
    for (const [name, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
  const source = await readFile(new URL('./vault-fetch.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source.replace(/^\s*\/\/.*$/gm, ''), /localStorage|sessionStorage|indexedDB|caches\.|document\.cookie|postMessage|BroadcastChannel/);
});

test('module graph: vault-fetch imports nothing, and nothing but the reader may import it', async () => {
  const strip = source => source.replace(/^\s*\/\/.*$/gm, '');
  const source = strip(await readFile(new URL('./vault-fetch.mjs', import.meta.url), 'utf8'));
  assert.doesNotMatch(source, /^\s*import[\s{*'"]|\bimport\s*\(|\brequire\s*\(/m, 'no static or dynamic imports');
  assert.doesNotMatch(source, /crate-cache|place\.js|indexer|\/api\/|same-origin|location\./);
  const web = new URL('../../web/crate-local/', import.meta.url);
  for (const name of await readdir(web, { recursive: true })) {
    if (!/\.(m?js|html)$/.test(name)) continue;
    assert.doesNotMatch(await readFile(new URL(name, web), 'utf8'), /vault-fetch/, name);
  }
  const importers = [];
  for (const name of await readdir(new URL('./', import.meta.url))) {
    if (!/\.mjs$/.test(name) || name.endsWith('.test.mjs') || name === 'vault-routes.mjs') continue;
    if (/from\s+['"][^'"]*vault-fetch|import\([^)]*vault-fetch/.test(await readFile(new URL(name, import.meta.url), 'utf8'))) importers.push(name);
  }
  assert.deepEqual(importers, ['vault-app.mjs'], 'only the reader page loads it, at runtime from its gated path');
});

test('the PLC directory matches the OAuth library’s', () => {
  assert.equal(plcDirectory, libraryResolvers.plcDirectoryUrl);
});

test('close() aborts a request under way and refuses every later one', async () => {
  let started;
  const inFlight = new Promise(r => { started = r; });
  let signal;
  const net = await mockNetwork({
    records: { 'ink.fieldnotes.page': [page('a')] },
    override: (url, init) => {
      if (url.pathname !== '/xrpc/com.atproto.space.listRecords' || url.searchParams.get('collection') !== 'ink.fieldnotes.block') return undefined;
      signal = init.signal;
      started();
      return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    },
  });
  const reader = await getVaultReader({ session: net.session, viewerDid: viewer, space: vault, fetch: net.fetch });
  await reader.listRecords(vault, 'ink.fieldnotes.page');
  const pending = reader.listRecords(vault, 'ink.fieldnotes.block');
  await inFlight;
  reader.close();
  assert.equal(signal.aborted, true);
  await assert.rejects(pending);
  const before = net.log.length;
  await assert.rejects(reader.listRecords(vault, 'ink.fieldnotes.page'), { code: 'closed' });
  await assert.rejects(reader.getRecord(vault, 'ink.fieldnotes.info', 'self'), { code: 'closed' });
  assert.equal(net.log.length, before, 'nothing sent after close');
});

test('only the DID document read accepts application/did+ld+json', async () => {
  const ld = body => new Response(body, { headers: { 'content-type': 'application/did+ld+json; charset=utf-8' } });
  await assert.rejects(readCapped(ld('{}'), JSON.parse), { code: 'bad_response' });
  assert.equal(readCapped.length, 1, 'callers cannot pass their own type list');
  for (const type of ['text/html', 'application/ld+json']) {
    const net = await mockNetwork({ override: url => url.href.startsWith(plcDirectory) ? new Response(JSON.stringify(didDoc()), { headers: { 'content-type': type } }) : undefined });
    await assert.rejects(getVaultReader({ session: net.session, viewerDid: viewer, space: vault, fetch: net.fetch }), { code: 'bad_response', step: 'host' }, type);
  }
  const net = await mockNetwork({ override: url => url.pathname.endsWith('listRecords') ? new Response('{"records":[]}', { headers: { 'content-type': 'application/did+ld+json' } }) : undefined });
  const reader = await getVaultReader({ session: net.session, viewerDid: viewer, space: vault, fetch: net.fetch });
  await assert.rejects(reader.listRecords(vault, 'ink.fieldnotes.page'), { code: 'bad_response', step: 'records' });
});

test('a failure names the step it came from', async () => {
  const html = () => new Response('<html>', { headers: { 'content-type': 'text/html' } });
  const host = await mockNetwork({ override: url => url.href.startsWith(plcDirectory) ? html() : undefined });
  await assert.rejects(getVaultReader({ session: host.session, viewerDid: viewer, space: vault, fetch: host.fetch }), { code: 'bad_response', step: 'host' });
  const auth = await mockNetwork({ override: url => url.pathname.endsWith('authorizeSpaceSync') ? html() : undefined });
  const authReader = await getVaultReader({ session: auth.session, viewerDid: viewer, space: vault, fetch: auth.fetch });
  await assert.rejects(authReader.listRecords(vault, 'ink.fieldnotes.page'), { code: 'bad_response', step: 'authorize' });
  const bad = await mockNetwork({ override: url => url.pathname.endsWith('authorizeSpaceSync') ? json({ credential: 1 }) : undefined });
  const badReader = await getVaultReader({ session: bad.session, viewerDid: viewer, space: vault, fetch: bad.fetch });
  await assert.rejects(badReader.listRecords(vault, 'ink.fieldnotes.page'), { step: 'authorize' });
  const recs = await mockNetwork({ override: url => url.pathname.endsWith('listRecords') ? json({ records: 'no' }) : undefined });
  const reader = await getVaultReader({ session: recs.session, viewerDid: viewer, space: vault, fetch: recs.fetch });
  await assert.rejects(reader.listRecords(vault, 'ink.fieldnotes.page'), { code: 'bad_response', step: 'records' });
  let n = 0;
  const endless = await mockNetwork({ override: url => url.pathname.endsWith('listRecords') ? json({ records: [], cursor: 'c' + n++ }) : undefined });
  const endlessReader = await getVaultReader({ session: endless.session, viewerDid: viewer, space: vault, fetch: endless.fetch });
  await assert.rejects(endlessReader.listRecords(vault, 'ink.fieldnotes.page'), { code: 'too_many_pages', step: 'records' });
});

test('listRecords tallies records read and kept, as vlpds returns them', async () => {
  // vlpds listRecords items: {collection, rkey, cid, value}, value carrying $type; an empty repo is {"records":[]}.
  const vlpds = [
    { collection: 'ink.fieldnotes.page', rkey: '3l2a', cid: 'bafyreia', value: { $type: 'ink.fieldnotes.page', title: 't', pos: 'a', clock: 1, createdAt: 'x', updatedAt: 'x' } },
    { collection: 'ink.fieldnotes.page', rkey: '3l2b', cid: 'bafyreib', value: { title: 'no type' } },
    { collection: 'ink.fieldnotes.block', rkey: '3l2c', cid: 'bafyreic', value: { $type: 'ink.fieldnotes.block' } },
  ];
  let first = true;
  const net = await mockNetwork({ override: url => {
    if (!url.pathname.endsWith('listRecords')) return undefined;
    const body = first ? { records: vlpds.slice(0, 2), cursor: vault + '/' + viewer + '/ink.fieldnotes.page/3l2b' } : { records: vlpds.slice(2) };
    first = false;
    return json(body);
  } });
  const reader = await getVaultReader({ session: net.session, viewerDid: viewer, space: vault, fetch: net.fetch });
  const tally = {};
  assert.equal((await reader.listRecords(vault, 'ink.fieldnotes.page', tally)).length, 1);
  assert.deepEqual(tally, { read: 3, kept: 1 });
  const empty = await mockNetwork({ override: url => url.pathname.endsWith('listRecords') ? json('{"records":[]}') : undefined });
  const emptyReader = await getVaultReader({ session: empty.session, viewerDid: viewer, space: vault, fetch: empty.fetch });
  const none = {};
  assert.deepEqual(await emptyReader.listRecords(vault, 'ink.fieldnotes.page', none), []);
  assert.deepEqual(none, { read: 0, kept: 0 });
  assert.deepEqual(await emptyReader.listRecords(vault, 'ink.fieldnotes.page'), [], 'the tally is optional');
});
