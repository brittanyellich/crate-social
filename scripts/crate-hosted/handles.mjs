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

  return function handleOf(did) {
    const hit = cache.get(did);
    if (hit && hit.expires > Date.now()) return hit.value;
    const value = resolve(did);
    cache.set(did, { value, expires: Date.now() + ttl });
    if (cache.size > 5000) cache.delete(cache.keys().next().value);
    return value;
  };
}
