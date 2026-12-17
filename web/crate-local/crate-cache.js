// Stale-while-revalidate cache for the crate list and file metadata, kept in
// this browser's IndexedDB. Only names, paths and authorship are stored, never
// document content. Entries are keyed by viewer DID; the cache belongs to one
// account at a time and is cleared on sign-out or when another account signs in.
// If IndexedDB is unavailable, every call quietly does nothing.

export const SCHEMA = 1;
const DB = 'crate-cache';
const STORE = 'entries';
const fileFields = ['uri', 'cid', 'path', 'authorDid', 'authorHandle', 'canEdit', 'createdAt', 'hidden'];
const crateFields = ['space', 'name', 'mode', 'kind', 'write'];

const pick = (row, fields) => Object.fromEntries(fields.filter(field => row?.[field] !== undefined && typeof row[field] !== 'object').map(field => [field, row[field]]));

const request = req => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

// A minimal key-value store over IndexedDB.
export function idbStore(idb = globalThis.indexedDB) {
  if (!idb) return undefined;
  let db;
  const open = () => db ??= new Promise((resolve, reject) => {
    const req = idb.open(DB, SCHEMA);
    req.onupgradeneeded = () => {
      const database = req.result;
      if (database.objectStoreNames.contains(STORE)) database.deleteObjectStore(STORE);
      database.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB blocked'));
  });
  const run = async (mode, use) => {
    const transaction = (await open()).transaction(STORE, mode);
    const done = new Promise((resolve, reject) => {
      transaction.oncomplete = resolve;
      transaction.onerror = transaction.onabort = () => reject(transaction.error);
    });
    const result = await request(use(transaction.objectStore(STORE)));
    await done;
    return result;
  };
  return {
    get: key => run('readonly', store => store.get(key)),
    put: (key, value) => run('readwrite', store => store.put(value, key)),
    del: key => run('readwrite', store => store.delete(key)),
    keys: () => run('readonly', store => store.getAllKeys()),
    clear: () => run('readwrite', store => store.clear()),
  };
}

export function crateCache(store = idbStore()) {
  const safe = async (work, fallback) => {
    if (!store) return fallback;
    try {
      return await work();
    } catch {
      return fallback;
    }
  };
  const cratesKey = did => did + '|crates';
  const filesKey = (did, space) => did + '|files|' + space;
  const read = async key => {
    const entry = await store.get(key);
    return entry?.v === SCHEMA ? entry.data : undefined;
  };
  return {
    // Binds the cache to one account; anything stored for another is dropped.
    claim: did => safe(async () => {
      if ((await store.get('owner')) !== did) {
        await store.clear();
        await store.put('owner', did);
      }
    }),
    clear: () => safe(() => store.clear()),
    crates: did => safe(() => read(cratesKey(did))),
    saveCrates: (did, crates) => safe(async () => {
      await store.put(cratesKey(did), { v: SCHEMA, data: crates.map(crate => pick(crate, crateFields)) });
      // A crate missing from a fresh list is no longer visible: drop its files.
      const keep = new Set(crates.map(crate => filesKey(did, crate.space)));
      for (const key of await store.keys()) {
        if (typeof key === 'string' && key.startsWith(did + '|files|') && !keep.has(key)) await store.del(key);
      }
    }),
    files: (did, space) => safe(() => read(filesKey(did, space))),
    saveFiles: (did, space, { documents, canWrite }) => safe(() => store.put(filesKey(did, space), {
      v: SCHEMA, data: { canWrite: canWrite === true, documents: documents.map(file => pick(file, fileFields)) },
    })),
    dropCrate: (did, space) => safe(async () => {
      await store.del(filesKey(did, space));
      const crates = await read(cratesKey(did));
      if (crates) await store.put(cratesKey(did), { v: SCHEMA, data: crates.filter(crate => crate.space !== space) });
    }),
  };
}
