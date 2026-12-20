// What the vault reader's OAuth library (@atproto/oauth-client-browser) keeps
// in this origin: its IndexedDB database (sessions and the non-extractable DPoP
// key) and the signed-in account in localStorage, plus the reader's own grant
// expiry. The main app loads this whether or not the reader is enabled, so the
// store is cleared when the reader is disabled or the viewer signs out of Crate.
export const readerDatabase = '@atproto-oauth-client';
export const readerStorageKeys = Object.freeze(['@@atproto/oauth-client-browser(sub)', 'crate-vault-grant']);

export function forgetReaderStore({ indexedDB = globalThis.indexedDB, storage = globalThis.localStorage } = {}) {
  for (const key of readerStorageKeys) {
    try {
      storage?.removeItem(key);
    } catch {}
  }
  return new Promise(resolve => {
    try {
      const request = indexedDB.deleteDatabase(readerDatabase);
      // Blocked means another tab still has the database open: the deletion
      // stays queued and finishes when that tab closes it (the vault page does
      // on the sign-out broadcast), so do not wait for it here.
      request.onsuccess = request.onerror = request.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}
