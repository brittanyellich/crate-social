// Remembers where the reader was: which crate, which document and how far
// down it. The URL carries the crate and document identifiers so links and
// back/forward work. localStorage keeps only the same identifiers and scroll
// offsets, keyed by viewer DID, never document content or names.

const KEY = 'crate.place:';
const MAX_SCROLLS = 50;
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 2048 ? value : undefined;

export function readPlace(search) {
  const params = new URLSearchParams(search);
  const space = id(params.get('crate'));
  return { space, doc: space ? id(params.get('doc')) : undefined };
}

// Picks the place to reopen: the URL first, then a URL kept across sign-in,
// then the viewer's own saved place. A place from a link may be someone
// else's, so it never offers the agent-consent dialog on load.
export function choosePlace({ search = '', returned = '', stored = {} } = {}) {
  for (const candidate of [search, returned]) {
    const place = readPlace(candidate);
    if (place.space) return { ...place, consent: false };
  }
  const space = id(stored.space);
  if (!space) return {};
  const doc = id(stored.doc);
  return { space, doc, consent: !doc };
}

// Rewrites only crate/doc, leaving any other query parameters as they are.
export function placeSearch(search, { space, doc } = {}) {
  const params = new URLSearchParams(search);
  params.delete('crate');
  params.delete('doc');
  if (id(space)) {
    params.set('crate', space);
    if (id(doc)) params.set('doc', doc);
  }
  const text = params.toString();
  return text ? '?' + text : '';
}

// localStorage is looked up lazily: reading it can itself throw when storage is blocked.
export function placeStore(storage) {
  const store = () => storage ?? globalThis.localStorage;
  const load = did => {
    try {
      const value = JSON.parse(store().getItem(KEY + did));
      const scrolls = {};
      for (const [uri, y] of Object.entries(value?.scrolls ?? {})) {
        if (id(uri) && Number.isFinite(y) && y >= 0) scrolls[uri] = Math.round(y);
      }
      const space = id(value?.space);
      return { space, doc: space ? id(value?.doc) : undefined, scrolls };
    } catch {
      return { scrolls: {} };
    }
  };
  const save = (did, value) => {
    try { store().setItem(KEY + did, JSON.stringify(value)); } catch {}
  };
  return {
    get(did) {
      if (!id(did)) return {};
      const { space, doc } = load(did);
      return { space, doc };
    },
    scroll(did, uri) {
      return id(did) ? load(did).scrolls[uri] ?? 0 : 0;
    },
    set(did, { space, doc } = {}) {
      if (!id(did)) return;
      const value = load(did);
      value.space = id(space);
      value.doc = value.space ? id(doc) : undefined;
      save(did, value);
    },
    setScroll(did, uri, y) {
      if (!id(did) || !id(uri) || !Number.isFinite(y) || y < 0) return;
      const value = load(did);
      delete value.scrolls[uri];
      value.scrolls[uri] = Math.round(y);
      const uris = Object.keys(value.scrolls);
      for (const old of uris.slice(0, Math.max(0, uris.length - MAX_SCROLLS))) delete value.scrolls[old];
      save(did, value);
    },
    // Removes every viewer's saved place, so the next person on a shared browser can't see it.
    clear() {
      try {
        const backing = store();
        const keys = [];
        for (let i = 0; i < backing.length; i++) if (backing.key(i)?.startsWith(KEY)) keys.push(backing.key(i));
        for (const key of keys) backing.removeItem(key);
      } catch {}
    },
    // Drops a document (or a whole crate) that is gone or no longer readable.
    forget(did, { space, doc } = {}) {
      if (!id(did)) return;
      const value = load(did);
      if (doc) delete value.scrolls[doc];
      if (space && value.space === space) { value.space = undefined; value.doc = undefined; }
      if (doc && value.doc === doc) value.doc = undefined;
      if (space) for (const uri of Object.keys(value.scrolls)) if (uri.startsWith(space + '/')) delete value.scrolls[uri];
      save(did, value);
    },
  };
}
