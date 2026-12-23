import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import MarkdownIt from '../crate-local/node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs';
import { headingId } from '../../web/crate-local/doc-links.js';
import { fieldnotesConverter } from '../crate-local/fieldnotes-core.mjs';
import { migrationReady } from './migration-config.mjs';
import { attributionBlocks, classifyDocument, previewCrate, sha256 } from './vault-migrate-count.mjs';
import { migrateScope } from './vault-migrate-grant.mjs';
import {
  attributionText, blockKey, copyAllowed, folderKey, folderPaths, pos, contentHash, copyPlan, copyRun, countRows, createOne, outcomeText, pageKey, recordKey, vaultRef, verifyCopy,
} from './vault-migrate-run.mjs';
import { allowed, issued } from './vault-scope-oracle.testlib.mjs';

// Synthetic identifiers only.
const did = letter => 'did:plc:' + letter.repeat(24);
const owner = did('a'), colleague = did('c'), outsider = did('d');
const space = 'at:space/' + owner + '/social.crate.experimental.documents/demo';
const skey = 'vault1';
const keys = ['3n4tmyebor7v2', '3n4tmyebor7v3', '3n4tmyebor7v4', '3n4tmyebor7v5', '3n4tmyebor7v6', '3n4tmyebor7v7'];
const doc = (i, path, authorDid, markdown, extra = {}) => ({
  uri: space + '/' + authorDid + '/social.crate.experimental.document/' + keys[i],
  cid: 'bafy' + 'a'.repeat(55), authorDid, authorHandle: 'colleague.example', path, markdown, createdAt: '2026-12-01T00:00:00Z', ...extra,
});
const documents = () => [
  doc(0, 'a.md', owner, '# A\n\nSee [b](b.md#x).\n\n- one\n- two', { hidden: false }),
  doc(1, 'b.md', colleague, '## x\n\nBy a colleague.'),
  doc(2, 'secret.md', owner, 'HIDDEN-CONTENT', { hidden: true }),
  doc(3, 'outside.md', outsider, 'OUTSIDE-CONTENT'),
  { ...doc(4, 'unknown.md', colleague, 'UNKNOWN-CONTENT'), authorDid: owner },
];
const converter = fieldnotesConverter({ MarkdownIt, headingId, sha256 });
const readyConfig = { authors: [colleague], authorsValid: true, excludedCrates: ['at:space/' + owner + '/social.crate.experimental.documents/skip'], exclusionsValid: true };
const plan = (docs = documents(), config = readyConfig) =>
  copyPlan({ converter, sha256, space, ownerDid: owner, documents: docs, authors: config.authors, authorsValid: config.authorsValid, classifyDocument, attributionBlocks });

// A PDS shaped like vlpds's com.atproto.space.createRecord (src/xrpc/space.rs
// create_record_inner): repo must be the caller, the OAuth grant must allow a
// create of that collection in that space (checked here with the vlpds scope
// oracle), and an existing rkey is 400 RecordAlreadyExists.
function mockPds({ fail = () => undefined } = {}) {
  const records = new Map();
  const calls = [];
  const tokenScope = issued(migrateScope(skey), owner);
  const session = {
    did: owner,
    async fetchHandler(path, init) {
      const body = JSON.parse(init.body);
      calls.push({ path, method: init.method, body });
      const failure = fail(calls.length, body);
      if (failure) return failure;
      const [, authority, type, key] = /^at:space\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(body.space);
      const json = (status, value) => ({ ok: status === 200, status, headers: new Headers(), json: async () => value });
      if (path !== '/xrpc/com.atproto.space.createRecord' || init.method !== 'POST') return json(404, {});
      if (body.repo !== owner) return json(403, { error: 'Forbidden' });
      if (!allowed(tokenScope, { type, authority, skey: key }, { action: 'create', collection: body.collection })) return json(403, { error: 'ScopeMissing' });
      const id = body.collection + '/' + body.rkey;
      if (records.has(id)) return json(400, { error: 'RecordAlreadyExists', message: 'Record already exists: ' + id });
      records.set(id, structuredClone(body.record));
      return json(200, { uri: body.space + '/' + owner + '/' + id, cid: 'bafy' });
    },
  };
  const reader = {
    space: vaultRef(owner, skey),
    async listRecords(ref, collection) {
      assert.equal(ref, vaultRef(owner, skey));
      return [...records].filter(([id]) => id.startsWith(collection + '/')).map(([id, value]) => ({ rkey: id.split('/')[1], value }));
    },
  };
  return { session, reader, records, calls, tokenScope };
}
const grantOf = (session, order = []) => ({
  revoked: 0,
  async session() { order.push('session'); return session; },
  async revoke() { order.push('revoke'); this.revoked++; return true; },
});
const runWith = (pds, extra = {}) => copyRun({
  grant: extra.grant ?? grantOf(pds.session), reader: extra.reader ?? pds.reader, ownerDid: owner, skey, crateSpace: space, sha256,
  fetchConfig: extra.fetchConfig ?? (async () => readyConfig), migrationReady, sleep: async () => {},
  plan: async config => plan(documents(), config), ...extra.options,
});

test('record keys: stable, distinct per doc and block, always a valid record key', () => {
  const uris = documents().map(d => d.uri);
  const all = new Set();
  for (const uri of uris) {
    assert.equal(pageKey(sha256, uri), pageKey(sha256, uri));
    all.add('p' + pageKey(sha256, uri));
    for (let j = 0; j < 300; j++) all.add('b' + blockKey(sha256, uri, j));
  }
  assert.equal(all.size, uris.length * 301);
  for (const key of all) assert.match(key.slice(1), /^[2-7a-z]{13}$/);
  // The derivation is pinned: first 64 bits of SHA-256, base32-sortable.
  assert.equal(pageKey(sha256, uris[0]), recordKey(sha256, uris[0]));
  assert.equal(blockKey(sha256, uris[0], 3), recordKey(sha256, uris[0] + '#block/3'));
  // The page key is the converter's own page key.
  const p = plan();
  assert.equal(p.docs[0].records[0].rkey, converter.plan({ space, documents: [documents()[0]] }).records[0].rkey);
});

test('the plan copies only owner and approved-author docs; hidden, outside and unknown-author docs never appear', () => {
  const p = plan();
  assert.deepEqual(p.skipped, { hidden: 1, badPath: 0, outsideAuthor: 1, unknownAuthor: 1, unconverted: 0 });
  assert.equal(p.docs.length, 2);
  const text = JSON.stringify(p);
  for (const secret of ['HIDDEN-CONTENT', 'OUTSIDE-CONTENT', 'UNKNOWN-CONTENT']) assert.ok(!text.includes(secret), secret);
  // Fails closed: an invalid author list skips the colleague too.
  assert.equal(plan(documents(), { ...readyConfig, authorsValid: false }).docs.length, 1);
});

test('the colleague’s doc starts with "originally by @handle", plain text, never a DID', () => {
  const p = plan();
  const [mine, theirs] = p.docs;
  assert.ok(!mine.records.some(r => /Originally by/.test(r.value.text ?? '')));
  const first = theirs.records[1];
  assert.equal(first.rkey, blockKey(sha256, theirs.uri, 0));
  assert.deepEqual({ kind: first.value.kind, text: first.value.text, facets: first.value.facets }, { kind: 'paragraph', text: 'Originally by @colleague.example in Crate.', facets: undefined });
  assert.equal(first.value.pos, 'c000');
  for (const handle of [undefined, '', colleague, 'did.example', 'not a handle']) {
    assert.doesNotMatch(attributionText(handle), /did:|@did|undefined/);
  }
  assert.doesNotMatch(JSON.stringify(theirs.records), /did:/, 'nothing written names a DID');
});

test('links between copied pages point at the new block keys', () => {
  const p = plan();
  const blockKeys = new Set(p.docs.flatMap(d => d.records.filter(r => r.collection === 'ink.fieldnotes.block').map(r => r.rkey)));
  const linked = p.docs.flatMap(d => d.records).flatMap(r => r.value.facets ?? []).flatMap(f => f.features ?? []).filter(f => f.block);
  assert.ok(linked.length);
  for (const feature of linked) assert.ok(blockKeys.has(feature.block));
});

test('a run creates pages and blocks only, in the granted vault, repo = owner, each allowed by the vlpds scope oracle', async () => {
  const pds = mockPds();
  const counts = await runWith(pds);
  const total = plan().docs.reduce((n, d) => n + d.records.length, 0);
  assert.equal(counts.created, total);
  assert.equal(counts.outcome, 'written');
  assert.deepEqual({ verified: counts.verified, mismatched: counts.mismatched, unverified: counts.unverified }, { verified: 2, mismatched: 0, unverified: 0 });
  for (const { path, method, body } of pds.calls) {
    assert.equal(path, '/xrpc/com.atproto.space.createRecord');
    assert.equal(method, 'POST');
    assert.equal(body.repo, owner);
    assert.equal(body.space, 'at:space/' + owner + '/ink.fieldnotes.vault/' + skey);
    assert.ok(['ink.fieldnotes.page', 'ink.fieldnotes.block'].includes(body.collection));
    assert.equal(body.record.$type, body.collection);
    assert.ok(allowed(pds.tokenScope, { type: 'ink.fieldnotes.vault', authority: owner, skey }, { action: 'create', collection: body.collection }));
    assert.ok(!allowed(pds.tokenScope, { type: 'ink.fieldnotes.vault', authority: owner, skey }, { action: 'update', collection: body.collection }));
  }
});

test('a rerun creates nothing: every record is already present, and nothing else is sent', async () => {
  const pds = mockPds();
  await runWith(pds);
  const first = pds.calls.length;
  const again = await runWith(pds);
  assert.equal(again.created, 0);
  assert.equal(again.alreadyPresent, first);
  assert.equal(pds.calls.length, first * 2);
  assert.ok(pds.calls.every(call => call.path.endsWith('.createRecord')), 'no put, update or delete after "exists"');
  assert.equal(again.verified, 2);
});

test('stop and resume: a run that stops part way is finished by the next one, creating only what is missing', async () => {
  const pds = mockPds({ fail: n => (n === 4 ? { ok: false, status: 500, headers: new Headers(), json: async () => ({}) } : undefined) });
  const order = [];
  const stopped = await runWith(pds, { grant: grantOf(pds.session, order) });
  assert.equal(stopped.outcome, 'stopped');
  assert.equal(stopped.created, 3);
  assert.equal(stopped.failed, 1);
  const total = plan().docs.reduce((n, d) => n + d.records.length, 0);
  assert.equal(stopped.notAttempted, total - 4);
  assert.ok(stopped.mismatched >= 1, 'a partly copied doc is not verified');
  const resumed = await runWith(pds);
  assert.equal(resumed.created, total - 3);
  assert.equal(resumed.alreadyPresent, 3);
  assert.equal(resumed.verified, 2);
});

test('rate limits back off and resume; a lasting limit stops the run', async () => {
  const waits = [];
  const limited = n => (n === 2 || n === 3 ? { ok: false, status: 429, headers: new Headers({ 'retry-after': '3' }), json: async () => ({ error: 'RateLimitExceeded' }) } : undefined);
  const pds = mockPds({ fail: limited });
  const counts = await runWith(pds, { options: { sleep: async ms => { waits.push(ms); } } });
  assert.deepEqual(waits, [3000, 6000], 'Retry-After, longer each time');
  assert.equal(counts.outcome, 'written');
  const stuck = mockPds({ fail: () => ({ ok: false, status: 429, headers: new Headers(), json: async () => ({}) }) });
  const stopped = await runWith(stuck, { options: { maxRetries: 2 } });
  assert.equal(stopped.outcome, 'stopped');
  assert.equal(stuck.records.size, 0);
});

test('migrationReady false at run time: no writes, no session, and the grant is still revoked', async () => {
  for (const config of [undefined, { ...readyConfig, excludedCrates: [] }, { ...readyConfig, authorsValid: false },
    { ...readyConfig, excludedCrates: [...readyConfig.excludedCrates, space] }, { ...readyConfig, exclusionsValid: false }]) {
    const pds = mockPds();
    const order = [];
    const counts = await runWith(pds, { grant: grantOf(pds.session, order), fetchConfig: async () => config });
    assert.equal(counts.outcome, 'blocked');
    assert.equal(pds.calls.length, 0);
    assert.deepEqual(order, ['revoke']);
  }
  const pds = mockPds();
  const counts = await runWith(pds, { fetchConfig: async () => { throw new Error('offline'); } });
  assert.equal(counts.outcome, 'stopped');
  assert.equal(pds.calls.length, 0);
});

test('without this run’s exact grant nothing is written', async () => {
  const pds = mockPds();
  const counts = await runWith(pds, { grant: grantOf(undefined) });
  assert.equal(counts.outcome, 'noGrant');
  assert.equal(pds.calls.length, 0);
});

test('revoke happens when a write throws, and before verification starts', async () => {
  const order = [];
  const pds = mockPds();
  const throwing = { did: owner, fetchHandler: async () => { order.push('write'); throw new TypeError('network'); } };
  const reader = { space: vaultRef(owner, skey), listRecords: async () => { order.push('read'); return []; } };
  const counts = await runWith(pds, { grant: grantOf(throwing, order), reader });
  assert.equal(counts.outcome, 'stopped');
  assert.deepEqual(order, ['session', 'write', 'revoke']);

  order.length = 0;
  const ok = mockPds();
  const watched = { space: ok.reader.space, listRecords: async (...args) => { order.push('read'); return ok.reader.listRecords(...args); } };
  await runWith(ok, { grant: grantOf(ok.session, order), reader: watched });
  assert.equal(order.indexOf('revoke'), order.length - 3);
  assert.deepEqual(order.slice(-2), ['read', 'read']);
});

test('verification: a tampered or missing record is a mismatch; failed reads are unverified (fail closed)', async () => {
  const pds = mockPds();
  await runWith(pds);
  const p = plan();
  const [id] = [...pds.records.keys()].filter(k => k.startsWith('ink.fieldnotes.block/'));
  pds.records.set(id, { ...pds.records.get(id), text: 'tampered' });
  assert.deepEqual(await verifyCopy({ reader: pds.reader, plan: p, sha256, ownerDid: owner, skey }), { verified: 1, mismatched: 1, unverified: 0, foldersVerified: 0, foldersMismatched: 0, foldersUnverified: 0 });
  pds.records.delete(id);
  assert.deepEqual(await verifyCopy({ reader: pds.reader, plan: p, sha256, ownerDid: owner, skey }), { verified: 1, mismatched: 1, unverified: 0, foldersVerified: 0, foldersMismatched: 0, foldersUnverified: 0 });
  for (const reader of [undefined, { space: pds.reader.space, listRecords: async () => { throw new Error('expired'); } },
    { space: vaultRef(owner, 'vault2'), listRecords: pds.reader.listRecords }]) {
    assert.deepEqual(await verifyCopy({ reader, plan: p, sha256, ownerDid: owner, skey }), { verified: 0, mismatched: 0, unverified: 2, foldersVerified: 0, foldersMismatched: 0, foldersUnverified: 0 });
  }
  assert.equal(contentHash(sha256, p.docs[0].records), contentHash(sha256, structuredClone(p.docs[0].records)));
});

test('createOne refuses anything but a page or block create before sending', async () => {
  const sent = [];
  const session = { fetchHandler: async () => { sent.push(1); return { ok: true }; } };
  for (const record of [
    { collection: 'ink.fieldnotes.info', rkey: 'self', value: { $type: 'ink.fieldnotes.info' } },
    { collection: 'ink.fieldnotes.message', rkey: 'aaaaaaaaaaaaa', value: { $type: 'ink.fieldnotes.message' } },
    { collection: 'ink.fieldnotes.page', rkey: '../x', value: { $type: 'ink.fieldnotes.page' } },
    { collection: 'ink.fieldnotes.page', rkey: 'aaaaaaaaaaaaa', value: { $type: 'ink.fieldnotes.block' } },
  ]) await assert.rejects(createOne({ session, ownerDid: owner, skey, record }), /refused write/);
  assert.equal(sent.length, 0);
});

test('the report is counts and category names only', async () => {
  const pds = mockPds();
  const counts = await runWith(pds);
  for (const [label, value] of countRows(counts)) {
    assert.equal(typeof value, 'number', label);
    assert.match(label, /^[A-Z][a-z :]+$/);
  }
  assert.deepEqual(Object.keys(counts).sort(), ['alreadyPresent', 'created', 'failed', 'foldersMismatched', 'foldersUnverified', 'foldersVerified', 'mismatched', 'notAttempted', 'outcome', 'revoked', 'skipped', 'unverified', 'verified']);
});

test('the run module has no imports, storage, logging, HTML sinks or calls but createRecord', async () => {
  const source = (await readFile(new URL('./vault-migrate-run.mjs', import.meta.url), 'utf8')).replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(source, /^\s*import[\s{*'"]|\bimport\s*\(|console\.|localStorage|sessionStorage|indexedDB|caches|innerHTML|outerHTML|insertAdjacentHTML|document\.|\bfetch\(|sendBeacon|XMLHttpRequest/m);
  assert.deepEqual(source.match(/com\.atproto\.[a-zA-Z.]+/g), ['com.atproto.space.createRecord']);
  assert.doesNotMatch(source, /putRecord|deleteRecord|applyWrites|getRecord/);
});

test('a crate excluded since the preview is blocked', () => {
  assert.equal(copyAllowed(readyConfig, space), true);
  assert.equal(copyAllowed({ ...readyConfig, excludedCrates: [space] }, space), false);
  assert.equal(copyAllowed({ ...readyConfig, exclusionsValid: false }, space), false);
  assert.equal(copyAllowed(readyConfig, undefined), false);
});

test('a doc skipped for two reasons counts once in the skipped-doc total', () => {
  const docs = [...documents(), doc(5, 'both.md', outsider, 'x', { hidden: true })];
  const p = plan(docs);
  assert.equal(p.skippedDocs, 4);
  assert.deepEqual(p.skipped, { hidden: 2, badPath: 0, outsideAuthor: 2, unknownAuthor: 1, unconverted: 0 });
});

// Folders.
const nestedDocs = () => [
  doc(0, 'Zeta/b/deep.md', owner, '# Deep\n\ntext'),
  doc(1, 'Zeta/alpha.md', owner, '# alpha\n\ntext'),
  doc(2, 'Zeta/B2.md', colleague, '# Beta\n\ntext'),
  doc(3, 'root.md', owner, '# Root\n\ntext'),
  doc(4, 'secret/only.md', owner, 'HIDDEN-CONTENT', { hidden: true }),
  doc(5, 'outside/x/y.md', outsider, 'OUTSIDE-CONTENT'),
];
const pageOf = (p, title) => [...p.folders, ...p.docs].map(d => d.records[0]).find(r => r.value.title === title);

test('folders: nested folders give a parent chain; root docs and top folders have no parent', () => {
  const p = plan(nestedDocs());
  assert.deepEqual(p.folders.map(f => f.path), ['Zeta', 'Zeta/b']);
  assert.equal(p.folderPages, 2);
  assert.equal(p.pages, 6);
  const zeta = pageOf(p, 'Zeta'), b = pageOf(p, 'b');
  assert.equal('parent' in zeta.value, false);
  assert.equal(b.value.parent, zeta.rkey);
  assert.equal(pageOf(p, 'Deep').value.parent, b.rkey);
  assert.equal(pageOf(p, 'alpha').value.parent, zeta.rkey);
  assert.equal(pageOf(p, 'Beta').value.parent, zeta.rkey);
  assert.equal('parent' in pageOf(p, 'Root').value, false);
  for (const f of p.folders) {
    assert.equal(f.records.length, 1, 'a folder page has no blocks');
    assert.deepEqual(Object.keys(f.records[0].value).sort(), ['$type', 'clock', 'createdAt', 'pos', 'title', 'updatedAt', ...('parent' in f.records[0].value ? ['parent'] : [])].sort());
  }
  assert.deepEqual(folderPaths('a/b/c.md'), ['a', 'a/b']);
  assert.deepEqual(folderPaths('c.md'), []);
});

test('folders: siblings sort by title, case-insensitive, with valid ASCII-sorted base-62 positions', () => {
  const p = plan(nestedDocs());
  const all = [...p.folders, ...p.docs].map(d => d.records[0]);
  const under = parent => all.filter(r => r.value.parent === parent).sort((x, y) => (x.value.pos < y.value.pos ? -1 : 1)).map(r => r.value.title);
  assert.deepEqual(under(pageOf(p, 'Zeta').rkey), ['alpha', 'b', 'Beta']);
  assert.deepEqual(under(undefined), ['Root', 'Zeta']);
  for (const r of all) assert.match(r.value.pos, /^c[0-9A-Za-z]{3}$/);
  const ps = Array.from({ length: 4000 }, (_, i) => pos(i));
  assert.deepEqual([...ps].sort(), ps);
  assert.throws(() => pos(62 ** 3), /position/);
});

test('folders: keys are stable and distinct from doc keys', () => {
  const a = plan(nestedDocs()), b = plan(nestedDocs().reverse());
  assert.deepEqual(a.folders.map(f => f.records[0]), b.folders.map(f => f.records[0]));
  assert.equal(pageOf(a, 'Zeta').rkey, folderKey(sha256, space, 'Zeta'));
  assert.equal(pageOf(a, 'Zeta').rkey, recordKey(sha256, space + '#folder/Zeta'));
  const docKeys = new Set(a.docs.flatMap(d => d.records.map(r => r.rkey)));
  for (const f of a.folders) assert.equal(docKeys.has(f.records[0].rkey), false);
  assert.notEqual(folderKey(sha256, space, 'Zeta'), folderKey(sha256, space, 'Zeta/b'));
});

test('folders: a folder whose docs are all skipped is not created, and skipped docs are never written', async () => {
  const p = plan(nestedDocs());
  assert.equal(p.folders.some(f => /secret|outside|^x$/.test(f.path)), false);
  const pds = mockPds();
  await runWith(pds, { options: { plan: async config => plan(nestedDocs(), config) } });
  const written = JSON.stringify([...pds.records.values()]);
  assert.doesNotMatch(written, /HIDDEN-|OUTSIDE-|"secret"|"outside"/);
});

test('folders: parents are written before children, then docs; a rerun creates nothing', async () => {
  const pds = mockPds();
  const run = () => runWith(pds, { options: { plan: async config => plan(nestedDocs(), config) } });
  const first = await run();
  const p = plan(nestedDocs());
  const order = pds.calls.map(c => c.body.collection + '/' + c.body.rkey);
  const at = title => order.indexOf('ink.fieldnotes.page/' + pageOf(p, title).rkey);
  assert.ok(at('Zeta') < at('b') && at('b') < at('Deep'));
  assert.ok(at('b') < Math.min(...p.docs.map(d => order.indexOf('ink.fieldnotes.page/' + d.records[0].rkey))));
  assert.ok(pds.calls.every(c => ['ink.fieldnotes.page', 'ink.fieldnotes.block'].includes(c.body.collection)));
  for (const c of pds.calls) {
    const parent = c.body.record.parent;
    if (parent) assert.ok(order.indexOf('ink.fieldnotes.page/' + parent) < order.indexOf(c.body.collection + '/' + c.body.rkey), 'parent first');
  }
  assert.equal(first.foldersVerified, 2);
  assert.equal(first.verified, 4);
  const size = pds.records.size;
  const again = await run();
  assert.equal(again.created, 0);
  assert.equal(again.alreadyPresent, size);
  assert.equal(pds.records.size, size);
  assert.equal(again.foldersVerified, 2);
});

test('folders: the verify hash covers parent and pos, for folder and doc pages', async () => {
  const p = plan(nestedDocs());
  for (const [title, field, value] of [['b', 'parent', undefined], ['b', 'pos', 'c000x'], ['Deep', 'parent', undefined], ['Deep', 'pos', 'z']]) {
    const pds = mockPds();
    await runWith(pds, { options: { plan: async config => plan(nestedDocs(), config) } });
    const id = 'ink.fieldnotes.page/' + pageOf(p, title).rkey;
    const record = { ...pds.records.get(id) };
    if (value === undefined) delete record[field]; else record[field] = value;
    pds.records.set(id, record);
    const out = await verifyCopy({ reader: pds.reader, plan: p, sha256, ownerDid: owner, skey });
    if (title === 'b') assert.equal(out.foldersMismatched, 1, field);
    else assert.equal(out.mismatched, 1, field);
  }
});

test('the report says whether the PDS confirmed the revocation', async () => {
  const pds = mockPds();
  assert.equal((await runWith(pds)).revoked, true);
  for (const revoke of [async () => false, async () => { throw new Error('x'); }, async () => undefined]) {
    const counts = await runWith(mockPds(), { grant: { session: async () => pds.session, revoke } });
    assert.equal(counts.revoked, false);
  }
});

test('a blocked run or one without a grant still reports the revocation’s outcome', async () => {
  const pds = mockPds();
  const blocked = await runWith(pds, { fetchConfig: async () => undefined });
  assert.deepEqual([blocked.outcome, blocked.revoked], ['blocked', true]);
  const none = await runWith(pds, { grant: { session: async () => undefined, revoke: async () => true } });
  assert.deepEqual([none.outcome, none.revoked], ['noGrant', true]);
  const refused = await runWith(pds, { fetchConfig: async () => undefined, grant: { session: async () => undefined, revoke: async () => false } });
  assert.equal(refused.revoked, false);
});

test('bad folder paths: a doc with an empty, . or .. segment is skipped, never written, and no folder page has an empty title', async () => {
  const bad = ['a//b.md', '/a.md', 'a/./b.md', 'a/../b.md', '../a.md', 'a/ /b.md', 'a/b/'];
  for (const path of bad) assert.throws(() => folderPaths(path), path);
  assert.throws(() => folderPaths(null));
  assert.deepEqual(folderPaths('a/b/c.md'), ['a', 'a/b']);
  const docs = [doc(1, 'notes/ok.md', owner, 'GOOD'), ...bad.map((path, i) => doc(10 + i, path, owner, 'BAD-' + i))];
  const p = await plan(docs);
  assert.equal(p.skipped.badPath, bad.length);
  assert.equal(p.docs.length, 1);
  assert.deepEqual(p.folders.map(f => f.path), ['notes']);
  assert.ok(p.folders.every(f => f.records[0].value.title.trim() !== ''));
  assert.doesNotMatch(JSON.stringify([...p.folders, ...p.docs]), /BAD-/);
  assert.ok(countRows({ ...p, skipped: p.skipped, created: 0, alreadyPresent: 0, failed: 0, notAttempted: 0 }).some(([label, value]) => label === 'Skipped: bad folder path' && value === bad.length));
});

// Owner, attributed and skipped docs, in nested folders.
const countDocs = () => [
  doc(0, 'notes/a.md', owner, '# A\n\n- one\n- two'),
  doc(1, 'notes/deep/b.md', colleague, '## x\n\nBy a colleague.\n\nMore.'),
  doc(2, 'notes/secret.md', owner, 'HIDDEN-CONTENT', { hidden: true }),
  doc(3, 'outside/o.md', outsider, 'OUTSIDE-CONTENT'),
  doc(4, 'c.md', colleague, 'Root by a colleague.'),
  doc(5, 'bad//d.md', owner, 'Bad path.'),
];

test('the preview counts the same pages and blocks as Review, "Originally by" blocks included', () => {
  const md = new MarkdownIt();
  const shown = previewCrate({ converter, md, space, ownerDid: owner, documents: countDocs(), authors: readyConfig.authors, authorsValid: true });
  const p = plan(countDocs());
  assert.equal(p.docs.filter(d => d.records[1]?.value.text?.startsWith('Originally by')).length, 2, 'two attributed docs');
  assert.equal(shown.blocks, p.blocks);
  assert.equal(shown.pages, p.pages);
  assert.equal(shown.folderPages, p.folderPages);
  assert.equal(shown.skippedDocs, p.skippedDocs);
});

test('the plan’s records and verify hash are unchanged by the count fix', () => {
  const p = plan(countDocs());
  const records = [...p.folders, ...p.docs].flatMap(d => d.records);
  // Changed when titles fell back to the file name without .md: a fixture doc has no H1.
  assert.equal(contentHash(sha256, records), 'f316f9c073324d2b4b1233247d6dd890c7bf58ea680183309820cb9d94fefe16');
});

// Sign-out during a copy: `signal` aborts.
const total = () => plan().docs.reduce((n, d) => n + d.records.length, 0);
const never = () => new Promise(() => {});

test('sign-out during the configuration fetch, the plan or the grant check: nothing is written, the grant is revoked', async () => {
  for (const [name, make] of Object.entries({
    'config, still pending': stop => ({ fetchConfig: () => { stop(); return never(); } }),
    'config, just answered': stop => ({ fetchConfig: async () => { stop(); return readyConfig; } }),
    'plan, still pending': stop => ({ options: { plan: () => { stop(); return never(); } } }),
    'plan, just made': stop => ({ options: { plan: async config => { stop(); return plan(documents(), config); } } }),
  })) {
    const pds = mockPds();
    const order = [];
    const signOut = new AbortController();
    const extra = make(() => signOut.abort());
    const counts = await runWith(pds, { ...extra, grant: grantOf(pds.session, order), options: { ...extra.options, signal: signOut.signal } });
    assert.equal(counts.outcome, 'signedOut', name);
    assert.equal(pds.calls.length, 0, name);
    assert.deepEqual(order, ['revoke'], name);
  }
  const pds = mockPds();
  const signOut = new AbortController();
  const counts = await runWith(pds, { grant: { session: async () => { signOut.abort(); return pds.session; }, revoke: async () => true }, options: { signal: signOut.signal } });
  assert.deepEqual([counts.outcome, pds.calls.length, counts.notAttempted], ['signedOut', 0, 0]);
});

test('sign-out between writes: the write already sent is counted, no other is sent and nothing is read back', async () => {
  for (const at of [1, 3, total()]) {
    const signOut = new AbortController();
    const pds = mockPds({ fail: n => { if (n === at) signOut.abort(); } });
    const reader = { space: pds.reader.space, listRecords: async () => assert.fail('read after sign-out') };
    const counts = await runWith(pds, { reader, options: { signal: signOut.signal } });
    assert.equal(counts.outcome, 'signedOut');
    assert.equal(pds.calls.length, at);
    assert.deepEqual([counts.created, counts.failed, counts.notAttempted, counts.verified, counts.unverified], [at, 0, total() - at, 0, 2]);
  }
  // The write in flight is refused, its access revoked meanwhile.
  const signOut = new AbortController();
  const pds = mockPds({ fail: n => { if (n !== 2) return undefined; signOut.abort(); return { ok: false, status: 401, headers: new Headers(), json: async () => ({ error: 'InvalidToken' }) }; } });
  const counts = await runWith(pds, { options: { signal: signOut.signal } });
  assert.deepEqual([counts.outcome, counts.created, counts.failed, pds.calls.length], ['signedOut', 1, 1, 2]);
});

test('sign-out during a rate-limit wait: the wait ends at once and the write is not retried', async () => {
  for (const sleep of [stop => { stop(); return never(); }, async stop => stop()]) {
    const signOut = new AbortController();
    const pds = mockPds({ fail: n => (n === 2 ? { ok: false, status: 429, headers: new Headers({ 'retry-after': '30' }), json: async () => ({}) } : undefined) });
    const counts = await runWith(pds, { options: { signal: signOut.signal, sleep: () => sleep(() => signOut.abort()) } });
    assert.deepEqual([counts.outcome, counts.created, pds.calls.length], ['signedOut', 1, 2]);
  }
});

test('sign-out while revoking or verifying: the copy is not called finished', async () => {
  const revoking = new AbortController();
  const pds = mockPds();
  const first = await runWith(pds, { grant: { session: async () => pds.session, revoke: async () => { revoking.abort(); return true; } }, options: { signal: revoking.signal } });
  assert.deepEqual([first.outcome, first.verified, first.unverified], ['signedOut', 0, 2]);
  const verifying = new AbortController();
  const second = await runWith(pds, { reader: { space: pds.reader.space, listRecords: () => { verifying.abort(); return never(); } }, options: { signal: verifying.signal } });
  assert.deepEqual([second.outcome, second.verified, second.unverified], ['signedOut', 0, 2]);
  assert.equal(outcomeText('signedOut'), 'Copy stopped because you signed out. One write may still land.');
});
