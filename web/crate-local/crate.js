import MarkdownIt from '/assets/markdown-it.js';
import { handleTypeahead } from '/app/handle-typeahead.js';
import { crateCache } from '/app/crate-cache.js';
import { copyAccessText, endReaderSession } from '/app/reader-store.js';
import { resolveLink, headingId } from '/app/doc-links.js';
import { choosePlace, placeStore, placeSearch, readPlace } from '/app/place.js';
import { taskLists } from '/app/markdown-rules.js';

const renderer = new MarkdownIt({ html: false });
renderer.renderer.rules.image = (tokens, index) => renderer.utils.escapeHtml(tokens[index].content);
// The enforced CSP refuses inline styles, so table alignment is a class.
renderer.core.ruler.push('align_classes', state => {
  for (const token of state.tokens) {
    if (token.type !== 'th_open' && token.type !== 'td_open') continue;
    const style = token.attrGet('style');
    if (style === null) continue;
    token.attrs = token.attrs.filter(([name]) => name !== 'style');
    const align = /^text-align:(left|center|right)$/.exec(style)?.[1];
    if (align) token.attrJoin('class', 'align-' + align);
  }
});
taskLists(renderer);
// The app's one HTML sink takes only markdown-it output (html: false), through
// the one Trusted Types policy the CSP allows. There is no default policy.
let markdownPolicy;
const markdownHtml = html => {
  if (!globalThis.trustedTypes?.createPolicy) return html;
  markdownPolicy ??= trustedTypes.createPolicy('crate-markdown', { createHTML: value => value });
  return markdownPolicy.createHTML(html);
};

const element = id => document.getElementById(id);
let selectedSpace;
let view = 0;
let directoryRequest = 0;
let openRecord;
let availableCrates = [];
let crateFiles = [];
let newFile = false;
// Mirrors the document lexicon's markdown maxLength (UTF-8 bytes).
const maxMarkdownBytes = 524288;
const utf8 = new TextEncoder();
let searchRequest = 0;
// Set by the server when the crate index is on: one search call for all crates.
let indexedSearch = false;
// Crate list and file metadata from the last visit, shown while fresh data loads.
const cache = crateCache();
const places = placeStore();
let viewerDid;
let cacheReady = Promise.resolve();
let cratesFresh = false;
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
function themeChoice() {
  try { const saved = localStorage.getItem('crate.theme'); if (['light', 'dark', 'system'].includes(saved)) return saved; } catch {}
  return 'system';
}
function applyTheme(choice = themeChoice()) {
  const theme = choice === 'system' ? (darkQuery.matches ? 'dark' : 'light') : choice;
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name=theme-color]').content = theme === 'dark' ? '#13111d' : '#f8f7fc';
  for (const input of document.querySelectorAll('input[name=theme]')) input.checked = input.value === choice;
}
applyTheme();
darkQuery.addEventListener('change', () => applyTheme());
for (const input of document.querySelectorAll('input[name=theme]')) input.addEventListener('change', () => {
  try { localStorage.setItem('crate.theme', input.value); } catch {}
  applyTheme(input.value);
});
const hosted = document.body.dataset.authMode === 'atproto';
if (hosted) {
  document.querySelector('.environment').remove();
  document.querySelector('.storage').hidden = true;
  element('login-description').textContent = 'A shared shelf for Markdown, kept in your own atproto account.';
  element('fixture-password').remove();
  element('sign-in').method = 'post';
  element('sign-in').action = '/oauth/login';
}

async function api(path, body) {
  const response = await fetch('/api/' + path, {
    ...(body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    const error = new Error(detail.error ?? 'Crate request failed');
    error.status = response.status;
    throw error;
  }
  if (response.status !== 204) return response.json();
}

const operation = (name, args = {}) => api('operations/' + name, args);

function action(handler) {
  return async event => {
    event.preventDefault();
    element('status').textContent = '';
    try {
      await handler(event);
    } catch (error) {
      if (error.status === 401 && !element('workspace').hidden) signedOut();
      if (error.status === 403 && selectedSpace) {
        if (viewerDid) cache.dropCrate(viewerDid, selectedSpace);
        clearCrate();
        await loadCrates().catch(() => {});
      }
      element('status').textContent = error.message;
    }
  };
}

function button(label, handler) {
  const item = document.createElement('button');
  item.type = 'button';
  item.textContent = label;
  item.addEventListener('click', action(handler));
  return item;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

function fileTree(files) {
  const root = new Map();
  for (const file of files.toSorted((a, b) => a.path.localeCompare(b.path))) {
    const segments = file.path.split('/');
    const name = segments.pop();
    let parent = root;
    for (const segment of segments) {
      if (!parent.has(segment)) parent.set(segment, new Map());
      parent = parent.get(segment);
    }
    parent.set(file.uri, { name, uri: file.uri, hidden: file.hidden === true });
  }

  function render(branch) {
    const list = document.createElement('ul');
    for (const [name, entry] of branch) {
      const row = document.createElement('li');
      if (entry instanceof Map) {
        const folder = document.createElement('details');
        folder.open = true;
        const title = document.createElement('summary');
        title.append(icon('folder'), name);
        folder.append(title, render(entry));
        row.append(folder);
      } else {
        const file = button(entry.name, () => openDocument(entry.uri));
        file.prepend(icon('file'));
        file.dataset.uri = entry.uri;
        if (entry.hidden) {
          const tag = document.createElement('span');
          tag.className = 'hidden-tag';
          tag.textContent = 'Hidden';
          file.classList.add('is-hidden');
          file.append(tag);
        }
        if (entry.uri === openRecord?.uri) file.setAttribute('aria-current', 'page');
        row.append(file);
      }
      list.append(row);
    }
    return list;
  }
  return render(root);
}

function renderMarkdown(id, markdown) {
  const root = element(id);
  root.innerHTML = markdownHtml(renderer.render(markdown));
  const used = new Set();
  for (const heading of root.querySelectorAll('h1, h2, h3, h4, h5, h6')) heading.id = (id === 'markdown' ? '' : id + '-') + headingId(heading.textContent, used);
  const paths = new Set(crateFiles.map(file => file.path));
  const current = id === 'markdown' ? openRecord?.path : element('new-path').value.trim() || openRecord?.path;
  for (const link of root.querySelectorAll('a[href]')) {
    const target = resolveLink(link.getAttribute('href'), current, paths);
    if (target.kind === 'missing') {
      link.classList.add('broken-link');
      link.title = target.path ? 'Not in this crate: ' + target.path : 'Link has no target';
    }
  }
}

function scrollToAnchor(root, anchor) {
  const want = headingId(anchor, new Set());
  const prefix = root.id === 'markdown' ? '' : root.id + '-';
  const heading = root.querySelector('#' + CSS.escape(prefix + want));
  if (heading) heading.scrollIntoView({ block: 'start' });
  else element('status').textContent = 'Section not found: #' + anchor;
}

for (const id of ['markdown', 'edit-preview']) element(id).addEventListener('click', event => {
  const link = event.target.closest?.('a[href]');
  if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const root = element(id);
  const current = id === 'markdown' ? openRecord?.path : element('new-path').value.trim() || openRecord?.path;
  const target = resolveLink(link.getAttribute('href'), current, new Set(crateFiles.map(file => file.path)));
  if (target.kind === 'external') return;
  event.preventDefault();
  if (target.kind === 'anchor') return scrollToAnchor(root, target.anchor);
  if (target.kind === 'missing') {
    element('status').textContent = target.path ? 'Not in this crate: ' + target.path : 'This link has no target.';
    return;
  }
  const file = crateFiles.find(f => f.path === target.path);
  if (id === 'edit-preview') {
    element('status').textContent = 'Links open after you save or cancel: ' + target.path;
    return;
  }
  action(async () => {
    await openDocument(file.uri);
    if (target.anchor && openRecord?.uri === file.uri) scrollToAnchor(root, target.anchor);
  })(event);
});

function discardChanges() {
  return element('editor').hidden || (newFile ? !element('draft').value && !element('new-path').value
    : element('draft').value === openRecord?.markdown && element('new-path').value.trim() === openRecord?.path) ||
    window.confirm('Discard your unsaved changes?');
}

function showDraftSize() {
  const size = utf8.encode(element('draft').value).length;
  const label = element('draft-size');
  const over = size > maxMarkdownBytes;
  label.classList.toggle('over', over);
  label.classList.toggle('near', !over && size > maxMarkdownBytes * 0.9);
  label.textContent = over
    ? `Too large: ${size.toLocaleString()} of ${maxMarkdownBytes.toLocaleString()} bytes`
    : `${size.toLocaleString()} of ${maxMarkdownBytes.toLocaleString()} bytes`;
  element('save-document').disabled = over;
}

function closeEditor() {
  newFile = false;
  element('editor').hidden = true;
  element('new-path-label').hidden = true;
  element('new-path').required = false;
  element('new-path').value = '';
  element('draft').value = '';
  element('edit-preview').replaceChildren();
}

const profiles = new Map();
function profileOf(did) {
  if (!hosted || !did) return Promise.resolve({});
  if (!profiles.has(did)) profiles.set(did, operation('profile', { did }).catch(() => ({})));
  return profiles.get(did);
}

let agentPopovers = 0;
let openAgentBadge;
function closeAgentBadge(badge = openAgentBadge) {
  if (!badge) return;
  badge.querySelector('.agent-popover').hidden = true;
  badge.querySelector('.agent-tag').setAttribute('aria-expanded', 'false');
  if (openAgentBadge === badge) openAgentBadge = undefined;
}
// The "Agent" tag for accounts whose ident.link relationship the server
// verified both ways. Hover, focus or tap shows who the agent acts for.
function agentBadge(person) {
  const principals = person?.agent?.principals;
  if (!principals?.length) return document.createDocumentFragment();
  const badge = document.createElement('span');
  badge.className = 'agent-badge';
  const id = 'agent-popover-' + ++agentPopovers;
  const tag = document.createElement('button');
  tag.type = 'button';
  tag.className = 'agent-tag';
  tag.setAttribute('aria-expanded', 'false');
  tag.setAttribute('aria-controls', id);
  tag.setAttribute('aria-describedby', id);
  const hidden = text => { const span = document.createElement('span'); span.className = 'visually-hidden'; span.textContent = text; return span; };
  tag.append(hidden(' ('), 'Agent', hidden(')'));
  const popover = document.createElement('span');
  popover.className = 'agent-popover';
  popover.id = id;
  popover.setAttribute('role', 'group');
  popover.setAttribute('aria-label', 'Agent of');
  popover.hidden = true;
  const title = document.createElement('strong');
  title.textContent = 'Agent of';
  popover.append(title);
  for (const principal of principals) {
    const row = document.createElement('span');
    row.className = 'agent-principal';
    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    setAvatar(avatar, principal.handle || principal.did, principal);
    const link = document.createElement('a');
    link.href = 'https://bsky.app/profile/' + encodeURIComponent(principal.handle || principal.did);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = principal.handle === principal.did ? principal.did : '@' + principal.handle;
    row.append(avatar, link);
    popover.append(row);
  }
  badge.append(tag, popover);
  const open = () => {
    if (openAgentBadge && openAgentBadge !== badge) closeAgentBadge();
    popover.hidden = false;
    popover.classList.remove('flip');
    if (popover.getBoundingClientRect().right > document.documentElement.clientWidth - 8) popover.classList.add('flip');
    tag.setAttribute('aria-expanded', 'true');
    openAgentBadge = badge;
  };
  tag.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    if (tag.getAttribute('aria-expanded') === 'true' && !badge.matches(':hover')) closeAgentBadge(badge); else open();
  });
  badge.addEventListener('mouseenter', open);
  badge.addEventListener('mouseleave', () => { if (!badge.contains(document.activeElement)) closeAgentBadge(badge); });
  badge.addEventListener('focusin', open);
  badge.addEventListener('focusout', event => { if (!badge.contains(event.relatedTarget)) closeAgentBadge(badge); });
  return badge;
}
document.addEventListener('click', event => { if (openAgentBadge && !openAgentBadge.contains(event.target)) closeAgentBadge(); });
// Escape closes an open agent popover first, before any dialog or menu around it.
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !openAgentBadge) return;
  event.preventDefault();
  event.stopPropagation();
  const badge = openAgentBadge;
  closeAgentBadge(badge);
  if (badge.contains(document.activeElement)) badge.querySelector('.agent-tag').focus();
}, true);

const svgNs = 'http://www.w3.org/2000/svg';
function robotGlyph() {
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('robot');
  for (const d of ['M12 3v3', 'M5 8h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z', 'M9 16h6', 'M2 12v3M22 12v3']) {
    const path = document.createElementNS(svgNs, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  for (const cx of [9, 15]) {
    const eye = document.createElementNS(svgNs, 'circle');
    eye.setAttribute('cx', cx); eye.setAttribute('cy', 12); eye.setAttribute('r', 1.4);
    svg.append(eye);
  }
  return svg;
}

function setAvatar(target, label, profile) {
  target.replaceChildren();
  const agent = Boolean(profile?.agent?.principals?.length);
  target.classList.toggle('agent', agent);
  const fallback = () => agent ? target.replaceChildren(robotGlyph()) : (target.textContent = label[0].toUpperCase());
  if (profile?.avatar) {
    const image = document.createElement('img');
    image.src = profile.avatar;
    image.alt = (profile.displayName || label) + '’s avatar';
    image.referrerPolicy = 'no-referrer';
    image.addEventListener('error', fallback);
    target.append(image);
  } else {
    fallback();
  }
}

function showDocument(record) {
  openRecord = record;
  closeDrawer();
  closeEditor();
  const crate = availableCrates.find(entry => entry.space === selectedSpace);
  const crumbs = [crate?.name ?? 'Crate', ...record.path.split('/')];
  element('document-path').replaceChildren(...crumbs.map((crumb, index) => {
    const segment = document.createElement(index === crumbs.length - 1 ? 'strong' : 'span');
    segment.textContent = crumb;
    return segment;
  }));
  element('document-toolbar').hidden = false;
  element('document-meta').hidden = false;
  element('document-menu').hidden = false;
  element('copy-markdown').hidden = false;
  setAvatar(element('author-avatar'), record.authorHandle, {});
  profileOf(record.authorDid).then(profile => {
    if (openRecord !== record) return;
    setAvatar(element('author-avatar'), record.authorHandle, profile);
    element('attribution').append(agentBadge(profile));
  });
  const author = document.createElement('strong');
  author.textContent = record.authorHandle;
  element('attribution').replaceChildren('Saved by ', author);
  for (const file of element('tree').querySelectorAll('[data-uri]')) {
    if (file.dataset.uri === record.uri) file.setAttribute('aria-current', 'page');
    else file.removeAttribute('aria-current');
  }
  element('edit-document').hidden = !record.canEdit;
  element('delete-document').hidden = !(hosted && record.canEdit);
  // Only the crate's owner hides documents from everyone else.
  const owner = hosted && crate?.mode === 'owned';
  element('hide-document').hidden = !owner;
  element('hide-document').textContent = record.hidden ? 'Unhide' : 'Hide from crate';
  element('hidden-badge').hidden = !(owner && record.hidden);
  element('markdown').hidden = false;
  renderMarkdown('markdown', record.markdown);
  element('document').hidden = false;
  element('prompt').hidden = true;
}

// Puts the open crate and document in the URL ('push' or 'replace') and
// remembers them for this viewer. 'none' only updates the stored place.
function rememberPlace(mode = 'replace') {
  if (!viewerDid) return;
  const place = { space: selectedSpace, doc: selectedSpace ? openRecord?.uri : undefined };
  places.set(viewerDid, place);
  if (mode === 'none') return;
  const search = placeSearch(location.search, place);
  if (search === location.search) return;
  history[mode === 'push' ? 'pushState' : 'replaceState'](null, '', location.pathname + search + location.hash);
}

let scrollSave;
function saveScroll() {
  clearTimeout(scrollSave);
  if (viewerDid && openRecord?.uri && element('editor').hidden) places.setScroll(viewerDid, openRecord.uri, window.scrollY);
}
window.addEventListener('scroll', () => {
  clearTimeout(scrollSave);
  scrollSave = setTimeout(saveScroll, 250);
}, { passive: true });

function clearDocument() {
  saveScroll();
  openRecord = undefined;
  closeEditor();
  element('document').hidden = true;
  element('document-toolbar').hidden = true;
  element('document-menu').open = false;
  for (const id of ['markdown', 'attribution', 'document-path']) element(id).textContent = '';
}

async function openDocument(uri, mode = 'push', { restoreScroll = false } = {}) {
  if (!discardChanges()) return;
  const current = ++view;
  clearDocument();
  let record;
  try {
    record = await operation('get_record', { space: selectedSpace, uri });
  } catch (error) {
    if (viewerDid && [403, 404].includes(error.status)) {
      places.forget(viewerDid, { doc: uri });
      if (current === view) rememberPlace('replace');
    }
    throw error;
  }
  if (current === view) {
    showDocument(record);
    rememberPlace(mode);
    const offset = restoreScroll ? places.scroll(viewerDid, uri) : 0;
    if (offset) requestAnimationFrame(() => { if (current === view) window.scrollTo(0, offset); });
    else if (matchMedia('(max-width: 45rem)').matches) element('reader').scrollIntoView({ block: 'start' });
  }
}

element('edit-document').addEventListener('click', () => {
  if (!openRecord?.canEdit) return;
  element('editor').hidden = false;
  element('save-document').textContent = 'Save changes';
  element('edit-document').hidden = true;
  element('markdown').hidden = true;
  element('draft').value = openRecord.markdown;
  // The path is editable too: changing it renames or moves the document in the same save.
  element('new-path-label').hidden = !hosted;
  element('new-path').required = hosted;
  element('new-path').value = openRecord.path;
  renderMarkdown('edit-preview', openRecord.markdown);
  showDraftSize();
  element('draft').focus();
});

element('draft').addEventListener('input', () => {
  renderMarkdown('edit-preview', element('draft').value);
  showDraftSize();
});
element('cancel-edit').addEventListener('click', action(() => {
  if (!discardChanges()) return;
  if (newFile) {
    clearDocument();
    element('prompt').hidden = false;
    element('new-file').focus();
  } else {
    showDocument(openRecord);
    element('edit-document').focus();
  }
}));

element('editor').addEventListener('submit', action(async () => {
  const record = openRecord;
  const draft = element('draft');
  const markdown = draft.value;
  const creating = newFile;
  const space = selectedSpace;
  const current = view;
  const path = element('new-path');
  const fields = [draft, path, element('save-document'), element('cancel-edit')];
  for (const field of fields) field.disabled = true;
  try {
    if (creating) {
      const { uri } = await operation('add_record', { space, path: path.value, markdown });
      if (current !== view) return;
      closeEditor();
      element('query').value = '';
      await loadFiles(space, current);
      if (current !== view) return;
      await openDocument(uri);
    } else {
      const newPath = path.value.trim();
      const moving = hosted && newPath && newPath !== record.path;
      const receipt = await operation('update_record', { space, uri: record.uri, expectedCid: record.cid, markdown, ...(moving && { path: newPath }) });
      if (current !== view) return;
      showDocument({ ...record, ...receipt, markdown });
      if (moving) await loadFiles(space, current);
    }
    element('status').textContent = 'Document saved.';
    element('edit-document').focus();
  } finally {
    for (const field of fields) field.disabled = false;
  }
}));

element('copy-markdown').addEventListener('click', action(async () => {
  if (!openRecord) return;
  await navigator.clipboard.writeText(openRecord.markdown);
  element('document-menu').open = false;
  element('status').textContent = 'Markdown copied.';
}));

element('copy-uri').addEventListener('click', action(async () => {
  if (!openRecord) return;
  await navigator.clipboard.writeText(openRecord.uri);
  element('document-menu').open = false;
  element('status').textContent = 'Record URI copied.';
}));

element('hide-document').addEventListener('click', action(async () => {
  const record = openRecord;
  if (!record) return;
  element('document-menu').open = false;
  const hiding = !record.hidden;
  if (hiding && !window.confirm(`Hide ${record.path} from everyone in this crate but you? It stays in ${record.authorHandle}’s account, and you can unhide it.`)) return;
  const space = selectedSpace;
  const current = view;
  await operation(hiding ? 'hide_record' : 'unhide_record', { space, uri: record.uri });
  if (current !== view) return;
  showDocument({ ...record, hidden: hiding });
  await loadFiles(space, current);
  element('status').textContent = hiding ? 'Document hidden from members.' : 'Document visible to members again.';
}));

element('delete-document').addEventListener('click', action(async () => {
  const record = openRecord;
  if (!record?.canEdit) return;
  element('document-menu').open = false;
  if (!window.confirm(`Delete ${record.path}? This can’t be undone.`)) return;
  const space = selectedSpace;
  const current = ++view;
  await operation('delete_record', { space, uri: record.uri, expectedCid: record.cid });
  if (current !== view) return;
  clearDocument();
  places.forget(viewerDid, { doc: record.uri });
  rememberPlace('replace');
  await loadFiles(space, current);
  element('prompt').hidden = false;
  element('status').textContent = 'Document deleted.';
}));

element('new-file').addEventListener('click', action(() => {
  if (!discardChanges()) return;
  view++;
  clearDocument();
  newFile = true;
  element('document-path').textContent = 'New file';
  element('document-toolbar').hidden = false;
  element('document-menu').hidden = true;
  element('copy-markdown').hidden = true;
  element('edit-document').hidden = true;
  element('prompt').hidden = true;
  element('document-meta').hidden = true;
  element('markdown').hidden = true;
  element('document').hidden = false;
  element('editor').hidden = false;
  element('new-path-label').hidden = false;
  element('new-path').required = true;
  element('save-document').textContent = 'Save file';
  showDraftSize();
  element('new-path').focus();
}));

function filterFiles() {
  const query = element('query').value.trim().toLowerCase();
  const matches = crateFiles.filter(file => file.path.toLowerCase().includes(query));
  const tree = element('tree');
  tree.replaceChildren();
  if (matches.length) tree.append(fileTree(matches));
  else tree.textContent = query ? 'No matching files.' : 'This Crate has no documents yet.';
}

async function loadFiles(space, current) {
  const did = viewerDid;
  const pending = operation('list_documents', { space });
  let fresh = false;
  if (did) cacheReady.then(() => cache.files(did, space)).then(cached => {
    if (cached && !fresh && current === view) showFiles(space, cached);
  });
  let listed;
  try {
    listed = await pending;
  } catch (error) {
    if (did && [403, 404].includes(error.status)) cache.dropCrate(did, space);
    throw error;
  } finally {
    fresh = true;
  }
  if (current !== view) return;
  if (did) cacheReady.then(() => cache.saveFiles(did, space, listed));
  showFiles(space, listed);
}

function showFiles(space, { documents, canWrite }) {
  crateFiles = documents;
  const folders = new Set();
  for (const { path } of documents) {
    const segments = path.split('/');
    for (let index = 1; index < segments.length; index++) folders.add(segments.slice(0, index).join('/'));
  }
  element('file-count').textContent = folders.size + (folders.size === 1 ? ' folder' : ' folders') +
    ' · ' + documents.length + (documents.length === 1 ? ' file' : ' files');
  element('file-count').hidden = false;
  const count = [...element('crates').querySelectorAll('[data-space]')]
    .find(entry => entry.dataset.space === space)?.querySelector('.crate-count');
  if (count) count.textContent = documents.length;
  element('export-crate').hidden = !documents.length;
  element('new-file').hidden = !canWrite;
  filterFiles();
}

async function openCrate(crate, consent = true, mode = 'push') {
  if (!discardChanges()) return false;
  const current = ++view;
  selectedSpace = crate.space;
  for (const item of element('crates').querySelectorAll('[data-space]')) {
    if (item.dataset.space === crate.space) item.setAttribute('aria-current', 'true');
    else {
      item.removeAttribute('aria-current');
      item.querySelector('.crate-count').textContent = '';
    }
  }
  element('query').value = '';
  element('space-title').textContent = crate.name;
  clearDocument();
  rememberPlace(mode);
  element('prompt').hidden = false;
  element('prompt').textContent = 'Choose a file to open it.';
  element('tree').textContent = 'Loading files…';
  element('file-count').hidden = true;
  element('export-crate').hidden = true;
  element('new-file').hidden = true;
  element('file-controls').hidden = false;
  crateFiles = [];
  element('manage-people').hidden = !(crate.mode === 'owned' && crate.kind === 'invite');
  if (hosted && crate.mode === 'invited') operation('list_invite_requests', { space: crate.space }).then(view => {
    if (selectedSpace === crate.space) element('manage-people').hidden = !(view.membersCanInvite || view.agentsAllowed || view.requests.length);
  }).catch(() => {});
  await loadFiles(crate.space, current);
  if (hosted && consent && current === view && crate.mode === 'owned' && crate.kind === 'invite' && !document.querySelector('dialog[open]')) await offerAgentConsent(crate);
  return current === view;
}

function closeSearch() {
  searchRequest++;
  element('search-results').hidden = true;
  element('result-list').replaceChildren();
}

function clearCrate() {
  view++;
  if (viewerDid && selectedSpace) places.forget(viewerDid, { space: selectedSpace });
  selectedSpace = undefined;
  crateFiles = [];
  element('file-controls').hidden = true;
  element('file-count').hidden = true;
  element('manage-people').hidden = true;
  clearDocument();
  closeSearch();
  rememberPlace('replace');
  element('prompt').hidden = false;
  element('space-title').textContent = 'Files';
  element('prompt').textContent = 'Choose a Crate to browse its files.';
  element('tree').replaceChildren();
}

function signedOut() {
  cache.clear();
  places.clear();
  viewerDid = undefined;
  cratesFresh = false;
  earlyCrates = undefined;
  directoryRequest++;
  clearCrate();
  element('workspace').hidden = true;
  element('account').hidden = true;
  element('global-search').hidden = true;
  availableCrates = [];
  element('login').hidden = false;
  element('crates').replaceChildren();
}

// Hosted boot asks for the session and the crate list together; a signed-out
// visitor gets two 401s instead of waiting for one before the other.
let earlyCrates = hosted ? operation('list_crates') : undefined;
earlyCrates?.catch(() => {});

// Returning to the tab re-lists at most once a minute; the refresh button
// always re-lists.
const returnRefreshMs = 60_000;
let cratesLoadedAt = 0;

function sharedTitle(crate) {
  return crate.write === true ? 'Shared with you · you can read and add documents' : 'Shared with you · read only';
}

async function loadCrates() {
  const current = ++directoryRequest;
  cratesLoadedAt = Date.now();
  const pending = earlyCrates ?? operation('list_crates');
  earlyCrates = undefined;
  const { crates, incomplete } = await pending;
  if (incomplete) element('status').textContent = 'Some Crate memberships could not be refreshed.';
  if (current !== directoryRequest) return {};
  cratesFresh = true;
  // A partial list could drop crates that are only temporarily unconfirmed.
  if (viewerDid && !incomplete) {
    const did = viewerDid;
    cacheReady.then(() => cache.saveCrates(did, crates));
  }
  if (selectedSpace && !crates.some(crate => crate.space === selectedSpace)) clearCrate();
  if (availableCrates.some(previous => !crates.some(crate => crate.space === previous.space))) closeSearch();
  renderCrates(crates);
  return { crates };
}

function renderCrates(crates) {
  availableCrates = crates;
  const list = element('crates');
  list.replaceChildren();
  for (const crate of crates) {
    const entry = button(crate.name, () => openCrate(crate));
    entry.setAttribute('aria-label', crate.name);
    entry.dataset.space = crate.space;
    const badge = document.createElement('span');
    badge.className = 'crate-icon ' + crate.mode;
    badge.append(icon('crate'));
    entry.title = crate.name;
    const name = document.createElement('span');
    name.className = 'crate-name';
    name.textContent = crate.name;
    name.title = crate.name;
    entry.replaceChildren(badge, name);
    const count = document.createElement('span');
    count.className = 'crate-count';
    entry.append(count);
    if (crate.mode === 'invited') {
      const tag = document.createElement('span');
      tag.className = 'shared';
      tag.textContent = 'Shared';
      tag.title = sharedTitle(crate);
      entry.append(tag);
    }
    if (crate.space === selectedSpace) {
      entry.setAttribute('aria-current', 'true');
      count.textContent = crateFiles.length;
    }
    list.append(entry);
  }
  if (!crates.length) {
    list.textContent = 'No accessible Crates.';
    element('prompt').textContent = 'Crates appear here when you’re granted access.';
  } else if (!selectedSpace) {
    element('prompt').textContent = 'Choose a Crate to browse its files.';
  }
}

// Only a viewer the vault reader is enabled for ever loads its code (which is
// served to no one else): to revoke their grant at the PDS on sign-out.
let vaultReaderEnabled = false;
let vaultReaderDid;
const endVaultReader = () => endReaderSession(vaultReaderEnabled ? { revoke: () => import('/app/vault-app.js').then(app => app.revokeStoredSession({ viewerDid: vaultReaderDid })) } : {});

async function signedIn(viewer) {
  vaultReaderEnabled = hosted && viewer.features?.vaultReader === true;
  vaultReaderDid = vaultReaderEnabled ? viewer.did : undefined;
  if (hosted && !vaultReaderEnabled) endVaultReader();
  // A plain link: the reader's code is only ever loaded on its own page.
  element('vault-link').hidden = !vaultReaderEnabled;
  element('login').hidden = true;
  element('workspace').hidden = false;
  element('account').hidden = false;
  element('identity').textContent = viewer.handle;
  setAvatar(element('account-avatar'), viewer.handle, viewer);
  element('account-name').replaceChildren(viewer.displayName || viewer.handle, agentBadge(viewer));
  element('account-handle').textContent = '@' + viewer.handle;
  element('account-handle').hidden = !viewer.displayName;
  element('global-search').hidden = false;
  element('nav-toggle').hidden = false;
  element('search-toggle').hidden = false;
  element('new-crate').hidden = !hosted;
  if (hosted) operation('can_create').then(({ community }) => {
    element('community-choice').hidden = !community;
  }).catch(() => { element('community-choice').hidden = true; });
  element('crates').textContent = 'Loading Crates…';
  viewerDid = viewer.did;
  indexedSearch = viewer.indexedSearch === true;
  cacheReady = viewer.did ? cache.claim(viewer.did) : Promise.resolve();
  if (viewer.did) {
    const did = viewer.did;
    cacheReady.then(() => cache.crates(did)).then(cached => {
      if (cached?.length && !cratesFresh && viewerDid === did) renderCrates(cached);
    });
  }
  try {
    const { crates } = await loadCrates();
    const requested = new URLSearchParams(location.search).get('crate');
    const created = requested && crates?.find(crate => crate.space === requested);
    const params = new URLSearchParams(location.search);
    const hash = new URLSearchParams(location.hash.slice(1));
    if (params.has('manage') || params.has('invite')) {
      history.replaceState(null, '', location.pathname);
      if (created) await openCrate(created, false);
      if (created && params.has('manage')) {
        if (hash.has('agent')) await openAgentDialog(created, hash.get('agent'));
        else await openPeople(created, hash.get('invite'), params.get('expired'), hash.get('for'));
      }
    } else if (crates) await restorePlace(crates);
    let pendingInvite = params.get('invite');
    try {
      pendingInvite ||= sessionStorage.getItem('crate.invite');
      sessionStorage.removeItem('crate.invite');
    } catch {}
    if (pendingInvite) await showInvite(pendingInvite);
  } catch (error) {
    element('crates').textContent = 'Crates unavailable.';
    throw error;
  }
}

// Reopens the crate and document from the URL, or failing that the place this
// viewer last left, dropping anything that's gone or no longer readable.
async function restorePlace(crates) {
  let returned = '';
  try {
    returned = sessionStorage.getItem('crate.returnPlace') ?? '';
    sessionStorage.removeItem('crate.returnPlace');
  } catch {}
  const place = choosePlace({ search: location.search, returned, stored: places.get(viewerDid) });
  if (!place.space) return;
  const crate = crates.find(entry => entry.space === place.space);
  if (!crate) {
    places.forget(viewerDid, { space: place.space });
    history.replaceState(null, '', location.pathname + placeSearch(location.search) + location.hash);
    return;
  }
  const opened = await openCrate(crate, place.consent, 'replace').catch(error => {
    if ([403, 404].includes(error.status)) clearCrate();
    else element('status').textContent = error.message;
    return false;
  });
  if (!opened || !place.doc || selectedSpace !== crate.space) return;
  await openDocument(place.doc, 'replace', { restoreScroll: true }).catch(error => {
    if (![403, 404].includes(error.status)) element('status').textContent = error.message;
  });
}

window.addEventListener('popstate', action(async () => {
  if (!viewerDid) return;
  const place = readPlace(location.search);
  if (!place.space) {
    if (selectedSpace && discardChanges()) clearCrate();
    return;
  }
  if (place.space !== selectedSpace) {
    const crate = availableCrates.find(entry => entry.space === place.space);
    if (!crate || !(await openCrate(crate, false, 'none'))) return;
  }
  if (place.doc && place.doc !== openRecord?.uri) await openDocument(place.doc, 'none', { restoreScroll: true });
  else if (!place.doc && openRecord && discardChanges()) {
    view++;
    clearDocument();
    places.set(viewerDid, { space: selectedSpace });
    element('prompt').hidden = false;
  }
}));

const sidebarPreference = 'crate.sidebarCollapsed';
const toggleCrates = element('toggle-crates');

function setSidebarCollapsed(collapsed) {
  element('workspace').classList.toggle('crates-collapsed', collapsed);
  toggleCrates.setAttribute('aria-expanded', String(!collapsed));
  const label = collapsed ? 'Expand Crates pane' : 'Collapse Crates pane';
  toggleCrates.setAttribute('aria-label', label);
  toggleCrates.title = label;
}

try {
  setSidebarCollapsed(localStorage.getItem(sidebarPreference) === 'true');
} catch {
  setSidebarCollapsed(false);
}

toggleCrates.addEventListener('click', () => {
  const collapsed = toggleCrates.getAttribute('aria-expanded') === 'true';
  setSidebarCollapsed(collapsed);
  try {
    localStorage.setItem(sidebarPreference, String(collapsed));
  } catch {
    // The toggle still works when browser storage is unavailable.
  }
});

element('refresh-crates').addEventListener('click', action(loadCrates));
const relist = action(loadCrates);
const refreshOnReturn = event => {
  if (element('workspace').hidden || document.visibilityState === 'hidden') return;
  if (Date.now() - cratesLoadedAt < returnRefreshMs) return;
  relist(event);
};
window.addEventListener('focus', refreshOnReturn);
document.addEventListener('visibilitychange', refreshOnReturn);

{
  const reason = new URLSearchParams(location.search).get('signin');
  const messages = { handle: 'Enter your handle, like alice.bsky.social.', unreachable: 'We couldn’t reach that account’s server. Check the handle and try again.' };
  if (messages[reason]) {
    element('login-error').textContent = messages[reason];
    element('login-error').hidden = false;
    history.replaceState(null, '', location.pathname);
  }
  let copyAccess;
  try {
    copyAccess = sessionStorage.getItem('crate.copyAccess');
    sessionStorage.removeItem('crate.copyAccess');
  } catch {}
  if (Object.hasOwn(copyAccessText, copyAccess ?? '')) {
    element('login-error').textContent = copyAccessText[copyAccess];
    element('login-error').hidden = false;
  }
}
element('identifier').addEventListener('input', event => {
  if (event.target.value.startsWith('@')) event.target.value = event.target.value.slice(1);
});
if (hosted) element('sign-in').addEventListener('submit', () => {
  element('login-error').hidden = true;
  const submit = element('sign-in-button');
  submit.disabled = true;
  submit.classList.add('loading');
  submit.textContent = 'Opening your account…';
});
window.addEventListener('pageshow', event => {
  if (!event.persisted) return;
  const submit = element('sign-in-button');
  submit.disabled = false;
  submit.classList.remove('loading');
  submit.textContent = 'Sign in';
});

if (!hosted) element('sign-in').addEventListener('submit', action(async event => {
  const form = event.currentTarget;
  const credentials = Object.fromEntries(new FormData(form));
  try {
    await signedIn(await api('login', credentials));
  } finally {
    form.reset();
  }
}));

function closeDrawer() {
  document.body.classList.remove('drawer-open');
  element('nav-toggle').setAttribute('aria-expanded', 'false');
}
element('nav-toggle').addEventListener('click', () => {
  const open = !document.body.classList.contains('drawer-open');
  document.body.classList.toggle('drawer-open', open);
  element('nav-toggle').setAttribute('aria-expanded', String(open));
});
element('search-toggle').addEventListener('click', () => {
  document.body.classList.add('search-open');
  element('search-toggle').setAttribute('aria-expanded', 'true');
  element('global-query').focus();
});
element('global-query').addEventListener('blur', () => {
  if (element('global-query').value) return;
  document.body.classList.remove('search-open');
  element('search-toggle').setAttribute('aria-expanded', 'false');
});
element('workspace').addEventListener('click', event => {
  if (event.target === element('workspace')) closeDrawer();
});
window.addEventListener('keydown', event => {
  if (event.key === 'Escape' && document.body.classList.contains('drawer-open')) closeDrawer();
});

for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('click', event => {
    if (event.target === dialog || event.target.closest('[data-close]')) dialog.close();
  });
}

const newCrateForm = element('new-crate-form');
function syncNewCrate() {
  const kind = newCrateForm.elements.kind.value;
  const community = kind === 'community';
  element('community-field').hidden = !community;
  newCrateForm.elements.group.required = community;
  newCrateForm.action = community ? '/oauth/group-login' : '/oauth/owner-action';
  newCrateForm.elements.action.disabled = community;
  element('new-crate-note').textContent = community
    ? 'Next, approve this as an admin of the community.'
    : 'Next, your account’s server asks you to approve creating it.';
}
newCrateForm.addEventListener('change', syncNewCrate);
element('new-crate').addEventListener('click', () => {
  newCrateForm.reset();
  syncNewCrate();
  closeDrawer();
  element('new-crate-dialog').showModal();
});

let peopleSpace;
let invitee;
function personCard(person, extra) {
  const card = document.createElement('div');
  card.className = 'person';
  const avatar = document.createElement('span');
  avatar.className = 'avatar';
  setAvatar(avatar, person.handle || person.did, person);
  const text = document.createElement('span');
  const name = document.createElement('strong');
  name.append(person.displayName || person.handle || person.did, agentBadge(person));
  const handle = document.createElement('small');
  handle.textContent = person.handle === person.did ? person.did : '@' + person.handle;
  text.append(name);
  if (person.displayName) text.append(handle);
  card.append(avatar, text);
  if (extra) card.append(extra);
  return card;
}

function ownerForm(action, fields, label, size) {
  const form = document.createElement('form');
  form.method = 'post';
  form.action = '/oauth/owner-action';
  for (const [name, value] of Object.entries({ action, ...fields })) {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = value;
    form.append(input);
  }
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.className = size ? 'quiet ' + size : 'quiet';
  submit.textContent = label;
  form.append(submit);
  return form;
}

// Agents prepare crate changes over MCP and hand the owner a link; the change
// runs only after the owner approves here and on their own PDS.
const approvable = { add_agent: ['space', 'did'], invite: ['space', 'handle', 'did'], revoke: ['space', 'did'], approve: ['space', 'request', 'did'], create: ['name', 'kind'] };
function offerApproval() {
  const params = new URLSearchParams(location.search);
  const action = params.get('approve');
  if (!hosted) return;
  const review = action === 'invite' || action === 'approve';
  if (action === 'approve_agents' || ((review || action === 'add_agent') && !params.get('did'))) {
    history.replaceState(null, '', location.pathname);
    element('approve-summary').textContent = 'This older link does not identify one recipient. Ask your agent for a new link or review requests in Members.';
    element('approve-dialog').showModal();
    return;
  }
  if (!Object.hasOwn(approvable, action)) return;
  const fields = Object.fromEntries(approvable[action].map(name => [name, params.get(name) ?? '']));
  history.replaceState(null, '', location.pathname + (fields.space ? '?crate=' + encodeURIComponent(fields.space) : ''));
  const crate = availableCrates.find(entry => entry.space === fields.space)?.name ?? 'this crate';
  element('approve-summary').textContent = {
    add_agent: `Give your linked agent ${fields.did} read and write access to “${crate}” (${fields.space}) immediately after approval, without an invitation`,
    invite: `Give ${fields.handle} (${fields.did}) read and write access to “${crate}” (${fields.space})`,
    revoke: `Remove ${fields.did} from “${crate}”`,
    approve: `Give ${fields.did} read and write access to “${crate}” (${fields.space})`,
    create: `Create the ${fields.kind === 'invite' ? 'shared' : 'private'} crate “${fields.name}”`,
  }[action];
  const form = ownerForm(review ? 'review_' + action : action, fields, 'Approve');
  form.querySelector('button').className = 'primary';
  element('approve-actions').replaceChildren(element('approve-actions').querySelector('[data-close]'), form);
  element('approve-dialog').showModal();
}

function copyRow(link, label) {
  const row = document.createElement('div');
  row.className = 'copy-row';
  const input = document.createElement('input');
  input.readOnly = true;
  input.value = location.origin + '/app/?invite=' + encodeURIComponent(link);
  input.setAttribute('aria-label', label);
  const copy = button('Copy', async () => {
    await navigator.clipboard.writeText(input.value);
    copy.textContent = 'Copied';
  });
  row.append(input, copy);
  return row;
}

function requestItem(request, extra) {
  const item = document.createElement('li');
  item.className = 'request';
  const note = document.createElement('small');
  note.className = 'request-for';
  item.append(personCard(request.recipient), note, ...extra);
  return { item, note };
}

async function openMemberPeople(crate) {
  element('owner-people').hidden = true;
  element('member-people').hidden = false;
  element('members-title').textContent = 'Members of ' + crate.name;
  element('ask-form').reset();
  element('ask-person').hidden = true;
  element('send-ask').disabled = true;
  element('my-requests').textContent = 'Loading…';
  if (!element('members-dialog').open) element('members-dialog').showModal();
  const view = await operation('list_invite_requests', { space: crate.space });
  element('ask-form').hidden = !view.membersCanInvite;
  element('ask-off').hidden = view.membersCanInvite;
  element('member-add-agent').hidden = !view.agentsAllowed;
  const list = element('my-requests');
  list.replaceChildren();
  const owner = view.owner?.displayName || (view.owner?.handle ? '@' + view.owner.handle : 'the owner');
  for (const request of view.requests.toSorted((a, b) => b.createdAt - a.createdAt)) {
    const approved = request.status === 'approved' && request.invite;
    const { item, note } = requestItem(request, approved ? [copyRow(request.invite, 'Invite link')] : []);
    note.textContent = request.kind === 'agent' && request.status === 'pending' ? 'Your agent · waiting for ' + owner + ' to open the crate'
      : request.status === 'pending' ? 'Waiting for ' + owner
      : approved ? 'Approved. Send them this link; it works once, only for that account.' : 'Declined';
    list.append(item);
  }
  if (!view.requests.length) list.textContent = 'No requests yet.';
}

async function loadRequests(crate) {
  const view = await operation('list_invite_requests', { space: crate.space });
  element('members-can-invite').checked = view.membersCanInvite;
  element('auto-approve-agents').checked = view.autoApproveAgents;
  const forWhom = request => request.requester.handle ? '@' + request.requester.handle : request.requesterDid;
  const batch = view.autoApproveAgents ? view.requests.filter(row => row.kind === 'agent' && row.status === 'pending') : [];
  const rest = view.requests.filter(row => !batch.includes(row));
  element('agent-consent').hidden = !batch.length;
  element('agent-consent').querySelector('[name=space]').value = crate.space;
  element('agent-consent-title').textContent = batch.length === 1 ? 'Add a member’s agent?' : 'Add ' + batch.length + ' members’ agents?';
  element('agent-consent-list').replaceChildren(...batch.map(request => {
    const { item, note } = requestItem(request, []);
    note.textContent = 'Agent of ' + forWhom(request);
    return item;
  }));
  const added = element('agent-added');
  added.replaceChildren(...(view.added ?? []).map(request => {
    const item = document.createElement('li');
    const text = document.createElement('p');
    const name = document.createElement('strong');
    name.textContent = request.recipient.handle || request.recipientDid;
    text.append('Added: ', name, agentBadge(request.recipient), ' for ' + forWhom(request));
    const undo = ownerForm('revoke', { space: crate.space, did: request.recipientDid }, 'Undo');
    const ok = button('Dismiss', async () => { await operation('dismiss_added', { space: crate.space, id: request.id }); item.remove(); });
    ok.className = 'quiet';
    item.append(text, undo, ok);
    return item;
  }));
  element('request-section').hidden = !rest.length;
  element('requests-title').textContent = 'Requests (' + rest.length + ')';
  const list = element('request-list');
  list.replaceChildren();
  for (const request of rest) {
    const unverified = request.status === 'unverified';
    const { item, note } = requestItem(request, [
      ...(unverified ? [] : [ownerForm('approve', { space: crate.space, request: request.id }, 'Approve')]),
      button('Decline', async () => {
        await operation('decline_invite_request', { space: crate.space, id: request.id });
        await loadRequests(crate);
      }),
    ]);
    note.textContent = unverified ? 'Couldn’t verify ' + (request.recipient.handle || request.recipientDid) + ' — skipped'
      : request.kind === 'agent' ? 'Agent of ' + forWhom(request) : 'Asked by ' + forWhom(request);
    item.lastChild.className = 'quiet';
    list.append(item);
  }
}

// The owner's next visit is the only time Crate can ask: it never keeps their session.
async function offerAgentConsent(crate) {
  const view = await operation('list_invite_requests', { space: crate.space }).catch(() => undefined);
  if (view?.autoApproveAgents && view.requests.some(row => row.kind === 'agent' && row.status === 'pending') || view?.added?.length) await openPeople(crate);
}

async function openPeople(crate, token, expired, recipient) {
  peopleSpace = crate.space;
  if (crate.mode === 'invited') return openMemberPeople(crate);
  element('owner-people').hidden = false;
  element('member-people').hidden = true;
  element('request-section').hidden = true;
  for (const form of [element('invite-form'), element('refresh-members')]) form.elements.space.value = crate.space;
  element('members-title').textContent = 'Members of this crate';
  element('invite-created').hidden = !token;
  if (token) element('invite-link').value = location.origin + '/app/?invite=' + encodeURIComponent(token);
  const added = element('invite-added');
  added.replaceChildren('They can access this crate now.');
  if (token && recipient) profileOf(recipient).then(person => {
    if (!person.handle) return;
    const name = document.createElement('span');
    name.textContent = person.displayName || person.handle;
    added.replaceChildren(name, agentBadge(person), ' was added. They can access this crate now.');
  });
  element('invite-form').reset();
  element('invite-form').elements.space.value = crate.space;
  element('invite-person').hidden = true;
  element('invite-handle').placeholder = 'friend.bsky.social';
  element('invite-handle').removeAttribute('aria-describedby');
  element('send-invite').disabled = true;
  element('member-list').textContent = 'Loading…';
  element('members-dialog').showModal();
  const { members } = await operation('list_members', { space: crate.space });
  const list = element('member-list');
  list.replaceChildren();
  for (const member of members) {
    const item = document.createElement('li');
    const state = member.accepted ? 'Member' : member.expired ? 'Invite expired' : 'Invited';
    const tag = document.createElement('small');
    tag.className = 'member-state';
    tag.textContent = state;
    if (!member.accepted && !member.expired) {
      tag.title = 'Invited · can access now';
      const detail = document.createElement('span');
      detail.textContent = 'can access now';
      tag.append(detail);
    }
    item.append(personCard(member, tag), ownerForm('revoke', { space: crate.space, did: member.did }, member.accepted ? 'Remove' : 'Revoke', 'small'));
    list.append(item);
  }
  if (!members.length) list.textContent = 'Nobody yet. Invite someone above.';
  await loadRequests(crate);
  if (Number(expired) > 0) element('status').textContent = expired + ' expired invite(s) removed.';
}

element('manage-people').addEventListener('click', action(async () => {
  const crate = availableCrates.find(entry => entry.space === selectedSpace);
  if (crate) await openPeople(crate);
}));
element('auto-approve-agents').addEventListener('change', action(async event => {
  const on = event.target.checked;
  await operation('set_auto_approve_agents', { space: peopleSpace, on }).catch(error => { event.target.checked = !on; throw error; });
  const crate = peopleCrate();
  if (crate) await loadRequests(crate);
}));
element('members-can-invite').addEventListener('change', action(async event => {
  const crate = availableCrates.find(entry => entry.space === peopleSpace);
  const on = event.target.checked;
  if (!on && !window.confirm('Turn off member invites? Pending requests will be removed. People already approved stay.')) {
    event.target.checked = true;
    return;
  }
  await operation('set_members_can_invite', { space: peopleSpace, on }).catch(error => {
    event.target.checked = !on;
    throw error;
  });
  if (crate) await loadRequests(crate);
}));
let askee;
element('ask-handle').addEventListener('input', () => {
  askee = undefined;
  element('send-ask').disabled = true;
  element('ask-person').hidden = true;
});
element('lookup-ask').addEventListener('click', action(async () => {
  const handle = element('ask-handle').value.trim();
  if (!handle) return;
  const card = element('ask-person');
  card.hidden = false;
  card.textContent = 'Looking up…';
  try {
    askee = await operation('resolve_handle', { handle });
    card.replaceChildren(personCard(askee));
    element('send-ask').disabled = false;
  } catch {
    card.textContent = 'We couldn’t find that handle.';
  }
}));
element('ask-form').addEventListener('submit', action(async () => {
  if (!askee) return element('lookup-ask').click();
  await operation('request_invite', { space: peopleSpace, handle: askee.handle });
  const crate = availableCrates.find(entry => entry.space === peopleSpace);
  if (crate) await openMemberPeople(crate);
  element('status').textContent = 'Request sent to the owner.';
}));
const kitGuide = 'https://github.com/bluesky-social/agent-app-kit/blob/main/skills/get-atproto-identity/SKILL.md';
function signInAs(agent) {
  const line = element('agent-signin');
  line.hidden = !agent;
  if (!agent) return;
  const name = document.createElement('strong');
  name.textContent = agent.handle;
  line.replaceChildren('When it connects, sign in as ', name, agentBadge(agent), '.');
}

// Lists the signed-in person's two-way verified agents and what they can do
// with each in this crate. The server checks every add again.
async function renderAgentPicker(crate) {
  const list = element('my-agent-list');
  const note = element('agent-picker-note');
  note.hidden = true;
  list.textContent = 'Looking for your linked agents…';
  const { agents } = await operation('list_my_agents', {});
  list.replaceChildren();
  if (!agents.length) {
    const empty = document.createElement('li');
    empty.className = 'agent-empty';
    const link = document.createElement('a');
    link.href = kitGuide; link.target = '_blank'; link.rel = 'noopener noreferrer';
    link.textContent = 'Set up an agent identity';
    empty.append('No linked agents yet. ', link);
    list.append(empty);
    return;
  }
  const say = text => { note.hidden = false; note.textContent = text; };
  const pending = crate?.mode === 'invited' ? (await operation('list_invite_requests', { space: crate.space })).requests : [];
  const members = crate?.mode === 'owned' && crate.kind === 'invite' ? (await operation('list_members', { space: crate.space })).members : [];
  if (!crate) say('Open a crate to add your agent to it.');
  else if (crate.mode === 'owned' && crate.kind !== 'invite') say('Private crates are just for you. Make a shared crate to work with your agent.');
  else if ((crate.mode === 'group' || crate.kind === 'community')) say('Community crates follow the community’s members. Ask a community admin to add your agent to the community.');
  for (const agent of agents) {
    const item = document.createElement('li');
    let control;
    const label = 'Add to ' + crate?.name;
    if (crate?.mode === 'owned' && crate.kind === 'invite') {
      control = members.some(member => member.did === agent.did) ? Object.assign(document.createElement('small'), { textContent: 'In this crate' })
        : ownerForm('add_agent', { space: crate.space, did: agent.did }, label);
    } else if (crate?.mode === 'invited') {
      const waiting = pending.find(row => row.kind === 'agent' && row.recipientDid === agent.did && row.status === 'pending');
      control = waiting ? Object.assign(document.createElement('small'), { textContent: 'Waiting for the owner to open the crate' })
        : button(label, async () => {
          await operation('request_agent', { space: crate.space, did: agent.did });
          signInAs(agent);
          await renderAgentPicker(crate);
          element('status').textContent = 'Asked the owner to add ' + agent.handle + '.';
        });
    } else if (crate?.mode === 'group' || crate?.kind === 'community') {
      control = button('Copy handle', async () => { await navigator.clipboard.writeText(agent.handle); element('status').textContent = 'Copied ' + agent.handle + '.'; });
    }
    if (control?.tagName === 'BUTTON') control.className = 'quiet';
    item.append(personCard(agent));
    if (control) item.append(control);
    list.append(item);
  }
}

async function openAgentDialog(crate, agentDid) {
  if (element('members-dialog').open) element('members-dialog').close();
  if (element('agent-dialog').open) element('agent-dialog').close();
  signInAs(undefined);
  element('agent-dialog').showModal();
  await renderAgentPicker(crate).catch(() => { element('my-agent-list').textContent = 'Couldn’t load your agents.'; });
  if (agentDid) signInAs(await profileOf(agentDid));
}
const peopleCrate = () => availableCrates.find(entry => entry.space === peopleSpace);
element('invite-agent').addEventListener('click', action(() => openAgentDialog(peopleCrate())));
element('member-add-agent').addEventListener('click', action(() => openAgentDialog(peopleCrate())));
element('invite-handle').addEventListener('input', () => {
  invitee = undefined;
  element('send-invite').disabled = true;
  element('invite-person').hidden = true;
});
element('lookup-invite').addEventListener('click', action(async () => {
  const handle = element('invite-handle').value.trim();
  if (!handle) return;
  const card = element('invite-person');
  card.hidden = false;
  card.textContent = 'Looking up…';
  try {
    invitee = await operation('resolve_handle', { handle });
    card.replaceChildren(personCard(invitee));
    element('send-invite').disabled = false;
  } catch {
    card.textContent = 'We couldn’t find that handle.';
  }
}));
element('invite-form').addEventListener('submit', event => {
  if (!invitee) {
    event.preventDefault();
    element('lookup-invite').click();
  }
});
element('copy-invite').addEventListener('click', action(async () => {
  await navigator.clipboard.writeText(element('invite-link').value);
  element('copy-invite').textContent = 'Copied';
}));

async function showInvite(token) {
  const detail = element('invite-detail');
  const accept = element('accept-invite');
  accept.hidden = true;
  element('invite-dialog').showModal();
  const view = await operation('view_invite', { token });
  const line = text => { const p = document.createElement('p'); p.textContent = text; return p; };
  if (view.status === 'ready') {
    detail.replaceChildren(personCard(view.owner), line('invited you to “' + view.name + '”. You can read it and add documents.'));
    accept.hidden = false;
    accept.onclick = action(async () => {
      const { space } = await operation('accept_invite', { token });
      element('invite-dialog').close();
      const { crates } = await loadCrates();
      const crate = crates?.find(entry => entry.space === space);
      if (crate) await openCrate(crate);
    });
  } else if (view.status === 'wrong-account') {
    detail.replaceChildren(line('This invite is for a different account:'), personCard(view.recipient), line('Sign out and sign in as that account to accept it.'));
  } else if (view.status === 'accepted') {
    detail.replaceChildren(line('You’ve already accepted this invite. The crate is in your list.'));
  } else {
    detail.replaceChildren(line('This invite has expired, was revoked, or was already used.'));
  }
}

element('sign-out').addEventListener('click', action(async () => {
  if (!discardChanges()) return;
  // Before signing out of Crate, which closes the gated reader code to us.
  const copyAccess = await endVaultReader();
  // Shown on the sign-in page after the reload.
  if (Object.hasOwn(copyAccessText, copyAccess ?? '')) try { sessionStorage.setItem('crate.copyAccess', copyAccess); } catch {}
  if (hosted) {
    const response = await fetch('/oauth/logout', { method: 'POST' });
    if (!response.ok) throw new Error('Could not sign out.');
  } else {
    await api('logout', {});
  }
  await cache.clear();
  location.reload();
}));

element('query').addEventListener('input', filterFiles);
element('close-results').addEventListener('click', closeSearch);
element('global-search').addEventListener('submit', action(async () => {
  const query = element('global-query').value.trim();
  closeSearch();
  if (!query) return;
  const current = searchRequest;
  let incomplete = false;
  const results = indexedSearch ? await operation('search', { query }).then(found => {
    incomplete = found.incomplete;
    return found.matches.map(file => ({
      crate: availableCrates.find(entry => entry.space === file.space) ?? { space: file.space, name: file.crateName },
      file,
    }));
  }) : await operation('list_crates').then(({ crates }) => Promise.all(crates.map(async crate => {
    try {
      const { matches } = await operation('search_crate', { space: crate.space, query });
      return matches.map(file => ({ crate, file }));
    } catch (error) {
      if ([403, 404].includes(error.status)) return [];
      throw error;
    }
  })));
  if (current !== searchRequest) return;
  element('search-results').hidden = false;
  const list = element('result-list');
  for (const { crate, file } of results.flat()) {
    list.append(button(crate.name + ' / ' + file.path, async () => {
      if (selectedSpace !== crate.space && !(await openCrate(crate))) return;
      await openDocument(file.uri);
      if (openRecord?.uri === file.uri) closeSearch();
    }));
  }
  if (!list.children.length) list.textContent = 'No matching documents.';
  if (incomplete) {
    const note = document.createElement('p');
    note.className = 'result-note';
    note.textContent = 'Some crates couldn’t be searched right now.';
    list.append(note);
  }
}));
window.addEventListener('keydown', event => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k' && !element('global-search').hidden) {
    event.preventDefault();
    element('global-query').focus();
  }
});

const splashStart = performance.now();
try {
  await signedIn(await api('session'));
  offerApproval();
} catch (error) {
  if (error.status === 401) {
    signedOut();
    const invite = new URLSearchParams(location.search).get('invite');
    if (invite) try { sessionStorage.setItem('crate.invite', invite); } catch {}
    const place = readPlace(location.search);
    if (place.space) try { sessionStorage.setItem('crate.returnPlace', placeSearch('', place)); } catch {}
    if (invite) element('login-description').textContent = 'Sign in to accept your Crate invite.';
  } else element('status').textContent = error.message;
} finally {
  // A short settle so the crate closes its lid instead of blinking away.
  setTimeout(() => element('splash').classList.add('done'), Math.max(0, 450 - (performance.now() - splashStart)));
}

handleTypeahead(element('identifier'));
handleTypeahead(newCrateForm.elements.group);
handleTypeahead(element('invite-handle'), { onSelect: () => element('lookup-invite').click() });
handleTypeahead(element('ask-handle'), { onSelect: () => element('lookup-ask').click() });

const mcpUrl = location.origin + '/mcp';
element('mcp-url').value = mcpUrl;
for (const span of document.querySelectorAll('[data-mcp-url]')) span.textContent = mcpUrl;
element('connect-agent').addEventListener('click', () => {
  element('account').open = false;
  openAgentDialog(availableCrates.find(entry => entry.space === selectedSpace));
  element('copy-mcp-url').focus();
});
element('agent-dialog').addEventListener('close', () => setTimeout(() => document.querySelector('#account summary').focus()));
for (const button of document.querySelectorAll('#agent-dialog [data-copy]')) button.addEventListener('click', async () => {
  const source = element(button.dataset.copy);
  const text = source.value ?? source.textContent;
  let copied = false;
  try { await navigator.clipboard.writeText(text); copied = true; } catch {}
  if (!copied) {
    if (source.select) source.select(); else getSelection().selectAllChildren(source);
    try { copied = document.execCommand('copy'); } catch {}
  }
  element('copy-status').textContent = copied ? 'Copied!' : 'Press Ctrl+C or ⌘C to copy the selected text';
  if (!copied) return;
  button.textContent = 'Copied!';
  setTimeout(() => { button.textContent = 'Copy'; element('copy-status').textContent = ''; }, 2000);
});
const tabs = [...document.querySelectorAll('#agent-dialog [role=tab]')];
function selectTab(tab) {
  for (const other of tabs) {
    const selected = other === tab;
    other.setAttribute('aria-selected', selected);
    other.tabIndex = selected ? 0 : -1;
    element(other.getAttribute('aria-controls')).hidden = !selected;
  }
  tab.focus();
}
for (const tab of tabs) {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', event => {
    const at = tabs.indexOf(tab);
    const next = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    selectTab(tabs[(next + tabs.length) % tabs.length]);
  });
}
window.addEventListener('storage', event => { if (event.key === 'crate.theme') applyTheme(); });

// Take a snapshot of saved, visible revisions only. Never use cached bodies.
element('export-crate').addEventListener('click', action(async event => {
  const button = event.currentTarget;
  const space = selectedSpace;
  const viewer = viewerDid;
  const current = view;
  if (!space || !confirm('Download all visible saved files in “' + element('space-title').textContent +
    '” as unencrypted JSON? The copy stays on this device even if access changes.')) return;
  button.disabled = true;
  const changed = () => { throw new Error('The Crate changed. Refresh and export again.'); };
  const check = () => {
    if (selectedSpace !== space || viewer !== viewerDid || view !== current) changed();
  };
  try {
    const list = async () => (await operation('list_documents', { space })).documents;
    const initial = await list();
    const revisions = new Map(initial.map(item => [item.uri, item.cid]));
    if (!initial.length || revisions.size !== initial.length) changed();
    const documents = [];
    let bytes = 0;
    for (const item of initial) {
      check();
      const { uri, cid, authorDid, path, createdAt, markdown } = await operation('get_record', { space, uri: item.uri });
      if (!cid || cid !== item.cid || uri !== item.uri || !uri.startsWith(space + '/' + authorDid + '/') ||
          typeof markdown !== 'string' || !createdAt || !path) changed();
      const row = { uri, cid, authorDid, path, createdAt, markdown };
      bytes += utf8.encode(JSON.stringify(row)).length;
      if (bytes > 16 * 1024 * 1024) throw new Error('This export exceeds the 16 MiB preview limit.');
      documents.push(row);
    }
    check();
    const final = await list();
    check();
    for (const item of final) {
      if (revisions.get(item.uri) !== item.cid || !revisions.delete(item.uri)) changed();
    }
    if (revisions.size) changed();
    const blob = new Blob([JSON.stringify({ space, documents })], { type: 'application/json' });
    if (blob.size > 16 * 1024 * 1024) throw new Error('This export exceeds the 16 MiB preview limit.');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'crate-snapshot.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  } finally {
    button.disabled = false;
  }
}));
