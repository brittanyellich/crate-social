// RENDER-ONLY. Reassembles one FieldNotes page (ink.fieldnotes.page and
// ink.fieldnotes.block records from every writer's repo) into Markdown.
//
// Contract: rendered vault content must never reach indexer.put, logs, any
// cache or Durable Object storage. This module enforces its side of that by
// being pure: no imports, no I/O, no console, no globals touched; it returns
// plain values only. Callers (step 4c) must render and discard. The output
// carries no DIDs: mentions become the handle the caller supplies, else the
// author's typed text ("a collaborator" if that names a DID). Anything not
// understood is reported in warnings, never guessed. Page aliases, template and bookmarked are metadata and are not
// rendered.

const PAGE = 'ink.fieldnotes.page', BLOCK = 'ink.fieldnotes.block';
const FACET = 'ink.fieldnotes.facet#';
const KNOWN = new Set(['paragraph', 'heading1', 'heading2', 'heading3', 'bullet', 'numbered', 'todo',
  'quote', 'callout', 'code', 'divider']);
const LIST = new Set(['bullet', 'numbered', 'todo']);
const MARK = { bold: '**', italic: '*', strikethrough: '~~', code: '`' };

const enc = new TextEncoder(), dec = new TextDecoder();
const ascii = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const repoOf = r => (typeof r?.repo === 'string' ? r.repo : String(r?.uri ?? '').replace(/^at:\/\//, '').split('/')[0]);

// Matches FieldNotes' version-resolution rule (ink.fieldnotes.block): highest valid clock, then the
// updatedAt string that sorts last, then the repo whose DID sorts last.
const clockOf = v => (Number.isInteger(v?.clock) && v.clock >= 0 ? v.clock : -1);
const editedAt = v => (typeof v?.updatedAt === 'string' ? v.updatedAt : '');
function newer(a, b) {
  const ca = clockOf(a.value), cb = clockOf(b.value);
  if (ca !== cb) return ca > cb;
  const ta = editedAt(a.value), tb = editedAt(b.value);
  if (ta !== tb) return ta > tb;
  return ascii(repoOf(a), repoOf(b)) > 0;
}

export function resolve(records) {
  const shown = new Map();
  for (const r of records ?? []) {
    if (typeof r?.rkey !== 'string' || !r.value || typeof r.value !== 'object') continue;
    const cur = shown.get(r.rkey);
    if (!cur || newer(r, cur)) shown.set(r.rkey, r);
  }
  return shown;
}

const escapeText = s => s.replace(/[\\`*_[\]<>~&|]/g, '\\$&');
const escapeHref = s => s.replace(/[\s()<>\\]/g, c => encodeURIComponent(c));

// Facets to inline Markdown. Byte offsets are UTF-8; slices that are out of
// range, split a character, or cross another facet are dropped with a warning.
function inline(text, facets, opts, warn) {
  const bytes = enc.encode(text);
  const spans = [];
  for (const f of Array.isArray(facets) ? facets : []) {
    const s = f?.index?.byteStart, e = f?.index?.byteEnd;
    const ok = Number.isInteger(s) && Number.isInteger(e) && s >= 0 && e > s && e <= bytes.length &&
      (s === bytes.length || (bytes[s] & 0xc0) !== 0x80) && (e === bytes.length || (bytes[e] & 0xc0) !== 0x80);
    if (!ok) { warn('facet with invalid range ignored'); continue; }
    for (const feat of Array.isArray(f.features) ? f.features : []) {
      const kind = typeof feat?.$type === 'string' && feat.$type.startsWith(FACET) ? feat.$type.slice(FACET.length) : null;
      if (MARK[kind]) spans.push({ s, e, kind });
      else if (kind === 'highlight') spans.push({ s, e, kind, open: '==', close: '==' });
      else if (kind === 'link' && typeof feat.uri === 'string' && /^https?:\/\//i.test(feat.uri))
        spans.push({ s, e, kind, close: '](' + escapeHref(feat.uri) + ')', open: '[' });
      else if (kind === 'pageLink' && typeof feat.page === 'string') {
        if (feat.vault) { warn('link to another vault kept as text'); continue; }
        const href = (opts.pageHref?.(feat.page) ?? './' + encodeURIComponent(feat.page) + '.md') +
          (typeof feat.block === 'string' ? '#block-' + encodeURIComponent(feat.block) : '');
        spans.push({ s, e, kind, open: '[', close: '](' + escapeHref(href) + ')' });
      } else if (kind === 'mention') spans.push({ s, e, kind, replace: true, did: String(feat.did ?? '') });
      else warn('unknown facet kept as text');
    }
  }
  if (spans.some(x => x.kind === 'highlight')) warn('highlight rendered as ==text==');
  // Outer spans first; spans form a tree. Drop any span crossing a kept one,
  // and anything inside a mention or inline code (they render atomically).
  spans.sort((a, b) => a.s - b.s || b.e - a.e);
  const kept = [], roots = [];
  for (const x of spans) {
    const crosses = kept.some(k => (x.s < k.e && x.e > k.e) || (x.s < k.s && x.e > k.s));
    const atomic = kept.some(k => (k.replace || k.kind === 'code') && x.s >= k.s && x.e <= k.e);
    if (crosses || (atomic && x.kind !== 'code')) { warn('overlapping formatting ignored'); continue; }
    if (atomic) continue;
    x.children = [];
    const parent = kept.filter(k => k.s <= x.s && k.e >= x.e).pop();
    (parent ? parent.children : roots).push(x);
    kept.push(x);
  }
  const plain = (a, b) => escapeText(dec.decode(bytes.subarray(a, b)));
  const render = (from, to, nodes) => {
    let out = '', pos = from;
    for (const x of nodes) {
      out += plain(pos, x.s);
      if (x.replace) {
        const h = Object.hasOwn(opts.handles, x.did) && typeof opts.handles[x.did] === 'string' && opts.handles[x.did] ? opts.handles[x.did] : null;
        // D5: a handle the caller knows (optionally a link the caller can
        // mark), else the author's own typed text, unless that names a DID.
        const typed = dec.decode(bytes.subarray(x.s, x.e));
        if (h) {
          const label = escapeText('@' + h.replace(/^@/, ''));
          const href = opts.mentionHref?.(h);
          out += typeof href === 'string' ? '[' + label + '](' + escapeHref(href) + ')' : label;
        } else out += /did:/i.test(typed) || !typed.trim() ? 'a collaborator' : escapeText(typed);
      } else if (x.kind === 'code') {
        const body = dec.decode(bytes.subarray(x.s, x.e));
        const ticks = '`'.repeat(Math.max(0, ...(body.match(/`+/g) ?? []).map(t => t.length)) + 1);
        const pad = body.startsWith('`') || body.endsWith('`') ? ' ' : '';
        out += ticks + pad + body + pad + ticks;
      } else out += (x.open ?? MARK[x.kind]) + render(x.s, x.e, x.children) + (x.close ?? MARK[x.kind]);
      pos = x.e;
    }
    return out + plain(pos, to);
  };
  const out = render(0, bytes.length, roots);
  // Block syntax and indentation at the start of any line stay text.
  return out.replace(/(^|\n)([ \t]*)(?:([#>+=|:-])|(\d+)([.)]))?/g, (_, nl, sp, mark, num, dot) =>
    nl + sp.replace(/[ \t]/g, c => (c === ' ' ? '&#32;' : '&#9;')) +
    (mark ? '\\' + mark : num ? num + '\\' + dot : '')).replace(/\n/g, '  \n');
}

function fence(text) {
  const run = Math.max(2, ...(text.match(/`+/g) ?? []).map(t => t.length));
  return '`'.repeat(run + 1);
}

/**
 * @param {{pages: Array<{repo?:string, uri?:string, rkey:string, value:object}>,
 *          blocks: Array<{repo?:string, uri?:string, rkey:string, value:object}>,
 *          page: string,
 *          handles?: Record<string,string>,
 *          pageHref?: (pageId:string) => string|undefined,
 *          mentionHref?: (handle:string) => string|undefined}} input
 * @returns {{title:string, markdown:string, warnings:string[]} | null} null when the page is missing or deleted.
 */
export function reassemble({ pages, blocks, page, handles, pageHref, mentionHref }) {
  const warnings = new Set();
  const warn = w => warnings.add(w);
  const shownPage = resolve((pages ?? []).filter(r => !r?.value?.$type || r.value.$type === PAGE)).get(page);
  if (!shownPage || shownPage.value.deleted === true) return null;
  const pv = shownPage.value;
  const title = typeof pv.title === 'string' ? pv.title : '';
  if (Array.isArray(pv.files) && pv.files.length) warn('attachments not shown');

  const opts = { handles: handles ?? {}, pageHref, mentionHref };
  const shown = [...resolve((blocks ?? []).filter(r => !r?.value?.$type || r.value.$type === BLOCK)).values()]
    .filter(r => r.value.page === page && r.value.deleted !== true)
    .sort((a, b) => ascii(String(a.value.pos ?? ''), String(b.value.pos ?? '')) || ascii(a.rkey, b.rkey));

  const parts = [];
  let prev = null;
  for (const { value: v } of shown) {
    let kind = typeof v.kind === 'string' ? v.kind : 'paragraph';
    if (!KNOWN.has(kind)) { warn('unknown block type shown as paragraph'); kind = 'paragraph'; }
    const text = typeof v.text === 'string' ? v.text : '';
    const indent = Number.isInteger(v.indent) ? Math.min(8, Math.max(0, v.indent)) : 0;
    if (indent && !LIST.has(kind)) warn('indent ignored outside lists');
    let line;
    if (kind === 'code') {
      const f = fence(text), lang = typeof v.lang === 'string' && !/[`\s]/.test(v.lang) ? v.lang : '';
      if (v.lang && !lang) warn('code language ignored');
      line = f + lang + '\n' + text + (text ? '\n' : '') + f;
    } else if (kind === 'divider') line = '---';
    else {
      const body = inline(text, v.facets, opts, warn);
      const pad = '    '.repeat(indent);
      if (kind === 'heading1' || kind === 'heading2' || kind === 'heading3')
        line = '#'.repeat(Number(kind.slice(-1)) + 1) + ' ' + body.replace(/ {2}\n/g, ' ').replace(/#+(\s*)$/, m => m.replace(/#/g, '\\#'));
      else if (kind === 'bullet') line = pad + '- ' + body.replace(/\n/g, '\n' + pad + '  ');
      else if (kind === 'numbered') line = pad + '1. ' + body.replace(/\n/g, '\n' + pad + '   ');
      else if (kind === 'todo') line = pad + '- [' + (v.checked === true ? 'x' : ' ') + '] ' + body.replace(/\n/g, '\n' + pad + '  ');
      else if (kind === 'quote' || kind === 'callout') {
        if (kind === 'callout') warn('callout rendered as quote');
        line = '> ' + body.replace(/\n/g, '\n> ');
      } else line = body;
    }
    const quoteKind = k => k === 'quote' || k === 'callout';
    const sep = prev === null ? '' : LIST.has(prev) && LIST.has(kind) ? '\n'
      : quoteKind(prev) && quoteKind(kind) ? '\n>\n' : '\n\n';
    parts.push(sep + line);
    prev = kind;
  }
  const head = title.trim() ? '# ' + escapeText(title.replace(/\s+/g, ' ').trim()).replace(/#/g, '\\#') : '';
  const bodyMd = parts.join('');
  const markdown = head && bodyMd ? head + '\n\n' + bodyMd + '\n' : (head || bodyMd) + (head || bodyMd ? '\n' : '');
  return { title, markdown, warnings: [...warnings] };
}
