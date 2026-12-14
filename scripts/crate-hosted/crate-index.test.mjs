import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { containerEnv } from '../../deploy/workspace/container-env.mjs';
import { idleMs } from '../../deploy/workspace/crate-index-store.mjs';
import { crateKeys, documentTerms, indexSettings, queryTokens, remoteIndex, termCounts, tokenize } from './crate-index.mjs';
import { memoryIndexes } from './crate-index-fixture.mjs';

const key = randomBytes(32);
const spaceA = 'at://did:plc:owner/social.crate.experimental.documents/a';
const spaceB = 'at://did:plc:owner/social.crate.experimental.documents/b';
const repo = 'did:plc:writer';

test('flag off: the container environment is exactly the pre-index one', () => {
  const secrets = { CRATE_HOSTED_CONFIG_JSON: '{}', CRATE_OAUTH_STORAGE_KEY: 'k', CRATE_OAUTH_SIGNING_KEYS: '[]' };
  const before = { CRATE_OAUTH_VAULT_URL: 'http://oauth-vault.internal', ...secrets };
  const hosts = { vault: 'http://oauth-vault.internal', index: 'http://crate-index.internal' };
  for (const flag of [undefined, 'false', '', 'TRUE', '1']) {
    const env = { ...secrets, CRATE_INDEX: {}, CRATE_INDEX_KEY: key.toString('base64'), ...(flag !== undefined && { CRATE_INDEX_ENABLED: flag }) };
    assert.deepEqual(containerEnv(env, hosts, () => assert.fail('no log when off')), before);
  }
  assert.deepEqual(indexSettings({}), { enabled: false });
  assert.deepEqual(indexSettings({ CRATE_INDEX_ENABLED: 'false', CRATE_INDEX_KEY: key.toString('base64'), CRATE_INDEX_URL: 'http://x' }), { enabled: false });
});

test('flag on without a key fails closed and logs', () => {
  const logs = [];
  const hosts = { vault: 'http://oauth-vault.internal', index: 'http://crate-index.internal' };
  const env = containerEnv({ CRATE_INDEX_ENABLED: 'true', CRATE_INDEX: {} }, hosts, message => logs.push(message));
  assert.equal(env.CRATE_INDEX_URL, undefined);
  assert.equal(env.CRATE_INDEX_KEY, undefined);
  assert.equal(logs.length, 1);
  for (const bad of [undefined, '', 'short', randomBytes(16).toString('base64')]) {
    const settings = indexSettings({ CRATE_INDEX_ENABLED: 'true', CRATE_INDEX_KEY: bad, CRATE_INDEX_URL: 'http://x' }, message => logs.push(message));
    assert.equal(settings.enabled, false);
  }
  assert.equal(logs.length, 5);
  const on = containerEnv({ CRATE_INDEX_ENABLED: 'true', CRATE_INDEX: {}, CRATE_INDEX_KEY: 'k' }, hosts);
  assert.equal(on.CRATE_INDEX_URL, 'http://crate-index.internal');
  assert.equal(indexSettings({ CRATE_INDEX_ENABLED: 'true', CRATE_INDEX_KEY: key.toString('base64'), CRATE_INDEX_URL: 'http://x' }).enabled, true);
});

test('wrangler config: index off by default, new class added by migration', async () => {
  const config = await readFile(new URL('../../deploy/workspace/wrangler.jsonc', import.meta.url), 'utf8');
  assert.match(config, /"CRATE_INDEX_ENABLED": "false"/);
  assert.match(config, /"tag": "v2", "new_sqlite_classes": \["CrateIndex"\]/);
  assert.match(config, /"tag": "v1", "new_sqlite_classes": \["CrateWorkspace", "OAuthVault"\]/);
  assert.doesNotMatch(config, /"CRATE_INDEX_KEY"/);
});

test('sealing round-trips and binds rows to their crate and document', () => {
  const a = crateKeys(key, spaceA);
  const b = crateKeys(key, spaceB);
  const value = { path: 'plans/secret.md', createdAt: '2026-01-01T00:00:00Z', size: 12 };
  const sealed = a.seal(repo, '3aaaaaaaaaaaa', value);
  assert.deepEqual(a.open(repo, '3aaaaaaaaaaaa', sealed), value);
  assert.throws(() => a.open(repo, '3bbbbbbbbbbbb', sealed));
  assert.throws(() => a.open('did:plc:other', '3aaaaaaaaaaaa', sealed));
  assert.throws(() => b.open(repo, '3aaaaaaaaaaaa', sealed));
  assert.throws(() => crateKeys(randomBytes(32), spaceA).open(repo, '3aaaaaaaaaaaa', sealed));
  assert.notEqual(a.seal(repo, '3aaaaaaaaaaaa', value), sealed, 'fresh IV each time');
  assert.notEqual(a.token('secret'), b.token('secret'), 'per-crate search keys');
  assert.notEqual(a.check, b.check);
  assert.throws(() => crateKeys(randomBytes(31), spaceA));
});

test('tokenizer: NFKC, lowercase, letters and digits, prefixes 3..12', () => {
  assert.deepEqual(tokenize('Ｐlanning: Q3 roadmap—v2 a'), ['planning', 'q3', 'roadmap', 'v2']);
  const terms = termCounts('planning plan');
  assert.equal(terms.get('plan'), 2);
  assert.equal(terms.get('pla'), 2);
  assert.equal(terms.get('planning'), 1);
  assert.equal(terms.has('pl'), false);
  assert.equal(termCounts('internationalization').has('internationa'), true);
  assert.equal(termCounts('internationalization').has('internationali'), false);
});

test('no plaintext at rest: paths, bodies and words never reach the object', async () => {
  const indexes = memoryIndexes();
  const call = remoteIndex('http://crate-index.internal', indexes.fetch);
  const keys = crateKeys(key, spaceA);
  const path = 'confidential/merger-zebra.md';
  const markdown = '# Project Zebracorn\n\nAcquisition of Quuxington closes Friday.';
  const { repos } = await call('open', { space: spaceA, check: keys.check });
  assert.deepEqual(repos, []);
  await call('apply', {
    space: spaceA, check: keys.check, spaceRev: 'rev1', refreshedAt: 1, complete: true,
    repos: [{ repo, writer: true, head: { rev: 'r1', state: Buffer.from('state').toString('base64') }, upserts: [{
      rkey: '3aaaaaaaaaaaa', cid: 'bafycid', sealed: keys.seal(repo, '3aaaaaaaaaaaa', { path, createdAt: '2026-01-01T00:00:00Z', size: markdown.length }),
      terms: documentTerms(keys, path, markdown),
    }] }],
  });
  const stored = indexes.dump().map(row => row.value.toLowerCase()).join('\n');
  for (const secret of ['confidential', 'merger', 'zebra', 'zebracorn', 'quuxington', 'acquisition', 'friday', 'project']) {
    assert.equal(stored.includes(secret), false, secret + ' stored in plaintext');
  }
  assert.ok(indexes.rows(spaceA, 'terms').length > 10);
  const { rows } = await call('search', { space: spaceA, check: keys.check, tokens: queryTokens(keys, 'zebra quux') });
  assert.equal(rows.length, 1);
  assert.deepEqual(keys.open(repo, rows[0].rkey, rows[0].sealed).path, path);
  assert.equal((await call('search', { space: spaceA, check: keys.check, tokens: queryTokens(keys, 'zebra nothing') })).rows.length, 0);
  const listed = await call('list', { space: spaceA, check: keys.check });
  assert.equal(keys.open(repo, listed.docs[0].rkey, listed.docs[0].sealed).path, path);
});

test('objects are bound to one crate and to one key', async () => {
  const indexes = memoryIndexes();
  const call = remoteIndex('http://crate-index.internal', indexes.fetch);
  const keys = crateKeys(key, spaceA);
  await call('open', { space: spaceA, check: keys.check });
  await call('apply', { space: spaceA, check: keys.check, repos: [{ repo, writer: true, upserts: [{ rkey: '3aaaaaaaaaaaa', cid: 'c', sealed: keys.seal(repo, '3aaaaaaaaaaaa', { path: 'a.md' }), terms: documentTerms(keys, 'a.md', 'hello') }] }] });
  // A request naming another crate is refused by this crate's object.
  const object = indexes.object(spaceA).store;
  await assert.rejects(object.handle('list', { space: spaceB, check: keys.check }), { status: 400 });
  // Reads and writes with another key are refused; opening with it wipes.
  const rotated = crateKeys(randomBytes(32), spaceA);
  await assert.rejects(call('list', { space: spaceA, check: rotated.check }), { status: 409 });
  await assert.rejects(call('apply', { space: spaceA, check: rotated.check, repos: [] }), { status: 409 });
  await call('open', { space: spaceA, check: rotated.check });
  assert.equal(indexes.rows(spaceA, 'docs').length, 0);
  assert.equal(indexes.rows(spaceA, 'terms').length, 0);
});

test('idle alarm and purge erase the object', async () => {
  let clock = 1_000_000;
  const indexes = memoryIndexes({ now: () => clock });
  const call = remoteIndex('http://crate-index.internal', indexes.fetch);
  const keys = crateKeys(key, spaceA);
  await call('open', { space: spaceA, check: keys.check });
  await call('apply', { space: spaceA, check: keys.check, repos: [{ repo, writer: true, upserts: [{ rkey: '3aaaaaaaaaaaa', cid: 'c', sealed: keys.seal(repo, '3aaaaaaaaaaaa', { path: 'a.md' }), terms: [] }] }] });
  clock += idleMs - 1;
  await indexes.object(spaceA).store.alarm();
  assert.equal(indexes.rows(spaceA, 'docs').length, 1);
  clock += 2;
  await indexes.object(spaceA).store.alarm();
  assert.equal(indexes.rows(spaceA, 'docs').length, 0);
  await call('open', { space: spaceA, check: keys.check });
  await call('purge', { space: spaceA });
  assert.equal(indexes.rows(spaceA, 'meta').length, 0);
});
