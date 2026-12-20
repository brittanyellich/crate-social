// The FieldNotes migration's write grant (M2), served at
// /app/vault-migrate-grant.js and imported by the server for the client
// metadata. No imports: the OAuth library and storage are passed in.
//
// It is a separate OAuth client from the vault reader, one per target vault:
// vlpds accepts only scopes the client metadata declares exactly
// (src/xrpc/oauth.rs requested_scope), and the scope names the vault's skey.
// Its sessions live in their own IndexedDB database, never the reader's
// (@atproto/oauth-client-browser's BrowserOAuthClient always uses
// '@atproto-oauth-client', a shared localStorage key and a sync channel, so it
// is not used here; the base OAuthClient is, with these stores).
//
// The grant only creates ink.fieldnotes.page and ink.fieldnotes.block records
// in one vault the owner is the authority of. It cannot read, update, delete,
// manage or write the vault's info. Nothing in this module writes a record.

export const migrateSpaceType = 'ink.fieldnotes.vault';
export const migrateDatabase = 'crate-vault-migrate-oauth';
// A subset of vlpds's record-key syntax that form-encodes to itself, so the
// scope vlpds echoes is predictable. Never '.' or '..'.
const skeyPattern = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,511}$/;
const didPattern = /^did:plc:[a-z2-7]{24}$/;
// The same resolvers as the reader (vault-app.mjs libraryResolvers).
export const migrateResolvers = Object.freeze({
  handleResolver: 'https://public.api.bsky.app',
  plcDirectoryUrl: 'https://plc.directory',
});

export const isMigrateSkey = skey => typeof skey === 'string' && skeyPattern.test(skey);
const requireSkey = skey => {
  if (!isMigrateSkey(skey)) throw new TypeError('not a migratable vault key');
  return skey;
};

// The space scope Crate requests. Throws for anything but a valid skey, so a
// bare (any-vault) scope is never produced.
export const migrateSpaceScope = skey =>
  'space:' + migrateSpaceType + '?authority=self&skey=' + requireSkey(skey) +
  '&action=create&collection=ink.fieldnotes.page&collection=ink.fieldnotes.block';
export const migrateScope = skey => 'atproto ' + migrateSpaceScope(skey);

// The same grant as vlpds puts it in the token response: authority resolved
// to the account, then its canonical form (src/oauth/lexicon.rs
// build_token_scope_cached; src/oauth/scopes.rs SPACE.format: authority, skey,
// collections sorted, action).
export function migrateTokenSpaceScope(skey, ownerDid) {
  if (!didPattern.test(ownerDid ?? '')) throw new TypeError('not an owner DID');
  return 'space:' + migrateSpaceType + '?authority=' + ownerDid + '&skey=' + requireSkey(skey) +
    '&collection=ink.fieldnotes.block&collection=ink.fieldnotes.page&action=create';
}

export const migrateMetadataPath = skey => '/oauth/vault-migrate/' + requireSkey(skey) + '/client-metadata.json';
export const migrateCallbackPath = skey => '/oauth/vault-migrate/' + requireSkey(skey) + '/callback';
export const migrateCallbackPattern = /^\/oauth\/vault-migrate\/([^/]+)\/callback$/;

// The owner's vault from a listVaults ref, as its skey; undefined unless it is
// a FieldNotes vault with the owner as authority and a migratable key.
export function migrateVaultKey(ref, ownerDid) {
  if (typeof ref !== 'string' || !didPattern.test(ownerDid ?? '')) return undefined;
  const prefix = 'at:space/' + ownerDid + '/' + migrateSpaceType + '/';
  if (!ref.startsWith(prefix)) return undefined;
  const skey = ref.slice(prefix.length);
  return isMigrateSkey(skey) ? skey : undefined;
}

// The token check, before any use: the token's subject is the owner and its
// scope is exactly the requested set (order aside), in the form Crate asked
// for or the form vlpds echoes. Anything else (transition:*, another action,
// collection or vault, a missing collection, anything extra) fails.
export function checkMigrateGrant(tokenInfo, { skey, ownerDid }) {
  if (!isMigrateSkey(skey) || !didPattern.test(ownerDid ?? '')) return { ok: false, reason: 'request' };
  if (tokenInfo?.sub !== ownerDid) return { ok: false, reason: 'sub' };
  if (typeof tokenInfo.scope !== 'string') return { ok: false, reason: 'scope' };
  const granted = new Set(tokenInfo.scope.split(' ').filter(Boolean));
  const space = [...granted].filter(scope => scope !== 'atproto');
  const forms = [migrateSpaceScope(skey), migrateTokenSpaceScope(skey, ownerDid)];
  if (!granted.has('atproto') || space.length !== 1 || !forms.includes(space[0])) return { ok: false, reason: 'scope' };
  return { ok: true };
}

// A key-value store over its own IndexedDB database, for the migrate
// client's authorization state and session (with its non-extractable DPoP
// key, kept as a CryptoKeyPair).
export function migrateIdbStore(indexedDB, name = migrateDatabase) {
  let opening;
  const open = () => opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('kv');
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
  });
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', mode);
      const request = fn(tx.objectStore('kv'));
      tx.oncomplete = () => resolve(request?.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  };
  return {
    get: key => run('readonly', store => store.get(key)),
    set: (key, value) => run('readwrite', store => store.put(value, key)).then(() => {}),
    del: key => run('readwrite', store => store.delete(key)).then(() => {}),
    // Every key under a prefix (one vault's client).
    clear: prefix => run('readwrite', store => store.delete(IDBKeyRange.bound(prefix, prefix + '\uffff'))).then(() => {}),
    keys: () => run('readonly', store => store.getAllKeys()),
  };
}

// One vault's state and session stores, namespaced by skey in the store.
export function migrateStores(kv, skey, lib) {
  const prefix = requireSkey(skey) + '\n';
  const encode = value => value && { ...value, dpopKey: { keyId: value.dpopKey.kid, keyPair: value.dpopKey.cryptoKeyPair } };
  const decode = async value => value && { ...value, dpopKey: await lib.WebcryptoKey.fromKeypair(value.dpopKey.keyPair, value.dpopKey.keyId) };
  const store = kind => ({
    get: async key => decode(await kv.get(prefix + kind + '\n' + key)),
    set: (key, value) => kv.set(prefix + kind + '\n' + key, encode(value)),
    del: key => kv.del(prefix + kind + '\n' + key),
  });
  return { prefix, stateStore: store('state'), sessionStore: store('session') };
}

const runtimeImplementation = (lib, win) => ({
  createKey: algs => lib.WebcryptoKey.generate(algs),
  getRandomValues: length => win.crypto.getRandomValues(new Uint8Array(length)),
  digest: async (bytes, { name }) => {
    if (name !== 'sha256') throw new Error('Unsupported digest algorithm');
    return new Uint8Array(await win.crypto.subtle.digest('SHA-256', bytes));
  },
  ...(win.navigator?.locks && { requestLock: (name, fn) => win.navigator.locks.request(name, fn) }),
});

// What the owner is told once copy access ends, by whether the PDS confirmed
// the revocation (the same text as reader-store.js, for Crate's sign-out).
export const copyAccessText = Object.freeze({
  revoked: 'Copy access was revoked.',
  failed: "Removed from this browser. If 'Crate copy to FieldNotes' still shows in your PDS's connected apps, revoke it there.",
});

// The library's signOut() and revoke() swallow a failed revocation, so it is
// sent through the session's own server agent, which throws on a network
// error or a non-2xx answer. Neither the token nor the answer is kept.
async function revokeAtPds(session) {
  const tokenSet = await session.getTokenSet(false);
  if (typeof tokenSet?.access_token !== 'string' || typeof session.server?.request !== 'function') throw new Error('cannot revoke');
  await session.server.request('revocation', { token: tokenSet.access_token });
}

// The grant for one vault. begin() sends the owner to consent; complete()
// takes the callback and keeps the session only if checkMigrateGrant passes,
// revoking it otherwise; session() re-checks before handing it out; revoke()
// revokes at the PDS and wipes memory and storage, whatever happens, and
// resolves true only if the PDS accepted the revocation (or nothing was held).
export function migrateGrant({ win, lib, kv, ownerDid, skey }) {
  requireSkey(skey);
  if (!didPattern.test(ownerDid ?? '')) throw new TypeError('not an owner DID');
  const origin = win.location.origin;
  const clientId = origin + migrateMetadataPath(skey);
  const redirectUri = origin + migrateCallbackPath(skey);
  const scope = migrateScope(skey);
  const stores = migrateStores(kv, skey, lib);
  let loading;
  let held;
  let completing;
  const client = () => loading ??= (async () => {
    const clientMetadata = await lib.OAuthClient.fetchMetadata({ clientId });
    if (clientMetadata?.client_id !== clientId || clientMetadata.scope !== scope ||
      JSON.stringify(clientMetadata.redirect_uris) !== JSON.stringify([redirectUri])) {
      throw new Error('unexpected client metadata');
    }
    return new lib.OAuthClient({
      clientMetadata,
      responseMode: 'fragment',
      runtimeImplementation: runtimeImplementation(lib, win),
      stateStore: stores.stateStore,
      sessionStore: stores.sessionStore,
      ...migrateResolvers,
    });
  })();
  const wipe = async () => {
    held = undefined;
    try { await kv.clear(stores.prefix); } catch {}
  };
  const revoke = async () => {
    const ending = held;
    held = undefined;
    try {
      let session = ending;
      if (!session) {
        if ((await kv.get(stores.prefix + 'session\n' + ownerDid)) === undefined) return true;
        session = await (await client()).restore(ownerDid, false);
      }
      await revokeAtPds(session);
      return true;
    } catch {
      return false;
    } finally {
      await wipe();
    }
  };
  const check = async session => {
    try {
      if (session?.did !== ownerDid) return false;
      return checkMigrateGrant(await session.getTokenInfo(false), { skey, ownerDid }).ok;
    } catch {
      return false;
    }
  };
  return {
    skey,
    scope,
    clientId,
    async begin() {
      const url = await (await client()).authorize(ownerDid, { scope });
      win.location.assign(url.href);
    },
    // At most once per grant: a code is redeemed once. A failed callback keeps
    // a good session already held for this vault; any other session is
    // revoked at the PDS before it is discarded.
    complete(params) {
      return completing ??= (async () => {
        let session;
        try {
          ({ session } = await (await client()).callback(params, { redirect_uri: redirectUri }));
        } catch {
          try {
            const kept = held ?? await (await client()).restore(ownerDid, false);
            if (await check(kept)) {
              held = kept;
              return { ok: true, kept: true };
            }
          } catch {}
          let stored = held !== undefined;
          try { stored ||= (await kv.get(stores.prefix + 'session\n' + ownerDid)) !== undefined; } catch { stored = true; }
          if (stored) return { ok: false, reason: 'callback', revoked: await revoke() };
          await wipe();
          return { ok: false, reason: 'callback' };
        }
        if (!(await check(session))) {
          held = session;
          return { ok: false, reason: 'scope', revoked: await revoke() };
        }
        held = session;
        return { ok: true };
      })();
    },
    async session() {
      if (!held) {
        try {
          held = await (await client()).restore(ownerDid, false);
        } catch {
          return undefined;
        }
      }
      if (await check(held)) return held;
      await revoke();
      return undefined;
    },
    revoke,
  };
}

// The grant for one vault on this page, over the migrate client's own
// database.
export const migrateGrantFor = ({ win, lib, ownerDid, skey }) =>
  migrateGrant({ win, lib, kv: migrateIdbStore(win.indexedDB), ownerDid, skey });

// Every vault with something stored, from the keys alone.
export async function migrateStoredSkeys(kv) {
  const keys = await kv.keys();
  return [...new Set((keys ?? []).map(key => String(key).split('\n')[0]).filter(isMigrateSkey))];
}

// Revokes (at the PDS) and wipes every stored grant except `keep`'s: at page
// load, anything not from this run (keep is the vault whose consent is coming
// back, if any), and at Crate sign-out, all of them. Keys that are not a
// vault's are deleted too. Resolves how many grants ended and how many of
// those the PDS did not confirm revoked.
export async function revokeMigrateGrants({ win, lib, ownerDid, keep, kv = migrateIdbStore(win.indexedDB) }) {
  let skeys;
  try {
    skeys = await migrateStoredSkeys(kv);
  } catch (error) {
    // Unlistable: nothing stored is kept (the DPoP keys go with it).
    try { await kv.clear(''); } catch {}
    throw error;
  }
  const ending = skeys.filter(skey => skey !== keep);
  const results = await Promise.all(ending.map(async skey => {
    try { return (await migrateGrant({ win, lib, kv, ownerDid, skey }).revoke()) === true; } catch { return false; }
  }));
  try {
    for (const key of await kv.keys()) {
      const skey = String(key).split('\n')[0];
      if (skey !== keep || !isMigrateSkey(skey)) await kv.del(key);
    }
  } catch {}
  return { ended: ending.length, failed: results.filter(ok => !ok).length };
}
