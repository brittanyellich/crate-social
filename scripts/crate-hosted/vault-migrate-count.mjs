// Counting for the FieldNotes migration preview, served at
// /app/vault-migrate-count.js. Pure: no imports, no network, no storage. It
// runs in the browser on documents the page already read, and returns counts,
// category names and (for display to the owner only) paths. Nothing here is
// logged or sent anywhere.

// SHA-256 of a string's UTF-8 bytes, synchronously, for the converter's
// record keys (fieldnotes-core.mjs). Matches node:crypto (see the tests).
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
export function sha256(text) {
  const data = new TextEncoder().encode(text);
  const length = Math.ceil((data.length + 9) / 64) * 64;
  const bytes = new Uint8Array(length);
  bytes.set(data);
  bytes[data.length] = 0x80;
  const view = new DataView(bytes.buffer);
  view.setUint32(length - 8, Math.floor(data.length / 0x20000000));
  view.setUint32(length - 4, (data.length * 8) >>> 0);
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let offset = 0; offset < length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = w[i - 16] + s0 + w[i - 7] + s1;
    }
    let [a, b, c, d, e, f, g, k] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (k + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      k = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += k;
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) outView.setUint32(i * 4, h[i]);
  return out;
}

// Warning categories, in display order. Each is counted per document.
export const warningCategories = Object.freeze([
  'tables', 'images', 'mentions', 'docLinks', 'linksAsText', 'otherAuthors', 'comments', 'folders', 'emptyFolders', 'unconverted',
]);
export const warningLabels = Object.freeze({
  tables: 'Tables (become Markdown code blocks)',
  images: 'Images or blob links (not copied; kept as Markdown text)',
  mentions: '@mentions (stay plain text)',
  docLinks: 'Links to other copied docs (become page links)',
  linksAsText: 'Links kept as text (target not copied or not a web link)',
  otherAuthors: 'In-org docs by someone else (become your pages)',
  comments: 'Comments (Crate stores none)',
  folders: 'Docs in folders (placed under folder pages)',
  emptyFolders: 'Empty folders (Crate has none)',
  unconverted: 'Docs the converter cannot read',
});
export const skipLabels = Object.freeze({
  hidden: 'Hidden from members',
  badPath: 'Folder path with an empty, . or .. segment',
  outsideAuthor: 'By an author outside your org',
  unknownAuthor: 'Author missing or unreadable',
});

const didPattern = /^did:plc:[a-z2-7]{24}$/;
const spacePattern = /^at:space\/did:plc:[a-z2-7]{24}\/social\.crate\.experimental\.documents\/[\w-]{1,128}$/;

// The document's own author, from its record URI (the repo it lives in),
// which must agree with the authorDid it was listed with. Undefined when
// either is missing, unparseable or they disagree. Never crate membership.
export function documentAuthor(space, doc) {
  const uri = doc?.uri;
  if (typeof space !== 'string' || typeof uri !== 'string' || !uri.startsWith(space + '/')) return undefined;
  const [repo, collection, rkey, ...rest] = uri.slice(space.length + 1).split('/');
  if (!didPattern.test(repo ?? '') || collection !== 'social.crate.experimental.document' || !rkey || rest.length) return undefined;
  return doc.authorDid === repo ? repo : undefined;
}

// The org-author rule the migration applies (M1 previews it; the copy step
// reuses it). Pure. Returns the reasons to skip a document; none means copy.
// Fails closed: an invalid or missing author list (authorsValid !== true or
// not an array of did:plc) leaves only the owner in-org; a missing or
// unparseable author, or an invalid owner, is always a skip.
export const validPath = path => typeof path === 'string' && path.split('/').every(s => s.trim() !== '' && s !== '.' && s !== '..');

export function classifyDocument({ space, doc, ownerDid, authors, authorsValid }) {
  const reasons = [];
  if (doc?.hidden !== false && doc?.hidden !== undefined) reasons.push('hidden');
  // A path with an empty, '.' or '..' segment would give a folder page with
  // no or a misleading title: the doc is skipped, never placed at the root.
  if (!validPath(doc?.path)) reasons.push('badPath');
  const author = documentAuthor(space, doc);
  const list = authorsValid === true && Array.isArray(authors) && authors.every(entry => typeof entry === 'string' && didPattern.test(entry)) ? authors : [];
  if (!author || typeof ownerDid !== 'string' || !didPattern.test(ownerDid)) reasons.push('unknownAuthor');
  else if (author !== ownerDid && !list.includes(author)) reasons.push('outsideAuthor');
  return reasons;
}

const mentionPattern = /(?:^|[^\w@/.])@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+/i;
const blobHref = /^(?:at|ipfs|blob):/i;
const spaceAuthority = space => typeof space === 'string' ? space.split('/')[1] : undefined;

function scan(md, markdown) {
  const found = { images: false, mentions: false };
  const walk = tokens => {
    for (const token of tokens ?? []) {
      if (token.type === 'image') found.images = true;
      if (token.type === 'link_open' && blobHref.test(token.attrGet('href') ?? '')) found.images = true;
      if (token.type === 'text' && mentionPattern.test(token.content)) found.mentions = true;
      walk(token.children);
    }
  };
  walk(md.parse(markdown, {}));
  return found;
}

// The "Originally by" blocks the copy adds before a doc's own blocks: one
// for any copied doc not by the owner. The preview and the copy plan both use
// this, so their block counts agree.
export const attributionBlocks = (doc, ownerDid) => (doc.authorDid !== ownerDid ? 1 : 0);

// One crate's preview. `documents` are { uri, cid, authorDid, authorHandle,
// path, createdAt, markdown, hidden }; each is classified by
// classifyDocument. `profiles` maps author DIDs to the
// profile operation's answer (agents carry agent.principals). `authors` is the
// configured in-org list, with authorsValid from migration-config.mjs.
export function previewCrate({ converter, md, space, ownerDid, documents, authors, authorsValid, profiles = new Map(), richBlocks = false }) {
  const skipped = { hidden: 0, badPath: 0, outsideAuthor: 0, unknownAuthor: 0 };
  let skippedDocs = 0;
  const copied = [];
  const rows = [];
  for (const doc of documents) {
    const reasons = classifyDocument({ space, doc, ownerDid, authors, authorsValid });
    for (const reason of reasons) skipped[reason]++;
    if (reasons.length) {
      skippedDocs++;
      rows.push({ path: doc.path, skipped: reasons, warnings: [] });
    } else copied.push(doc);
  }
  const warnings = Object.fromEntries(warningCategories.map(name => [name, 0]));
  let attributed = 0, pages = 0, blocks = 0, clean = 0;
  const folderSet = new Set();
  const results = new Map();
  // The whole crate in one plan, so links between docs resolve; if the
  // converter refuses it, each doc on its own, to find which it cannot read.
  const tryPlan = docs => { try { return converter.plan({ space, documents: docs, ...(richBlocks ? { richBlocks } : {}) }); } catch { return undefined; } };
  const kinds = {};
  if (copied.length) {
    const whole = tryPlan(copied);
    const plans = whole ? [whole] : copied.map(doc => tryPlan([doc])).filter(Boolean);
    for (const plan of plans) {
      for (const source of plan.sources) {
        const own = plan.records.filter(record => record.collection === 'ink.fieldnotes.block' && record.value.page === source.page);
        results.set(source.uri, { warnings: source.warnings, blocks: own.length, kinds: own.map(record => record.value.kind) });
      }
    }
  }
  for (const doc of copied) {
    const result = results.get(doc.uri);
    const found = [];
    if (!result) found.push('unconverted');
    else {
      pages++;
      blocks += result.blocks + attributionBlocks(doc, ownerDid);
      for (const kind of result.kinds) kinds[kind] = (kinds[kind] ?? 0) + 1;
      if (attributionBlocks(doc, ownerDid)) kinds.paragraph = (kinds.paragraph ?? 0) + attributionBlocks(doc, ownerDid);
      // Every folder above a copied doc becomes one page (the copy run's
      // folderPaths); folders whose docs are all skipped get none.
      const parts = typeof doc.path === 'string' ? doc.path.split('/').slice(0, -1) : [];
      parts.forEach((_, i) => folderSet.add(parts.slice(0, i + 1).join('/')));
      if (!result.warnings.length) clean++;
      if (result.warnings.includes('table kept as Markdown')) found.push('tables');
      if (result.warnings.includes('link label may follow page title')) found.push('docLinks');
      if (result.warnings.includes('unresolved link kept as text')) found.push('linksAsText');
    }
    const seen = typeof doc.markdown === 'string' ? scan(md, doc.markdown) : {};
    if (seen.images) found.push('images');
    if (seen.mentions) found.push('mentions');
    if (doc.authorDid !== ownerDid) {
      found.push('otherAuthors');
      // Any verified agent on the approved author list is in-org, whoever its
      // principal is, so its docs get the "originally by @handle" line.
      if (profiles.get(doc.authorDid)?.agent?.principals?.length) attributed++;
    }
    if (typeof doc.path === 'string' && doc.path.includes('/')) found.push('folders');
    for (const name of found) warnings[name]++;
    rows.push({ path: doc.path, skipped: [], warnings: warningCategories.filter(name => found.includes(name)) });
  }
  return {
    docs: documents.length,
    empty: documents.length === 0,
    toCopy: copied.length,
    skippedDocs,
    skipped,
    attributed,
    folderPages: folderSet.size,
    // Doc pages and folder pages, as the Review line counts them.
    pages: pages + folderSet.size,
    blocks,
    // Blocks by kind, most first; they add up to blocks.
    kinds: Object.entries(kinds).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)),
    richBlocks,
    clean,
    warnings,
    showPaths: spaceAuthority(space) === ownerDid,
    rows,
  };
}

// The guard the copy step (M3) must pass before it writes anything: true only
// when the exclusion list is set, valid and non-empty, and the author list is
// valid. Unset, empty or invalid exclusions block the copy, so a crate meant
// to be excluded can never be migrated by a bad or missing secret.
export function migrationReady(config) {
  const all = (list, pattern) => Array.isArray(list) && list.every(entry => typeof entry === 'string' && pattern.test(entry));
  return config?.exclusionsValid === true && config.authorsValid === true &&
    all(config.excludedCrates, spacePattern) && config.excludedCrates.length > 0 && all(config.authors, didPattern);
}

// Which crates the preview covers: every crate the viewer can write (owned,
// or shared with write access), never a FieldNotes vault, minus the
// configured exclusions (by space ref). Excluded crates are listed apart.
export function migratableCrates(crates, excludedCrates = []) {
  const excluded = new Set(excludedCrates);
  const writable = (crates ?? []).filter(crate => crate && crate.mode !== 'vault' && typeof crate.space === 'string' &&
    (crate.mode === 'owned' || crate.write === true));
  return {
    included: writable.filter(crate => !excluded.has(crate.space)),
    excluded: writable.filter(crate => excluded.has(crate.space)),
  };
}

// The default target vault for a crate: the one whose name matches the
// crate's (trimmed, case-insensitive), only when exactly one does.
export function defaultVault(crateName, vaults) {
  const name = String(crateName ?? '').trim().toLowerCase();
  const matches = (vaults ?? []).filter(vault => String(vault.name ?? '').trim().toLowerCase() === name);
  return matches.length === 1 ? matches[0].ref : undefined;
}

// The converter build a preview or copy used, for the result text the owner
// keeps: a later check re-plans with this version. Short hex or "local";
// anything else, or no config, is "unknown".
export const converterText = config => 'Converter ' +
  (typeof config?.converter === 'string' && /^(?:[0-9a-f]{7,40}|local)$/.test(config.converter) ? config.converter : 'unknown') + '.';
