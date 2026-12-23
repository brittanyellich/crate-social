// The FieldNotes migration's copy run (M3), served at /app/vault-migrate-run.js
// and run on the vault reader page. No imports: the converter, SHA-256 and the
// sessions are passed in. Everything happens in this browser; document content
// goes only to the owner's PDS, as create-only writes under the M2 grant.
//
// One crate into one vault per run:
//   1. re-fetch the configuration; migrationReady or no writes at all
//   2. re-list the crate, classify every doc (classifyDocument), skip hidden,
//      outside-author and unknown-author docs
//   3. convert with fieldnotes-core, as the preview does
//   4. deterministic record keys (below), so a rerun only adds what is missing
//   5. com.atproto.space.createRecord only, page and block only, in the
//      granted vault, repo = owner; "already exists" counts as present and is
//      never followed by any other write
//   6. revoke the write grant in a finally, before verifying
//   7. verify with the reader's (read-only) grant through listRecords
//   8. report counts and category names only
//
// A sign-out aborts `signal`: it is checked before every write, no wait
// outlives it, and the run ends as 'signedOut', never as finished. A write
// already sent cannot be taken back, so it is waited for, not retried.
//
// Record keys. A key is the first 64 bits of SHA-256 of a seed, as 13
// characters of 234567abcdefghijklmnopqrstuvwxyz (most significant first), so
// it is always a valid record key: the converter's own key function.
//   page:  seed = the Crate document's URI (the converter's page key)
//   block: seed = the Crate document's URI + '#block/' + the block's index in
//          the copied page (0 is the "originally by" line when there is one)
//   folder: seed = the crate's space ref + '#folder/' + the folder's path
// A block's key does not depend on the document's revision, so a rerun after an
// edit finds the same keys present and verification reports the mismatch.
//
// Folders. Crate keeps folders only as path segments, so each folder holding a
// copied doc (and every folder above it) becomes a page with no blocks; the
// FieldNotes lexicon does not require any. A doc's page, or a folder's, sits
// under its folder page through `parent` (left out at the top level). A folder
// whose docs are all skipped gets no page. Siblings under one parent, folders
// and docs together, are ordered by title (case-insensitive, then exact
// title, then record key), with `pos` = 'c' + three base-62 digits: the
// converter's own positions, which sort as ASCII strings.

export const pageCollection = 'ink.fieldnotes.page';
export const blockCollection = 'ink.fieldnotes.block';
export const writeCollections = Object.freeze([pageCollection, blockCollection]);
export const createRecordPath = '/xrpc/com.atproto.space.createRecord';
export const skipReasons = Object.freeze(['hidden', 'badPath', 'outsideAuthor', 'unknownAuthor', 'unconverted']);

const alphabet = '234567abcdefghijklmnopqrstuvwxyz';
const digits = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const didPattern = /^did:plc:[a-z2-7]{24}$/;
const handlePattern = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const keyPattern = /^[2-7a-z]{13}$/;

export function recordKey(sha256, seed) {
  const digest = sha256(seed);
  let n = 0n;
  for (let i = 0; i < 8; i++) n = (n << 8n) | BigInt(digest[i]);
  let id = '';
  for (let i = 0; i < 13; i++, n >>= 5n) id = alphabet[Number(n & 31n)] + id;
  return id;
}
export const pageKey = (sha256, uri) => recordKey(sha256, uri);
export const blockKey = (sha256, uri, index) => recordKey(sha256, uri + '#block/' + index);
export const folderKey = (sha256, space, path) => recordKey(sha256, space + '#folder/' + path);
export function pos(i) {
  if (!Number.isInteger(i) || i < 0 || i >= 62 ** 3) throw new Error('position');
  return 'c' + digits[Math.floor(i / 3844)] + digits[Math.floor(i / 62) % 62] + digits[i % 62];
}
// The folder paths above a doc path, shallowest first: 'a/b/c.md' gives
// ['a', 'a/b'].
export function folderPaths(path) {
  const all = typeof path === 'string' ? path.split('/') : [''];
  if (all.some(s => s.trim() === '' || s === '.' || s === '..')) throw new Error('path');
  const parts = all.slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}
// Digit runs compare as numbers, so "2" sorts before "10": by length with
// leading zeros dropped, then digit by digit, so no run can overflow. One pass,
// no regex and no locale. Equal under this, the order below decides.
export function naturalCompare(x, y) {
  const digit = c => c >= 48 && c <= 57;
  let i = 0, j = 0;
  while (i < x.length && j < y.length) {
    const a = x.charCodeAt(i), b = y.charCodeAt(j);
    if (digit(a) && digit(b)) {
      let si = i, sj = j;
      while (si < x.length && x.charCodeAt(si) === 48) si++;
      while (sj < y.length && y.charCodeAt(sj) === 48) sj++;
      let ei = si, ej = sj;
      while (ei < x.length && digit(x.charCodeAt(ei))) ei++;
      while (ej < y.length && digit(y.charCodeAt(ej))) ej++;
      if (ei - si !== ej - sj) return ei - si < ej - sj ? -1 : 1;
      for (let k = 0; k < ei - si; k++) {
        const d = x.charCodeAt(si + k) - y.charCodeAt(sj + k);
        if (d) return d < 0 ? -1 : 1;
      }
      i = ei;
      j = ej;
    } else {
      if (a !== b) return a < b ? -1 : 1;
      i++;
      j++;
    }
  }
  return i < x.length ? 1 : j < y.length ? -1 : 0;
}

export const byTitle = (a, b) => {
  const x = a.title.toLowerCase(), y = b.title.toLowerCase();
  const n = naturalCompare(x, y);
  if (n) return n;
  if (x !== y) return x < y ? -1 : 1;
  if (a.title !== b.title) return a.title < b.title ? -1 : 1;
  return a.rkey < b.rkey ? -1 : a.rkey > b.rkey ? 1 : 0;
};

// The attribution line for a doc by someone else in the org: a handle the
// Crate server resolved, never a DID; without one, no name at all.
export function attributionText(handle) {
  return typeof handle === 'string' && handlePattern.test(handle) && !handle.startsWith('did')
    ? 'Originally by @' + handle.toLowerCase() + ' in Crate.'
    : 'Originally by another member of your org in Crate.';
}

// Every write the run may make: create, page or block, this vault, this repo.
export function vaultRef(ownerDid, skey) {
  return 'at:space/' + ownerDid + '/ink.fieldnotes.vault/' + skey;
}

// The copy plan for one crate (classifyDocument skips bad paths first): which docs are skipped and why, and the records
// each copied doc becomes, with their final keys. Pure.
export function copyPlan({ converter, sha256, space, ownerDid, documents, authors, authorsValid, classifyDocument, attributionBlocks, richBlocks = false }) {
  if (!didPattern.test(ownerDid ?? '')) throw new TypeError('owner');
  const skipped = Object.fromEntries(skipReasons.map(reason => [reason, 0]));
  const copied = [];
  let skippedDocs = 0;
  for (const doc of documents) {
    const reasons = classifyDocument({ space, doc, ownerDid, authors, authorsValid });
    if (reasons.length) {
      skippedDocs++;
      for (const reason of reasons) skipped[reason]++;
    } else copied.push(doc);
  }
  const tryPlan = docs => { try { return converter.plan({ space, documents: docs, ...(richBlocks ? { richBlocks } : {}) }); } catch { return undefined; } };
  const plans = [];
  if (copied.length) {
    const whole = tryPlan(copied);
    if (whole) plans.push(whole);
    else for (const doc of copied) { const one = tryPlan([doc]); if (one) plans.push(one); }
  }
  const docs = [];
  for (const plan of plans) {
    // The converter's block keys (they include the revision) become ours, in
    // page links too.
    const renamed = new Map();
    const perDoc = [];
    for (const source of plan.sources) {
      const doc = copied.find(d => d.uri === source.uri);
      if (!doc) continue;
      const page = plan.records.find(r => r.collection === pageCollection && r.rkey === source.page);
      if (!page || page.rkey !== pageKey(sha256, doc.uri)) throw new Error('page key');
      const drafts = plan.records.filter(r => r.collection === blockCollection && r.value.page === source.page)
        .sort((a, b) => (a.value.pos < b.value.pos ? -1 : 1));
      const shift = attributionBlocks(doc, ownerDid);
      const attributed = shift > 0;
      drafts.forEach((draft, j) => renamed.set(draft.rkey, blockKey(sha256, doc.uri, j + shift)));
      perDoc.push({ doc, page, drafts, attributed });
    }
    const rename = value => {
      if (!Array.isArray(value.facets)) return value;
      return { ...value, facets: value.facets.map(facet => ({ ...facet, features: (facet.features ?? []).map(feature =>
        typeof feature?.block === 'string' && renamed.has(feature.block) ? { ...feature, block: renamed.get(feature.block) } : feature) })) };
    };
    for (const { doc, page, drafts, attributed } of perDoc) {
      const records = [{ collection: pageCollection, rkey: page.rkey, value: page.value }];
      const blocks = drafts.map(draft => rename(draft.value));
      if (attributed) {
        blocks.unshift({ $type: blockCollection, kind: 'paragraph', text: attributionText(doc.authorHandle), page: page.rkey, clock: 1, updatedAt: page.value.updatedAt });
      }
      blocks.forEach((value, j) => {
        const { pos: _old, ...rest } = value;
        records.push({ collection: blockCollection, rkey: blockKey(sha256, doc.uri, j), value: { ...rest, pos: pos(j) } });
      });
      docs.push({ uri: doc.uri, path: doc.path, records });
    }
  }
  skipped.unconverted = copied.length - docs.length;
  skippedDocs += skipped.unconverted;
  // Folder pages, only for folders above a doc that is actually written.
  const folderMap = new Map();
  for (const d of docs) {
    const createdAt = d.records[0].value.createdAt;
    for (const path of folderPaths(d.path)) {
      const known = folderMap.get(path);
      if (known) { if (createdAt < known.createdAt) known.createdAt = createdAt; continue; }
      folderMap.set(path, { path, createdAt, rkey: folderKey(sha256, space, path) });
    }
  }
  const parentOf = path => {
    const above = folderPaths(path).at(-1);
    return above === undefined ? undefined : folderMap.get(above).rkey;
  };
  const siblings = new Map();
  const place = (parent, item) => { const list = siblings.get(parent ?? '') ?? []; list.push(item); siblings.set(parent ?? '', list); };
  const folders = [...folderMap.values()].map(f => {
    const parent = parentOf(f.path);
    const value = { $type: pageCollection, title: f.path.split('/').at(-1), createdAt: f.createdAt, clock: 1, updatedAt: f.createdAt };
    const item = { path: f.path, depth: f.path.split('/').length, records: [{ collection: pageCollection, rkey: f.rkey, value }] };
    place(parent, { title: value.title, rkey: f.rkey, set: p => { item.records[0].value = { ...value, ...(parent ? { parent } : {}), pos: p }; } });
    return item;
  });
  for (const d of docs) {
    const parent = parentOf(d.path);
    const { pos: _old, parent: _none, ...value } = d.records[0].value;
    place(parent, { title: value.title, rkey: d.records[0].rkey, set: p => { d.records[0] = { ...d.records[0], value: { ...value, ...(parent ? { parent } : {}), pos: p } }; } });
  }
  for (const list of siblings.values()) list.sort(byTitle).forEach((item, i) => item.set(pos(i)));
  // Parents before children: shallowest folders first, then docs.
  folders.sort((a, b) => a.depth - b.depth || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const keys = new Set();
  for (const { records } of [...folders, ...docs]) for (const r of records) {
    if (!keyPattern.test(r.rkey) || keys.has(r.collection + '/' + r.rkey)) throw new Error('record key');
    keys.add(r.collection + '/' + r.rkey);
  }
  return { folders, docs, skipped, skippedDocs, folderPages: folders.length, pages: docs.length + folders.length, blocks: docs.reduce((n, d) => n + d.records.length - 1, 0) };
}

// Sorted-key JSON, for comparing what was written with what reads back.
export function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}
const hex = bytes => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
export const contentHash = (sha256, records) =>
  hex(sha256(records.map(r => r.collection + '/' + r.rkey + '=' + canonicalJson(r.value)).join('\n')));

// The crate is still allowed by the configuration fetched for this run: a
// crate excluded since the preview is never read or written.
export const copyAllowed = (config, crateSpace) => typeof crateSpace === 'string' && config?.exclusionsValid === true &&
  Array.isArray(config.excludedCrates) && !config.excludedCrates.includes(crateSpace);

// One create. Resolves to 'created' or 'present'; anything else throws, with
// `retryAfter` (ms) when the PDS asked to slow down.
export async function createOne({ session, ownerDid, skey, record }) {
  if (!writeCollections.includes(record.collection) || !keyPattern.test(record.rkey) || record.value?.$type !== record.collection) {
    throw new Error('refused write');
  }
  const body = { repo: ownerDid, space: vaultRef(ownerDid, skey), collection: record.collection, rkey: record.rkey, record: record.value };
  const response = await session.fetchHandler(createRecordPath, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (response.ok) return 'created';
  let error;
  try { error = (await response.json())?.error; } catch {}
  if (response.status === 400 && error === 'RecordAlreadyExists') return 'present';
  const retry = Number(response.headers?.get?.('retry-after'));
  throw Object.assign(new Error('write failed'), {
    status: response.status,
    retryAfter: response.status === 429 || response.status === 503 ? (Number.isFinite(retry) && retry > 0 ? retry * 1000 : 2000) : undefined,
  });
}

// The run itself. `grant` is the M2 grant (session(), revoke()); `reader` is
// the vault reader for this vault (listRecords), or undefined. `signal` aborts
// at sign-out. Returns counts.
export async function copyRun({
  grant, reader, ownerDid, skey, crateSpace, plan: buildPlan, fetchConfig, migrationReady, sha256,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), maxRetries = 5, maxWait = 60000, onProgress = () => {},
  signal = new AbortController().signal,
}) {
  const counts = {
    created: 0, alreadyPresent: 0, failed: 0, notAttempted: 0,
    skipped: Object.fromEntries(skipReasons.map(reason => [reason, 0])),
    verified: 0, mismatched: 0, unverified: 0, foldersVerified: 0, foldersMismatched: 0, foldersUnverified: 0, outcome: 'aborted',
  };
  const aborted = new Promise((_, reject) => {
    const stop = () => reject(new Error('signed out'));
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
  aborted.catch(() => {});
  const orSignOut = async work => {
    signal.throwIfAborted();
    const result = await Promise.race([work(), aborted]);
    signal.throwIfAborted();
    return result;
  };
  let plan;
  try {
    const config = await orSignOut(fetchConfig);
    // counts itself is returned, so the finally's revoked is in it.
    if (!migrationReady(config) || !copyAllowed(config, crateSpace)) {
      counts.outcome = 'blocked';
      return counts;
    }
    plan = await orSignOut(() => buildPlan(config));
    counts.skipped = { ...plan.skipped };
    const session = await orSignOut(() => grant.session());
    if (!session) {
      counts.outcome = 'noGrant';
      return counts;
    }
    const writes = [...(plan.folders ?? []), ...plan.docs].flatMap(item => item.records);
    counts.notAttempted = writes.length;
    // Sequential: one write in flight; a rate limit waits, then resumes.
    for (const record of writes) {
      let tries = 0;
      for (;;) {
        signal.throwIfAborted();
        try {
          const result = await createOne({ session, ownerDid, skey, record });
          if (result === 'created') counts.created++; else counts.alreadyPresent++;
          counts.notAttempted--;
          break;
        } catch (error) {
          if (error?.retryAfter && tries < maxRetries) {
            tries++;
            await orSignOut(() => sleep(Math.min(maxWait, error.retryAfter * tries)));
            continue;
          }
          counts.failed++;
          counts.notAttempted--;
          throw error;
        }
      }
      onProgress({ created: counts.created, alreadyPresent: counts.alreadyPresent, total: writes.length });
    }
    counts.outcome = 'written';
  } catch {
    if (counts.outcome !== 'written') counts.outcome = 'stopped';
  } finally {
    // Whatever happened: the write grant ends here, before any verification.
    try { counts.revoked = (await grant.revoke()) === true; } catch { counts.revoked = false; }
    if (signal.aborted) counts.outcome = 'signedOut';
  }
  if (!plan || counts.created + counts.alreadyPresent === 0) return counts;
  const unread = { unverified: plan.docs.length, foldersUnverified: (plan.folders ?? []).length };
  // The reader is closed at sign-out, so nothing can be read back.
  if (signal.aborted) return { ...counts, ...unread };
  try {
    return { ...counts, ...(await orSignOut(() => verifyCopy({ reader, plan, sha256, ownerDid, skey }))) };
  } catch {
    return { ...counts, ...unread, ...(signal.aborted && { outcome: 'signedOut' }) };
  }
}

// Each copied doc's page and blocks, read back with the reader's grant and
// compared by content hash. A read that fails leaves every doc unverified.
export async function verifyCopy({ reader, plan, sha256, ownerDid, skey }) {
  const out = { verified: 0, mismatched: 0, unverified: 0, foldersVerified: 0, foldersMismatched: 0, foldersUnverified: 0 };
  const folders = plan.folders ?? [];
  let pages, blocks;
  try {
    if (!reader) throw new Error('no reader');
    if (reader.space !== vaultRef(ownerDid, skey)) throw new Error('another vault');
    pages = await reader.listRecords(reader.space, pageCollection);
    blocks = await reader.listRecords(reader.space, blockCollection);
    if (!Array.isArray(pages) || !Array.isArray(blocks)) throw new Error('read');
  } catch {
    return { ...out, unverified: plan.docs.length, foldersUnverified: folders.length };
  }
  const byKey = new Map([...pages.map(r => [pageCollection + '/' + r.rkey, r.value]), ...blocks.map(r => [blockCollection + '/' + r.rkey, r.value])]);
  const matches = item => {
    const read = item.records.map(r => ({ collection: r.collection, rkey: r.rkey, value: byKey.get(r.collection + '/' + r.rkey) }));
    return !read.some(r => r.value === undefined) && contentHash(sha256, read) === contentHash(sha256, item.records);
  };
  for (const folder of folders) { if (matches(folder)) out.foldersVerified++; else out.foldersMismatched++; }
  for (const doc of plan.docs) { if (matches(doc)) out.verified++; else out.mismatched++; }
  return out;
}

const outcomes = Object.freeze({
  written: 'Copy finished.',
  blocked: 'Copy is blocked until the exclusion and author lists are set and valid. Nothing was written.',
  noGrant: 'Copy access for this vault was missing or not exactly what Crate asked for. Nothing was written.',
  stopped: 'Copy stopped before it finished. Run it again to copy what is missing.',
  signedOut: 'Copy stopped because you signed out. One write may still land.',
  aborted: 'Copy did not start.',
});
export const outcomeText = outcome => outcomes[outcome] ?? outcomes.aborted;

// What the page shows: counts and category names only.
export function countRows(counts) {
  return [
    ['Created', counts.created], ['Already present', counts.alreadyPresent], ['Failed', counts.failed], ['Not attempted', counts.notAttempted],
    ['Skipped: hidden', counts.skipped.hidden], ['Skipped: outside author', counts.skipped.outsideAuthor],
    ['Skipped: bad folder path', counts.skipped.badPath], ['Skipped: unknown author', counts.skipped.unknownAuthor], ['Skipped: did not convert', counts.skipped.unconverted],
    ['Docs verified', counts.verified], ['Docs mismatched', counts.mismatched], ['Docs unverified', counts.unverified],
    ['Folder pages verified', counts.foldersVerified], ['Folder pages mismatched', counts.foldersMismatched],
    ['Folder pages unverified', counts.foldersUnverified],
  ];
}
