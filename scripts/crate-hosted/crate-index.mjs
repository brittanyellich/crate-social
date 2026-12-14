import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

// Server-side per-crate index (docs/design/crate-index.md). Everything that
// leaves this process for the CrateIndex Durable Object is ciphertext or a
// keyed hash: the key never leaves the container.

const tokenBytes = 16;
const maxTermsPerDocument = 4000;

// Fails closed: the index is used only when the flag is on and the key is a
// valid 32-byte value. Anything else leaves every path on the live scan.
export function indexSettings(env = process.env, log = console.error) {
  if (env.CRATE_INDEX_ENABLED !== 'true') return { enabled: false };
  const key = Buffer.from(env.CRATE_INDEX_KEY ?? '', 'base64');
  if (key.length !== 32) {
    log('Crate index disabled: CRATE_INDEX_KEY is missing or not 32 bytes of base64.');
    return { enabled: false, reason: 'key' };
  }
  if (!env.CRATE_INDEX_URL) {
    log('Crate index disabled: no index bridge URL.');
    return { enabled: false, reason: 'url' };
  }
  return { enabled: true, key, url: env.CRATE_INDEX_URL };
}

// Per-crate keys: a leaked object reveals nothing about other crates, and the
// same word hashes differently in each crate.
export function crateKeys(master, space) {
  if (!Buffer.isBuffer(master) || master.length !== 32) throw new Error('Expected a 32-byte index key');
  const derive = info => Buffer.from(hkdfSync('sha256', master, Buffer.from(space), Buffer.from(info), 32));
  const seal = derive('crate-index/v1/seal');
  const search = derive('crate-index/v1/search');
  const aad = (repo, rkey) => Buffer.from(JSON.stringify([space, repo, rkey]));
  return {
    // Stored in the object; a different key (rotation) wipes and rebuilds it.
    check: createHmac('sha256', search).update('crate-index/v1/check').digest().subarray(0, tokenBytes).toString('base64'),
    token: term => createHmac('sha256', search).update(term).digest().subarray(0, tokenBytes).toString('base64'),
    seal(repo, rkey, value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', seal, iv);
      cipher.setAAD(aad(repo, rkey));
      const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
    },
    open(repo, rkey, sealed) {
      const bytes = Buffer.from(sealed, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', seal, bytes.subarray(0, 12));
      decipher.setAAD(aad(repo, rkey));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]));
    },
  };
}

// NFKC, lowercase, split on anything that isn't a letter or digit, drop
// tokens under 2 characters.
export function tokenize(text) {
  return String(text).normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(token => [...token].length >= 2);
}

// Each token, plus its 3..12-character prefixes, so `plan` finds `planning`.
export function termCounts(text) {
  const counts = new Map();
  const add = term => counts.set(term, (counts.get(term) ?? 0) + 1);
  for (const token of tokenize(text)) {
    const chars = [...token];
    add(token);
    for (let length = 3; length <= Math.min(12, chars.length - 1); length++) add(chars.slice(0, length).join(''));
  }
  return counts;
}

// The blind index rows for one document: [token, field (0 path, 1 body), hits].
export function documentTerms(keys, path, markdown) {
  const rows = [];
  for (const [field, text] of [[0, path], [1, markdown]]) {
    for (const [term, hits] of termCounts(text)) rows.push([keys.token(term), field, hits]);
  }
  return rows.slice(0, maxTermsPerDocument);
}

export function queryTokens(keys, query) {
  return [...new Set(tokenize(query))].slice(0, 16).map(keys.token);
}

// Talks to the CrateIndex Durable Object through the Worker outbound intercept.
export function remoteIndex(base, fetchImpl = fetch) {
  return async function call(op, body) {
    const response = await fetchImpl(base.replace(/\/$/, '') + '/v1/' + op, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) throw Object.assign(new Error('Crate index ' + op + ' failed with ' + response.status), { status: response.status });
    return response.json();
  };
}
