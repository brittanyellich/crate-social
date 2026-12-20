// The FieldNotes migration preview (M1), served at /app/vault-migrate-preview.js
// and run on the vault reader page. Copy-only planning: it reads the viewer's
// crates through Crate's existing read operations, converts them here with the
// FieldNotes converter, and shows counts. It writes nothing, creates no vault
// or space, freezes nothing and asks for no new access. Document content stays
// in this page's memory and the DOM; nothing is logged, cached or sent back.
// Everything shown goes through textContent.

export const readOperations = Object.freeze(['list_crates', 'list_documents', 'get_record', 'profile']);
export const mappingKey = 'crate-migrate-vaults';

const loadModules = async () => {
  const [markdownIt, converter, count, links] = await Promise.all([
    import('/assets/markdown-it.js'), import('/app/vault-fieldnotes.js'), import('/app/vault-migrate-count.js'), import('/app/doc-links.js'),
  ]);
  const md = new markdownIt.default({ html: false });
  return {
    ...count,
    md,
    converter: converter.fieldnotesConverter({ MarkdownIt: markdownIt.default, headingId: links.headingId, sha256: count.sha256 }),
  };
};

function readMapping(storage) {
  try {
    const value = JSON.parse(storage?.getItem(mappingKey) ?? '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

export function migratePreview({ doc, win, viewer, omitDids, modules = loadModules }) {
  const storage = win.localStorage;
  const el = id => doc.getElementById(id);
  const make = (tag, text) => {
    const node = doc.createElement(tag);
    if (text !== undefined) node.textContent = omitDids(text);
    return node;
  };
  let generation = 0;
  let vaults = [];
  let crates = [];
  let config;
  const selects = [];

  const operation = async (name, body) => {
    if (!readOperations.includes(name)) throw new Error('not a read operation');
    const response = await win.fetch('/api/operations/' + name, {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
    });
    if (!response.ok) throw Object.assign(new Error('read failed'), { status: response.status });
    return response.json();
  };
  const status = text => { el('migrate-status').textContent = text; };

  // The vault choices for each crate row. Options carry indexes, never refs.
  function fillVaultSelect(select, crate) {
    const stored = readMapping(storage)[crate.space];
    const pick = vaults.some(vault => vault.ref === stored) ? stored : modulesLoaded?.defaultVault(crate.name, vaults);
    const placeholder = make('option', vaults.length ? 'Choose a vault' : 'Choose a vault (connect FieldNotes to list vaults)');
    placeholder.value = '';
    select.replaceChildren(placeholder, ...vaults.map((vault, index) => {
      const option = make('option', vault.name);
      option.value = String(index);
      return option;
    }));
    select.value = pick ? String(vaults.findIndex(vault => vault.ref === pick)) : '';
  }
  let modulesLoaded;

  function row(list, label, count) {
    const item = make('li', label + ': ' + count);
    list.append(item);
  }

  function renderCrate(crate, result) {
    const section = make('section');
    section.className = 'migrate-crate';
    section.append(make('h3', crate.name));
    const mapping = make('label', 'Target vault ');
    const select = doc.createElement('select');
    mapping.append(select);
    fillVaultSelect(select, crate);
    select.addEventListener('change', () => {
      const chosen = /^\d+$/.test(select.value) ? vaults[Number(select.value)]?.ref : undefined;
      const map = readMapping(storage);
      if (chosen) map[crate.space] = chosen; else delete map[crate.space];
      try { storage?.setItem(mappingKey, JSON.stringify(map)); } catch {}
    });
    selects.push({ select, crate });
    if (result.empty) {
      const note = make('p', '0 docs, nothing to copy');
      note.className = 'migrate-empty';
      section.append(note, mapping);
      return section;
    }
    section.append(make('p', result.docs + ' docs · ' + result.toCopy + ' to copy · ' + result.skippedDocs + ' will be skipped · ' +
      result.clean + ' convert cleanly · ' + result.pages + ' pages, ' + result.blocks + ' blocks'), mapping);
    section.append(make('h4', 'Will skip'));
    const skips = make('ul');
    for (const [name, label] of Object.entries(modulesLoaded.skipLabels)) row(skips, label, result.skipped[name]);
    section.append(skips);
    section.append(make('p', 'In-org agent docs that will say “originally by @handle”: ' + result.attributed));
    section.append(make('h4', 'Warnings'));
    const warnings = make('ul');
    for (const name of modulesLoaded.warningCategories) row(warnings, modulesLoaded.warningLabels[name], result.warnings[name]);
    section.append(warnings);
    if (result.showPaths) {
      const details = make('details');
      details.append(make('summary', 'Docs'));
      const list = make('ul');
      for (const item of result.rows) {
        const notes = [...item.skipped.map(name => 'skip: ' + modulesLoaded.skipLabels[name]), ...item.warnings.map(name => modulesLoaded.warningLabels[name])];
        list.append(make('li', item.path + (notes.length ? ' — ' + notes.join('; ') : '')));
      }
      details.append(list);
      section.append(details);
    }
    return section;
  }

  async function readCrate(crate, at) {
    const { documents: listed } = await operation('list_documents', { space: crate.space });
    const documents = [];
    const queue = [...(listed ?? [])];
    const worker = async () => {
      while (queue.length) {
        const item = queue.shift();
        if (at !== generation) return;
        const record = await operation('get_record', { space: crate.space, uri: item.uri });
        if (record?.uri !== item.uri) throw new Error('changed');
        documents.push({ ...record, hidden: item.hidden, authorHandle: item.authorHandle });
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    const others = [...new Set(documents.map(d => d.authorDid).filter(did => did !== viewer.did && config.authors.includes(did)))];
    const profiles = new Map(await Promise.all(others.map(async did => [did, await operation('profile', { did }).catch(() => ({}))])));
    documents.sort((a, b) => String(a.path).localeCompare(String(b.path)));
    return { documents, profiles };
  }

  const run = async () => {
    const at = ++generation;
    const results = el('migrate-results');
    results.replaceChildren();
    selects.length = 0;
    const value = el('migrate-crate').value;
    const chosen = value === 'all' ? crates : /^\d+$/.test(value) ? [crates[Number(value)]].filter(Boolean) : [];
    if (!chosen.length) return status('Choose a crate, or all crates.');
    status('Reading and converting in this browser…');
    try {
      for (const crate of chosen) {
        const { documents, profiles } = await readCrate(crate, at);
        if (at !== generation) return;
        const result = modulesLoaded.previewCrate({
          converter: modulesLoaded.converter, md: modulesLoaded.md, space: crate.space, ownerDid: viewer.did,
          documents, authors: config.authors, authorsValid: config.authorsValid, profiles,
        });
        results.append(renderCrate(crate, result));
      }
      status('Preview only. Nothing was copied or changed.');
    } catch {
      if (at === generation) status('Could not read a crate for the preview.');
    }
  };

  const open = async () => {
    const at = generation;
    try {
      modulesLoaded = await (typeof modules === 'function' ? modules() : modules);
      const response = await win.fetch('/app/vault-migration-config', { credentials: 'same-origin' });
      config = response.ok ? await response.json() : undefined;
      if (!config || !Array.isArray(config.authors)) config = { authors: [], authorsValid: false, excludedCrates: [], exclusionsValid: false };
      const { crates: listed } = await operation('list_crates');
      if (at !== generation) return;
      const split = modulesLoaded.migratableCrates(listed, config.exclusionsValid ? config.excludedCrates : []);
      crates = split.included;
      const choice = el('migrate-crate');
      const all = make('option', 'All crates (' + crates.length + ')');
      all.value = 'all';
      const placeholder = make('option', 'Choose a crate…');
      placeholder.value = '';
      choice.replaceChildren(placeholder, all, ...crates.map((crate, index) => {
        const option = make('option', crate.name);
        option.value = String(index);
        return option;
      }));
      const notes = el('migrate-notes');
      notes.replaceChildren();
      if (split.excluded.length) notes.append(make('li', 'Excluded by configuration: ' + split.excluded.map(crate => crate.name).join(', ')));
      if (config.authorsValid && !config.authors.length) notes.append(make('li', 'No approved-author list is set, so every doc by someone else counts as skipped.'));
      if (!config.authorsValid) notes.append(make('li', 'The approved-author list is missing or invalid, so every doc by someone else counts as skipped.'));
      if (!config.exclusionsValid) notes.append(make('li', 'The crate exclusion list is invalid, so no crate is excluded from this preview.'));
      if (!modulesLoaded.migrationReady(config)) notes.append(make('li', 'Copy is blocked until the exclusion list is set and valid.'));
      el('migrate-preview').hidden = false;
    } catch {
      status('The migration preview is unavailable.');
    }
  };
  el('migrate-run').addEventListener('click', run);

  return {
    open,
    setVaults(named) {
      vaults = Array.isArray(named) ? named.filter(vault => typeof vault?.ref === 'string') : [];
      for (const { select, crate } of selects) fillVaultSelect(select, crate);
    },
    drop() {
      generation++;
      selects.length = 0;
      el('migrate-results').replaceChildren();
      status('');
    },
  };
}
