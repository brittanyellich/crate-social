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

// The write grant (M2): its client code and the OAuth library. The copy run
// (M3, /app/vault-migrate-run.js) is the only code that writes, and only
// after the owner confirms one crate.
const loadGrant = async () => {
  const [grant, lib] = await Promise.all([import('/app/vault-migrate-grant.js'), import('/app/vault-oauth-client.js')]);
  return { grant, lib };
};

const loadRun = () => import('/app/vault-migrate-run.js');

function readMapping(storage) {
  try {
    const value = JSON.parse(storage?.getItem(mappingKey) ?? '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

export function migratePreview({ doc, win, viewer, omitDids, modules = loadModules, grantModules = loadGrant, runModules = loadRun, elsewhereMs = 6000 }) {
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
  let readerOf = () => undefined;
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
  // The vault a crate maps to, as shown: the owner's stored choice if it is
  // still listed, otherwise the one vault whose name matches the crate's.
  function shownVaultRef(crate) {
    const stored = crate && readMapping(storage)[crate.space];
    if (stored === '') return undefined;
    return vaults.some(vault => vault.ref === stored) ? stored : crate && modulesLoaded?.defaultVault(crate.name, vaults);
  }
  function fillVaultSelect(select, crate) {
    const pick = shownVaultRef(crate);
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
      // No vault chosen is kept too, so the default does not come back.
      map[crate.space] = chosen ?? '';
      try { storage?.setItem(mappingKey, JSON.stringify(map)); } catch {}
      if (crate === previewed) previewedRef = chosen;
      // A changed target undoes any review and changes the vault to allow.
      done = '';
      showGrantTarget();
      showCopyReview();
    });
    selects.push({ select, crate });
    if (result.empty) {
      const note = make('p', '0 docs, nothing to copy');
      note.className = 'migrate-empty';
      section.append(note, mapping);
      return section;
    }
    section.append(make('p', result.docs + ' docs · ' + result.toCopy + ' to copy · ' + result.skippedDocs + ' will be skipped · ' +
      result.clean + ' convert cleanly · ' + result.pages + ' pages (' + result.folderPages + ' folder pages), ' + result.blocks + ' blocks'), mapping);
    section.append(make('p', result.blocks + ' blocks' + (result.kinds.length ? ': ' + result.kinds.map(([kind, n]) => n + ' ' + kind).join(', ') : '') +
      ' (rich blocks ' + (result.richBlocks ? 'on' : 'off') + ')'));
    section.append(make('p', "Folders whose documents are all skipped aren't created."));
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

  // The one crate whose preview is showing: the crate the next steps use.
  // Its target, as shown in this page: storage written elsewhere never
  // changes it.
  let previewed;
  let previewedRef;
  const run = async () => {
    const at = ++generation;
    const results = el('migrate-results');
    results.replaceChildren();
    selects.length = 0;
    previewed = undefined;
    previewedRef = undefined;
    done = '';
    showGrantTarget();
    showCopyReview();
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
          documents, authors: config.authors, authorsValid: config.authorsValid, profiles, richBlocks: config.richBlocks === true,
        });
        results.append(renderCrate(crate, result));
      }
      if (chosen.length === 1) {
        // The target shown is stored, so the steps below use what is shown.
        const crate = chosen[0];
        const ref = shownVaultRef(crate);
        const map = readMapping(storage);
        if (ref && map[crate.space] !== ref) {
          map[crate.space] = ref;
          try { storage?.setItem(mappingKey, JSON.stringify(map)); } catch {}
        }
        previewed = crate;
        previewedRef = ref;
      }
      status('Preview only. Nothing was copied or changed. ' + modulesLoaded.converterText(config));
      showGrantTarget();
      showCopyReview();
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
      cratesListed = true;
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
      notes.append(make('li', config.richBlocks === true
        ? 'Rich blocks are on: tables, footnote definitions and typed callouts become FieldNotes table, footnote and callout blocks.'
        : 'Rich blocks are off: tables stay Markdown code blocks, footnotes stay text and typed callouts stay quotes.'));
      if (!modulesLoaded.migrationReady(config)) notes.append(make('li', 'Copy is blocked until the exclusion and author lists are set and valid.'));
      showGrantTarget();
      showCopyReview();
      el('migrate-preview').hidden = false;
      await dropStaleGrants();
      await finishGrant();
      await afterGrant();
    } catch {
      status('The migration preview is unavailable.');
    }
  };
  el('migrate-run').addEventListener('click', run);
  // A different crate needs its own preview before the steps below.
  el('migrate-crate').addEventListener('change', () => {
    // A preview still reading for the old crate is dropped.
    generation++;
    done = '';
    el('migrate-results').replaceChildren();
    selects.length = 0;
    previewed = undefined;
    status('');
    showGrantTarget();
    showCopyReview();
  });

  // The write grant, one per vault. Only vaults listVaults returned, with the
  // viewer as authority, can be chosen; the button stays disabled unless the
  // configuration, fetched again at the click, is ready.
  let grantLoaded;
  const grants = new Map();
  const grantStatus = text => { el('migrate-grant-status').textContent = [text, earlier].filter(Boolean).join(' '); };
  // Sign-out ends copying for this page load: 'here' (the reader's button) or
  // 'elsewhere' (another tab, which revokes what is stored).
  let ended;
  const stopping = new AbortController();
  // Each grant is revoked once, however many callers end it: a second revoke()
  // finds nothing left and would report success after a failure.
  const endings = new Map();
  let unconfirmed = false;
  const endGrant = grant => {
    if (!endings.has(grant)) {
      endings.set(grant, grant.revoke().then(ok => ok === true, () => false).then(ok => {
        if (!ok) unconfirmed = true;
        return ok;
      }));
    }
    return endings.get(grant);
  };
  // Whether the PDS confirmed the revocation decides the wording.
  const grantText = outcome => grantLoaded?.grant?.copyAccessText?.[outcome] ?? 'Copy access was removed from this browser.';
  const grantFor = async skey => {
    grantLoaded ??= await (typeof grantModules === 'function' ? grantModules() : grantModules);
    const { grant, lib } = grantLoaded;
    if (!grants.has(skey)) {
      grants.set(skey, grant.migrateGrantFor({ win, lib, ownerDid: viewer.did, skey }));
    }
    return grants.get(skey);
  };
  const vaultKey = ref => {
    if (typeof ref !== 'string' || !ref.startsWith('at:space/' + viewer.did + '/ink.fieldnotes.vault/')) return undefined;
    return ref.slice(('at:space/' + viewer.did + '/ink.fieldnotes.vault/').length);
  };
  // The vault to allow is the previewed crate's target, one of the owner's.
  const grantVault = () => mappedVault(copyCrate());
  const grantVaults = () => vaults.filter(vault => vaultKey(vault.ref) !== undefined);
  function showGrantTarget() {
    const vault = grantVault();
    el('migrate-grant-target').textContent = vault ? omitDids('Target vault: ' + vault.name) : '';
    el('migrate-grant-allow').textContent = omitDids(vault ? 'Allow copying to ' + vault.name : 'Allow copying');
    el('migrate-grant-allow').disabled = !vault || !config || !modulesLoaded?.migrationReady(config);
    showNext();
  }
  el('migrate-grant-allow').addEventListener('click', async () => {
    const allow = el('migrate-grant-allow');
    allow.disabled = true;
    try {
      const response = await win.fetch('/app/vault-migration-config', { credentials: 'same-origin', cache: 'no-store' });
      const fresh = response.ok ? await response.json() : undefined;
      if (fresh) config = fresh;
      if (!fresh || !modulesLoaded.migrationReady(fresh)) {
        return grantStatus('Copy is blocked until the exclusion and author lists are set and valid.');
      }
      const vault = grantVault();
      if (!vault?.skey) return grantStatus('Choose a vault first.');
      grantStatus('Opening FieldNotes to ask for access to ' + vault.name + '…');
      const grant = await grantFor(vault.skey);
      if (ended) return;
      await grant.begin();
    } catch {
      grantStatus('Could not reach your account’s server. Try again.');
    } finally {
      showGrantTarget();
    }
  });
  el('migrate-grant-revoke').addEventListener('click', async () => {
    const vault = grantVault();
    const ending = [...grants.values()];
    if (vault?.skey && !grants.has(vault.skey)) {
      try { ending.push(await grantFor(vault.skey)); } catch {}
    }
    grants.clear();
    grantedSkey = undefined;
    done = '';
    showGrantTarget();
    showCopyReview();
    grantStatus('Revoking copy access…');
    const revoked = await Promise.all(ending.map(endGrant));
    grantStatus(grantText(revoked.every(Boolean) ? 'revoked' : 'failed'));
  });

  // Back from FieldNotes at /oauth/vault-migrate/<skey>/callback: the code
  // and the URL are dropped at once, the session kept only if it checks out.
  const callback = /^\/oauth\/vault-migrate\/([^/]+)\/callback$/.exec(win.location?.pathname ?? '');
  const callbackParams = callback && new URLSearchParams(win.location.hash.slice(1));
  if (callback) win.history.replaceState(null, '', '/app/vault');
  // Any write grant stored before this page load is not this run's: it is
  // revoked at the PDS and wiped. Only the vault whose consent is coming back
  // right now keeps its (pending) state.
  let dropping;
  function dropStaleGrants() {
    return dropping ??= (async () => { try {
      grantLoaded ??= await (typeof grantModules === 'function' ? grantModules() : grantModules);
      const { grant, lib } = grantLoaded;
      const { ended: count, failed } = await grant.revokeMigrateGrants({ win, lib, ownerDid: viewer.did, keep: callback ? callback[1] : undefined });
      if (failed) unconfirmed = true;
      if (count) earlier = 'Copy access from an earlier visit was ended. ' + grantText(failed ? 'failed' : 'revoked');
    } catch {
      unconfirmed = true;
      earlier = 'Copy access from an earlier visit was ended. ' + grantText('failed');
    }
    if (earlier) grantStatus('');
  })();
  }
  // Whether stale grants were confirmed revoked at the PDS, shown with
  // whatever this load's consent says.
  let earlier = '';
  // Once per page load: the code captured at load is redeemed at most once.
  let finishing;
  let grantedSkey;
  function finishGrant() {
    return finishing ??= (async () => {
      if (!callback || ended) return;
      const skey = callback[1];
      try {
        const grant = await grantFor(skey);
        const result = await grant.complete(callbackParams);
        if (result.revoked === false) unconfirmed = true;
        if (ended) {
          // Consent came back after the sign-out: not kept.
          if ((await grant.revoke()) !== true) unconfirmed = true;
          return;
        }
        if (result.ok) {
          grantedSkey = skey;
          showNext();
          return grantStatus('Copy access granted for this vault. Nothing has been copied yet.');
        }
        const access = result.revoked === undefined ? '' : ' ' + grantText(result.revoked ? 'revoked' : 'failed');
        grantStatus((result.reason === 'scope'
          ? 'The access granted was not the create-only access Crate asked for, so nothing was kept.'
          : 'Copy access was not granted.') + access);
      } catch {
        grantStatus('Copy access was not granted.');
      }
    })();
  }
  // Back from consent with a good grant, once the crates and vaults are
  // known: select the granted vault and, when exactly one crate maps to it,
  // that crate for the preview and the copy, and preview it (read-only).
  let resumed = false;
  let cratesListed = false;
  let vaultsListed = false;
  async function afterGrant() {
    if (resumed || !grantedSkey || !cratesListed || !vaultsListed) return;
    resumed = true;
    const owned = grantVaults();
    const at = owned.findIndex(vault => vaultKey(vault.ref) === grantedSkey);
    if (at < 0) {
      // Granted for a vault the owner's list does not have: never kept.
      const grant = grants.get(grantedSkey);
      grants.delete(grantedSkey);
      const ok = grant ? await endGrant(grant) : true;
      return grantStatus('That vault is not one of yours, so its copy access was not kept. ' + grantText(ok ? 'revoked' : 'failed'));
    }
    const matching = crates.map((crate, index) => [crate, index]).filter(([crate]) => shownVaultRef(crate) === owned[at].ref);
    if (matching.length !== 1) return;
    const index = String(matching[0][1]);
    el('migrate-crate').value = index;
    await run();
  }

  // The copy run (M3): one crate, into the vault mapped to it, with this
  // run's grant for that vault. Review first, then copy.
  let reviewed;
  let copying = false;
  let running;
  const copyStatus = text => { el('migrate-copy-status').textContent = text; };
  const copyCrate = () => {
    const value = el('migrate-crate').value;
    const crate = /^\d+$/.test(value) ? crates[Number(value)] : undefined;
    return crate && crate === previewed ? crate : undefined;
  };
  // What to do next, in plain words, from what this page knows.
  let done = '';
  function showNext() {
    const value = el('migrate-crate').value;
    const crate = /^\d+$/.test(value) ? crates[Number(value)] : undefined;
    const vault = grantVault();
    el('migrate-next').textContent = omitDids(
      done ? 'Done: ' + done
      : !config || !modulesLoaded?.migrationReady(config) ? 'Next: copy is blocked until the exclusion and author lists are set and valid.'
      : !crate ? (value === 'all' ? 'Next: choose one crate to copy.' : 'Next: choose a crate.')
      : !copyCrate() ? 'Next: preview ' + crate.name + '.'
      : !vault ? 'Next: choose a target vault for ' + crate.name + '.'
      : !(grantedSkey === vault.skey && grants.has(vault.skey)) ? 'Next: allow copying to ' + vault.name + '.'
      : reviewed ? 'Next: copy now.'
      : 'Next: review the copy.');
  }
  // The target is the vault shown for the crate (stored or default), only
  // if it is one of the owner's listed vaults; Review then needs this load's
  // grant for exactly that vault's skey.
  const mappedVault = crate => {
    const ref = crate && crate === previewed ? previewedRef : undefined;
    const vault = ref && grantVaults().find(v => v.ref === ref);
    return vault && { ...vault, skey: vaultKey(vault.ref) };
  };
  function showCopyReview() {
    reviewed = undefined;
    el('migrate-copy-confirm').textContent = '';
    el('migrate-copy-start').disabled = true;
    el('migrate-copy-review').disabled = copying || !copyCrate() || !config || !modulesLoaded?.migrationReady(config);
    showNext();
  }
  const freshConfig = async () => {
    const response = await win.fetch('/app/vault-migration-config', { credentials: 'same-origin', cache: 'no-store' });
    return response.ok ? response.json() : undefined;
  };
  // The crate's docs, read again and planned against `using` (a config).
  const planCrate = async (crate, using, run) => {
    if (!run.copyAllowed(using, crate.space)) throw new Error('excluded crate');
    const before = config;
    config = using;
    try {
      const at = generation;
      const { documents } = await readCrate(crate, at);
      if (at !== generation) throw new Error('interrupted');
      return run.copyPlan({
        converter: modulesLoaded.converter, sha256: modulesLoaded.sha256, space: crate.space, ownerDid: viewer.did,
        documents, authors: using.authors, authorsValid: using.authorsValid, classifyDocument: modulesLoaded.classifyDocument, attributionBlocks: modulesLoaded.attributionBlocks,
        richBlocks: using.richBlocks === true,
      });
    } finally {
      config = before ?? using;
    }
  };
  el('migrate-copy-review').addEventListener('click', async () => {
    const crate = copyCrate();
    done = '';
    showCopyReview();
    const vault = mappedVault(crate);
    if (!crate) return;
    if (!vault?.skey) return copyStatus('Choose a target vault for this crate in the preview first.');
    // Without its reader, a copy could be written but never verified.
    if (vault.unopened) return copyStatus('Could not open this vault, so a copy could not be checked. Reload the page to try again.');
    el('migrate-copy-review').disabled = true;
    try {
      const fresh = await freshConfig();
      if (fresh) config = fresh;
      if (!fresh || !modulesLoaded.migrationReady(fresh)) return copyStatus('Copy is blocked until the exclusion and author lists are set and valid.');
      const run = await (typeof runModules === 'function' ? runModules() : runModules);
      if (!run.copyAllowed(fresh, crate.space)) {
        copyStatus('This crate is excluded by configuration.');
        return void (el('migrate-next').textContent = 'Blocked: this crate is excluded by configuration.');
      }
      const plan = await planCrate(crate, fresh, run);
      const grant = grants.get(vault.skey);
      const session = grant && await grant.session();
      const skipped = plan.skippedDocs;
      el('migrate-copy-confirm').textContent = omitDids('Copy “' + crate.name + '” into the vault “' + vault.name + '”: ' +
        plan.docs.length + ' docs as ' + plan.pages + ' pages (' + plan.folderPages + ' folder pages) and ' + plan.blocks + ' blocks; ' + skipped + ' docs skipped.');
      if (!session) return copyStatus('Allow copying to this vault first. FieldNotes asks once per vault.');
      if (!plan.docs.length) return copyStatus('Nothing to copy.');
      // The crate or target changed while this review was reading.
      if (ended || crate !== copyCrate() || mappedVault(crate)?.ref !== vault.ref) return;
      reviewed = { crate, vault, run };
      el('migrate-copy-start').disabled = false;
      copyStatus('');
      showNext();
    } catch {
      copyStatus('Could not read this crate.');
    } finally {
      el('migrate-copy-review').disabled = copying || !copyCrate();
      if (!/^Blocked/.test(el('migrate-next').textContent)) showNext();
    }
  });
  el('migrate-copy-start').addEventListener('click', async () => {
    const chosen = reviewed;
    reviewed = undefined;
    el('migrate-copy-start').disabled = true;
    if (ended || !chosen || copying || chosen.crate !== copyCrate() || mappedVault(chosen.crate)?.ref !== chosen.vault.ref) return;
    copying = true;
    el('migrate-copy-review').disabled = true;
    const { crate, vault, run } = chosen;
    const grant = grants.get(vault.skey);
    grants.delete(vault.skey);
    copyStatus('Copying in this browser…');
    let counts, usedConfig;
    try {
      const work = run.copyRun({
        grant: {
          session: async () => grant?.session(),
          revoke: async () => (!grant ? true : ended === 'elsewhere' ? false : endGrant(grant)),
        },
        signal: stopping.signal,
        reader: readerOf(vault.ref), ownerDid: viewer.did, skey: vault.skey, crateSpace: crate.space, sha256: modulesLoaded.sha256,
        fetchConfig: freshConfig, migrationReady: modulesLoaded.migrationReady,
        plan: using => { usedConfig = using; return planCrate(crate, using, run); },
        onProgress: ({ created, alreadyPresent, total }) => ended || copyStatus('Copying in this browser… ' + (created + alreadyPresent) + ' of ' + total + ' records'),
      });
      running = { grant, run, settled: work.then(() => {}, () => {}) };
      counts = await work;
    } finally {
      copying = false;
      running = undefined;
      el('migrate-copy-review').disabled = !copyCrate();
    }
    // The converter build goes in the visible text, so it survives being
    // copied into a log; nothing else records it.
    // Another tab's sign-out says there what became of the access.
    const access = ended === 'elsewhere' ? (unconfirmed ? 'failed' : undefined) : counts.revoked ? 'revoked' : 'failed';
    copyStatus([run.outcomeText(ended ? 'signedOut' : counts.outcome), access && grantText(access), usedConfig && modulesLoaded.converterText(usedConfig)].filter(Boolean).join(' '));
    if (!ended) done = crate.name + ': ' + run.outcomeText(counts.outcome);
    showNext();
    const list = el('migrate-copy-counts');
    list.replaceChildren();
    for (const [label, value] of run.countRows(counts)) row(list, label, value);
  });

  return {
    open,
    setVaults(named, reader) {
      vaults = Array.isArray(named) ? named.filter(vault => typeof vault?.ref === 'string') : [];
      // Only a real listing (it comes with its readers) counts; a cleared
      // library does not.
      if (typeof reader === 'function') vaultsListed = true;
      if (typeof reader === 'function') readerOf = reader;
      for (const { select, crate } of selects) fillVaultSelect(select, crate);
      showGrantTarget();
      showCopyReview();
      afterGrant().catch(() => {});
    },
    grant: skey => grants.get(skey),
    // Sign-out: stops a running copy at once and ends this page's copy access.
    // Resolves whether every revocation this page made was confirmed. For a
    // sign-out elsewhere, that tab gets to revoke what is stored, and report
    // it, before this one ends whatever is left.
    drop({ here = false } = {}) {
      generation++;
      selects.length = 0;
      el('migrate-results').replaceChildren();
      status('');
      if (ended) return Promise.resolve(!unconfirmed);
      ended = here ? 'here' : 'elsewhere';
      stopping.abort();
      if (running) copyStatus(running.run.outcomeText('signedOut'));
      const held = [...grants.values(), running?.grant].filter(Boolean);
      const settling = [running?.settled, dropping, finishing];
      grants.clear();
      grantedSkey = undefined;
      previewed = undefined;
      previewedRef = undefined;
      done = '';
      showGrantTarget();
      showCopyReview();
      return (async () => {
        if (!here) {
          if (!held.length) return true;
          await new Promise(resolve => setTimeout(resolve, elsewhereMs));
        }
        await Promise.all([...held.map(endGrant), ...settling]);
        await Promise.all(endings.values());
        return !unconfirmed;
      })();
    },
  };
}
