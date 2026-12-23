// The vault reader's browser side, served at /app/vault-app.js: the consent
// page, the OAuth callback, and the check that what the PDS granted is exactly
// the read-only vault access Crate asked for. The OAuth library (vendored in #82) is
// loaded at runtime from /app/vault-oauth-client.js. Vault content is read only
// through /app/vault-fetch.js, reassembled by /app/vault-reassemble.js and
// rendered by /app/vault-render.js; it lives only in this page's memory and the
// DOM, and is dropped on sign-out. Nothing here talks to Crate's server except
// /api/session, and nothing here touches crateCache, caches or a service worker.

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

function readGrant(storage) {
  try {
    const grant = JSON.parse(vaultStorage(storage).get(grantKey) ?? 'null');
    return grant !== null && typeof grant === 'object' ? grant : {};
  } catch {
    return {};
  }
}

// The chosen vault is kept in the same key as the grant, so clearing the
// reader's store forgets it too. It is a space ref, not content.
export function recordGrant(storage, now = Date.now()) {
  const expiresAt = new Date(now + grantDays * 24 * 60 * 60 * 1000).toISOString();
  const { vault } = readGrant(storage);
  vaultStorage(storage).set(grantKey, JSON.stringify({ expiresAt, ...(typeof vault === 'string' && { vault }) }));
  return expiresAt;
}

export function chosenVault(storage) {
  const { vault } = readGrant(storage);
  return typeof vault === 'string' ? vault : undefined;
}

export function chooseVault(storage, vault) {
  const grant = readGrant(storage);
  if (typeof grant.expiresAt !== 'string') return;
  vaultStorage(storage).set(grantKey, JSON.stringify({ expiresAt: grant.expiresAt, vault }));
}

export function grantExpiry(storage) {
  try {
    const { expiresAt } = JSON.parse(vaultStorage(storage).get(grantKey) ?? 'null') ?? {};
    return typeof expiresAt === 'string' && !Number.isNaN(Date.parse(expiresAt)) ? expiresAt : undefined;
  } catch {
    return undefined;
  }
}

// Resolves to what `work` does, or to undefined once `ms` have passed.
export const revokeTimeoutMs = 5000; // as in /app/reader-store.js
async function within(work, ms) {
  let timer;
  try {
    return await Promise.race([work, new Promise(resolve => { timer = setTimeout(resolve, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

// True only if the PDS confirmed it. The library's signOut() swallows a failed
// revocation, so it is sent through the session's own server agent, which
// throws on a network error or a non-2xx answer (as in vault-migrate-grant.mjs);
// signOut() is the fallback, and confirms nothing.
async function revokeSession(session) {
  try {
    const { access_token: token } = await session.getTokenSet(false);
    if (typeof token !== 'string') throw new Error('cannot revoke');
    await session.server.request('revocation', { token });
    return true;
  } catch {
    try {
      await session?.signOut();
    } catch {}
    return false;
  }
}

// Revokes the session at the PDS, closes the library's database, then clears
// everything this origin holds for the vault reader (forgetReaderStore from
// /app/reader-store.js), even if revocation fails or never answers. Resolves
// whether the PDS confirmed the revocation.
export async function discardSession({ session, client, forget, timeoutMs = revokeTimeoutMs }) {
  const revoked = (await within(revokeSession(session), timeoutMs)) === true;
  try {
    await client?.dispose();
  } catch {}
  await forget();
  return revoked;
}

// What the reader's own sign-out says, by whether the PDS confirmed both the
// reader's access and any copy access revoked.
export const signOutText = Object.freeze({
  revoked: 'Signed out of FieldNotes. Access was revoked.',
  failed: "Signed out of FieldNotes. Removed from this browser. If 'Crate vault reader' or 'Crate copy to FieldNotes' still shows in your PDS's connected apps, revoke it there.",
});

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
export const expiryWarningDays = 3;

export function expiresSoon(expiresAt, now = Date.now()) {
  return Boolean(expiresAt) && Date.parse(expiresAt) - now < expiryWarningDays * 24 * 60 * 60 * 1000;
}

function render(doc, state, expiresAt, now = Date.now()) {
  show(doc, 'vault-consent', state === 'consent');
  show(doc, 'vault-connected', state === 'connected');
  const expiry = doc.getElementById('vault-expiry');
  expiry.textContent = expiresAt ? new Date(expiresAt).toLocaleDateString(undefined, { dateStyle: 'long' }) : 'an unknown date';
  if (expiresAt) expiry.setAttribute('datetime', expiresAt);
  show(doc, 'vault-expiry-warning', state === 'connected' && expiresSoon(expiresAt, now));
}

const libraryIds = ['vault-choice', 'vault-pages', 'vault-view', 'vault-warnings'];
export function clearLibrary(doc) {
  for (const id of libraryIds) doc.getElementById(id)?.replaceChildren();
}

// What the renderer may see: page and block records whose type is their
// collection. Anything else (a chat message above all) is dropped here,
// inside the fetch, before it is kept or reassembled.
export const renderedTypes = Object.freeze(['ink.fieldnotes.page', 'ink.fieldnotes.block', 'ink.fieldnotes.info']);
export function parseRecord(repo) {
  return record => {
    const type = record?.value?.$type;
    if (!renderedTypes.includes(type) || type !== record.collection || typeof record.rkey !== 'string') return null;
    return { repo, rkey: record.rkey, value: record.value };
  };
}

// No DID reaches the DOM, even one an author typed as plain text: every
// string from the vault passes through this before it is shown.
export const omitDids = text => String(text).replace(/did:[a-z0-9]+:[a-z0-9._:%-]*[a-z0-9._-]/gi, 'a collaborator');

const handlePattern = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

// D5: the people the viewer already knows by handle. For now that is the
// viewer themselves; everyone else's mention shows what its author typed.
export function knownHandles(viewer) {
  return typeof viewer?.handle === 'string' && handlePattern.test(viewer.handle) && typeof viewer.did === 'string'
    ? { [viewer.did]: viewer.handle.toLowerCase() } : {};
}

const loadModules = async () => {
  const [fetching, reassembling, rendering, markdownIt, rules] = await Promise.all([
    import('/app/vault-fetch.js'), import('/app/vault-reassemble.js'), import('/app/vault-render.js'), import('/assets/markdown-it.js'),
    import('/app/markdown-rules.js'),
  ]);
  return { ...fetching, ...reassembling, ...rendering, MarkdownIt: markdownIt.default, taskLists: rules.taskLists };
};

const maxVaults = 20;
const pageAnchor = '#vault-page-';
const stepNames = new Set(['list', 'host', 'delegation', 'authorize', 'records']);
const errorCodes = /^[a-z_]{1,32}$/;

// A failed read as a short fixed tag: the error code, its HTTP status and the
// step. Never a message or a body.
export function readProblem(error) {
  const code = typeof error?.code === 'string' && errorCodes.test(error.code) ? error.code : 'error';
  const status = Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599 ? ' ' + error.status : '';
  return code + status + (stepNames.has(error?.step) ? ' at ' + error.step : '');
}

// Why a vault shows no pages, in counts only: none in the repo, or some read
// but dropped (not a page record) or marked deleted.
export function emptyVaultStatus(tally, deleted) {
  const read = Number.isInteger(tally?.read) ? tally.read : 0;
  const kept = Number.isInteger(tally?.kept) ? tally.kept : 0;
  if (read === 0) return 'This vault has no pages yet (0 page records).';
  return 'No pages to show: read ' + read + ' page record' + (read === 1 ? '' : 's') + ', dropped ' + (read - kept) + ', deleted ' + deleted + '.';
}

// The vault library: one reader per vault (the choke point), the chosen vault's
// pages, and one rendered page. Everything read is held in this closure and
// the DOM only; drop() closes the readers and clears both.
export function vaultLibrary({ doc, session, viewer, storage, modules = loadModules, random = () => crypto.randomUUID(), onVaults = () => {} }) {
  let generation = 0;
  let discovery = new AbortController();
  // The vault on show; a later choice wins over an earlier one still loading.
  let shownVault;
  let readers = new Map();
  // Vaults that could not be opened, by ref: why, as a fixed tag.
  let problems = new Map();
  let pages = [];
  // Page links and buttons name pages by their index here, never by record
  // key (an author picks those, and one could be DID-shaped).
  let pageKeys = [];
  // The <select> holds indexes, not space refs: no DID is ever in the DOM.
  let choices = [];
  const status = text => { doc.getElementById('vault-status').textContent = text; };
  const view = doc.getElementById('vault-view');
  const mentionPrefix = '#vault-mention-' + random() + '-';
  let loaded;

  function drop() {
    generation++;
    discovery.abort();
    discovery = new AbortController();
    shownVault = undefined;
    for (const reader of readers.values()) reader.close();
    readers = new Map();
    problems = new Map();
    pages = [];
    pageKeys = [];
    choices = [];
    clearLibrary(doc);
    onVaults([]);
  }

  // Runs one step; a sign-out while it waits makes it quietly do nothing.
  const step = fn => async (...args) => {
    const at = generation;
    try {
      await fn(at, ...args);
    } catch (error) {
      if (at === generation && error?.code !== 'closed') status('Could not read your vault (' + readProblem(error) + ').');
    }
  };

  const showPage = step(async (at, ref, rkey) => {
    const m = await loaded;
    const reader = readers.get(ref);
    if (!reader || at !== generation || ref !== shownVault) return;
    const blocks = await reader.listRecords(ref, 'ink.fieldnotes.block');
    if (at !== generation || ref !== shownVault) return;
    const result = m.reassemble({
      pages, blocks, page: rkey, handles: knownHandles(viewer),
      pageHref: id => (pageKeys.includes(id) ? pageAnchor + pageKeys.indexOf(id) : undefined), mentionHref: handle => mentionPrefix + handle,
    });
    for (const button of doc.getElementById('vault-pages').querySelectorAll('button')) {
      if (pageKeys[Number(button.dataset.page)] === rkey) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    const warnings = doc.getElementById('vault-warnings');
    if (!result) {
      view.replaceChildren();
      warnings.replaceChildren();
      return status('That page was deleted.');
    }
    m.renderVaultPage({ root: view, markdown: omitDids(result.markdown), md: m.vaultRenderer(m.MarkdownIt, [m.taskLists]), mentionPrefix, isPageLink: href => href.startsWith(pageAnchor) });
    warnings.replaceChildren(...result.warnings.map(text => {
      const item = doc.createElement('li');
      item.textContent = omitDids(text);
      return item;
    }));
    status('');
  });

  const showVault = step(async (at, ref) => {
    const m = await loaded;
    const reader = readers.get(ref);
    if ((!reader && !problems.has(ref)) || at !== generation) return;
    chooseVault(storage, ref);
    shownVault = ref;
    pages = [];
    pageKeys = [];
    doc.getElementById('vault-pages').replaceChildren();
    view.replaceChildren();
    doc.getElementById('vault-warnings').replaceChildren();
    if (!reader) return status('Could not open this vault (' + problems.get(ref) + ').');
    const tally = {};
    const listed = await reader.listRecords(ref, 'ink.fieldnotes.page', tally);
    if (at !== generation || ref !== shownVault) return;
    pages = listed;
    const resolved = [...m.resolve(listed).values()];
    const shown = resolved.filter(page => page.value.deleted !== true)
      .map(page => ({ rkey: page.rkey, title: typeof page.value.title === 'string' && page.value.title.trim() ? omitDids(page.value.title.trim()) : 'Untitled page' }))
      .sort((a, b) => a.title.localeCompare(b.title));
    pageKeys = shown.map(page => page.rkey);
    doc.getElementById('vault-pages').replaceChildren(...shown.map((page, index) => {
      const button = doc.createElement('button');
      button.type = 'button';
      button.dataset.page = String(index);
      button.textContent = page.title;
      button.addEventListener('click', () => showPage(ref, page.rkey));
      return button;
    }));
    status(shown.length ? '' : emptyVaultStatus(tally, resolved.length - shown.length));
  });

  const open = step(async at => {
    loaded = typeof modules === 'function' ? modules() : modules;
    const m = await loaded;
    if (at !== generation) return;
    const refs = (await m.listVaults({ session, viewerDid: viewer.did, signal: discovery.signal })).slice(0, maxVaults);
    if (at !== generation) return;
    const named = [];
    for (const ref of refs) {
      let reader;
      try {
        reader = await m.getVaultReader({ session, viewerDid: viewer.did, space: ref, parse: parseRecord(viewer.did), signal: discovery.signal });
      } catch (error) {
        if (at !== generation) return;
        // One vault that will not open stays listed and never hides the rest.
        problems.set(ref, readProblem(error));
        named.push({ ref, name: 'Untitled vault (could not open: ' + problems.get(ref) + ')', unopened: true });
        continue;
      }
      if (at !== generation) return reader.close();
      readers.set(ref, reader);
      // listRecords, not getRecord: vlpds answers getRecord under a space
      // credential only with a MAC requested, and refuses it (400) otherwise.
      const info = await reader.listRecords(ref, 'ink.fieldnotes.info').then(
        records => ({ record: records.find(record => record.rkey === 'self') }),
        error => ({ problem: readProblem(error) }),
      );
      if (at !== generation) return;
      const value = info.record?.value;
      const name = typeof value?.name === 'string' && value.name.trim() ? omitDids(value.name.trim())
        : 'Untitled vault (name: ' + (info.problem ?? 'none set') + ')';
      named.push({ ref, name });
    }
    const choice = doc.getElementById('vault-choice');
    const placeholder = doc.createElement('option');
    placeholder.value = '';
    placeholder.textContent = named.length ? 'Choose a vault…' : 'No vaults';
    choices = named.map(({ ref }) => ref);
    onVaults(named, ref => readers.get(ref));
    choice.replaceChildren(placeholder, ...named.map(({ name }, index) => {
      const option = doc.createElement('option');
      option.value = String(index);
      option.textContent = name;
      return option;
    }));
    const stored = chosenVault(storage);
    const pick = named.some(v => v.ref === stored) ? stored : named.length === 1 ? named[0].ref : undefined;
    if (pick) {
      choice.value = String(choices.indexOf(pick));
      await showVault(pick);
    } else if (named.length && !readers.size) status('Could not open your vaults (' + problems.get(named[0].ref) + ').');
    else status(named.length ? 'Choose a vault to read.' : 'No FieldNotes vaults found for your account.');
  });

  const chosen = () => {
    const value = doc.getElementById('vault-choice').value;
    return /^\d+$/.test(value) ? choices[Number(value)] : undefined;
  };
  doc.getElementById('vault-choice').onchange = () => {
    const ref = chosen();
    if (ref) showVault(ref);
  };
  view.onclick = event => {
    const link = event.target?.closest?.('a');
    const href = link?.getAttribute('href') ?? '';
    if (!href.startsWith(pageAnchor)) return;
    event.preventDefault();
    const ref = chosen();
    const index = href.slice(pageAnchor.length);
    const rkey = /^\d+$/.test(index) ? pageKeys[Number(index)] : undefined;
    if (ref && rkey) showPage(ref, rkey);
  };

  return { open, drop, showVault, showPage };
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
// Resolves { migrate: { ended, failed } } for the migration's write grants
// (migrate is undefined if they could not be revoked at all).
export async function revokeStoredSession({ viewerDid, win = window, load = loadClient, migrate = loadMigrateGrant } = {}) {
  if (typeof viewerDid !== 'string' || !viewerDid.startsWith('did:')) return { migrate: { ended: 0, failed: 0 } };
  // The migration's write grants (one per vault) end with Crate's session too.
  const migrating = (async () => {
    const { grant, lib } = await migrate();
    return await grant.revokeMigrateGrants({ win, lib, ownerDid: viewerDid });
  })().catch(() => undefined);
  let client;
  try {
    client = await load(win);
  } catch (error) {
    await migrating;
    throw error;
  }
  try {
    const session = await client.restore(viewerDid, false);
    if (session?.did === viewerDid) await session.signOut();
  } finally {
    await client.dispose();
    await migrating;
  }
  return { migrate: await migrating };
}

const loadMigrateGrant = async () => {
  const [grant, lib] = await Promise.all([import('/app/vault-migrate-grant.js'), import('/app/vault-oauth-client.js')]);
  return { grant, lib };
};

const loadReaderStore = () => import('/app/reader-store.js');
const loadPreview = () => import('/app/vault-migrate-preview.js');

export async function startVaultApp({ doc = document, win = window, load = loadClient, readerStore = loadReaderStore, modules = loadModules, preview = loadPreview, migrateGrant = loadMigrateGrant, timeoutMs = revokeTimeoutMs } = {}) {
  try {
    return await runVaultApp({ doc, win, load, readerStore, modules, preview, migrateGrant, timeoutMs });
  } finally {
    // Whatever happened, the callback URL and its code are not left behind.
    if (win.location.pathname === '/oauth/vault-callback') win.history.replaceState(null, '', '/app/vault');
  }
}

async function runVaultApp({ doc, win, load, readerStore, modules, preview, migrateGrant, timeoutMs }) {
  const storage = win.localStorage;
  let client;
  let session;
  let library;
  // The migration preview (M1): reads crates, writes nothing.
  let migrate;
  // Set by a sign-out from any tab, at any point: even before this page knows
  // who is signed in, while the library is still loading, or while a callback
  // or restore is under way (checked when each returns). Nothing read before
  // it is kept or shown after it.
  let signedOut = false;
  // Stops a running copy too. Resolves whether the copy access this page held
  // is confirmed revoked; a sign-out in another tab revokes it there.
  const leave = (text, { here = false } = {}) => {
    signedOut = true;
    library?.drop();
    library = undefined;
    const copyEnded = migrate?.drop({ here });
    session = undefined;
    clearLibrary(doc);
    render(doc, 'consent');
    say(doc, text);
    return copyEnded;
  };
  // Listening starts first, so no broadcast is missed while this page loads.
  const channel = new win.BroadcastChannel(channelName);
  channel.addEventListener('message', ({ data }) => {
    if (data?.type !== 'signOut') return;
    leave('Signed out of FieldNotes in another tab.');
    client?.dispose().catch(() => {});
  });
  const viewer = await win.fetch('/api/session', { credentials: 'same-origin' }).then(res => res.ok ? res.json() : undefined, () => undefined);
  if (signedOut) return;
  if (!viewer?.features?.vaultReader || typeof viewer.did !== 'string') return say(doc, 'Sign in to Crate to use the vault reader.');
  const viewerDid = viewer.did;
  if (preview) {
    try {
      const { migratePreview } = await preview();
      if (!signedOut) {
        migrate = migratePreview({ doc, win, viewer, omitDids });
        migrate.open();
      }
    } catch {}
  }
  const { forgetReaderStore, forgetMigrateStore } = await readerStore();
  if (signedOut) return;
  const forgetHere = () => forgetReaderStore({ indexedDB: win.indexedDB, storage });
  // Other tabs are told before anything is deleted, so they let go of it.
  const forget = () => {
    channel.postMessage({ type: 'signOut' });
    return forgetHere();
  };
  client = await load(win);
  if (signedOut) {
    await client.dispose().catch(() => {});
    return;
  }
  // The copy access held by this page first, then every grant still stored.
  const endCopyAccess = async held => {
    try {
      const confirmed = (await held) ?? true;
      const { grant, lib } = await migrateGrant();
      const { failed } = await grant.revokeMigrateGrants({ win, lib, ownerDid: viewerDid });
      return confirmed && failed === 0;
    } catch {
      return false;
    }
  };
  const connect = () => client.signInRedirect(viewerDid).catch(() => say(doc, 'Could not reach your account’s server. Try again.'));
  doc.getElementById('vault-connect').addEventListener('click', connect);
  doc.getElementById('vault-reconnect').addEventListener('click', connect);
  doc.getElementById('vault-signout').addEventListener('click', async () => {
    const ending = session;
    const copyEnded = leave('Signing out of FieldNotes…', { here: true });
    // At once, so a copy running in another tab stops now.
    channel.postMessage({ type: 'signOut' });
    const [reader, copy] = await Promise.all([
      discardSession({ session: ending, client, forget: forgetHere, timeoutMs }),
      within(endCopyAccess(copyEnded), timeoutMs),
    ]);
    await forgetMigrateStore?.({ indexedDB: win.indexedDB });
    say(doc, signOutText[reader && copy === true ? 'revoked' : 'failed']);
  });

  const fresh = win.location.pathname === '/oauth/vault-callback';
  let started;
  try {
    started = fresh ? (await client.initCallback()).session : (await client.initRestore(false))?.session;
  } catch {
    // The library may have stored something before failing; keep none of it.
    await discardSession({ session: undefined, client, forget: signedOut ? forgetHere : forget });
    started = undefined;
    if (fresh && !signedOut) say(doc, 'FieldNotes access was not granted.');
  }
  if (signedOut) {
    // Another tab signed out while this one was starting: drop what came back.
    if (started) await discardSession({ session: started, client, forget: forgetHere });
    return;
  }
  if (!started) return render(doc, 'consent');
  const result = await verifySession({ session: started, viewerDid, client, storage, forget, fresh });
  if (signedOut) return discardSession({ session: started, client, forget: forgetHere });
  if (!result.ok) {
    render(doc, 'consent');
    if (result.error === grantExpired) return say(doc, 'FieldNotes access expired. Reconnect to keep reading.');
    return say(doc, result.error + ': the access granted was not the read-only vault access Crate asked for, so it was revoked and nothing was kept.');
  }
  session = started;
  render(doc, 'connected', result.expiresAt);
  if (expiresSoon(result.expiresAt)) say(doc, 'FieldNotes access ends soon. Reconnect to keep reading.');
  library = vaultLibrary({ doc, session, viewer, storage, modules, onVaults: (named, readerOf) => migrate?.setVaults(named, readerOf) });
  await library.open();
}

if (globalThis.document?.getElementById('vault-root')) startVaultApp();
