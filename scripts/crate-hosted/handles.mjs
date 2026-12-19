import { resolveTxt } from 'node:dns/promises';
import { publicFetch } from './public-network.mjs';

const ttl = 60 * 60_000;
const handlePattern = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

// Shows a DID as its handle only when the DID document claims the handle and
// the handle points back to the DID. Anything else falls back to the DID.
export function handleResolver({ fetch = publicFetch, txt = resolveTxt } = {}) {
  const cache = new Map();

  async function claimed(did) {
    const url = did.startsWith('did:plc:') ? 'https://plc.directory/' + did
      : did.startsWith('did:web:') ? 'https://' + did.slice(8) + '/.well-known/did.json' : undefined;
    if (!url) return undefined;
    const response = await fetch(new URL(url), { signal: AbortSignal.timeout(4000), redirect: 'error' });
    if (!response.ok) return undefined;
    const aka = (await response.json()).alsoKnownAs?.find(name => typeof name === 'string' && name.startsWith('at://'));
    const handle = aka?.slice(5).toLowerCase();
    return handle && handlePattern.test(handle) ? handle : undefined;
  }

  async function pointsTo(handle, did) {
    const records = await txt('_atproto.' + handle).catch(() => []);
    if (records.some(parts => parts.join('') === 'did=' + did)) return true;
    const response = await fetch(new URL('https://' + handle + '/.well-known/atproto-did'), {
      signal: AbortSignal.timeout(4000), redirect: 'error',
    }).catch(() => undefined);
    return response?.ok === true && (await response.text()).trim() === did;
  }

  async function resolve(did) {
    try {
      const handle = await claimed(did);
      return handle && (await pointsTo(handle, did)) ? handle : did;
    } catch {
      return did;
    }
  }

  function cached(key, load) {
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;
    const value = load();
    cache.set(key, { value, expires: Date.now() + ttl });
    if (cache.size > 5000) cache.delete(cache.keys().next().value);
    return value;
  }

  async function didFor(handle) {
    const records = await txt('_atproto.' + handle).catch(() => []);
    const fromDns = records.map(parts => parts.join('')).find(text => text.startsWith('did='))?.slice(4);
    if (fromDns) return fromDns;
    const response = await fetch(new URL('https://' + handle + '/.well-known/atproto-did'), {
      signal: AbortSignal.timeout(4000), redirect: 'error',
    }).catch(() => undefined);
    const text = response?.ok ? (await response.text()).trim() : '';
    return /^did:(plc|web):[A-Za-z0-9.:%_-]+$/.test(text) ? text : undefined;
  }

  // The public profile record holds the avatar and display name; the blob is
  // served by the account's own PDS, so no extra OAuth scope is involved.
  async function loadProfile(did) {
    try {
      const pds = await pdsOf(did);
      if (!pds) return {};
      const url = new URL('/xrpc/com.atproto.repo.getRecord', pds);
      url.search = new URLSearchParams({ repo: did, collection: 'app.bsky.actor.profile', rkey: 'self' });
      const response = await fetch(url, { signal: AbortSignal.timeout(4000), redirect: 'error' });
      if (!response.ok) return {};
      const { value } = await response.json();
      const displayName = typeof value?.displayName === 'string' ? value.displayName.trim().slice(0, 64) : '';
      const cid = value?.avatar?.ref?.$link;
      return {
        ...(displayName && { displayName }),
        ...(typeof cid === 'string' && /^[a-z2-7]{20,100}$/.test(cid) && {
          avatar: 'https://cdn.bsky.app/img/avatar_thumbnail/plain/' + did + '/' + cid + '@jpeg',
        }),
      };
    } catch {
      return {};
    }
  }

  async function pdsOf(did) {
    const url = did.startsWith('did:plc:') ? 'https://plc.directory/' + did
      : did.startsWith('did:web:') ? 'https://' + did.slice(8) + '/.well-known/did.json' : undefined;
    if (!url) return undefined;
    const response = await fetch(new URL(url), { signal: AbortSignal.timeout(4000), redirect: 'error' });
    if (!response.ok) return undefined;
    const endpoint = (await response.json()).service?.find(s => s.id === '#atproto_pds' || s.id === did + '#atproto_pds')?.serviceEndpoint;
    return typeof endpoint === 'string' && endpoint.startsWith('https://') ? new URL(endpoint).origin : undefined;
  }

  const handleOf = did => cached('handle:' + did, () => resolve(did));
  handleOf.profile = did => cached('profile:' + did, () => loadProfile(did));
  // A handle counts only if the DID it names claims it back.
  handleOf.didOf = (handle, { fresh = false } = {}) => {
    const name = String(handle).trim().replace(/^@/, '').toLowerCase();
    if (!handlePattern.test(name)) return Promise.resolve(undefined);
    if (fresh) cache.delete('did:' + name);
    return cached('did:' + name, async () => {
      const did = await didFor(name).catch(() => undefined);
      return did && (await claimed(did).catch(() => undefined)) === name ? did : undefined;
    });
  };
  return handleOf;
}
