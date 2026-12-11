import MarkdownIt from '/assets/markdown-it.js';

const renderer = new MarkdownIt({ html: false });
renderer.renderer.rules.image = (tokens, index) => renderer.utils.escapeHtml(tokens[index].content);

const element = id => document.getElementById(id);
let selectedSpace;
let view = 0;
let directoryRequest = 0;
let openRecord;
let availableCrates = [];
let crateFiles = [];
let newFile = false;
let searchRequest = 0;
const hosted = document.body.dataset.authMode === 'atproto';
if (hosted) {
  document.querySelector('.environment').remove();
  document.querySelector('.storage').hidden = true;
  element('login-description').textContent = 'Continue with your ATProto account.';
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
    parent.set(file.uri, { name, uri: file.uri });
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
  element(id).innerHTML = renderer.render(markdown);
}

function discardChanges() {
  return element('editor').hidden || (newFile ? !element('draft').value && !element('new-path').value : element('draft').value === openRecord?.markdown) ||
    window.confirm('Discard your unsaved changes?');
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

function showDocument(record) {
  openRecord = record;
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
  element('author-avatar').textContent = record.authorHandle[0].toUpperCase();
  const author = document.createElement('strong');
  author.textContent = record.authorHandle;
  element('attribution').replaceChildren('Saved by ', author);
  for (const file of element('tree').querySelectorAll('[data-uri]')) {
    if (file.dataset.uri === record.uri) file.setAttribute('aria-current', 'page');
    else file.removeAttribute('aria-current');
  }
  element('edit-document').hidden = !record.canEdit;
  element('markdown').hidden = false;
  renderMarkdown('markdown', record.markdown);
  element('document').hidden = false;
  element('prompt').hidden = true;
}

function clearDocument() {
  openRecord = undefined;
  closeEditor();
  element('document').hidden = true;
  element('document-toolbar').hidden = true;
  element('document-menu').open = false;
  for (const id of ['markdown', 'attribution', 'document-path']) element(id).textContent = '';
}

async function openDocument(uri) {
  if (!discardChanges()) return;
  const current = ++view;
  clearDocument();
  const record = await operation('get_record', { space: selectedSpace, uri });
  if (current === view) {
    showDocument(record);
    if (matchMedia('(max-width: 45rem)').matches) element('reader').scrollIntoView({ block: 'start' });
  }
}

element('edit-document').addEventListener('click', () => {
  if (!openRecord?.canEdit) return;
  element('editor').hidden = false;
  element('save-document').textContent = 'Save changes';
  element('edit-document').hidden = true;
  element('markdown').hidden = true;
  element('draft').value = openRecord.markdown;
  renderMarkdown('edit-preview', openRecord.markdown);
  element('draft').focus();
});

element('draft').addEventListener('input', () => renderMarkdown('edit-preview', element('draft').value));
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
      const receipt = await operation('update_record', { space, uri: record.uri, expectedCid: record.cid, markdown });
      if (current !== view) return;
      showDocument({ ...record, ...receipt, markdown });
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
  const { documents, canWrite } = await operation('list_documents', { space });
  if (current !== view) return;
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
  element('new-file').hidden = !canWrite;
  filterFiles();
}

async function openCrate(crate) {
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
  element('prompt').hidden = false;
  element('prompt').textContent = 'Choose a file to open it.';
  element('tree').replaceChildren();
  element('file-count').hidden = true;
  element('new-file').hidden = true;
  element('file-controls').hidden = false;
  crateFiles = [];
  await loadFiles(crate.space, current);
  return current === view;
}

function closeSearch() {
  searchRequest++;
  element('search-results').hidden = true;
  element('result-list').replaceChildren();
}

function clearCrate() {
  view++;
  selectedSpace = undefined;
  crateFiles = [];
  element('file-controls').hidden = true;
  element('file-count').hidden = true;
  clearDocument();
  closeSearch();
  element('prompt').hidden = false;
  element('space-title').textContent = 'Files';
  element('prompt').textContent = 'Choose a Crate to browse its files.';
  element('tree').replaceChildren();
}

function signedOut() {
  directoryRequest++;
  clearCrate();
  element('workspace').hidden = true;
  element('account').hidden = true;
  element('global-search').hidden = true;
  availableCrates = [];
  element('login').hidden = false;
  element('crates').replaceChildren();
}

async function loadCrates() {
  const current = ++directoryRequest;
  const { crates, incomplete } = await operation('list_crates');
  if (incomplete) element('status').textContent = 'Some Crate memberships could not be refreshed.';
  if (current !== directoryRequest) return {};
  if (selectedSpace && !crates.some(crate => crate.space === selectedSpace)) clearCrate();
  if (availableCrates.some(previous => !crates.some(crate => crate.space === previous.space))) closeSearch();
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
    entry.replaceChildren(badge, name);
    const count = document.createElement('span');
    count.className = 'crate-count';
    entry.append(count);
    if (crate.mode === 'invited') {
      const tag = document.createElement('span');
      tag.className = 'invited';
      tag.textContent = 'Invited';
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
  return { crates };
}

async function signedIn(viewer) {
  element('login').hidden = true;
  element('workspace').hidden = false;
  element('account').hidden = false;
  element('identity').textContent = viewer.handle;
  element('account-avatar').textContent = viewer.handle[0].toUpperCase();
  element('global-search').hidden = false;
  element('new-community').hidden = !viewer.canCreateCommunity;
  element('crates').textContent = 'Loading Crates…';
  try {
    const { crates } = await loadCrates();
    const requested = new URLSearchParams(location.search).get('crate');
    const created = requested && crates?.find(crate => crate.space === requested);
    if (created) {
      history.replaceState(null, '', location.pathname);
      await openCrate(created);
    }
  } catch (error) {
    element('crates').textContent = 'Crates unavailable.';
    throw error;
  }
}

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
window.addEventListener('focus', action(async () => {
  if (!element('workspace').hidden) await loadCrates();
}));

if (!hosted) element('sign-in').addEventListener('submit', action(async event => {
  const form = event.currentTarget;
  const credentials = Object.fromEntries(new FormData(form));
  try {
    await signedIn(await api('login', credentials));
  } finally {
    form.reset();
  }
}));

element('sign-out').addEventListener('click', action(async () => {
  if (!discardChanges()) return;
  if (hosted) {
    const response = await fetch('/oauth/logout', { method: 'POST' });
    if (!response.ok) throw new Error('Could not sign out.');
  } else {
    await api('logout', {});
  }
  location.reload();
}));

element('query').addEventListener('input', filterFiles);
element('close-results').addEventListener('click', closeSearch);
element('global-search').addEventListener('submit', action(async () => {
  const query = element('global-query').value.trim();
  closeSearch();
  if (!query) return;
  const current = searchRequest;
  const { crates } = await operation('list_crates');
  const results = await Promise.all(crates.map(async crate => {
    try {
      const { matches } = await operation('search_crate', { space: crate.space, query });
      return matches.map(file => ({ crate, file }));
    } catch (error) {
      if ([403, 404].includes(error.status)) return [];
      throw error;
    }
  }));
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
}));
window.addEventListener('keydown', event => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k' && !element('global-search').hidden) {
    event.preventDefault();
    element('global-query').focus();
  }
});

try {
  await signedIn(await api('session'));
} catch (error) {
  if (error.status === 401) signedOut();
  else element('status').textContent = error.message;
}
