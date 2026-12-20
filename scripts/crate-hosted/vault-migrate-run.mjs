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
// Record keys. A key is the first 64 bits of SHA-256 of a seed, as 13
// characters of 234567abcdefghijklmnopqrstuvwxyz (most significant first), so
// it is always a valid record key: the converter's own key function.
//   page:  seed = the Crate document's URI (the converter's page key)
//   block: seed = the Crate document's URI + '#block/' + the block's index in
//          the copied page (0 is the "originally by" line when there is one)
// A block's key does not depend on the document's revision, so a rerun after an
// edit finds the same keys present and verification reports the mismatch.

export const pageCollection = 'ink.fieldnotes.page';
export const blockCollection = 'ink.fieldnotes.block';
export const writeCollections = Object.freeze([pageCollection, blockCollection]);
export const createRecordPath = '/xrpc/com.atproto.space.createRecord';
export const skipReasons = Object.freeze(['hidden', 'outsideAuthor', 'unknownAuthor', 'unconverted']);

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
const pos = i => 'c' + digits[Math.floor(i / 3844)] + digits[Math.floor(i / 62) % 62] + digits[i % 62];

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

// The copy plan for one crate: which docs are skipped and why, and the records
// each copied doc becomes, with their final keys. Pure.
export function copyPlan({ converter, sha256, space, ownerDid, documents, authors, authorsValid, classifyDocument }) {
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
  const tryPlan = docs => { try { return converter.plan({ space, documents: docs }); } catch { return undefined; } };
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
      const attributed = doc.authorDid !== ownerDid;
      const shift = attributed ? 1 : 0;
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
      docs.push({ uri: doc.uri, records });
    }
  }
  skipped.unconverted = copied.length - docs.length;
  skippedDocs += skipped.unconverted;
  const keys = new Set();
  for (const { records } of docs) for (const r of records) {
    if (!keyPattern.test(r.rkey) || keys.has(r.collection + '/' + r.rkey)) throw new Error('record key');
    keys.add(r.collection + '/' + r.rkey);
  }
  return { docs, skipped, skippedDocs, pages: docs.length, blocks: docs.reduce((n, d) => n + d.records.length - 1, 0) };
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
// the vault reader for this vault (listRecords), or undefined. Returns counts.
export async function copyRun({
  grant, reader, ownerDid, skey, crateSpace, plan: buildPlan, fetchConfig, migrationReady, sha256,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), maxRetries = 5, maxWait = 60000, onProgress = () => {},
}) {
  const counts = {
    created: 0, alreadyPresent: 0, failed: 0, notAttempted: 0,
    skipped: Object.fromEntries(skipReasons.map(reason => [reason, 0])),
    verified: 0, mismatched: 0, unverified: 0, outcome: 'aborted',
  };
  let plan;
  try {
    const config = await fetchConfig();
    // counts itself is returned, so the finally's revoked is in it.
    if (!migrationReady(config) || !copyAllowed(config, crateSpace)) {
      counts.outcome = 'blocked';
      return counts;
    }
    plan = await buildPlan(config);
    counts.skipped = { ...plan.skipped };
    const session = await grant.session();
    if (!session) {
      counts.outcome = 'noGrant';
      return counts;
    }
    const writes = plan.docs.flatMap(doc => doc.records);
    counts.notAttempted = writes.length;
    // Sequential: one write in flight; a rate limit waits, then resumes.
    for (const record of writes) {
      let tries = 0;
      for (;;) {
        try {
          const result = await createOne({ session, ownerDid, skey, record });
          if (result === 'created') counts.created++; else counts.alreadyPresent++;
          counts.notAttempted--;
          break;
        } catch (error) {
          if (error?.retryAfter && tries < maxRetries) {
            tries++;
            await sleep(Math.min(maxWait, error.retryAfter * tries));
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
  }
  if (!plan || counts.created + counts.alreadyPresent === 0) return counts;
  return { ...counts, ...(await verifyCopy({ reader, plan, sha256, ownerDid, skey })) };
}

// Each copied doc's page and blocks, read back with the reader's grant and
// compared by content hash. A read that fails leaves every doc unverified.
export async function verifyCopy({ reader, plan, sha256, ownerDid, skey }) {
  const out = { verified: 0, mismatched: 0, unverified: 0 };
  let pages, blocks;
  try {
    if (!reader) throw new Error('no reader');
    if (reader.space !== vaultRef(ownerDid, skey)) throw new Error('another vault');
    pages = await reader.listRecords(reader.space, pageCollection);
    blocks = await reader.listRecords(reader.space, blockCollection);
    if (!Array.isArray(pages) || !Array.isArray(blocks)) throw new Error('read');
  } catch {
    return { ...out, unverified: plan.docs.length };
  }
  const byKey = new Map([...pages.map(r => [pageCollection + '/' + r.rkey, r.value]), ...blocks.map(r => [blockCollection + '/' + r.rkey, r.value])]);
  for (const doc of plan.docs) {
    const read = doc.records.map(r => ({ collection: r.collection, rkey: r.rkey, value: byKey.get(r.collection + '/' + r.rkey) }));
    if (read.some(r => r.value === undefined)) out.mismatched++;
    else if (contentHash(sha256, read) === contentHash(sha256, doc.records)) out.verified++;
    else out.mismatched++;
  }
  return out;
}

const outcomes = Object.freeze({
  written: 'Copy finished.',
  blocked: 'Copy is blocked until the exclusion and author lists are set and valid. Nothing was written.',
  noGrant: 'Copy access for this vault was missing or not exactly what Crate asked for. Nothing was written.',
  stopped: 'Copy stopped before it finished. Run it again to copy what is missing.',
  aborted: 'Copy did not start.',
});
export const outcomeText = outcome => outcomes[outcome] ?? outcomes.aborted;

// What the page shows: counts and category names only.
export function countRows(counts) {
  return [
    ['Created', counts.created], ['Already present', counts.alreadyPresent], ['Failed', counts.failed], ['Not attempted', counts.notAttempted],
    ['Skipped: hidden', counts.skipped.hidden], ['Skipped: outside author', counts.skipped.outsideAuthor],
    ['Skipped: unknown author', counts.skipped.unknownAuthor], ['Skipped: did not convert', counts.skipped.unconverted],
    ['Docs verified', counts.verified], ['Docs mismatched', counts.mismatched], ['Docs unverified', counts.unverified],
  ];
}
