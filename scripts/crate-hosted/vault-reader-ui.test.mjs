import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import MarkdownIt from '../crate-local/node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs';
import { IDBFactory } from 'fake-indexeddb';
import {
  chooseVault, chosenVault, omitDids, clearLibrary, expiresSoon, grantKey, knownHandles, parseRecord, recordGrant, emptyVaultStatus, readProblem, startVaultApp, vaultLibrary,
} from './vault-app.mjs';
import { listVaults } from './vault-fetch.mjs';
import { reassemble, resolve } from './vault-reassemble.mjs';
import { vaultRenderer } from './vault-render.mjs';

// Synthetic identifiers only.
const viewer = 'did:plc:' + 'a'.repeat(24);
const vault = 'at:space/' + viewer + '/ink.fieldnotes.vault/self';
const scope = 'atproto space:ink.fieldnotes.vault?authority=' + viewer + '&action=read';

// Just enough DOM for the reader page: elements by id, children, events.
function fakeDoc() {
  const byId = new Map();
  const make = tag => {
    const el = {
      tagName: tag, hidden: false, textContent: '', value: '', dataset: {}, attrs: {}, children: [], listeners: {},
      replaceChildren(...kids) { el.children = kids; if (!kids.length) el.textContent = ''; },
      setAttribute(name, value) { el.attrs[name] = value; },
      removeAttribute(name) { delete el.attrs[name]; },
      addEventListener(type, fn) { (el.listeners[type] ??= []).push(fn); },
      querySelectorAll: () => el.children,
      click() { for (const fn of el.listeners.click ?? []) fn(); },
    };
    return el;
  };
  return {
    byId,
    createElement: make,
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, make('div'));
      return byId.get(id);
    },
  };
}

function storage() {
  const map = new Map();
  return { map, getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k) };
}

const deferred = () => {
  let resolveIt;
  const promise = new Promise(r => { resolveIt = r; });
  return { promise, resolve: resolveIt };
};

test('the chosen vault is stored with the grant, and only there', () => {
  const store = storage();
  chooseVault(store, vault);
  assert.equal(store.map.size, 0, 'no grant, nothing stored');
  recordGrant(store, Date.parse('2026-12-20T00:00:00Z'));
  chooseVault(store, vault);
  assert.equal(chosenVault(store), vault);
  recordGrant(store, Date.parse('2026-12-21T00:00:00Z'));
  assert.equal(chosenVault(store), vault, 'reconnecting keeps the choice');
  assert.deepEqual([...store.map.keys()], [grantKey]);
});

test('expiry warns three days ahead', () => {
  const now = Date.parse('2026-12-20T00:00:00Z');
  assert.equal(expiresSoon('2026-12-30T00:00:00Z', now), false);
  assert.equal(expiresSoon('2026-12-22T23:00:00Z', now), true);
  assert.equal(expiresSoon(undefined, now), false);
});

test('parse wiring: only page, block and info records of their own collection reach rendering', () => {
  const parse = parseRecord(viewer);
  assert.deepEqual(parse({ collection: 'ink.fieldnotes.page', rkey: 'p', value: { $type: 'ink.fieldnotes.page' } }), { repo: viewer, rkey: 'p', value: { $type: 'ink.fieldnotes.page' } });
  for (const record of [
    { collection: 'ink.fieldnotes.message', rkey: 'm', value: { $type: 'ink.fieldnotes.message' } },
    { collection: 'ink.fieldnotes.page', rkey: 'm', value: { $type: 'ink.fieldnotes.message' } },
    { collection: 'ink.fieldnotes.block', rkey: 'm', value: { $type: 'ink.fieldnotes.page' } },
    { collection: 'ink.fieldnotes.page', rkey: 7, value: { $type: 'ink.fieldnotes.page' } },
    null,
  ]) assert.equal(parse(record), null, JSON.stringify(record));
});

test('D5: only well-formed handles are known; unknown mentions show typed text, never a DID', () => {
  assert.deepEqual(knownHandles({ did: viewer, handle: 'Alice.Example' }), { [viewer]: 'alice.example' });
  for (const handle of ['did:' + 'plc:x', 'handle.invalid space', '', undefined, 'a'.repeat(300) + '.com']) assert.deepEqual(knownHandles({ did: viewer, handle }), {});
  const page = { repo: viewer, rkey: 'p', value: { $type: 'ink.fieldnotes.page', title: 'P' } };
  const text = '@me @friend @' + viewer;
  const end = s => text.indexOf(s) + s.length;
  const block = { repo: viewer, rkey: 'b', value: { $type: 'ink.fieldnotes.block', page: 'p', pos: 'a', text, facets: [
    { index: { byteStart: 0, byteEnd: 3 }, features: [{ $type: 'ink.fieldnotes.facet#mention', did: viewer }] },
    { index: { byteStart: 4, byteEnd: end('@friend') }, features: [{ $type: 'ink.fieldnotes.facet#mention', did: 'did:plc:' + 'c'.repeat(24) }] },
    { index: { byteStart: end('@friend') + 1, byteEnd: text.length }, features: [{ $type: 'ink.fieldnotes.facet#mention', did: 'did:plc:' + 'd'.repeat(24) }] },
  ] } };
  const out = reassemble({ pages: [page], blocks: [block], page: 'p', handles: knownHandles({ did: viewer, handle: 'me.example' }), mentionHref: h => '#m-' + h });
  assert.equal(out.markdown, '# P\n\n[@me.example](#m-me.example) @friend a collaborator\n');
  assert.doesNotMatch(vaultRenderer(MarkdownIt).render(out.markdown), /did:/);
});

test('renderer: html off, images as text, table alignment as classes, no inline style', () => {
  const md = vaultRenderer(MarkdownIt);
  const html = md.render('| a | b | c |\n|:-|:-:|-:|\n| 1 | 2 | 3 |\n\n<b>x</b> ![alt](https://img.example/x.png) [j](javascript:alert(1))');
  assert.doesNotMatch(html, /style=|<b>|<img|<a /);
  assert.match(html, /<th class="align-left">a<\/th>/);
  assert.match(html, /<td class="align-center">2<\/td>/);
  assert.match(html, /<td class="align-right">3<\/td>/);
});

test('vault-render and vault-app keep vault content out of caches, storage and the indexer', async () => {
  const strip = source => source.replace(/^\s*\/\/.*$/gm, '');
  const render = strip(await readFile(new URL('./vault-render.mjs', import.meta.url), 'utf8'));
  assert.doesNotMatch(render, /^\s*import[\s{*'"]|\bimport\s*\(|console\.|localStorage|sessionStorage|indexedDB|caches|serviceWorker|postMessage|fetch\(/m);
  assert.equal((render.match(/innerHTML/g) ?? []).length, 1, 'one sink');
  assert.match(render, /root\.innerHTML = tt \? tt\.createHTML\(html\) : html;/);
  const app = strip(await readFile(new URL('./vault-app.mjs', import.meta.url), 'utf8'));
  assert.doesNotMatch(app, /crate-cache|crateCache|caches\.|serviceWorker|sessionStorage|indexer|innerHTML|insertAdjacentHTML|outerHTML|document\.write|console\./);
  assert.deepEqual([...new Set(app.match(/import\('[^']+'\)/g))].sort(), [
    "import('/app/markdown-rules.js')", "import('/app/reader-store.js')", "import('/app/vault-fetch.js')", "import('/app/vault-migrate-grant.js')", "import('/app/vault-migrate-preview.js')", "import('/app/vault-oauth-client.js')",
    "import('/app/vault-reassemble.js')", "import('/app/vault-render.js')", "import('/assets/markdown-it.js')",
  ]);
  assert.deepEqual([...app.matchAll(/\.setItem\(/g)].length, 1, 'the only write is vaultStorage’s allowlisted key');
});

test('listVaults asks the PDS for the viewer’s vaults and keeps only those', async () => {
  const other = 'did:plc:' + 'b'.repeat(24);
  const asked = [];
  const session = {
    did: viewer,
    fetchHandler: async path => {
      asked.push(path);
      const cursor = new URL(path, 'https://pds.example').searchParams.get('cursor');
      const spaces = cursor ? [{ space: 'at:space/' + viewer + '/ink.fieldnotes.vault/two' }] : [
        { space: vault }, { space: vault }, { space: 'at:space/' + other + '/ink.fieldnotes.vault/self' },
        { space: 'at:space/' + viewer + '/social.crate.experimental.documents/self' }, { space: vault + '/' }, {},
      ];
      return new Response(JSON.stringify({ spaces, ...(!cursor && { cursor: 'c1' }) }), { headers: { 'content-type': 'application/json' } });
    },
  };
  assert.deepEqual(await listVaults({ session, viewerDid: viewer }), [vault, 'at:space/' + viewer + '/ink.fieldnotes.vault/two']);
  assert.equal(asked[0], '/xrpc/com.atproto.space.listSpaces?spaceType=ink.fieldnotes.vault&spaceDid=' + encodeURIComponent(viewer) + '&limit=100');
  await assert.rejects(listVaults({ session, viewerDid: other }), { code: 'did' });
});

function fakeModules({ onList } = {}) {
  const log = [];
  const readers = [];
  const modules = {
    listVaults: async () => { log.push('listVaults'); return [vault]; },
    getVaultReader: async ({ space }) => {
      let closed = false;
      const reader = {
        get closed() { return closed; },
        close() { closed = true; log.push('close'); },
        getRecord: async () => { throw new Error('getRecord is not used'); },
        listRecords: async (_space, collection) => {
          if (closed) throw Object.assign(new Error('closed'), { code: 'closed' });
          log.push('list ' + collection);
          await onList?.(collection);
          if (closed) throw Object.assign(new Error('closed'), { code: 'closed' });
          if (collection === 'ink.fieldnotes.info') return [{ repo: viewer, rkey: 'self', value: { $type: 'ink.fieldnotes.info', name: 'Notes' } }];
          if (collection === 'ink.fieldnotes.page') return [{ repo: viewer, rkey: 'p', value: { $type: 'ink.fieldnotes.page', title: 'Secret plans' } }];
          return [{ repo: viewer, rkey: 'b', value: { $type: 'ink.fieldnotes.block', page: 'p', pos: 'a', text: 'fixture-marker' } }];
        },
      };
      readers.push({ space, reader });
      return reader;
    },
    resolve,
    reassemble,
    vaultRenderer: () => ({}),
    renderVaultPage: ({ root, markdown }) => { root.children = [markdown]; },
    MarkdownIt,
  };
  return { modules, log, readers };
}

test('the library lists the chosen vault’s pages and renders one; drop() closes the reader and clears it all', async () => {
  const doc = fakeDoc();
  const store = storage();
  recordGrant(store);
  const { modules, log, readers } = fakeModules();
  const library = vaultLibrary({ doc, session: {}, viewer: { did: viewer, handle: 'me.example' }, storage: store, modules, random: () => 'n' });
  await library.open();
  assert.equal(chosenVault(store), vault, 'a single vault is chosen and remembered');
  const pages = doc.getElementById('vault-pages').children;
  assert.deepEqual(pages.map(b => b.textContent), ['Secret plans']);
  await library.showPage(vault, 'p');
  assert.match(String(doc.getElementById('vault-view').children[0]), /fixture-marker/);
  library.drop();
  assert.equal(readers[0].reader.closed, true);
  for (const id of ['vault-choice', 'vault-pages', 'vault-view', 'vault-warnings']) assert.deepEqual(doc.getElementById(id).children, [], id);
  const before = log.length;
  await library.showPage(vault, 'p');
  await library.showVault(vault);
  assert.equal(log.length, before, 'no request after drop');
});

test('a sign-out while a page is loading stops further requests and shows nothing', async () => {
  const gate = deferred();
  let listing = deferred();
  const doc = fakeDoc();
  const store = storage();
  recordGrant(store);
  const { modules, log, readers } = fakeModules({ onList: async collection => { if (collection === 'ink.fieldnotes.block') { listing.resolve(); await gate.promise; } } });
  const library = vaultLibrary({ doc, session: {}, viewer: { did: viewer }, storage: store, modules, random: () => 'n' });
  await library.open();
  const pending = library.showPage(vault, 'p');
  await listing.promise;
  library.drop();
  gate.resolve();
  await pending;
  assert.deepEqual(doc.getElementById('vault-view').children, []);
  assert.equal(doc.getElementById('vault-status').textContent, '', 'a closed reader is not an error to show');
  assert.equal(readers[0].reader.closed, true);
  assert.deepEqual(log.slice(log.indexOf('close')), ['close'], 'nothing after close');
  clearLibrary(doc);
});

// Hugo's race: a signOut while initRestore or initCallback is still pending.
function racePage(pathname) {
  const doc = fakeDoc();
  const channels = [];
  const store = storage();
  const win = {
    location: { pathname, origin: 'https://crate.example' },
    history: { replaceState() {} },
    fetch: async () => ({ ok: true, json: async () => ({ did: viewer, handle: 'me.example', features: { vaultReader: true } }) }),
    localStorage: store,
    indexedDB: new IDBFactory(),
    BroadcastChannel: class {
      constructor() { this.listeners = []; this.posted = []; channels.push(this); }
      postMessage(message) { this.posted.push(message); }
      addEventListener(_type, fn) { this.listeners.push(fn); }
    },
  };
  const deliver = data => { for (const channel of channels) for (const fn of channel.listeners) fn({ data }); };
  const forgotten = [];
  const readerStore = async () => ({ forgetReaderStore: async () => { forgotten.push('forget'); } });
  return { doc, win, deliver, forgotten, readerStore, store, channels };
}

for (const pathname of ['/app/vault', '/oauth/vault-callback']) {
  test('signOut during ' + (pathname === '/app/vault' ? 'initRestore' : 'initCallback') + ' discards the session when the call returns', async () => {
    const page = racePage(pathname);
    const init = deferred();
    const events = [];
    const session = { did: viewer, getTokenInfo: async () => ({ sub: viewer, scope }), signOut: async () => events.push('signOut') };
    const client = {
      initRestore: async () => { events.push('initRestore'); await init.promise; return { session }; },
      initCallback: async () => { events.push('initCallback'); await init.promise; return { session }; },
      dispose: async () => events.push('dispose'),
      signInRedirect: async () => {},
    };
    let modulesLoaded = false;
    const running = startVaultApp({ doc: page.doc, win: page.win, load: async () => client, readerStore: page.readerStore, modules: async () => { modulesLoaded = true; return {}; } });
    while (!events.length) await new Promise(r => setImmediate(r));
    page.deliver({ type: 'signOut' });
    init.resolve();
    await running;
    assert.ok(events.includes('signOut'), 'the session that came back was revoked');
    assert.deepEqual(page.forgotten, ['forget'], 'and the store cleared');
    assert.deepEqual(page.channels[0].posted, [], 'without echoing the sign-out back');
    assert.equal(page.doc.getElementById('vault-connected').hidden, true);
    assert.equal(page.doc.getElementById('vault-consent').hidden, false);
    assert.equal(modulesLoaded, false, 'no vault code or content was loaded');
    assert.equal(page.store.map.has(grantKey), false, 'no grant recorded');
  });
}

test('signOut while the OAuth library is still loading: init never runs', async () => {
  const page = racePage('/app/vault');
  const loading = deferred();
  const events = [];
  const client = { initRestore: async () => { events.push('initRestore'); }, dispose: async () => events.push('dispose') };
  let asked = false;
  const running = startVaultApp({ doc: page.doc, win: page.win, load: () => { asked = true; return loading.promise; }, readerStore: page.readerStore });
  while (!asked) await new Promise(r => setImmediate(r));
  page.deliver({ type: 'signOut' });
  loading.resolve(client);
  await running;
  assert.deepEqual(events, ['dispose']);
});

test('typed DIDs anywhere in vault text are omitted before display', () => {
  const web = 'did:' + 'web:x.example';
  assert.equal(omitDids('see ' + viewer + ', (' + web + ') and `' + viewer + '`'), 'see a collaborator, (a collaborator) and `a collaborator`');
  assert.equal(omitDids('did not, did: x'), 'did not, did: x');
});

test('choosing another vault while the first is loading: the later choice wins', async () => {
  const second = 'at:space/' + viewer + '/ink.fieldnotes.vault/two';
  const gate = deferred();
  const doc = fakeDoc();
  const store = storage();
  recordGrant(store);
  const reader = (title, wait) => ({
    close() {},
    getRecord: async () => { throw new Error('getRecord is not used'); },
    listRecords: async (_space, collection) => { if (collection === 'ink.fieldnotes.info') return []; await wait; return [{ repo: viewer, rkey: title, value: { $type: 'ink.fieldnotes.page', title } }]; },
  });
  const modules = {
    listVaults: async () => [vault, second],
    getVaultReader: async ({ space }) => (space === vault ? reader('first', gate.promise) : reader('second')),
    resolve, reassemble, MarkdownIt, vaultRenderer: () => ({}), renderVaultPage: () => {},
  };
  const library = vaultLibrary({ doc, session: {}, viewer: { did: viewer }, storage: store, modules, random: () => 'n' });
  await library.open();
  const slow = library.showVault(vault);
  await library.showVault(second);
  gate.resolve();
  await slow;
  assert.deepEqual(doc.getElementById('vault-pages').children.map(b => b.textContent), ['second']);
  assert.equal(chosenVault(store), second);
});

test('a vault that will not open stays listed with its reason and does not hide the others', async () => {
  const second = 'at:space/' + viewer + '/ink.fieldnotes.vault/two';
  const failure = Object.assign(new Error('secret detail'), { code: 'http', status: 502, step: 'host' });
  const fake = fakeModules().modules;
  const start = failing => {
    const doc = fakeDoc();
    const store = storage();
    recordGrant(store);
    let listed;
    const modules = { ...fake, listVaults: async () => [vault, second], getVaultReader: async options => { if (failing.includes(options.space)) throw failure; return fake.getVaultReader(options); } };
    const library = vaultLibrary({ doc, session: {}, viewer: { did: viewer }, storage: store, modules, random: () => 'n', onVaults: (named, readerOf) => { listed = { named, readerOf }; } });
    const text = id => doc.getElementById(id).textContent;
    const names = id => doc.getElementById(id).children.map(el => el.textContent);
    return { library, text, names, listed: () => listed };
  };

  const one = start([vault]);
  await one.library.open();
  assert.deepEqual(one.names('vault-choice'), ['Choose a vault…', 'Untitled vault (could not open: http 502 at host)', 'Notes']);
  assert.equal(one.text('vault-status'), 'Choose a vault to read.');
  assert.deepEqual(one.listed().named.map(v => v.ref), [vault, second], 'the migration still sees every vault');
  assert.equal(one.listed().readerOf(vault), undefined);
  assert.deepEqual(one.listed().named.map(v => v.unopened), [true, undefined]);
  await one.library.showVault(second);
  assert.deepEqual(one.names('vault-pages'), ['Secret plans']);
  await one.library.showVault(vault);
  assert.deepEqual(one.names('vault-pages'), [], 'the other vault’s pages are cleared');
  assert.equal(one.text('vault-status'), 'Could not open this vault (http 502 at host).');

  const all = start([vault, second]);
  await all.library.open();
  assert.equal(all.text('vault-status'), 'Could not open your vaults (http 502 at host).');
  all.library.drop();
  await all.library.showVault(vault);
  assert.equal(all.names('vault-choice').length, 0, 'nothing comes back after sign-out');
});

test('sign-out aborts vault discovery', async () => {
  let signal;
  const doc = fakeDoc();
  const modules = { listVaults: ({ signal: s }) => { signal = s; return new Promise((_r, reject) => s.addEventListener('abort', () => reject(Object.assign(new Error('closed'), { code: 'closed' })))); } };
  const library = vaultLibrary({ doc, session: {}, viewer: { did: viewer }, storage: storage(), modules, random: () => 'n' });
  const opening = library.open();
  while (!signal) await new Promise(r => setImmediate(r));
  library.drop();
  await opening;
  assert.equal(signal.aborted, true);
  assert.equal(doc.getElementById('vault-status').textContent, '');
});

test('a sign-out broadcast while the page is still asking who is signed in is not missed', async () => {
  const page = racePage('/app/vault');
  const session = deferred();
  page.win.fetch = () => session.promise;
  let loaded = false;
  const running = startVaultApp({ doc: page.doc, win: page.win, load: async () => { loaded = true; return {}; }, readerStore: page.readerStore });
  while (!page.channels.length) await new Promise(r => setImmediate(r));
  page.deliver({ type: 'signOut' });
  session.resolve({ ok: true, json: async () => ({ did: viewer, handle: 'me.example', features: { vaultReader: true } }) });
  await running;
  assert.equal(loaded, false, 'the OAuth library is never loaded');
});

test('an empty vault says why, in counts only, and an unreadable name says so', async () => {
  const vaults = ['a', 'b', 'c', 'd'].map(k => 'at:space/' + viewer + '/ink.fieldnotes.vault/' + k);
  const pages = {
    // vlpds answers an empty repo with 200 {"records":[]}, and its info with 400 RecordNotFound.
    [vaults[0]]: { info: () => Promise.reject(Object.assign(new Error('http'), { code: 'http', status: 400, step: 'records' })), read: 0, kept: [] },
    [vaults[1]]: { info: async () => [{ repo: viewer, rkey: 'other', value: { $type: 'ink.fieldnotes.info', name: 'Not self' } }], read: 3, kept: [{ repo: viewer, rkey: 'gone', value: { $type: 'ink.fieldnotes.page', title: 'x', deleted: true } }] },
    [vaults[2]]: { info: async () => [{ repo: viewer, rkey: 'self', value: { $type: 'ink.fieldnotes.info' } }], read: 0, kept: [] },
    [vaults[3]]: { info: async () => [{ repo: viewer, rkey: 'self', value: { $type: 'ink.fieldnotes.info', name: '  Garden  ' } }], read: 0, kept: [] },
  };
  const modules = {
    ...fakeModules().modules,
    listVaults: async () => vaults,
    getVaultReader: async ({ space }) => ({
      close() {},
      getRecord: async () => { throw Object.assign(new Error('mac'), { code: 'http', status: 400 }); },
      listRecords: async (_space, collection, tally) => { if (collection === 'ink.fieldnotes.info') return pages[space].info(); tally.read = pages[space].read; tally.kept = pages[space].kept.length; return pages[space].kept; },
    }),
  };
  const doc = fakeDoc();
  const library = vaultLibrary({ doc, session: {}, viewer: { did: viewer }, storage: storage(), modules, random: () => 'n' });
  await library.open();
  assert.deepEqual(doc.getElementById('vault-choice').children.slice(1).map(o => o.textContent),
    ['Untitled vault (name: http 400 at records)', 'Untitled vault (name: none set)', 'Untitled vault (name: none set)', 'Garden']);
  await library.showVault(vaults[0]);
  assert.equal(doc.getElementById('vault-status').textContent, 'This vault has no pages yet (0 page records).');
  await library.showVault(vaults[1]);
  assert.equal(doc.getElementById('vault-status').textContent, 'No pages to show: read 3 page records, dropped 2, deleted 1.');
});

test('read problems and empty-vault counts are fixed tags, never a message or a body', () => {
  const secret = 'did:plc:' + 'z'.repeat(24) + ' <b>body</b>';
  assert.equal(readProblem(Object.assign(new Error(secret), { code: 'http', status: 404, step: 'records' })), 'http 404 at records');
  assert.equal(readProblem(Object.assign(new Error('x'), { code: secret, status: secret, step: secret })), 'error');
  assert.equal(readProblem(new TypeError(secret)), 'error');
  assert.equal(readProblem({ code: 'bad_response', status: 99 }), 'bad_response');
  assert.equal(emptyVaultStatus({}, 0), 'This vault has no pages yet (0 page records).');
  assert.equal(emptyVaultStatus({ read: 1, kept: 0 }, 0), 'No pages to show: read 1 page record, dropped 1, deleted 0.');
  assert.equal(emptyVaultStatus({ read: secret, kept: secret }, 0), 'This vault has no pages yet (0 page records).');
});
