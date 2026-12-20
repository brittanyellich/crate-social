// The vault reader's only way to read vault data, served at /app/vault-fetch.js.
// getVaultReader() is the single choke point: every request for vault records
// goes through it, and it allows only the enabled vault, only the collections
// in ALLOWED, and only the viewer's own PDS as named by their DID document.
//
// The flow is @atproto/lex-space's (c359beb, space-credential-provider.ts and
// space-reader.ts), written out so it can run in the browser with no imports:
//   1. com.atproto.space.getDelegationToken {space} on the viewer's PDS, with
//      the OAuth session (DPoP).
//   2. com.atproto.space.authorizeSpaceSync {space, credentialKey,
//      delegationToken} on the space host (the authority's PDS), which returns
//      a space credential bound to a P-256 key made here.
//   3. com.atproto.space.listRecords {space, repo, collection, limit, cursor}
//      and com.atproto.space.getRecord {space, repo, collection, rkey} on the
//      repo's PDS, with `Authorization: Atproto-Space-Credential` and an HTTP
//      message signature over the credential and audience.
// Delegation tokens, credentials and the key live only in this closure: they
// are fetched again after expiry or a reload, and never stored.
//
// This module has no imports on purpose (see vault-fetch.test.mjs).

export const ALLOWED = Object.freeze(['ink.fieldnotes.page', 'ink.fieldnotes.block', 'ink.fieldnotes.info']);
export const maxResponseBytes = 512 * 1024;
export const vaultSpaceType = 'ink.fieldnotes.vault';
export const plcDirectory = 'https://plc.directory';
const pageLimit = 100;
const maxPages = 100;
const renewalMarginSeconds = 60;
const maxCredentialSeconds = 3600;
const clockSkewSeconds = 5;

export class VaultFetchError extends Error {
  constructor(code, status) {
    super(code);
    this.name = 'VaultFetchError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

// Which step a failure came from (list, host, delegation, authorize,
// records), for the status line. The first step to tag an error keeps it.
async function during(step, work) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof VaultFetchError && !error.step) error.step = step;
    throw error;
  }
}

const fail = (code, status, step) => {
  const error = new VaultFetchError(code, status);
  if (step) error.step = step;
  throw error;
};

const didPlc = /^did:plc:[a-z2-7]{24}$/;
const recordKey = /^[A-Za-z0-9._:~-]{1,512}$/;
const isRecordKey = value => typeof value === 'string' && recordKey.test(value) && value !== '.' && value !== '..';

// A space ref as @atproto/syntax SpaceRef.parse reads it, narrowed to what the
// reader accepts: a did:plc authority (no did:web: its host is whatever the
// domain serves), the FieldNotes vault type, and a record-key skey. Anything
// that does not round-trip exactly is refused.
export function parseVaultSpace(value) {
  if (typeof value !== 'string') return null;
  const match = /^at:space\/([^/?#\s]+)\/([^/?#\s]+)\/([^/?#\s]+)$/.exec(value);
  if (!match) return null;
  const [, did, type, skey] = match;
  if (!didPlc.test(did) || type !== vaultSpaceType || !isRecordKey(skey)) return null;
  const ref = 'at:space/' + did + '/' + type + '/' + skey;
  return ref === value ? { did, type, skey, ref } : null;
}

const sameSpace = (a, b) => a.did === b.did && a.type === b.type && a.skey === b.skey;

// Reads at most maxResponseBytes of a response before anything parses it.
// Only application/json, unless the caller names other JSON types: the PLC
// directory serves DID documents as application/did+ld+json.
const jsonOnly = Object.freeze(['application/json']);
const didDocumentTypes = Object.freeze(['application/json', 'application/did+ld+json']);
export function readCapped(response, parseJson = JSON.parse) {
  return readCappedAs(response, parseJson, jsonOnly);
}
async function readCappedAs(response, parseJson, types) {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const declared = Number(response.headers.get('content-length'));
  if (!types.includes(type) || declared > maxResponseBytes) {
    try {
      await response.body?.cancel();
    } catch {}
    fail(!types.includes(type) ? 'bad_response' : 'too_large');
  }
  const chunks = [];
  let total = 0;
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxResponseBytes) {
        try {
          await reader.cancel();
        } catch {}
        fail('too_large');
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    fail('bad_response');
  }
  try {
    return parseJson(text);
  } catch {
    fail('bad_response');
  }
}

async function call(request) {
  let response;
  try {
    response = await request();
  } catch {
    // Network, CORS and redirect failures all look alike from here.
    fail('network');
  }
  if (!response.ok) {
    try {
      await response.body?.cancel();
    } catch {}
    fail('http', response.status);
  }
  return response;
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// The viewer's PDS from their DID document. It must be the PDS the OAuth
// session talks to (the token's audience), on https, with nothing but an
// origin: no custom or second host is ever contacted.
export async function resolvePds({ did, sessionPds, fetch, parseJson, signal }) {
  if (!didPlc.test(did)) fail('host');
  const doc = await readCappedAs(await call(() => fetch(plcDirectory + '/' + did, { ...cors('GET'), ...(signal && { signal }) })), parseJson, didDocumentTypes);
  if (!isObject(doc) || doc.id !== did || !Array.isArray(doc.service)) fail('host');
  const services = doc.service.filter(s => isObject(s) && (s.id === '#atproto_pds' || s.id === did + '#atproto_pds'));
  if (services.length !== 1 || services[0].type !== 'AtprotoPersonalDataServer' || typeof services[0].serviceEndpoint !== 'string') fail('host');
  const pds = originOf(services[0].serviceEndpoint);
  if (!pds || pds !== originOf(sessionPds)) fail('host');
  return pds;
}

function originOf(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) return undefined;
  if (typeof value === 'string' && value.replace(/\/$/, '') !== url.origin) return undefined;
  return url.origin;
}

const cors = (method, headers = {}, body) => ({
  method,
  headers,
  body,
  mode: 'cors',
  credentials: 'omit',
  redirect: 'error',
  referrerPolicy: 'no-referrer',
  cache: 'no-store',
});

const base64url = text => {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '='));
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, c => c.charCodeAt(0)));
};
const base64 = bytes => btoa(String.fromCharCode(...bytes));
const base58Alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function base58(bytes) {
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);
  let out = '';
  while (value > 0n) {
    out = base58Alphabet[Number(value % 58n)] + out;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = '1' + out;
  }
  return out;
}

const p256Order = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const toBigInt = bytes => bytes.reduce((n, b) => n * 256n + BigInt(b), 0n);
const fromBigInt = n => Uint8Array.from({ length: 32 }, (_, i) => Number((n >> BigInt(8 * (31 - i))) & 0xffn));

// A fresh, non-extractable P-256 key per credential, and its did:key
// (multicodec p256-pub 0x1200, compressed point, base58btc).
export async function credentialKey(subtle) {
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const raw = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  const compressed = new Uint8Array(33);
  compressed[0] = (raw[64] & 1) ? 3 : 2;
  compressed.set(raw.subarray(1, 33), 1);
  const did = 'did:key:z' + base58(new Uint8Array([0x80, 0x24, ...compressed]));
  const sign = async data => {
    const sig = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, data));
    const s = toBigInt(sig.subarray(32));
    if (s > p256Order / 2n) sig.set(fromBigInt(p256Order - s), 32);
    return sig;
  };
  return { did, sign };
}

// @atproto/space http-signature.ts createSpaceSigHeaders: an RFC 9421
// signature covering the authorization and audience, tagged
// atproto-space-credential.
const signatureParams = '("authorization" "atproto-space-audience");tag="atproto-space-credential"';

export async function credentialHeaders({ token, audience, key }) {
  const authorization = 'Atproto-Space-Credential ' + token;
  const signatureBase = '"authorization": ' + authorization + '\n"atproto-space-audience": ' + audience + '\n"@signature-params": ' + signatureParams;
  const signature = await key.sign(new TextEncoder().encode(signatureBase));
  return {
    authorization,
    'atproto-space-audience': audience,
    'signature-input': 'sig=' + signatureParams,
    signature: 'sig=:' + base64(signature) + ':',
  };
}

// The credential must be the one asked for: issued by the authority, for this
// space, bound to this key, and unexpired.
export function readCredential(token, { space, keyDid, now }) {
  if (typeof token !== 'string') fail('credential');
  const parts = token.split('.');
  if (parts.length !== 3) fail('credential');
  let header, payload;
  try {
    header = JSON.parse(base64url(parts[0]));
    payload = JSON.parse(base64url(parts[1]));
  } catch {
    fail('credential');
  }
  const seconds = now / 1000;
  if (!isObject(header) || header.typ !== 'atproto-space-credential+jwt' || !isObject(payload)) fail('credential');
  if (payload.iss !== space.did || payload.sub !== space.ref || payload.cnf?.kid !== keyDid) fail('credential');
  // As @atproto/space credential.ts: a lifetime of at most an hour, issued no
  // later than the clock-skew allowance, and not yet expired.
  const { iat, exp } = payload;
  if (!Number.isFinite(iat) || !Number.isFinite(exp) || iat >= exp || exp - iat > maxCredentialSeconds || iat > seconds + clockSkewSeconds || exp <= seconds) fail('credential');
  return { token, renewAt: payload.exp - Math.min(renewalMarginSeconds, (payload.exp - payload.iat) / 2) };
}

const keepListed = (collection, record) => isObject(record) && record.collection === collection && isRecordKey(record.rkey)
  && typeof record.cid === 'string' && isObject(record.value) && record.value.$type === collection;

export async function getVaultReader({
  session,
  viewerDid,
  space,
  fetch = globalThis.fetch,
  subtle = globalThis.crypto?.subtle,
  parse = record => record,
  parseJson = JSON.parse,
  now = () => Date.now(),
  signal,
}) {
  const enabled = parseVaultSpace(space);
  if (!enabled || enabled.did !== viewerDid) fail('space');
  if (!session || session.did !== viewerDid) fail('did');
  let tokenInfo;
  try {
    tokenInfo = await session.getTokenInfo(false);
  } catch {
    fail('session');
  }
  if (tokenInfo?.sub !== viewerDid) fail('did');
  if (signal?.aborted) fail('closed');
  const pds = await during('host', () => resolvePds({ did: viewerDid, sessionPds: tokenInfo.aud, fetch, parseJson, signal }));
  if (signal?.aborted) fail('closed');

  let credential;
  let closed = false;
  // After close() (sign-out), nothing more is sent, and a request already
  // under way is aborted: each step checks before it goes to the network.
  const abort = new AbortController();
  // The caller's signal (sign-out) closes this reader too.
  signal?.addEventListener('abort', () => { closed = true; credential = undefined; abort.abort(); }, { once: true });
  const stillOpen = () => {
    if (closed) fail('closed');
  };
  async function getCredential(renew) {
    stillOpen();
    if (!renew && credential && now() / 1000 < credential.renewAt) return credential;
    credential = undefined;
    const delegation = await during('delegation', async () => readCapped(await call(() => session.fetchHandler(
      '/xrpc/com.atproto.space.getDelegationToken?space=' + encodeURIComponent(enabled.ref),
      { method: 'GET', cache: 'no-store', signal: abort.signal },
    )), parseJson));
    if (!isObject(delegation) || typeof delegation.token !== 'string') fail('delegation');
    const key = await credentialKey(subtle);
    stillOpen();
    const body = JSON.stringify({ space: enabled.ref, credentialKey: key.did, delegationToken: delegation.token });
    const granted = await during('authorize', async () => readCapped(await call(() => fetch(pds + '/xrpc/com.atproto.space.authorizeSpaceSync',
      { ...cors('POST', { 'content-type': 'application/json' }, body), signal: abort.signal })), parseJson));
    const read = await during('authorize', async () => {
      if (!isObject(granted)) fail('credential');
      return readCredential(granted.credential, { space: enabled, keyDid: key.did, now: now() });
    });
    const signed = { ...read, headers: await credentialHeaders({ token: read.token, audience: viewerDid, key }) };
    stillOpen();
    credential = signed;
    return credential;
  }

  // Every request starts here: the space and collection are checked before
  // anything is sent, and a refused credential is renewed once.
  async function request(requestedSpace, collection, query) {
    const asked = parseVaultSpace(requestedSpace);
    if (!asked || !sameSpace(asked, enabled)) fail('space');
    if (!ALLOWED.includes(collection)) fail('collection');
    const url = pds + '/xrpc/' + query;
    for (const renew of [false, true]) {
      const { headers } = await getCredential(renew);
      stillOpen();
      try {
        return await during('records', async () => readCapped(await call(() => fetch(url, { ...cors('GET', headers), signal: abort.signal })), parseJson));
      } catch (error) {
        if (renew || error.code !== 'http' || error.status !== 401) throw error;
      }
    }
  }

  const params = entries => new URLSearchParams(entries).toString();

  return Object.freeze({
    space: enabled.ref,
    // Drops the credential and refuses every later request.
    close() {
      closed = true;
      credential = undefined;
      abort.abort();
    },
    // Every record of one allowed collection in the viewer's repo. Records of
    // any other collection are dropped before `parse` sees them. A `tally`
    // object, if given, gets counts only: records read and records kept.
    async listRecords(requestedSpace, collection, tally) {
      const kept = [];
      const count = (read, keptNow) => {
        if (isObject(tally)) {
          tally.read = (tally.read ?? 0) + read;
          tally.kept = (tally.kept ?? 0) + keptNow;
        }
      };
      let cursor;
      for (let page = 0; page < maxPages; page++) {
        const entries = [['space', enabled.ref], ['repo', viewerDid], ['collection', collection], ['limit', String(pageLimit)]];
        if (cursor) entries.push(['cursor', cursor]);
        const body = await request(requestedSpace, collection, 'com.atproto.space.listRecords?' + params(entries));
        if (!isObject(body) || !Array.isArray(body.records)) fail('bad_response', undefined, 'records');
        const before = kept.length;
        count(0, 0);
        for (const record of body.records) {
          if (!keepListed(collection, record)) continue;
          const parsed = await parse(record);
          if (parsed !== null && parsed !== undefined) kept.push(parsed);
        }
        count(body.records.length, kept.length - before);
        if (typeof body.cursor !== 'string' || !body.cursor || body.cursor === cursor) return kept;
        cursor = body.cursor;
      }
      fail('too_many_pages', undefined, 'records');
    },
    // One record, or null if what came back is not that record of this space.
    async getRecord(requestedSpace, collection, rkey) {
      if (!isRecordKey(rkey)) fail('rkey');
      const entries = [['space', enabled.ref], ['repo', viewerDid], ['collection', collection], ['rkey', rkey]];
      const body = await request(requestedSpace, collection, 'com.atproto.space.getRecord?' + params(entries));
      const uri = enabled.ref + '/' + viewerDid + '/' + collection + '/' + rkey;
      if (!isObject(body) || body.uri !== uri || typeof body.cid !== 'string' || !isObject(body.value) || body.value.$type !== collection) return null;
      return parse({ collection, rkey, cid: body.cid, value: body.value });
    },
  });
}

// The viewer's own vaults, from com.atproto.space.listSpaces {spaceType,
// spaceDid} on their PDS (OAuth session, DPoP). Only refs that parse as one
// of the viewer's FieldNotes vaults are returned; no record is read here.
export async function listVaults({ session, viewerDid, parseJson = JSON.parse, signal }) {
  if (!session || session.did !== viewerDid || !didPlc.test(viewerDid)) fail('did');
  const found = new Set();
  let cursor;
  for (let page = 0; page < 10; page++) {
    if (signal?.aborted) fail('closed');
    const params = new URLSearchParams([['spaceType', vaultSpaceType], ['spaceDid', viewerDid], ['limit', '100']]);
    if (cursor) params.set('cursor', cursor);
    const body = await during('list', async () => {
      const listed = await readCapped(await call(() => session.fetchHandler('/xrpc/com.atproto.space.listSpaces?' + params, { method: 'GET', cache: 'no-store', ...(signal && { signal }) })), parseJson);
      if (!isObject(listed) || !Array.isArray(listed.spaces)) fail('bad_response');
      return listed;
    });
    for (const view of body.spaces) {
      const space = parseVaultSpace(view?.space);
      if (space && space.did === viewerDid) found.add(space.ref);
    }
    if (typeof body.cursor !== 'string' || !body.cursor || body.cursor === cursor) break;
    cursor = body.cursor;
  }
  return [...found];
}
