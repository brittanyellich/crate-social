import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { choosePlace, placeSearch, placeStore, readPlace } from '../../web/crate-local/place.js';

const storage = () => {
  const map = new Map();
  return {
    map,
    get length() { return map.size; },
    key: index => [...map.keys()][index] ?? null,
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, String(value)),
    removeItem: key => void map.delete(key),
  };
};
const space = 'at:space/did:plc:o/social.crate.experimental.documents/a';
const doc = space + '/did:plc:alice/social.crate.experimental.document/3k';
const alice = 'did:plc:alice';
const bob = 'did:plc:bob';

test('reads and writes crate and doc in the URL, keeping other parameters', () => {
  const search = placeSearch('?theme=x', { space, doc });
  assert.deepEqual(readPlace(search), { space, doc });
  assert.equal(new URLSearchParams(search).get('theme'), 'x');
  assert.equal(placeSearch(search), '?theme=x');
  assert.equal(placeSearch('', { doc }), '');
  assert.deepEqual(readPlace('?doc=' + encodeURIComponent(doc)), { space: undefined, doc: undefined });
  assert.deepEqual(readPlace('?crate=' + encodeURIComponent(space)), { space, doc: undefined });
});

test('stores only identifiers and scroll offsets, per viewer DID', () => {
  const backing = storage();
  const places = placeStore(backing);
  places.set(alice, { space, doc, markdown: '# secret', name: 'Private' });
  places.setScroll(alice, doc, 420.6);
  assert.deepEqual(places.get(alice), { space, doc });
  assert.equal(places.scroll(alice, doc), 421);
  assert.deepEqual(places.get(bob), { space: undefined, doc: undefined });
  assert.equal(places.scroll(bob, doc), 0);
  assert.equal([...backing.map.values()].join('').includes('secret'), false);
  assert.equal([...backing.map.values()].join('').includes('Private'), false);
  assert.deepEqual([...backing.map.keys()], ['crate.place:' + alice]);
});

test('forgets deleted documents and lost crates', () => {
  const places = placeStore(storage());
  places.set(alice, { space, doc });
  places.setScroll(alice, doc, 10);
  places.forget(alice, { doc });
  assert.deepEqual(places.get(alice), { space, doc: undefined });
  assert.equal(places.scroll(alice, doc), 0);
  places.set(alice, { space, doc });
  places.setScroll(alice, doc, 10);
  places.forget(alice, { space });
  assert.deepEqual(places.get(alice), { space: undefined, doc: undefined });
  assert.equal(places.scroll(alice, doc), 0);
});

test('caps scroll entries and survives corrupt or unavailable storage', () => {
  const backing = storage();
  const places = placeStore(backing);
  for (let i = 0; i < 60; i++) places.setScroll(alice, doc + i, i);
  assert.equal(Object.keys(JSON.parse(backing.map.get('crate.place:' + alice)).scrolls).length, 50);
  assert.equal(places.scroll(alice, doc + 0), 0);
  assert.equal(places.scroll(alice, doc + 59), 59);
  backing.map.set('crate.place:' + bob, '{not json');
  assert.deepEqual(places.get(bob), { space: undefined, doc: undefined });
  const broken = placeStore({ getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } });
  broken.set(alice, { space, doc });
  assert.deepEqual(broken.get(alice), { space: undefined, doc: undefined });
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('blocked'); } });
  try {
    const blocked = placeStore();
    blocked.set(alice, { space, doc });
    assert.deepEqual(blocked.get(alice), { space: undefined, doc: undefined });
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    else delete globalThis.localStorage;
  }
  places.setScroll(alice, doc, -1);
  places.setScroll(undefined, doc, 5);
  assert.equal(places.scroll(alice, doc), 0);
});

test('sign-out clears every saved place and leaves other preferences alone', () => {
  const backing = storage();
  const places = placeStore(backing);
  places.set(alice, { space, doc });
  places.setScroll(bob, doc, 5);
  backing.setItem('crate.theme', 'dark');
  places.clear();
  assert.deepEqual([...backing.map.keys()], ['crate.theme']);
  assert.deepEqual(places.get(alice), { space: undefined, doc: undefined });
  placeStore({ get length() { throw new Error('denied'); } }).clear();
});

test('signing out clears saved places alongside the cache', () => {
  const script = readFileSync(new URL('../../web/crate-local/crate.js', import.meta.url), 'utf8');
  assert.match(script, /function signedOut\(\) {\n  cache\.clear\(\);\n  places\.clear\(\);/);
});

test('a place from a link never offers agent consent; only the viewer\'s own saved crate does', () => {
  const link = '?crate=' + encodeURIComponent(space);
  assert.deepEqual(choosePlace({ search: link, stored: { space: 'at:other' } }), { space, doc: undefined, consent: false });
  assert.deepEqual(choosePlace({ returned: link }), { space, doc: undefined, consent: false });
  assert.deepEqual(choosePlace({ stored: { space } }), { space, doc: undefined, consent: true });
  assert.deepEqual(choosePlace({ stored: { space, doc } }), { space, doc, consent: false });
  assert.deepEqual(choosePlace({}), {});
  const script = readFileSync(new URL('../../web/crate-local/crate.js', import.meta.url), 'utf8');
  assert.match(script, /await openCrate\(crate, place\.consent, 'replace'\)/);
});

test('crate links with manage or invite never offer agent consent on load', () => {
  const script = readFileSync(new URL('../../web/crate-local/crate.js', import.meta.url), 'utf8');
  const boot = script.slice(script.indexOf("if (params.has('manage') || params.has('invite')) {"));
  assert.match(boot, /^if \(params\.has\('manage'\) \|\| params\.has\('invite'\)\) {\n      history\.replaceState\(null, '', location\.pathname\);\n      if \(created\) await openCrate\(created, false\);/);
  assert.equal((script.match(/openCrate\([^)]*!params/g) ?? []).length, 0);
});
