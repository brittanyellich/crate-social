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

// The migration's write grants (one per vault, vault-migrate-grant.mjs) keep
// their sessions in this database. Crate's sign-out revokes them first (with
// the reader's grant, revokeStoredSession), then deletes it.
export const migrateDatabase = 'crate-vault-migrate-oauth';
export function forgetMigrateStore({ indexedDB = globalThis.indexedDB } = {}) {
  return new Promise(resolve => {
    try {
      const request = indexedDB.deleteDatabase(migrateDatabase);
      request.onsuccess = request.onerror = request.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

// Open vault reader tabs listen here and let go of the library's database when
// told to sign out, so the deletion below is not left blocked behind them.
export const readerChannel = 'crate-vault';
export const revokeTimeoutMs = 5000;

export function announceSignOut(Channel = globalThis.BroadcastChannel) {
  try {
    const channel = new Channel(readerChannel);
    channel.postMessage({ type: 'signOut' });
    channel.close();
  } catch {}
}

// Ends the vault reader's session in this browser: tell other tabs first, then
// (only when the reader is enabled) revoke the grant at the PDS, then clear the
// store. Revocation is best effort and bounded; the store is always cleared.
//
// When the reader is disabled, `revoke` is not given and the library is never
// loaded, so the grant is only cleared locally. It stays listed in the PDS's
// connected apps until it lapses (up to 14 days), but it cannot be used: its
// DPoP key was non-extractable and lived only in the database deleted here.
// Sign-out clears both the reader's store and the migration's.
export const forgetVaultStores = () => Promise.all([forgetReaderStore(), forgetMigrateStore()]).then(() => {});

export async function endReaderSession({ revoke, announce = announceSignOut, forget = forgetVaultStores, timeoutMs = revokeTimeoutMs } = {}) {
  announce();
  if (revoke) {
    let timer;
    try {
      await Promise.race([revoke(), new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
    } catch {} finally {
      clearTimeout(timer);
    }
  }
  await forget();
}
