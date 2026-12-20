// Link resolution for rendered documents. Same rules as the Field Notes
// converter (scripts/crate-local/fieldnotes.mjs): split at the first "#", an
// empty file part is the current document, a relative file part joins the
// current document's folder and must match a crate path exactly.

function join(dir, file) {
  const out = [];
  for (const part of (dir ? dir + '/' + file : file).split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') { if (out.length && out.at(-1) !== '..') out.pop(); else out.push('..'); } else out.push(part);
  }
  return out.join('/');
}

function decode(value) {
  try { return decodeURIComponent(value); } catch { return undefined; }
}

// Returns { kind: 'external' } | { kind: 'anchor', anchor }
// | { kind: 'doc', path, anchor? } | { kind: 'missing', path? }.
export function resolveLink(href, currentPath, paths) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) return { kind: 'external' };
  const index = href.indexOf('#');
  const file = index < 0 ? href : href.slice(0, index);
  const anchor = index < 0 ? undefined : decode(href.slice(index + 1)) ?? href.slice(index + 1);
  if (!file) return anchor ? { kind: 'anchor', anchor } : { kind: 'missing' };
  // markdown-it percent-encodes spaces and non-ASCII, so decode before matching.
  // A malformed escape never resolves, matching the converter.
  const name = decode(file);
  if (name === undefined) return { kind: 'missing' };
  if (/[?\\]/.test(name) || name.startsWith('/')) return { kind: 'missing', path: name };
  const dir = currentPath?.includes('/') ? currentPath.slice(0, currentPath.lastIndexOf('/')) : '';
  const path = join(dir, name);
  if (!paths.has(path)) return { kind: 'missing', path };
  return anchor ? { kind: 'doc', path, anchor } : { kind: 'doc', path };
}

export function slug(text) {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/g, '-');
}

// Heading ids are prefixed so document headings never collide with app ids.
export function headingId(text, used) {
  const base = 'h-' + (slug(text) || 'section');
  let id = base;
  for (let n = 1; used.has(id); n++) id = base + '-' + n;
  used.add(id);
  return id;
}
