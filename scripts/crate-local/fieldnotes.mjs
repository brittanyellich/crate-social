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

const headingKind = { h1: 'heading1', h2: 'heading1', h3: 'heading2', h4: 'heading3', h5: 'heading3', h6: 'heading3' };
const feature = kind => ({ $type: 'ink.fieldnotes.facet#' + kind });

// Same rule as the app's link resolution (web/crate-local/doc-links.js):
// percent-decode the file part, and treat schemes, malformed escapes, "?",
// backslashes and absolute paths as unresolvable.
export function localPath(current, file) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(file) || file.startsWith('//')) return undefined;
  let name;
  try { name = decodeURIComponent(file); } catch { return undefined; }
  if (/[?\\]/.test(name) || name.startsWith('/')) return undefined;
  return posix.join(posix.dirname(current), name);
}

// Rich text for one inline run, or null when it needs the exact source.
// Links that cannot become facets keep their words and show the target.
function richText(inline, doc, ids, warnings) {
  const facets = [], stack = [];
  let text = '', offset = 0;
  const append = s => { text += s; offset += bytes(s); };
  const open = f => stack.push({ feature: f, byteStart: offset });
  const close = () => {
    const { feature: f, byteStart, href, suffix } = stack.pop();
    if (href !== undefined) {
      const label = Buffer.from(text).subarray(byteStart).toString();
      if (!label) append(href);
      else if (href && label !== href) append(' (' + href + ')');
      return;
    }
    if (offset > byteStart) facets.push({ index: { byteStart, byteEnd: offset }, features: [f] });
    if (suffix) append(' (' + suffix + ')');
  };
  for (const t of inline.children ?? []) {
    if (t.type === 'text') append(t.content);
    else if (t.type === 'softbreak' || t.type === 'hardbreak') append('\n');
    else if (t.type === 'code_inline') { open(feature('code')); append(t.content); close(); }
    else if (t.type === 'link_open') {
      const href = t.attrGet('href') ?? '';
      if (/^https?:\/\//i.test(href) && bytes(href) <= 2000) { open({ ...feature('link'), uri: href }); continue; }
      const [file, anchor] = href.split(/#(.*)/s);
      const target = !file ? anchor !== undefined && ids.get(doc.path)
        : ids.get(localPath(doc.path, file));
      if (target) {
        stack.push({ feature: { ...feature('pageLink'), page: target }, byteStart: offset,
          ...(anchor !== undefined ? { suffix: href } : {}) });
        warnings.add('link label may follow page title');
        if (anchor !== undefined) warnings.add('link anchor kept as text');
      } else {
        stack.push({ byteStart: offset, href });
        warnings.add('unresolved link kept as text');
      }
    } else if (['em_open', 'strong_open', 's_open'].includes(t.type)) {
      open(feature({ em_open: 'italic', strong_open: 'bold', s_open: 'strikethrough' }[t.type]));
    } else if (['em_close', 'strong_close', 's_close', 'link_close'].includes(t.type)) close();
    else return null;
  }
  if (stack.length) return null;
  facets.sort((a, b) => a.index.byteStart - b.index.byteStart || b.index.byteEnd - a.index.byteEnd);
  return { text, ...(facets.length ? { facets } : {}) };
}

// Index of the token closing the one opened at i.
function closing(tokens, i) {
  let depth = 0;
  for (let j = i; j < tokens.length; j++) {
    depth += tokens[j].nesting;
    if (depth === 0) return j;
  }
  fail();
}

function drafts(doc, ids, warnings) {
  const lines = doc.markdown.split(/(?<=\r\n|\r(?!\n)|\n)/);
  const tokens = md.parse(doc.markdown, {});
  const out = [];
  let title;
  const source = token => lines.slice(...token.map).join('').replace(/(?:\r\n?|\n)+$/, '');
  const literal = (token, label) => {
    warnings.add(label ?? 'literal Markdown');
    out.push(label ? { kind: 'code', text: source(token), lang: 'markdown' } : { kind: 'paragraph', text: source(token) });
  };
  const rich = (kind, inline, token, extra = {}) => {
    const r = richText(inline, doc, ids, warnings);
    if (r) out.push({ kind, ...r, ...extra });
    else literal(token);
  };
  // A list becomes one block per item, nested with indent. Anything other
  // than a paragraph and nested lists inside an item keeps the whole list.
  const listBlocks = (start, end, depth, ordered, acc) => {
    for (let i = start + 1; i < end; i++) {
      const item = tokens[i];
      if (item.type !== 'list_item_open') return false;
      const stop = closing(tokens, i);
      let j = i + 1, seen = false;
      while (j < stop) {
        const t = tokens[j];
        if (t.type === 'paragraph_open' && !seen) {
          seen = true;
          let r = richText(tokens[j + 1], doc, ids, warnings);
          if (!r) return false;
          let kind = ordered ? 'numbered' : 'bullet', checked;
          const box = /^\[([ xX])\] /.exec(r.text);
          if (box && !ordered) {
            // Todo-cut: drop the 4-byte "[ ] " marker and shift facets left. If a facet starts
            // inside the marker it can't be shifted safely, so the whole list stays Markdown.
            const cut = 4;
            if (r.facets?.some(f => f.index.byteStart < cut)) return false;
            r = { text: r.text.slice(cut), ...(r.facets ? { facets: r.facets.map(f =>
              ({ ...f, index: { byteStart: f.index.byteStart - cut, byteEnd: f.index.byteEnd - cut } })) } : {}) };
            kind = 'todo';
            checked = box[1] !== ' ';
          }
          acc.push({ kind, ...r, ...(depth ? { indent: depth } : {}), ...(kind === 'todo' ? { checked } : {}) });
          j = closing(tokens, j) + 1;
        } else if ((t.type === 'bullet_list_open' || t.type === 'ordered_list_open') && depth < 8) {
          if (!seen) return false;
          const e = closing(tokens, j);
          if (!listBlocks(j, e, depth + 1, t.type === 'ordered_list_open', acc)) return false;
          j = e + 1;
        } else return false;
      }
      if (!seen) return false;
      i = stop;
    }
    return true;
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.level !== 0 || !token.map) continue;
    const end = token.nesting === 1 ? closing(tokens, i) : i;
    const inline = tokens[i + 1];
    if (token.type === 'fence' && bytes(token.info) <= 64) {
      out.push({ kind: 'code', text: token.content.replace(/\n$/, ''), lang: token.info.trim() });
    } else if (token.type === 'hr') {
      out.push({ kind: 'divider', text: '' });
    } else if (token.type === 'heading_open' && inline?.type === 'inline') {
      const titleWarnings = new Set();
      const r = token.tag === 'h1' && title === undefined && !out.length && richText(inline, doc, ids, titleWarnings);
      if (r && r.text.trim() && !/[\x00-\x1f]/.test(r.text) && bytes(r.text) <= 3000 &&
          [...new Intl.Segmenter().segment(r.text)].length <= 300) {
        title = r.text.trim();
        for (const w of titleWarnings) warnings.add(w);
      } else rich(headingKind[token.tag], inline, token);
    } else if (token.type === 'paragraph_open' && inline?.type === 'inline') {
      rich('paragraph', inline, token);
    } else if (token.type === 'bullet_list_open' || token.type === 'ordered_list_open') {
      const acc = [];
      const ok = listBlocks(i, end, 0, token.type === 'ordered_list_open', acc);
      if (ok) out.push(...acc); else literal(token, 'list kept as Markdown');
    } else if (token.type === 'blockquote_open') {
      const acc = [];
      let ok = true;
      for (let j = i + 1; j < end; j++) {
        const t = tokens[j];
        const r = t.type === 'paragraph_open' && richText(tokens[j + 1], doc, ids, warnings);
        if (!r) { ok = false; break; }
        acc.push({ kind: 'quote', ...r });
        j = closing(tokens, j);
      }
      if (ok && acc.length) out.push(...acc); else literal(token, 'quote kept as Markdown');
    } else if (token.type === 'table_open') {
      literal(token, 'table kept as Markdown');
    } else literal(token);
    i = end;
  }
  return { title, blocks: out };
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
    const { title, blocks } = drafts({ markdown, path }, ids, warnings);
    add(page, id, { title: title ?? path, pos: pos(i), createdAt });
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
