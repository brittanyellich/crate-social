// Offline conversion only. One source Space per invocation, never a credential.
import MarkdownIt from 'markdown-it';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';

const md = new MarkdownIt({ html: false });
const page = 'ink.fieldnotes.page', block = 'ink.fieldnotes.block';
const alphabet = '234567abcdefghijklmnopqrstuvwxyz';
const digits = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const bytes = Buffer.byteLength;
const fail = () => { throw new Error('Invalid or ambiguous snapshot'); };

// Stable draft keys across reruns and renames. These are record keys, not
// timestamps. Revisions must be reconciled, never replayed on a live vault.
function key(seed) {
  let n = createHash('sha256').update(seed).digest().readBigUInt64BE();
  let id = '';
  for (let i = 0; i < 13; i++, n >>= 5n) id = alphabet[Number(n & 31n)] + id;
  return id;
}
function pos(i) {
  if (i >= 62 ** 3) fail();
  return 'c' + digits[Math.floor(i / 3844)] + digits[Math.floor(i / 62) % 62] + digits[i % 62];
}

function drafts(doc, ids, warnings) {
  const lines = doc.markdown.replace(/\r\n?/g, '\n').split('\n');
  const tokens = md.parse(doc.markdown, {});
  const out = [];
  for (const [i, token] of tokens.entries()) {
    if (token.level !== 0 || !token.map) continue;
    const source = lines.slice(...token.map).join('\n');
    const inline = tokens[i + 1];
    const heading = token.type === 'heading_open' && /^h[2-4]$/.test(token.tag);
    if (token.type === 'fence' && bytes(token.info) <= 64) {
      out.push({ kind: 'code', text: token.content.replace(/\n$/, ''), lang: token.info.trim() });
      continue;
    }
    if ((!heading && token.type !== 'paragraph_open') || inline?.type !== 'inline') {
      warnings.add('literal Markdown');
      out.push({ kind: 'paragraph', text: source });
      continue;
    }
    const facets = [], stack = [];
    let text = '', offset = 0, literal = false;
    const append = s => { text += s; offset += bytes(s); };
    const open = feature => stack.push({ feature, byteStart: offset });
    const close = () => {
      const { feature, byteStart } = stack.pop();
      if (offset > byteStart) facets.push({ index: { byteStart, byteEnd: offset }, features: [feature] });
    };
    for (const t of inline.children ?? []) {
      const feature = kind => ({ $type: 'ink.fieldnotes.facet#' + kind });
      if (t.type === 'text') append(t.content);
      else if (t.type === 'softbreak') append('\n');
      else if (t.type === 'code_inline') { open(feature('code')); append(t.content); close(); }
      else if (t.type === 'link_open') {
        const href = t.attrGet('href') ?? '';
        if (/^https?:\/\//i.test(href) && bytes(href) <= 2000) open({ ...feature('link'), uri: href });
        else {
          const target = !/[:?#%\\\\]/.test(href) && !href.startsWith('/') &&
            ids.get(posix.join(posix.dirname(doc.path), href));
          if (!target) { literal = true; break; }
          open({ ...feature('pageLink'), page: target });
          warnings.add('link label may follow page title');
        }
      } else if (['em_open', 'strong_open', 's_open'].includes(t.type)) {
        open(feature({ em_open: 'italic', strong_open: 'bold', s_open: 'strikethrough' }[t.type]));
      } else if (['em_close', 'strong_close', 's_close', 'link_close'].includes(t.type)) close();
      else { literal = true; break; }
    }
    if (literal || stack.length) {
      warnings.add('literal Markdown');
      out.push({ kind: 'paragraph', text: source });
    } else {
      facets.sort((a, b) => a.index.byteStart - b.index.byteStart || b.index.byteEnd - a.index.byteEnd);
      out.push({ kind: heading ? 'heading' + (Number(token.tag[1]) - 1) : 'paragraph', text,
        ...(facets.length ? { facets } : {}) });
    }
  }
  return out;
}

export function plan({ space, documents }) {
  if (typeof space !== 'string' || !/^at:space\/did:plc:[a-z2-7]{24}\/social\.crate\.experimental\.documents\/[\w-]{1,128}$/.test(space) ||
      !Array.isArray(documents) || !documents.length) fail();
  const paths = new Set(), ids = new Map(), keys = new Set();
  const allocate = seed => {
    const id = key(seed);
    if (keys.has(id)) fail();
    keys.add(id);
    return id;
  };
  for (const { uri, cid, authorDid, markdown, path, createdAt } of documents) {
    if (typeof authorDid !== 'string' || !/^did:plc:[a-z2-7]{24}$/.test(authorDid) ||
        typeof uri !== 'string' || !uri.startsWith(space + '/' + authorDid + '/social.crate.experimental.document/') ||
        uri.split('/').length !== 7 || !/^[234567abcdefghij][a-z2-7]{12}$/.test(uri.split('/')[6]) ||
        typeof cid !== 'string' || !/^bafy[a-z2-7]{55}$/.test(cid) ||
        typeof markdown !== 'string' || bytes(markdown) > 524288 ||
        typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt)) ||
        typeof path !== 'string' || bytes(path) > 512 || [...path].length > 300 || /[\\\x00-\x1f]/.test(path) ||
        path.split('/').some(s => !s.trim() || s === '.' || s === '..')) fail();
    const label = path.normalize().toLowerCase();
    if (paths.has(label)) fail();
    paths.add(label);
    ids.set(path, allocate(uri));
  }
  const records = [];
  const sources = documents.map(({ uri, cid, authorDid, markdown, path, createdAt }, i) => {
    const id = ids.get(path);
    const warnings = new Set();
    const add = (collection, rkey, fields) => records.push({ repo: authorDid, collection, rkey,
      value: { $type: collection, ...fields, clock: 1, updatedAt: createdAt } });
    add(page, id, { title: path, pos: pos(i), createdAt });
    const blocks = drafts({ markdown, path }, ids, warnings);
    if (markdown && !blocks.length) warnings.add('source only');
    blocks.forEach((draft, j) => {
      if (bytes(draft.text) > 100000 || draft.facets?.length > 2000) fail();
      add(block, allocate(uri + '/' + cid + '/' + j), { ...draft, page: id, pos: pos(j) });
    });
    return { uri, cid, authorDid, markdown, path, createdAt, page: id, warnings: [...warnings] };
  });
  return { space, sources, records };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) fail();
      chunks.push(chunk);
    }
    const result = plan(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks))));
    const detailed = process.argv.includes('--private-plan');
    if (detailed && process.stdout.isTTY) fail();
    console.log(JSON.stringify(detailed ? result : { pages: result.sources.length,
      blocks: result.records.length - result.sources.length,
      flagged: result.sources.filter(s => s.warnings.length).length }));
  } catch {
    console.error('Cannot convert this snapshot. Check size, source revisions, paths and private output destination.');
    process.exitCode = 1;
  }
}
