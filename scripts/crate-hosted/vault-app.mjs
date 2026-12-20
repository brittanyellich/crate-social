// The vault reader's browser side, served at /app/vault-app.js: the consent
// page, the OAuth callback, and the check that what the PDS granted is exactly
// the read-only vault access Crate asked for. The OAuth library (vendored in #82) is
// loaded at runtime from /app/vault-oauth-client.js. No vault content is read
// here yet, and nothing here talks to Crate's server except /api/session.

export const vaultSpaceType = 'ink.fieldnotes.vault';
export const grantDays = 14;
export const grantKey = 'crate-vault-grant';
export const channelName = 'crate-vault'; // readerChannel in /app/reader-store.js
export const scopeDenied = 'scope_denied';
export const grantExpired = 'grant_expired';

const spaceParams = new Set(['spaceType', 'authority', 'skey', 'collection', 'action', 'manage']);
const nsidPattern = /^[a-zA-Z](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)+$/;

// Reads one `space:` scope the way @atproto/oauth-scopes (c359beb,
// lib/syntax-string.ts and lib/parser.ts) does: `space:<type>` or
// `space?spaceType=<type>`, query parameters, unknown parameters invalid,
// single-valued parameters given twice invalid, and the defaults it applies
// (authority self, skey *, actions read/create/update/delete). Returns null
// for anything it would not parse.
export function parseSpaceScope(token) {
  if (typeof token !== 'string') return null;
  const query = token.indexOf('?');
  const colon = token.indexOf(':');
  const end = [query, colon].filter(index => index !== -1).reduce((a, b) => Math.min(a, b), Infinity);
  if (end === Infinity || token.slice(0, end) !== 'space') return null;
  let positional;
  try {
    if (colon !== -1 && (query === -1 || colon < query)) positional = decodeURIComponent(token.slice(colon + 1, query === -1 ? undefined : query));
  } catch {
    return null;
  }
  const params = new URLSearchParams(query !== -1 ? token.slice(query + 1) : '');
  for (const key of params.keys()) if (!spaceParams.has(key)) return null;
  const single = key => {
    const values = params.getAll(key);
    return values.length > 1 ? null : values[0];
  };
  const multi = key => params.has(key) ? params.getAll(key) : undefined;
  if (params.has('spaceType') && positional !== undefined) return null;
  const spaceType = params.has('spaceType') ? single('spaceType') : positional;
  const authority = params.has('authority') ? single('authority') : 'self';
  const skey = params.has('skey') ? single('skey') : '*';
  if (!spaceType || !authority || !skey) return null;
  const collection = multi('collection');
  const action = multi('action');
  const manage = multi('manage');
  for (const values of [collection, action, manage]) if (values && values.some(value => value === '')) return null;
  if (collection && !collection.every(value => value === '*' || nsidPattern.test(value))) return null;
  return { spaceType, authority, skey, collection, action: action ?? ['read', 'create', 'update', 'delete'], actionGiven: Boolean(action), manage };
}

// The granted scope must be exactly `atproto` plus one read-only space grant
// for FieldNotes vaults the viewer is the authority of. Collections are
// accepted (the PDS adds the vault's declared ones at issuance) because reads
// do not depend on them, and there are no write actions for them to enable.
export function checkGrant(scope, viewerDid) {
  const deny = reason => ({ ok: false, reason });
  if (typeof scope !== 'string' || typeof viewerDid !== 'string' || !viewerDid.startsWith('did:')) return deny('input');
  const tokens = scope.split(' ');
  if (tokens.length !== 2) return deny('scope count');
  if (tokens.filter(token => token === 'atproto').length !== 1) return deny('atproto');
  const space = parseSpaceScope(tokens.find(token => token !== 'atproto'));
  if (!space) return deny('not one space grant');
  if (space.spaceType !== vaultSpaceType) return deny('space type');
  if (space.authority !== 'self' && space.authority !== viewerDid) return deny('authority');
  if (space.skey !== '*') return deny('skey');
  if (space.manage !== undefined) return deny('manage');
  if (!space.actionGiven || space.action.length !== 1 || space.action[0] !== 'read') return deny('action');
  return { ok: true };
}

// The only thing the vault reader itself writes to browser storage is when the
// grant expires. Delegation tokens and space credentials must never be
// persisted, so any other key is refused.
export const persistentKeys = Object.freeze([grantKey]);

export function vaultStorage(storage) {
  return {
    get(key) {
      return storage.getItem(key);
    },
    set(key, value) {
      if (!persistentKeys.includes(key)) throw new Error('The vault reader does not persist ' + key);
      storage.setItem(key, value);
    },
  };
}

export function recordGrant(storage, now = Date.now()) {
  const expiresAt = new Date(now + grantDays * 24 * 60 * 60 * 1000).toISOString();
  vaultStorage(storage).set(grantKey, JSON.stringify({ expiresAt }));
  return expiresAt;
}

export function grantExpiry(storage) {
  try {
    const { expiresAt } = JSON.parse(vaultStorage(storage).get(grantKey) ?? 'null') ?? {};
    return typeof expiresAt === 'string' && !Number.isNaN(Date.parse(expiresAt)) ? expiresAt : undefined;
  } catch {
    return undefined;
  }
}

// Revokes the session at the PDS, closes the library's database, then clears
// everything this origin holds for the vault reader (forgetReaderStore from
// /app/reader-store.js), even if revocation fails.
export async function discardSession({ session, client, forget }) {
  try {
    await session?.signOut();
  } catch {}
  try {
    await client?.dispose();
  } catch {}
  await forget();
}

// After the callback (fresh) or on restore: keep the session only if it is
// the viewer's and the grant is exactly right; otherwise discard it all.
export async function verifySession({ session, viewerDid, client, storage, forget, fresh = false, now = Date.now() }) {
  let check = { ok: false, reason: 'did' };
  try {
    if (session?.did === viewerDid) {
      const tokenInfo = await session.getTokenInfo(false);
      check = tokenInfo?.sub === viewerDid ? checkGrant(tokenInfo.scope, viewerDid) : { ok: false, reason: 'sub' };
    }
  } catch {
    check = { ok: false, reason: 'token info' };
  }
  if (!check.ok) {
    await discardSession({ session, client, forget });
    return { ok: false, error: scopeDenied };
  }
  const expiresAt = fresh ? recordGrant(storage, now) : grantExpiry(storage);
  // A restored session without a recorded, unexpired grant is not kept.
  if (!expiresAt || Date.parse(expiresAt) <= now) {
    await discardSession({ session, client, forget });
    return { ok: false, error: grantExpired };
  }
  return { ok: true, expiresAt };
}

// Set explicitly rather than left to library defaults, so an upgrade cannot
// move identity resolution. The handle resolver is the public Bluesky AppView
// Crate's handle typeahead already calls; the library uses it only to confirm
// the handle in the DID document (sign-in starts from the viewer's DID). The
// PLC directory is the canonical one, which the library also defaults to.
export const libraryResolvers = Object.freeze({
  handleResolver: 'https://public.api.bsky.app',
  plcDirectoryUrl: 'https://plc.directory',
});

const show = (doc, id, visible) => { doc.getElementById(id).hidden = !visible; };

function render(doc, state, expiresAt) {
  show(doc, 'vault-consent', state === 'consent');
  show(doc, 'vault-connected', state === 'connected');
  const expiry = doc.getElementById('vault-expiry');
  expiry.textContent = expiresAt ? new Date(expiresAt).toLocaleDateString(undefined, { dateStyle: 'long' }) : 'an unknown date';
  if (expiresAt) expiry.setAttribute('datetime', expiresAt);
}

function say(doc, text) {
  doc.getElementById('vault-status').textContent = text;
}

async function loadClient(win) {
  const { BrowserOAuthClient } = await import('/app/vault-oauth-client.js');
  return BrowserOAuthClient.load({ clientId: win.location.origin + '/oauth/vault-client-metadata.json', ...libraryResolvers });
}

// For the main app's sign-out (it imports this module only when the reader is
// enabled): revoke the signing-out viewer's stored grant at the PDS. Only that
// account's session is restored; anything else in the store is just deleted.
// Clearing the store is left to the caller, which does it whether or not this
// succeeds.
export async function revokeStoredSession({ viewerDid, win = window, load = loadClient } = {}) {
  if (typeof viewerDid !== 'string' || !viewerDid.startsWith('did:')) return;
  const client = await load(win);
  try {
    const session = await client.restore(viewerDid, false);
    if (session?.did === viewerDid) await session.signOut();
  } finally {
    await client.dispose();
  }
}

const loadReaderStore = () => import('/app/reader-store.js');

export async function startVaultApp({ doc = document, win = window, load = loadClient, readerStore = loadReaderStore } = {}) {
  try {
    return await runVaultApp({ doc, win, load, readerStore });
  } finally {
    // Whatever happened, the callback URL and its code are not left behind.
    if (win.location.pathname === '/oauth/vault-callback') win.history.replaceState(null, '', '/app/vault');
  }
}

async function runVaultApp({ doc, win, load, readerStore }) {
  const storage = win.localStorage;
  const viewer = await win.fetch('/api/session', { credentials: 'same-origin' }).then(res => res.ok ? res.json() : undefined, () => undefined);
  if (!viewer?.features?.vaultReader || typeof viewer.did !== 'string') return say(doc, 'Sign in to Crate to use the vault reader.');
  const viewerDid = viewer.did;
  const { forgetReaderStore } = await readerStore();
  const channel = new win.BroadcastChannel(channelName);
  // Other tabs are told before anything is deleted, so they let go of it.
  const forget = () => {
    channel.postMessage({ type: 'signOut' });
    return forgetReaderStore({ indexedDB: win.indexedDB, storage });
  };
  const client = await load(win);
  const connect = () => client.signInRedirect(viewerDid).catch(() => say(doc, 'Could not reach your account’s server. Try again.'));
  doc.getElementById('vault-connect').addEventListener('click', connect);
  doc.getElementById('vault-reconnect').addEventListener('click', connect);
  let session;
  doc.getElementById('vault-signout').addEventListener('click', async () => {
    await discardSession({ session, client, forget });
    session = undefined;
    render(doc, 'consent');
    say(doc, 'Signed out of FieldNotes. Access was revoked.');
  });
  channel.addEventListener('message', ({ data }) => {
    if (data?.type !== 'signOut') return;
    session = undefined;
    client.dispose().catch(() => {});
    render(doc, 'consent');
    say(doc, 'Signed out of FieldNotes in another tab.');
  });

  const fresh = win.location.pathname === '/oauth/vault-callback';
  try {
    session = fresh ? (await client.initCallback()).session : (await client.initRestore(false))?.session;
  } catch {
    // The library may have stored something before failing; keep none of it.
    await discardSession({ session: undefined, client, forget });
    session = undefined;
    if (fresh) say(doc, 'FieldNotes access was not granted.');
  }
  if (!session) return render(doc, 'consent');
  const result = await verifySession({ session, viewerDid, client, storage, forget, fresh });
  if (!result.ok) {
    session = undefined;
    render(doc, 'consent');
    if (result.error === grantExpired) return say(doc, 'FieldNotes access expired. Reconnect to keep reading.');
    return say(doc, result.error + ': the access granted was not the read-only vault access Crate asked for, so it was revoked and nothing was kept.');
  }
  render(doc, 'connected', result.expiresAt);
}

if (globalThis.document?.getElementById('vault-root')) startVaultApp();
