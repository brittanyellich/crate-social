import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';
import express from 'express';
import MarkdownIt from '../crate-local/node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs';
import { headingId } from '../../web/crate-local/doc-links.js';
import { fieldnotesConverter } from '../crate-local/fieldnotes-core.mjs';
import { plan as nodePlan, localPath } from '../crate-local/fieldnotes.mjs';
import { migrationConfig, migrationAuthors, migrationExclusions, migrationInvalidMarker, migrationReady } from './migration-config.mjs';
import {
  classifyDocument, defaultVault, documentAuthor, migratableCrates, previewCrate, sha256, warningCategories,
} from './vault-migrate-count.mjs';
import { migratePreview, readOperations } from './vault-migrate-preview.mjs';
import { vaultReaderRoutes, vaultMigrationConfigPath, vaultConverterPath, vaultMigrateCountPath, vaultMigratePreviewPath, vaultMigrateGrantPath, vaultMigrateRunPath } from './vault-routes.mjs';
import { omitDids } from './vault-app.mjs';

// Synthetic identifiers only, built from a prefix.
const did = letter => 'did:plc:' + letter.repeat(24);
const owner = did('a'), agent = did('b'), colleague = did('c'), outsider = did('d');
const space = 'at:space/' + owner + '/social.crate.experimental.documents/demo';
const keys = ['3n4tmyebor7v2', '3n4tmyebor7v3', '3n4tmyebor7v4', '3n4tmyebor7v5', '3n4tmyebor7v6', '3n4tmyebor7v7', '3n4tmyebor7va', '3n4tmyebor7vb'];
let next = 0;
const doc = (path, authorDid, markdown, extra = {}) => ({
  uri: space + '/' + authorDid + '/social.crate.experimental.document/' + keys[next++ % keys.length],
  cid: 'bafy' + 'a'.repeat(55), authorDid, authorHandle: 'someone.example', path, markdown, createdAt: '2026-12-01T00:00:00Z', ...extra,
});
const converter = fieldnotesConverter({ MarkdownIt, headingId, sha256 });
const md = new MarkdownIt({ html: false });

test('sha256 matches node:crypto', () => {
  for (const text of ['', 'abc', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64), '🍊 é\u{10FFFF}'.repeat(40), 'a\ud800b']) {
    assert.deepEqual(Buffer.from(sha256(text)), createHash('sha256').update(text).digest());
  }
});

test('the in-browser converter produces the same plan as the CLI', () => {
  next = 0;
  const documents = [doc('notes/a.md', owner, '# A\n\n[b](../b.md#x) | t |\n\n| a |\n|---|\n| 1 |'), doc('b.md', owner, '## x\n\n- [ ] todo\n\n![i](p.png)')];
  assert.deepEqual(converter.plan({ space, documents }), nodePlan({ space, documents }));
});

test('localPath agrees with node:path posix.join(dirname) on a fixed corpus', () => {
  const reference = (current, file) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(file) || file.startsWith('//')) return undefined;
    let name;
    try { name = decodeURIComponent(file); } catch { return undefined; }
    if (/[?\\]/.test(name) || name.startsWith('/')) return undefined;
    return posix.join(posix.dirname(current), name);
  };
  let seed = 7;
  const random = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const segments = ['a', '..', '.', '', 'b c', '%2e', 'x/', '/'];
  const currents = ['d', 'e', 'f.md', '..', '', '.', '/'];
  for (let i = 0; i < 20000; i++) {
    const file = Array.from({ length: 1 + (i % 4) }, () => segments[random(segments.length)]).join('/');
    const current = Array.from({ length: 1 + (i % 4) }, () => currents[random(currents.length)]).join('/');
    assert.equal(localPath(current, file), reference(current, file), JSON.stringify([current, file]));
  }
});

test('migration config: did:plc and space refs only, one bad entry empties the list', () => {
  assert.deepEqual(migrationAuthors(agent + ' , ' + colleague), { list: [agent, colleague], valid: true });
  assert.deepEqual(migrationAuthors(undefined), { list: [], valid: true });
  for (const bad of [agent + ',did:web:x.example', agent + ',alice.example', 'did:plc:short', 42]) {
    assert.deepEqual(migrationAuthors(bad), { list: [], valid: false });
  }
  assert.deepEqual(migrationExclusions(space), { list: [space], valid: true });
  assert.deepEqual(migrationExclusions(space + ',Some crate name'), { list: [], valid: false });
  assert.deepEqual(migrationConfig({ CRATE_MIGRATION_AUTHORS: agent, CRATE_MIGRATION_EXCLUDED_CRATES: space }),
    { authors: [agent], authorsValid: true, excludedCrates: [space], exclusionsValid: true, ready: true, converter: 'local' });
});

test('migrationReady: copy is blocked unless the exclusion list is set, valid and non-empty', () => {
  const authors = { CRATE_MIGRATION_AUTHORS: agent };
  const cases = {
    unset: {},
    empty: { CRATE_MIGRATION_EXCLUDED_CRATES: '' },
    'only commas': { CRATE_MIGRATION_EXCLUDED_CRATES: ' , ' },
    invalid: { CRATE_MIGRATION_EXCLUDED_CRATES: space + ',Some crate name' },
    marker: { CRATE_MIGRATION_EXCLUDED_CRATES: migrationInvalidMarker },
  };
  for (const [name, env] of Object.entries(cases)) {
    const config = migrationConfig({ ...authors, ...env });
    assert.equal(config.ready, false, name);
    assert.equal(migrationReady(config), false, name);
  }
  assert.equal(migrationConfig({ CRATE_MIGRATION_EXCLUDED_CRATES: migrationInvalidMarker }).exclusionsValid, false);
  assert.equal(migrationReady(migrationConfig({ ...authors, CRATE_MIGRATION_EXCLUDED_CRATES: space })), true, 'valid');
  assert.equal(migrationReady(migrationConfig({ CRATE_MIGRATION_EXCLUDED_CRATES: space })), true, 'no author list is valid: owner only');
  assert.equal(migrationReady(migrationConfig({ CRATE_MIGRATION_AUTHORS: migrationInvalidMarker, CRATE_MIGRATION_EXCLUDED_CRATES: space })), false, 'invalid authors');
  const flagged = { exclusionsValid: true, authorsValid: true, authors: [agent], excludedCrates: [space] };
  assert.equal(migrationReady(flagged), true);
  for (const bad of [
    { ...flagged, excludedCrates: ['not-a-space-ref'] }, { ...flagged, excludedCrates: [space, 42] },
    { ...flagged, authors: ['did:web:x.example'] }, { ...flagged, authors: undefined }, { ...flagged, authors: agent },
  ]) assert.equal(migrationReady(bad), false, JSON.stringify(bad));
  for (const bad of [undefined, null, {}, { exclusionsValid: true, excludedCrates: [space] }, { exclusionsValid: 'true', excludedCrates: [space], authorsValid: true }]) {
    assert.equal(migrationReady(bad), false, JSON.stringify(bad));
  }
  // Invalid authors stay owner-only.
  const config = migrationConfig({ CRATE_MIGRATION_AUTHORS: migrationInvalidMarker, CRATE_MIGRATION_EXCLUDED_CRATES: space });
  assert.deepEqual(classifyDocument({ space, ownerDid: owner, doc: doc('a.md', agent, ''), ...config }), ['outsideAuthor']);
});

test('classifyDocument: the owner and approved authors copy, by the record’s own author', () => {
  const ok = { space, ownerDid: owner, authors: [agent], authorsValid: true };
  assert.deepEqual(classifyDocument({ ...ok, doc: doc('a.md', owner, '') }), []);
  assert.deepEqual(classifyDocument({ ...ok, doc: doc('a.md', agent, '') }), []);
  assert.deepEqual(classifyDocument({ ...ok, doc: doc('a.md', outsider, '') }), ['outsideAuthor']);
  assert.deepEqual(classifyDocument({ ...ok, doc: doc('a.md', owner, '', { hidden: true }) }), ['hidden']);
  assert.deepEqual(classifyDocument({ ...ok, doc: doc('a.md', outsider, '', { hidden: true }) }), ['hidden', 'outsideAuthor']);
});

test('classifyDocument fails closed: missing or invalid list', () => {
  const base = { space, ownerDid: owner, doc: doc('a.md', agent, '') };
  assert.deepEqual(classifyDocument({ ...base }), ['outsideAuthor'], 'no list');
  assert.deepEqual(classifyDocument({ ...base, authors: [agent] }), ['outsideAuthor'], 'validity not confirmed');
  assert.deepEqual(classifyDocument({ ...base, authors: [agent], authorsValid: false }), ['outsideAuthor'], 'invalid list');
  assert.deepEqual(classifyDocument({ ...base, authors: [agent, 'did:web:x.example'], authorsValid: true }), ['outsideAuthor'], 'bad entry');
  assert.deepEqual(classifyDocument({ ...base, authors: agent, authorsValid: true }), ['outsideAuthor'], 'not an array');
  // The owner still copies with no list.
  assert.deepEqual(classifyDocument({ space, ownerDid: owner, doc: doc('a.md', owner, '') }), []);
});

test('classifyDocument fails closed: missing or unparseable author', () => {
  const ok = { space, ownerDid: owner, authors: [agent], authorsValid: true };
  const good = doc('a.md', agent, '');
  const cases = {
    'no authorDid': { ...good, authorDid: undefined },
    'no uri': { ...good, uri: undefined },
    'listed author differs from the record repo': { ...good, authorDid: owner },
    'repo not a DID': { ...good, uri: space + '/alice.example/social.crate.experimental.document/3n4tmyebor7v2' },
    'other crate': { ...good, uri: good.uri.replace('/demo/', '/other/') },
    'wrong collection': { ...good, uri: good.uri.replace('experimental.document', 'experimental.note') },
    'extra path': { ...good, uri: good.uri + '/x' },
  };
  for (const [name, value] of Object.entries(cases)) {
    assert.equal(documentAuthor(space, value), undefined, name);
    assert.deepEqual(classifyDocument({ ...ok, doc: value }), ['unknownAuthor'], name);
  }
  assert.deepEqual(classifyDocument({ ...ok, ownerDid: undefined, doc: good }), ['unknownAuthor'], 'no owner');
  assert.deepEqual(classifyDocument({ ...ok, doc: undefined }), ['badPath', 'unknownAuthor'], 'no doc');
  assert.deepEqual(classifyDocument({ ...ok, doc: { ...good, hidden: 'yes' } }), ['hidden'], 'unreadable hidden flag');
});

test('previewCrate counts skips, attribution, conversion and every warning category', () => {
  next = 0;
  const documents = [
    doc('plan.md', owner, '# Plan\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nSee [notes](folder/notes.md) and [gone](missing.md).'),
    doc('folder/notes.md', agent, '# Notes\n\nAsk @alice.example about ![chart](chart.png).'),
    doc('folder/deep/b.md', colleague, 'Plain [blob](at://x/y) text.'),
    doc('hidden.md', owner, 'secret', { hidden: true }),
    doc('outside.md', outsider, 'theirs'),
    doc('clean.md', owner, '# Clean\n\nJust *words*.'),
  ];
  const profiles = new Map([[agent, { agent: { principals: [{ did: owner }] } }], [colleague, {}]]);
  const result = previewCrate({ converter, md, space, ownerDid: owner, documents, authors: [agent, colleague], authorsValid: true, profiles });
  assert.equal(result.docs, 6);
  assert.equal(result.empty, false);
  assert.equal(result.toCopy, 4);
  assert.equal(result.skippedDocs, 2);
  assert.deepEqual(result.skipped, { hidden: 1, badPath: 0, outsideAuthor: 1, unknownAuthor: 0 });
  assert.equal(result.attributed, 1);
  assert.equal(result.pages, 6, '4 docs and 2 folders');
  assert.equal(result.folderPages, 2, 'folder and folder/deep');
  assert.ok(result.blocks >= 5);
  assert.equal(result.clean, 1);
  assert.deepEqual(result.warnings, {
    tables: 1, images: 2, mentions: 1, docLinks: 1, linksAsText: 2, otherAuthors: 2, comments: 0, folders: 2, emptyFolders: 0, unconverted: 0,
  });
  assert.deepEqual(Object.keys(result.warnings), warningCategories);
  assert.equal(result.showPaths, true);
  assert.deepEqual(result.rows.find(row => row.path === 'hidden.md'), { path: 'hidden.md', skipped: ['hidden'], warnings: [] });
});

test('previewCrate: folders whose docs are all skipped get no folder page', () => {
  next = 0;
  const documents = [
    doc('a/b/c.md', owner, 'mine'), doc('a/d.md', owner, 'mine'),
    doc('hid/x.md', owner, 'secret', { hidden: true }), doc('out/y/z.md', outsider, 'theirs'),
  ];
  const result = previewCrate({ converter, md, space, ownerDid: owner, documents, authors: [], authorsValid: true });
  assert.equal(result.folderPages, 2);
});

test('previewCrate: with no author list every non-owner doc is skipped', () => {
  next = 0;
  const documents = [doc('a.md', owner, 'mine'), doc('b.md', agent, 'agent')];
  for (const config of [{}, { authors: [agent], authorsValid: false }]) {
    const result = previewCrate({ converter, md, space, ownerDid: owner, documents, ...config });
    assert.equal(result.toCopy, 1);
    assert.equal(result.skipped.outsideAuthor, 1);
  }
});

test('previewCrate: an empty crate is reported as empty, not dropped', () => {
  const result = previewCrate({ converter, md, space, ownerDid: owner, documents: [], authors: [], authorsValid: true });
  assert.equal(result.empty, true);
  assert.equal(result.docs, 0);
  assert.equal(result.pages, 0);
});

test('previewCrate: paths are only for the crate’s owner', () => {
  next = 0;
  const shared = 'at:space/' + outsider + '/social.crate.experimental.documents/theirs';
  const result = previewCrate({ converter, md, space: shared, ownerDid: owner, documents: [], authorsValid: true });
  assert.equal(result.showPaths, false);
});

test('migratableCrates: writable crates only, vaults never, exclusions by space ref', () => {
  const crates = [
    { space, name: 'Mine', mode: 'owned' },
    { space: space + 'x', name: 'Shared writable', mode: 'invited', write: true },
    { space: space + 'y', name: 'Shared read-only', mode: 'invited', write: false },
    { space: space + 'z', name: 'A vault', mode: 'vault' },
  ];
  const { included, excluded } = migratableCrates(crates, [space + 'x']);
  assert.deepEqual(included.map(c => c.name), ['Mine']);
  assert.deepEqual(excluded.map(c => c.name), ['Shared writable']);
});

test('defaultVault: the one vault named like the crate, else none', () => {
  const vaults = [{ ref: 'v1', name: 'Notes' }, { ref: 'v2', name: 'Work' }, { ref: 'v3', name: 'work ' }];
  assert.equal(defaultVault(' notes', vaults), 'v1');
  assert.equal(defaultVault('Work', vaults), undefined);
  assert.equal(defaultVault('Other', vaults), undefined);
});

test('preview modules hold no writes, logs, caches or HTML sinks', async () => {
  const strip = source => source.replace(/^\s*\/\/.*$/gm, '');
  for (const name of ['./vault-migrate-preview.mjs', './vault-migrate-count.mjs', '../crate-local/fieldnotes-core.mjs']) {
    const source = strip(await readFile(new URL(name, import.meta.url), 'utf8'));
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|console\.|sessionStorage|indexedDB|caches\.|serviceWorker|sendBeacon|xrpc|createSpace|createRecord|putRecord|deleteRecord|applyWrites|manage/, name);
  }
  assert.deepEqual(readOperations, ['list_crates', 'list_documents', 'get_record', 'profile']);
});

// Just enough DOM to render the preview and read it back.
function fakeDoc() {
  const byId = new Map();
  const make = tag => {
    const el = {
      tagName: tag, hidden: false, _text: '', value: '', children: [], listeners: {}, className: '',
      get textContent() { return this._text + this.children.map(c => c.textContent).join(''); },
      set textContent(v) { this._text = String(v); this.children = []; },
      append(...kids) { this.children.push(...kids); },
      replaceChildren(...kids) { this.children = kids; this._text = ''; },
      addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
    };
    return el;
  };
  return {
    createElement: make,
    getElementById(id) { if (!byId.has(id)) byId.set(id, make('div')); return byId.get(id); },
  };
}
const all = (node, out = []) => { out.push(node); for (const child of node.children) all(child, out); return out; };

test('preview UI: one crate or all, empty crates labelled, text only, read operations only', async () => {
  next = 0;
  const odd = '<img src=x onerror="window.__x=1">.md';
  const crates = [{ space, name: 'Demo', mode: 'owned' }, { space: space + '2', name: 'Empty one', mode: 'owned' }];
  const listed = { [space]: [doc(odd, owner, '# ' + outsider + '\n\nHi')], [space + '2']: [] };
  const records = new Map(listed[space].map(d => [d.uri, d]));
  const calls = [];
  const win = {
    localStorage: { store: {}, getItem(k) { return this.store[k] ?? null; }, setItem(k, v) { this.store[k] = v; } },
    fetch: async (url, init = {}) => {
      calls.push((init.method ?? 'GET') + ' ' + url);
      const body = init.body ? JSON.parse(init.body) : {};
      const json = value => ({ ok: true, json: async () => value });
      if (url === '/app/vault-migration-config') return json({ authors: [], authorsValid: true, excludedCrates: [], exclusionsValid: true });
      if (url.endsWith('/list_crates')) return json({ crates });
      if (url.endsWith('/list_documents')) return json({ documents: listed[body.space].map(({ markdown: _m, ...rest }) => rest) });
      if (url.endsWith('/get_record')) return json(records.get(body.uri));
      return { ok: false, status: 404, json: async () => ({}) };
    },
  };
  const doc_ = fakeDoc();
  const count = await import('./vault-migrate-count.mjs');
  const preview = migratePreview({ doc: doc_, win, viewer: { did: owner }, omitDids, modules: { ...count, md, converter } });
  await preview.open();
  preview.setVaults([{ ref: 'at:space/' + owner + '/ink.fieldnotes.vault/one', name: 'Empty one' }]);
  assert.equal(doc_.getElementById('migrate-preview').hidden, false);
  const options = doc_.getElementById('migrate-crate').children.map(o => o.value);
  assert.deepEqual(options, ['', 'all', '0', '1']);
  assert.match(doc_.getElementById('migrate-notes').textContent, /No approved-author list is set/);

  const nextLine = () => doc_.getElementById('migrate-next').textContent;
  assert.match(nextLine(), /^Next: (choose a crate\.|copy is blocked)/);
  // One crate.
  doc_.getElementById('migrate-crate').value = '0';
  doc_.getElementById('migrate-crate').listeners.change[0]();
  await doc_.getElementById('migrate-run').listeners.click[0]();
  let results = doc_.getElementById('migrate-results');
  assert.equal(results.children.length, 1);
  assert.match(results.textContent, /1 docs · 1 to copy/);
  assert.ok(results.textContent.includes(odd), 'the path is shown as text');

  // All crates: the empty one is listed and labelled, and maps to its vault by name.
  doc_.getElementById('migrate-crate').value = 'all';
  doc_.getElementById('migrate-crate').listeners.change[0]();
  await doc_.getElementById('migrate-run').listeners.click[0]();
  results = doc_.getElementById('migrate-results');
  assert.equal(results.children.length, 2);
  assert.match(results.children[1].textContent, /0 docs, nothing to copy/);
  const select = all(results.children[1]).find(node => node.tagName === 'select');
  assert.equal(select.value, '0');
  assert.doesNotMatch(results.textContent, /did:/, 'no DID reaches the DOM');
  assert.ok(all(results).every(node => !['img', 'script'].includes(node.tagName)));
  assert.ok(calls.every(call => /^GET \/app\/vault-migration-config$|^POST \/api\/operations\/(list_crates|list_documents|get_record|profile)$/.test(call)), calls.join('\n'));
});

async function serve(env) {
  const app = express();
  app.use(await vaultReaderRoutes({ viewerOf: async req => (req.headers['x-test-viewer'] ? { did: req.headers['x-test-viewer'] } : undefined), origin: 'https://crate.example', env }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const get = (path, viewer) => new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: server.address().port, path, headers: viewer ? { 'x-test-viewer': viewer } : {} }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
  return { get, close: () => new Promise(r => server.close(r)) };
}

test('migration config and preview modules: only for an allowlisted owner', async () => {
  const env = { CRATE_VAULT_READER: '1', CRATE_VAULT_READER_OWNERS: owner, CRATE_MIGRATION_AUTHORS: agent, CRATE_MIGRATION_EXCLUDED_CRATES: space };
  const server = await serve(env);
  try {
    for (const path of [vaultMigrationConfigPath, vaultConverterPath, vaultMigrateCountPath, vaultMigratePreviewPath, vaultMigrateGrantPath, vaultMigrateRunPath]) {
      assert.equal((await server.get(path)).status, 404, path);
      assert.equal((await server.get(path, outsider)).status, 404, path);
      const res = await server.get(path, owner);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers['cache-control'], 'private, no-store');
      assert.match(res.headers['content-security-policy'], /trusted-types crate-markdown/);
    }
    assert.deepEqual(JSON.parse((await server.get(vaultMigrationConfigPath, owner)).body),
      { authors: [agent], authorsValid: true, excludedCrates: [space], exclusionsValid: true, ready: true, converter: 'local' });
  } finally {
    await server.close();
  }
  const off = await serve({ ...env, CRATE_VAULT_READER: '0' });
  try {
    assert.equal((await off.get(vaultMigrationConfigPath, owner)).status, 404);
  } finally {
    await off.close();
  }
});

test('preview notices: unset, empty or invalid exclusions say copy is blocked; a valid list does not', async () => {
  const count = await import('./vault-migrate-count.mjs');
  const notesFor = async env => {
    const config = migrationConfig(env);
    const win = {
      localStorage: { getItem: () => null, setItem() {} },
      fetch: async url => ({ ok: true, json: async () => (url === '/app/vault-migration-config' ? config : { crates: [{ space, name: 'Demo', mode: 'owned' }] }) }),
    };
    const page = fakeDoc();
    await migratePreview({ doc: page, win, viewer: { did: owner }, omitDids, modules: { ...count, md, converter } }).open();
    return page.getElementById('migrate-notes').textContent;
  };
  const blocked = /Copy is blocked until the exclusion and author lists are set and valid\./;
  for (const env of [{}, { CRATE_MIGRATION_EXCLUDED_CRATES: '' }, { CRATE_MIGRATION_EXCLUDED_CRATES: migrationInvalidMarker }]) {
    assert.match(await notesFor({ CRATE_MIGRATION_AUTHORS: agent, ...env }), blocked, JSON.stringify(env));
  }
  const invalid = await notesFor({ CRATE_MIGRATION_AUTHORS: agent, CRATE_MIGRATION_EXCLUDED_CRATES: migrationInvalidMarker });
  assert.match(invalid, /exclusion list is invalid/);
  assert.doesNotMatch(invalid, /!invalid/);
  const badAuthors = await notesFor({ CRATE_MIGRATION_AUTHORS: migrationInvalidMarker, CRATE_MIGRATION_EXCLUDED_CRATES: space });
  assert.match(badAuthors, /approved-author list is missing or invalid/);
  assert.match(badAuthors, blocked);
  assert.doesNotMatch(await notesFor({ CRATE_MIGRATION_AUTHORS: agent, CRATE_MIGRATION_EXCLUDED_CRATES: space }), blocked);
});

test('previewCrate: a doc with an empty, . or .. path segment is counted as skipped, not placed at the root', () => {
  const documents = [doc('ok/a.md', owner, 'a'), doc('x//b.md', owner, 'b'), doc('./c.md', owner, 'c'), doc('x/../d.md', owner, 'd')];
  const result = previewCrate({ converter, md, space, ownerDid: owner, documents, authors: [], authorsValid: true, profiles: new Map() });
  assert.equal(result.skipped.badPath, 3);
  assert.equal(result.toCopy, 1);
  assert.equal(result.folderPages, 1);
  assert.equal(classifyDocument({ space, ownerDid: owner, authors: [], authorsValid: true, doc: doc('a/ b /c.md', owner, '') }).length, 0);
});
