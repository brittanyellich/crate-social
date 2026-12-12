import { getAndParseRecord, readCarWithRoot, verifyProofs, MemoryBlockstore, MST, def } from '@atproto/repo';
import { publicFetch } from './public-network.mjs';

// ident.link (draft 2026-10-22): an account is shown as an agent only when its
// DID document declares https://ident.link/agent-of/<principal> AND that
// principal's repo holds a signed link.ident.endorsement record for it.
// Anything one-way, mismatched or unreachable counts as not an agent.
const collection = 'link.ident.endorsement';
const prefix = 'https://ident.link/agent-of/';
const validDid = did => typeof did === 'string' &&
  (/^did:plc:[a-z2-7]{24}$/.test(did) || /^did:web:[a-z0-9.-]+(?::[a-zA-Z0-9._-]+)*$/.test(did));
export const agentTtl = { confirmed: 60 * 60_000, negative: 15 * 60_000, unavailable: 60_000 };
const maxPrincipals = 5;

function didDocumentUrl(did) {
  if (did.startsWith('did:plc:')) return 'https://plc.directory/' + did;
  const [host, ...path] = did.slice('did:web:'.length).split(':');
  if (path.some(part => part === '.' || part === '..')) throw new Error('Invalid DID path');
  return 'https://' + host + (path.length ? '/' + path.join('/') : '/.well-known') + '/did.json';
}

async function defaultRead(url, format = 'json') {
  const response = await publicFetch(new URL(url), { signal: AbortSignal.timeout(4000) });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error('Public lookup failed'), { status: response.status });
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > (format === 'car' ? 512 * 1024 : 64 * 1024)) throw new Error('Response too large');
  return format === 'car' ? bytes : JSON.parse(bytes.toString('utf8'));
}

function repoAuthority(doc) {
  const one = (entries, fragment) => {
    const matches = (Array.isArray(entries) ? entries : []).filter(({ id }) => id === fragment || id === doc.id + fragment);
    if (matches.length !== 1) throw new Error('Ambiguous DID document');
    return matches[0];
  };
  const key = one(doc.verificationMethod, '#atproto');
  const service = one(doc.service, '#atproto_pds');
  if (key.type !== 'Multikey' || !/^z[1-9A-HJ-NP-Za-km-z]+$/.test(key.publicKeyMultibase ?? '') ||
      typeof service.serviceEndpoint !== 'string') throw new Error('Invalid repo authority');
  const pds = new URL(service.serviceEndpoint);
  if (pds.protocol !== 'https:') throw new Error('Expected HTTPS PDS');
  return { pds: pds.origin, key: 'did:key:' + key.publicKeyMultibase };
}

// Returns true when the principal's repo proves an endorsement naming the
// agent, false when the PDS says the record is absent, and throws otherwise.
async function endorsed(principalDoc, agentDid, read) {
  const { pds, key } = repoAuthority(principalDoc);
  const url = new URL('/xrpc/com.atproto.sync.getRecord', pds);
  url.search = new URLSearchParams({ did: principalDoc.id, collection, rkey: agentDid });
  let car;
  try {
    car = await read(url, 'car');
  } catch (error) {
    if (error.status === 404 || error.status === 400) return false;
    throw error;
  }
  const { root, blocks } = await readCarWithRoot(car);
  const store = new MemoryBlockstore(blocks);
  const commit = await store.readObj(root, def.commit);
  const cid = await MST.load(store, commit.data).get(collection + '/' + agentDid);
  if (!cid) return false;
  // Checks the commit signature against the principal's #atproto key and the MST path to the record.
  const { verified } = await verifyProofs(car, [{ collection, rkey: agentDid, cid }], principalDoc.id, key);
  if (verified.length !== 1) throw new Error('Invalid proof');
  const { record } = await getAndParseRecord(blocks, cid);
  return record.$type === collection && record.agent === agentDid;
}

export function agentVerifier({ read = defaultRead, profile = async () => ({}), handleOf = async did => did, now = Date.now, maxEntries = 2000 } = {}) {
  const cache = new Map();
  const doc = async did => {
    const value = await read(didDocumentUrl(did));
    if (value?.id !== did) throw new Error('DID document mismatch');
    return value;
  };

  async function check(did) {
    if (!validDid(did)) return { result: { agent: false }, ttl: agentTtl.negative };
    let agentDoc;
    try { agentDoc = await doc(did); } catch { return { result: { agent: false }, ttl: agentTtl.unavailable }; }
    const declared = [...new Set((Array.isArray(agentDoc.alsoKnownAs) ? agentDoc.alsoKnownAs : [])
      .filter(alias => typeof alias === 'string' && alias.startsWith(prefix))
      .map(alias => alias.slice(prefix.length)))]
      .filter(principal => validDid(principal) && principal !== did).slice(0, maxPrincipals);
    if (!declared.length) return { result: { agent: false }, ttl: agentTtl.negative };
    let failed = false;
    const confirmed = (await Promise.all(declared.map(async principal => {
      try {
        return (await endorsed(await doc(principal), did, read)) ? principal : undefined;
      } catch {
        failed = true;
        return undefined;
      }
    }))).filter(Boolean);
    if (!confirmed.length) return { result: { agent: false }, ttl: failed ? agentTtl.unavailable : agentTtl.negative };
    const principals = await Promise.all(confirmed.map(async principal => {
      const [handle, details] = await Promise.all([
        handleOf(principal).catch(() => principal), profile(principal).catch(() => ({})),
      ]);
      return { did: principal, handle, ...(details.displayName && { displayName: details.displayName }), ...(details.avatar && { avatar: details.avatar }) };
    }));
    return { result: { agent: true, principals }, ttl: agentTtl.confirmed };
  }

  // fresh: skip the cache, for decisions such as adding an agent to a crate.
  return async function verifyAgent(did, { fresh = false } = {}) {
    const hit = cache.get(did);
    if (!fresh && hit && hit.expires > now()) return hit.value;
    const pending = check(did).then(({ result, ttl }) => {
      cache.set(did, { value: Promise.resolve(result), expires: now() + ttl });
      return result;
    });
    cache.delete(did);
    cache.set(did, { value: pending, expires: Infinity });
    while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
    return pending;
  };
}

// Payload fields for a person: confirmed agents carry their verified
// principals; everyone else gets no agent field at all.
export const agentFields = verifyAgent => async did => {
  const result = await verifyAgent(did).catch(() => ({ agent: false }));
  return result.agent ? { agent: { principals: result.principals } } : {};
};

// True only when agentDid is a two-way verified ident.link agent of principalDid.
export const agentBinding = verifyAgent => async (principalDid, agentDid, options) => {
  const result = await verifyAgent(agentDid, options).catch(() => ({ agent: false }));
  return result.agent === true && result.principals.some(principal => principal.did === principalDid);
};

// The agents a person has endorsed in their own repo, kept only when each
// agent also declares them (two-way). Public reads; no session involved.
export function agentLister({ read = defaultRead, verifyAgent, limit = 20 }) {
  const bound = agentBinding(verifyAgent);
  return async function linkedAgents(principalDid) {
    if (!validDid(principalDid)) return [];
    const doc = await read(didDocumentUrl(principalDid));
    if (doc?.id !== principalDid) return [];
    const services = (Array.isArray(doc.service) ? doc.service : []).filter(({ id }) => id === '#atproto_pds' || id === principalDid + '#atproto_pds');
    if (services.length !== 1) return [];
    const url = new URL('/xrpc/com.atproto.repo.listRecords', new URL(services[0].serviceEndpoint).origin);
    url.search = new URLSearchParams({ repo: principalDid, collection, limit: '50' });
    const { records = [] } = await read(url);
    const candidates = [...new Set(records
      .map(row => ({ rkey: String(row.uri ?? '').split('/').pop(), agent: row.value?.agent }))
      .filter(({ rkey, agent }) => rkey === agent && validDid(agent) && agent !== principalDid)
      .map(({ agent }) => agent))].slice(0, limit);
    const checked = await Promise.all(candidates.map(async agent => (await bound(principalDid, agent)) ? agent : undefined));
    return checked.filter(Boolean);
  };
}
