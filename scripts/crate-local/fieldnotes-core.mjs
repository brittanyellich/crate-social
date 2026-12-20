// The FieldNotes converter itself, with no Node or browser imports, so the
// offline CLI (fieldnotes.mjs) and the in-browser migration preview
// (/app/vault-fieldnotes.js, vault-migrate-preview.mjs) run the same code.
// Callers pass markdown-it, the app's headingId (web/crate-local/doc-links.js)
// and a synchronous SHA-256 of a string (bytes).
const encoder = new TextEncoder(), decoder = new TextDecoder();

// Byte-for-byte posix.join(posix.dirname(current), name) for the relative
// paths the converter sees.
function joinPath(current, name) {
  let end = current.length;
  while (end > 1 && current[end - 1] === '/') end--;
  let slash = current.lastIndexOf('/', end - 1);
  while (slash > 0 && current[slash - 1] === '/') slash--;
  const dir = !current ? '.' : current[0] === '/' && slash <= 0 ? '/' : slash > 0 ? current.slice(0, slash) : '.';
  const joined = name ? dir + '/' + name : dir;
  const absolute = joined.startsWith('/');
  const parts = [];
  for (const part of joined.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && parts.length && parts.at(-1) !== '..') parts.pop();
    else if (part !== '..' || !absolute) parts.push(part);
  }
  let out = (absolute ? '/' : '') + parts.join('/');
  if (!out) out = absolute ? '/' : '.';
  if (joined.endsWith('/') && out !== '/') out += '/';
  return out;
}

// `[^label]: body` at the start of a line, as FieldNotes reads it: a label of
// 1 to 64 characters with no blanks, brackets, carets or backslashes. One pass.
export function footnoteStart(line) {
  if (!line.startsWith('[^')) return -1;
  let at = 2;
  for (; at < line.length && at - 2 <= 64; at++) {
    const c = line[at];
    if (c === ']') break;
    if ('[^\\ \t\r\n'.includes(c)) return -1;
  }
  if (at === 2 || at - 2 > 64 || line[at] !== ']' || line[at + 1] !== ':') return -1;
  return at + 2;
}

// A callout's first line, `[!TYPE]`, then `+` or `-`, then a title.
// Unicode format characters (bidi overrides and isolates, zero-width spaces,
// the BOM and so on) can make a title read as something else. Zero-width
// joiner and non-joiner are kept: emoji sequences and some scripts need them.
const formatChars = /(?![\u200c\u200d])\p{Cf}/gu;
export const hasFormat = text => /(?![\u200c\u200d])\p{Cf}/u.test(text);

export const calloutHeader = line => /^\[![A-Za-z0-9_-]{1,32}\][+-]?(?:[ \t].*)?$/.test(line);

// A block rule that keeps a footnote definition, with the blank or indented
// lines under it, as one token holding its source lines. It runs before
// link reference definitions, so `[^1]: word` is never taken as one, and it
// may end a paragraph, as in FieldNotes.
function footnoteRule(md) {
  md.block.ruler.before('reference', 'footnote_definition', (state, start, end, silent) => {
    const from = state.bMarks[start];
    if (state.sCount[start] !== 0 || state.tShift[start] !== 0) return false;
    if (footnoteStart(state.src.slice(from, state.eMarks[start])) < 0) return false;
    if (silent) return true;
    let last = start + 1;
    while (last < end && (state.isEmpty(last) || ' \t'.includes(state.src[state.bMarks[last]] ?? 'x'))) last++;
    while (last > start + 1 && state.isEmpty(last - 1)) last--;
    const token = state.push('footnote_definition', '', 0);
    token.map = [start, last];
    token.block = true;
    state.line = last;
    return true;
  }, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
  return md;
}

export function fieldnotesConverter({ MarkdownIt, headingId, sha256 }) {
  const md = new MarkdownIt({ html: false });
  // With richBlocks, tables, footnote definitions and typed callouts become
  // FieldNotes' own kinds (montoulieu/fieldnotes d44d6d5, docs/data-model.md).
  // Off by default; off, this parser is never built and the output is as before.
  let richMd;
  const richParser = () => richMd ??= footnoteRule(new MarkdownIt({ html: false }));
  const page = 'ink.fieldnotes.page', block = 'ink.fieldnotes.block';
  const alphabet = '234567abcdefghijklmnopqrstuvwxyz';
  const digits = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  const bytes = s => encoder.encode(s).length;
  const fail = () => { throw new Error('Invalid or ambiguous snapshot'); };

  // Stable draft keys across reruns and renames. These are record keys, not
  // timestamps. Revisions must be reconciled, never replayed on a live vault.
  function key(seed) {
    const digest = sha256(seed);
    let n = 0n;
    for (let i = 0; i < 8; i++) n = (n << 8n) | BigInt(digest[i]);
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

  function decode(value) {
    try { return decodeURIComponent(value); } catch { return undefined; }
  }

  // Same rule as the app's link resolution (web/crate-local/doc-links.js):
  // percent-decode the file part, and treat schemes, malformed escapes, "?",
  // backslashes and absolute paths as unresolvable.
  function localPath(current, file) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(file) || file.startsWith('//')) return undefined;
    const name = decode(file);
    if (name === undefined || /[?\\]/.test(name) || name.startsWith('/')) return undefined;
    return joinPath(current, name);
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
        const label = decoder.decode(encoder.encode(text).subarray(byteStart));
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
        const path = file ? localPath(doc.path, file) : anchor !== undefined && doc.path;
        const target = path && ids.get(path);
        // An anchor naming a heading on the target page links to that heading's
        // block (the page itself for its title), matched the way the app does.
        const heading = anchor ? doc.anchors?.get(path)?.get(headingId(decode(anchor) ?? anchor, new Set())) : undefined;
        if (target) {
          stack.push({ feature: { ...feature('pageLink'), page: target, ...(heading ? { block: heading } : {}) },
            byteStart: offset, ...(anchor !== undefined && heading === undefined ? { suffix: href } : {}) });
          warnings.add('link label may follow page title');
          if (anchor !== undefined && heading === undefined) warnings.add('link anchor kept as text');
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

  // Leading frontmatter is untrusted YAML. Rather than run a YAML engine on it,
  // this reads only `aliases` as a flow list, a block list or one scalar, with
  // plain, single- or double-quoted (no escapes) items. Anchors, aliases, tags
  // and nesting are never interpreted; anything outside that grammar, any other
  // key or a block over the size cap keeps the frontmatter as a yaml code block.
  // The opening, first-line, closing and per-line shape regexes run on the whole
  // block before the 8 KB cap; each is anchored and linear in its input. Only
  // the `aliases` value is parsed, and only within the cap.
  const FRONTMATTER_MAX = 8192, BLOCK_MAX = 100000;
  // Plain scalars a YAML loader might not read as strings: the core schema plus
  // looser number and date forms. Erring towards rejection only keeps the YAML.
  const notString = /^(?:~|null|Null|NULL|true|True|TRUE|false|False|FALSE|[-+]?(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][-+]?\d+)?|[-+]?0[xX][\da-fA-F_]+|[-+]?0[oO][0-7_]+|[-+]?0[bB][01_]+|\d{4}-\d\d?-\d\d?(?:[Tt ].*)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;

  // One scalar from the start of s. Returns [value, rest] or null.
  function scalar(s, flow) {
    if (s[0] === '"') {
      const m = /^"([^"\\]*)"/.exec(s);
      return m && [m[1], s.slice(m[0].length)];
    }
    if (s[0] === "'") {
      const m = /^'([^']*)'/.exec(s);
      return m && [m[1], s.slice(m[0].length)];
    }
    if (/^[-?:](?:[ \t,\[\]{}]|$)/.test(s) || /^[&*!|>%@`#,\[\]{}]/.test(s)) return null;
    const raw = (flow ? /^[^,\[\]{}]*/ : /^.*/).exec(s)[0];
    const comment = /[ \t]#/.exec(raw);
    const head = comment ? raw.slice(0, comment.index) : raw;
    const value = head.trim();
    if (!value || /:(?:[ \t]|$)/.test(value) || notString.test(value)) return null;
    return [value, s.slice(head.length)];
  }
  const end = s => /^[ \t]*(?:#.*)?$/.test(s);

  // The alias strings, or null when the value is outside the grammar.
  function aliasValues(inline, rest) {
    inline = inline.trim();
    if (inline[0] === '[') {
      if (rest.some(l => !end(l))) return null;
      const out = [];
      let s = inline.slice(1).trimStart();
      if (s[0] === ']') return end(s.slice(1)) ? out : null;
      for (;;) {
        const r = scalar(s, true);
        if (!r) return null;
        out.push(r[0]);
        s = r[1].trimStart();
        if (s[0] === ']') return end(s.slice(1)) ? out : null;
        if (s[0] !== ',') return null;
        s = s.slice(1).trimStart();
      }
    }
    if (!end(inline)) {
      const r = scalar(inline, false);
      return r && end(r[1]) && rest.every(end) ? [r[0]] : null;
    }
    // Every item at one indent: a deeper "- x" would continue the item above.
    // A bare `aliases:` is null in YAML, not a list.
    const out = [];
    let indent;
    for (const line of rest) {
      if (end(line)) continue;
      const m = /^( *)- +(.*)$/.exec(line);
      const r = m && (indent ??= m[1]) === m[1] && scalar(m[2], false);
      if (!r || !end(r[1])) return null;
      out.push(r[0]);
    }
    return out.length ? out : null;
  }

  // Splits a leading frontmatter block off the source. Returns the remaining
  // Markdown, page aliases (if any) and yaml code blocks (if any is unconverted).
  // A block whose lines are not all YAML-shaped is left to Markdown, so a page
  // that starts with a rule and a setext heading or prose still reads as before.
  const keyLine = /^([^\s#:'"\-?&*!|>%@`,\[\]{}][^:]*):(?:[ \t]+(.*))?$/;
  // Returns { front, keys }: keys only when the block is YAML-shaped and within
  // the cap (only those are ever read).
  function readFront(markdown, warnings) {
    const open = /^---[ \t]*(?:\r\n|\r|\n)/.exec(markdown);
    if (!open || !keyLine.test(/^.*/.exec(markdown.slice(open[0].length))[0])) return { front: { body: markdown } };
    const close = /(?:^|\r\n|\r|\n)(?:---|\.\.\.)[ \t]*(?:\r\n|\r|\n|$)/.exec(markdown.slice(open[0].length));
    if (!close) return { front: { body: markdown } };
    const inner = markdown.slice(open[0].length, open[0].length + close.index);
    const body = markdown.slice(open[0].length + close.index + close[0].length);
    // Kept verbatim, split into as many code blocks as the block size limit needs.
    const keep = () => {
      warnings.add('frontmatter not converted');
      const parts = [];
      let part = '', size = 0;
      for (const ch of inner) {
        const n = bytes(ch);
        if (size + n > BLOCK_MAX) { parts.push(part); part = ''; size = 0; }
        part += ch;
        size += n;
      }
      parts.push(part);
      return parts.map(text => ({ kind: 'code', text, lang: 'yaml' }));
    };
    // Frontmatter only if every line is blank, a comment, a `key:` line or an
    // indented or "- " line under a key. Otherwise the page just opens with a
    // rule, and the whole source is Markdown.
    const keys = [];
    for (const line of inner.split(/\r\n|\r|\n/)) {
      if (end(line)) continue;
      const m = keyLine.exec(line);
      if (m) keys.push({ key: m[1].trimEnd(), inline: m[2] ?? '', rest: [] });
      else if (keys.length && /^(?:[ \t]|- )/.test(line)) keys.at(-1).rest.push(line);
      else return { front: { body: markdown } };
    }
    if (bytes(open[0]) + bytes(inner) + bytes(close[0]) > FRONTMATTER_MAX) return { front: { body, literal: keep() } };
    const found = keys.filter(k => k.key === 'aliases');
    let aliases, convertedAll = found.length === keys.length && found.length <= 1;
    if (found.length === 1) {
      const values = aliasValues(found[0].inline, found[0].rest);
      if (!values) convertedAll = false;
      else {
        aliases = [];
        for (const v of values) {
          // Quoted values keep their spaces; plain ones were trimmed when read.
          const text = v;
          if (aliases.includes(text)) continue;
          if (!text.trim() || !text.isWellFormed() || /[\x00-\x1f\x7f-\x9f]/.test(text) || bytes(text) > 1000 ||
              [...new Intl.Segmenter().segment(text)].length > 100 || aliases.length >= 16) {
            warnings.add('alias dropped');
          } else aliases.push(text);
        }
      }
    }
    return { front: { body, ...(aliases?.length ? { aliases } : {}), ...(convertedAll ? {} : { literal: keep() }) }, keys };
  }

  // A page title as plain text, or undefined when it is empty, has control
  // or format characters, or is over the caps a leading H1 title has.
  const plainTitle = text => {
    const t = typeof text === 'string' ? text.trim() : '';
    return t && t.isWellFormed() && !/[\x00-\x1f\x7f-\x9f]/.test(t) && !hasFormat(t) && bytes(t) <= 3000 && [...new Intl.Segmenter().segment(t)].length <= 300 ? t : undefined;
  };
  // Frontmatter `title`, else `name`: one plain or quoted scalar on its own
  // line, read with the alias grammar and used as text. A repeated key, a
  // block value, or a number, date or other non-string is skipped.
  function frontTitle(keys) {
    for (const name of ['title', 'name']) {
      const found = (keys ?? []).filter(k => k.key === name);
      if (found.length !== 1 || !found[0].rest.every(end)) continue;
      const r = scalar(found[0].inline.trim(), false);
      const value = r && end(r[1]) ? plainTitle(r[0]) : undefined;
      if (value !== undefined) return value;
    }
    return undefined;
  }
  // The last path segment without a .md extension. It is the last source, so
  // rather than fall through it drops control and format characters, and a
  // name left with nothing is "Untitled": a title is never empty.
  const fileTitle = path => {
    const segment = path.split('/').at(-1);
    const name = /\.md$/i.test(segment) && segment.length > 3 ? segment.slice(0, -3) : segment;
    if (plainTitle(name) === name) return name;
    const kept = name.toWellFormed().replace(/[\x00-\x1f\x7f-\x9f]/g, '').replace(formatChars, '');
    return plainTitle(kept) ?? 'Untitled';
  };

  // Index of the token closing the one opened at i.
  function closing(tokens, i) {
    let depth = 0;
    for (let j = i; j < tokens.length; j++) {
      depth += tokens[j].nesting;
      if (depth === 0) return j;
    }
    fail();
  }

  function drafts(doc, ids, warnings, richBlocks) {
    const lines = doc.markdown.split(/(?<=\r\n|\r(?!\n)|\n)/);
    const tokens = (richBlocks ? richParser() : md).parse(doc.markdown, {});
    const out = [];
    let title;
    // Heading ids for every heading in document order, as the app assigns them
    // from each heading's text; heads maps an id to its block index, or null
    // for the title.
    const used = new Set(), headingIds = new Map(), heads = new Map();
    tokens.forEach((t, i) => {
      if (t.type !== 'heading_open') return;
      const text = (tokens[i + 1].children ?? []).map(c => c.type === 'softbreak' || c.type === 'hardbreak' ? '\n'
        : ['text', 'code_inline', 'image'].includes(c.type) ? c.content : '').join('');
      headingIds.set(t, headingId(text, used));
    });
    const head = (token, index) => { if (!heads.has(headingIds.get(token))) heads.set(headingIds.get(token), index); };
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
        // The title is plain text, so its links never resolve anchors; that keeps
        // the page layout the same whatever the other pages contain.
        const r = token.tag === 'h1' && title === undefined && !out.length &&
          richText(inline, { ...doc, anchors: undefined }, ids, titleWarnings);
        // A heading with a format character is not a title; it stays a
        // heading block and the title comes from the next source.
        if (r && r.text.trim() && !/[\x00-\x1f]/.test(r.text) && !hasFormat(r.text) && bytes(r.text) <= 3000 &&
            [...new Intl.Segmenter().segment(r.text)].length <= 300) {
          title = r.text.trim();
          head(token, null);
          for (const w of titleWarnings) warnings.add(w);
        } else {
          rich(headingKind[token.tag], inline, token);
          if (out.at(-1).kind === headingKind[token.tag]) head(token, out.length - 1);
        }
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
        // A one-paragraph quote whose first line names a type is a callout.
        // The header is checked on the source line, so an escaped `\[!NOTE]`
        // is not one. Its text keeps inline facets: FieldNotes callouts are
        // rich text (fromMarkdown at montoulieu/fieldnotes d44d6d5 runs the
        // body through inline()); unlike there, the header line is rich text
        // here too, as the quote path reads it.
        const firstLine = ok && richBlocks && acc.length === 1 && tokens[i + 1].map &&
          lines[tokens[i + 1].map[0]].replace(/^[ \t]{0,3}>[ \t]?/, '').replace(/(?:\r\n?|\n)$/, '');
        if (firstLine !== false && calloutHeader(firstLine) && calloutHeader(acc[0].text.split('\n')[0])) acc[0].kind = 'callout';
        if (ok && acc.length) out.push(...acc); else literal(token, 'quote kept as Markdown');
      } else if (token.type === 'table_open' && richBlocks) {
        // Kept exactly as written. A table FieldNotes cannot lay out (too big,
        // or a row longer than the header) it shows as this same Markdown.
        // Line ends become \n, as fromMarkdown at d44d6d5 does.
        out.push({ kind: 'table', text: source(token).replace(/\r\n?/g, '\n') });
      } else if (token.type === 'footnote_definition') {
        out.push({ kind: 'footnoteDefinition', text: source(token).replace(/\r\n?/g, '\n') });
      } else if (token.type === 'table_open') {
        literal(token, 'table kept as Markdown');
      } else literal(token);
      i = end;
    }
    return { title, blocks: out, heads };
  }

  function plan({ space, documents, richBlocks = false }) {
    if (typeof richBlocks !== 'boolean') fail();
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
    // Two passes: the first finds each page's headings and their block keys,
    // the second converts with links to those headings. Link targets never
    // change the layout, so block positions agree between the passes.
    const blockKey = (uri, cid, j) => key(uri + '/' + cid + '/' + j);
    const layout = ({ markdown, path }, anchors, warnings) => {
      const { front, keys } = readFront(markdown, warnings);
      const result = drafts({ markdown: front.body, path, anchors }, ids, warnings, richBlocks);
      if (front.literal) result.blocks.unshift(...front.literal);
      return { ...result, front, keys, shift: front.literal?.length ?? 0 };
    };
    const anchors = new Map();
    for (const d of documents) {
      const { heads, shift } = layout(d, undefined, new Set());
      anchors.set(d.path, new Map([...heads].map(([h, j]) => [h, j === null ? null : blockKey(d.uri, d.cid, j + shift)])));
    }
    const records = [];
    const sources = documents.map(({ uri, cid, authorDid, markdown, path, createdAt }, i) => {
      const id = ids.get(path);
      const warnings = new Set();
      const add = (collection, rkey, fields) => records.push({ repo: authorDid, collection, rkey,
        value: { $type: collection, ...fields, clock: 1, updatedAt: createdAt } });
      const { title, blocks, front, keys, heads, shift } = layout({ markdown, path }, anchors, warnings);
      for (const [h, j] of heads) if (anchors.get(path).get(h) !== (j === null ? null : blockKey(uri, cid, j + shift))) fail();
      add(page, id, { title: title ?? frontTitle(keys) ?? fileTitle(path), pos: pos(i), createdAt, ...(front.aliases ? { aliases: front.aliases } : {}) });
      if (markdown && !blocks.length) warnings.add('source only');
      blocks.forEach((draft, j) => {
        if (bytes(draft.text) > BLOCK_MAX || draft.facets?.length > 2000) fail();
        add(block, allocate(uri + '/' + cid + '/' + j), { ...draft, page: id, pos: pos(j) });
      });
      return { uri, cid, authorDid, markdown, path, createdAt, page: id, warnings: [...warnings] };
    });
    return { space, sources, records };
  }
  return { plan, localPath };
}
