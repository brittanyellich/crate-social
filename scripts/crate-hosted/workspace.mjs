import { SpaceReader } from '@atproto/lex-space';
import { SpaceRef } from '@atproto/syntax';
import lexicon from '../../lexicons/social.crate.experimental.document.json' with { type: 'json' };
import { discoveryCredentials } from './discovery.mjs';
import { handleResolver } from './handles.mjs';
import { publicFetch } from './public-network.mjs';

const spaceType = 'social.crate.experimental.documents';
const collection = lexicon.id;
const limits = lexicon.defs.main.record.properties;
const recordKey = /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/;
const didPattern = /^did:[a-z0-9]+:[A-Za-z0-9.:%_-]+$/;
export const canWriteTo = crate => crate.mode === 'group' || crate.mode === 'owned' || (crate.mode === 'invited' && crate.write === true);

// Write receipts name the record in the writer's repo; Crate addresses it
// within the Space, as reads do.
function toSpaceUri(space, uri, repo) {
  const key = String(uri).split('/').pop();
  return [space, repo, collection, key].join('/');
}

export class WorkspaceError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function readSpace(viewer, space) {
  return new SpaceReader({ spaceType, collections: [] }, SpaceRef.parse(space), {
    fetch: publicFetch,
    credentialProvider: discoveryCredentials(viewer.session),
  });
}

export function showRecord({ uri, cid, repo, value }) {
  if (value?.$type !== collection ||
      typeof value.path !== 'string' || Buffer.byteLength(value.path) > limits.path.maxLength ||
      /[\\\x00-\x1f\x7f]/.test(value.path) ||
      value.path.split('/').some(segment => !segment.trim() || segment === '.' || segment === '..') ||
      typeof value.markdown !== 'string' || Buffer.byteLength(value.markdown) > limits.markdown.maxLength ||
      typeof value.createdAt !== 'string') return undefined;
  return {
    uri, cid, path: value.path, markdown: value.markdown,
    createdAt: value.createdAt, authorDid: repo, authorHandle: repo, canEdit: false,
  };
}

function validDocument(path, markdown) {
  if (typeof path !== 'string' || !path.trim() || Buffer.byteLength(path) > limits.path.maxLength ||
      /[\\\x00-\x1f\x7f]/.test(path) || path.split('/').some(segment => !segment.trim() || segment === '.' || segment === '..')) {
    throw new WorkspaceError(400, 'Enter a file path like notes/plan.md.');
  }
  if (typeof markdown !== 'string') throw new WorkspaceError(400, 'The document needs Markdown text.', 'invalid_markdown');
  const size = Buffer.byteLength(markdown);
  if (size > limits.markdown.maxLength) {
    throw new WorkspaceError(413, `The document is too large: ${size.toLocaleString('en-US')} of ${limits.markdown.maxLength.toLocaleString('en-US')} bytes (UTF-8). Shorten it or split it into smaller documents. Nothing was saved.`, 'too_large');
  }
}

async function writeOwn(viewer, nsid, body) {
  const response = await viewer.session.fetchHandler('/xrpc/' + nsid, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error('Crate write failed:', nsid, response.status, result.error, result.message);
    const why = typeof result.error === 'string' && /^[A-Za-z]{1,64}$/.test(result.error) ? result.error : 'HTTP ' + response.status;
    throw new WorkspaceError(response.status === 403 ? 403 : 503, `Your account’s server refused the save (${why}). Nothing was changed.`, 'pds_' + why.replace(' ', '_'));
  }
  return result;
}

// `indexer` (crate-indexer.mjs) is set only when CRATE_INDEX_ENABLED is on and
// the key is valid; without it every path is the live scan.
function staleCid(sent, now, verb) {
  return new WorkspaceError(409, 'This document changed since you read it (you sent CID ' + String(sent).slice(0, 80) + ', it is now ' + now + '). Read it again with get_record' +
    (verb === 'delete' ? ' and check it before deleting.' : ', re-apply your edit, and retry with the new CID.'), 'stale_cid');
}

// The record key of a document the viewer wrote in this crate, or a clear refusal.
// Records live in their author's own account, so only the author can change or
// delete one, the crate owner included.
function ownRecordKey(viewer, space, uri, crate, verb) {
  const [repo, nsid, key, ...rest] = (typeof uri === 'string' && uri.startsWith(space + '/') ? uri.slice(space.length + 1) : '').split('/');
  if (repo === viewer.did && nsid === collection && recordKey.test(key ?? '') && !rest.length) return key;
  if (repo === viewer.did || !didPattern.test(repo ?? '') || nsid !== collection) {
    throw new WorkspaceError(403, 'That isn’t a document reference in this crate. Use the uri from list_documents or get_record.', 'bad_uri');
  }
  if (verb === 'delete') {
    throw new WorkspaceError(403, crate.mode === 'owned'
      ? 'Only its author can delete this document: it’s stored in their account, not yours, even though you own this crate. To take away their access, remove them from People.'
      : 'You can only delete documents you wrote.', 'not_author');
  }
  throw new WorkspaceError(403, 'You can only edit documents you wrote, and this one was written by another account. Save your version as a new document with add_record instead.', 'not_author');
}

export const maxMarkdownBytes = limits.markdown.maxLength;

// A short, safe reason code for an unexpected error: its class name, never its message.
export const reasonCode = error => (typeof error?.name === 'string' && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'Error');

// `hides` (hideStore) is the owner hide list: documents a crate's owner has
// hidden from everyone else. Without it nothing is hidden.
// FieldNotes vaults are listed (read-only) for their owner; opening pages comes later.
const vaultNotYet = () => new WorkspaceError(409, 'This is a FieldNotes vault. Crate lists it read-only for now and can’t open its pages yet.', 'vault_not_supported');

export function createHostedWorkspace({ discovery, reader = readSpace, handleOf = handleResolver(), indexer, hides, log = console.error }) {
  const named = async items => Promise.all(items.map(async item => ({ ...item, authorHandle: await handleOf(item.authorDid) })));
  async function find(viewer, space) {
    const { crate, incomplete } = discovery.check
      ? await discovery.check(viewer, space)
      : await discovery.list(viewer).then(({ crates, incomplete }) => ({ crate: crates.find(crate => crate.space === space), incomplete }));
    if (!crate) {
      if (incomplete) throw new WorkspaceError(503, 'Crate access could not be confirmed.');
      indexer?.lostAccess(space).catch(error => log('Crate index purge failed:', error?.name, error?.status ?? ''));
      throw new WorkspaceError(403, 'Crate access denied.');
    }
    if (crate.mode === 'vault') throw vaultNotYet();
    return crate;
  }

  // The caller has just checked access with find().
  async function records(viewer, space) {
    const client = reader(viewer, space);
    const signal = AbortSignal.timeout(12_000);
    const writers = new Set();
    // This pilot scans a bounded document collection on demand.
    for await (const entry of client.writers({ limit: 100, signal })) {
      if (entry.$type === 'com.atproto.space.defs#repoRemoved') writers.delete(entry.repo);
      else writers.add(entry.repo);
      if (writers.size > 100) throw new WorkspaceError(503, 'This Crate exceeds the pilot search limit.');
    }
    // The authority drops a member from the writer set when they leave the
    // group, and adds them back only at their next write. Their documents stay
    // in their own repo, so a returning member still sees their own.
    const self = !writers.has(viewer.did);
    if (self) writers.add(viewer.did);
    let total = 0;
    const listed = await Promise.all([...writers].map(async repo => {
      const own = self && repo === viewer.did;
      const found = [];
      let cursor;
      for (let page = 0; page < 10; page++) {
        let result;
        try {
          result = await client.listRecords({ repo, collection, cursor, limit: 100, signal });
        } catch (error) {
          if (own) break;
          throw error;
        }
        for (const row of result.body.records) {
          if (row.collection !== collection || !recordKey.test(row.rkey)) continue;
          const uri = [space, repo, collection, row.rkey].join('/');
          const record = showRecord({ uri, cid: row.cid, repo, value: row.value });
          if (record) found.push(record);
          if (++total > 1000) throw new WorkspaceError(503, 'This Crate exceeds the pilot search limit.');
        }
        const next = result.body.cursor;
        if (!next) break;
        if (next === cursor || page === 9) {
          throw new WorkspaceError(503, 'This Crate exceeds the pilot search limit.');
        }
        cursor = next;
      }
      return found;
    }));
    const records = listed.flat();
    return records;
  }

  const metadata = ({ markdown: _markdown, ...record }) => record;

  // The caller has just checked access with find(). Any index failure falls
  // back to the live scan.
  async function indexed(viewer, space) {
    if (!indexer) return undefined;
    try {
      return await indexer.documents(viewer, space);
    } catch (error) {
      log('Crate index unavailable, using the live scan:', error?.name, error?.status ?? '');
      return undefined;
    }
  }

  async function searchIndexed(viewer, space, query) {
    if (!indexer) return undefined;
    try {
      return await indexer.search(viewer, space, query);
    } catch (error) {
      log('Crate index unavailable, using the live scan:', error?.name, error?.status ?? '');
      return undefined;
    }
  }
  async function searchLive(viewer, space, query) {
    const term = query.trim().toLowerCase();
    return (await records(viewer, space))
      .filter(record => (record.path + '\n' + record.markdown).toLowerCase().includes(term))
      .slice(0, 50).map(metadata);
  }

  // Hidden documents disappear for everyone but the crate's owner, who sees
  // them marked hidden so they can be unhidden. Every read path goes through this.
  const isOwner = crate => crate.mode === 'owned';
  async function visible(crate, documents) {
    const hidden = hides ? await hides.list(crate.space) : new Set();
    if (!hidden.size) return documents;
    return isOwner(crate)
      ? documents.map(document => hidden.has(document.uri) ? { ...document, hidden: true } : document)
      : documents.filter(document => !hidden.has(document.uri));
  }
  function documentKey(space, uri) {
    const [repo, nsid, key, ...rest] = (typeof space === 'string' && typeof uri === 'string' && uri.startsWith(space + '/') ? uri.slice(space.length + 1) : '').split('/');
    if (!didPattern.test(repo ?? '') || nsid !== collection || !recordKey.test(key ?? '') || rest.length) {
      throw new WorkspaceError(400, 'That isn’t a document reference in this crate. Use the uri from list_documents or get_record.', 'bad_uri');
    }
    return { repo, key };
  }

  // One rule for every listing and search: you can edit your own documents in a crate you can write to.
  const editable = (viewer, crate) => record => ({ ...record, canEdit: canWriteTo(crate) && record.authorDid === viewer.did });

  return {
    // Only the caller's selected Space. Never serialize the listing or
    // resolve author profiles for an access check.
    async inspectAccess(viewer, space) {
      const { crate, incomplete } = await discovery.check(viewer, space, { fresh: true });
      if (!crate) return { listing: incomplete ? 'unknown' : 'denied', writeReported: null };
      if (crate.space !== space) throw new Error('Unexpected Space');
      if (crate.mode === 'vault') return { listing: 'unknown', writeReported: false };
      try {
        await visible(crate, await indexed(viewer, space) ?? await records(viewer, space));
        return { listing: 'observed', writeReported: canWriteTo(crate) };
      } catch {
        return { listing: 'unknown', writeReported: canWriteTo(crate) };
      }
    },
    async run(viewer, operation, { space, uri, query, path, markdown, expectedCid, limit } = {}) {
      if (operation === 'delete_record') {
        const crate = await find(viewer, space);
        if (!canWriteTo(crate)) throw new WorkspaceError(403, 'This Crate is read-only for you.', 'read_only');
        const key = ownRecordKey(viewer, space, uri, crate, 'delete');
        if (typeof expectedCid !== 'string' || !expectedCid) {
          throw new WorkspaceError(400, 'Pass the CID you read (from get_record) as expectedCid, so a document that changed since is never deleted.', 'cid_required');
        }
        const { body } = await reader(viewer, space).getRecord(collection, key, { repo: viewer.did, signal: AbortSignal.timeout(8000) });
        if (body.cid !== expectedCid) throw staleCid(expectedCid, body.cid, 'delete');
        await writeOwn(viewer, 'com.atproto.space.deleteRecord', { space, repo: viewer.did, collection, rkey: key });
        indexer?.changed(space);
        return { deleted: uri };
      }
      if (operation === 'list_crates') return discovery.list(viewer);
      if (operation === 'hide_record' || operation === 'unhide_record' || operation === 'list_hidden') {
        const crate = await find(viewer, space);
        if (!isOwner(crate) || !hides) {
          throw new WorkspaceError(403, 'Only this crate’s owner can hide, unhide or list hidden documents.', 'not_owner');
        }
        if (operation === 'list_hidden') {
          const hidden = await hides.list(space);
          const documents = (await indexed(viewer, space) ?? await records(viewer, space)).filter(document => hidden.has(document.uri));
          const found = new Set(documents.map(document => document.uri));
          return {
            documents: await named(documents.map(editable(viewer, crate)).map(metadata).map(document => ({ ...document, hidden: true }))),
            // Hidden entries whose document was since deleted by its author.
            missing: [...hidden].filter(uri => !found.has(uri)),
          };
        }
        documentKey(space, uri);
        if (operation === 'hide_record') await hides.hide(space, uri, viewer.did);
        else await hides.unhide(space, uri);
        return { uri, hidden: operation === 'hide_record' };
      }
      if (operation === 'list_documents') {
        const crate = await find(viewer, space);
        const canWrite = canWriteTo(crate);
        return {
          documents: await named(await visible(crate, (await indexed(viewer, space) ?? await records(viewer, space))
            .map(editable(viewer, crate)).map(metadata))),
          canWrite,
        };
      }
      if (operation === 'add_record' || operation === 'update_record') {
        const crate = await find(viewer, space);
        if (!canWriteTo(crate)) throw new WorkspaceError(403, 'This Crate is read-only for you.', 'read_only');
        if (operation === 'add_record') {
          validDocument(path, markdown);
          const record = { $type: collection, path: path.trim(), markdown, createdAt: new Date().toISOString() };
          const { uri, cid } = await writeOwn(viewer, 'com.atproto.space.createRecord', { space, repo: viewer.did, collection, record });
          indexer?.changed(space);
          return { uri: toSpaceUri(space, uri, viewer.did), cid };
        }
        const key = ownRecordKey(viewer, space, uri, crate, 'edit');
        const client = reader(viewer, space);
        const { body } = await client.getRecord(collection, key, { repo: viewer.did, signal: AbortSignal.timeout(8000) });
        const current = showRecord({ ...body, repo: viewer.did });
        if (!current) throw new WorkspaceError(404, 'Document unavailable.');
        if (expectedCid && body.cid !== expectedCid) throw staleCid(expectedCid, body.cid, 'edit');
        // An optional new path renames or moves the document in the same write,
        // keeping its URI. Another document already at that path is a conflict.
        const nextPath = path === undefined || path === null ? current.path : typeof path === 'string' ? path.trim() : path;
        validDocument(nextPath, markdown);
        if (nextPath !== current.path) {
          const taken = (await indexed(viewer, space) ?? await records(viewer, space)).find(other => other.path === nextPath && other.uri !== uri);
          if (taken) throw new WorkspaceError(409, 'Another document is already at ' + nextPath + '. Choose a different path.', 'path_taken');
        }
        const record = { $type: collection, path: nextPath, markdown, createdAt: current.createdAt };
        const result = await writeOwn(viewer, 'com.atproto.space.putRecord', { space, repo: viewer.did, collection, rkey: key, record });
        indexer?.changed(space);
        return { uri, cid: result.cid, path: nextPath };
      }
      if (operation === 'search_crate') {
        if (typeof query !== 'string' || !query.trim() || query.length > 512) {
          throw new WorkspaceError(400, 'Enter a search query.');
        }
        const crate = await find(viewer, space);
        const hits = await searchIndexed(viewer, space, query);
        const matches = hits ? hits.map(hit => metadata(hit.document)) : await searchLive(viewer, space, query);
        return { matches: await named(await visible(crate, matches.map(editable(viewer, crate)))) };
      }
      // Across every crate the viewer is admitted to right now. Only with the
      // index; without it this operation doesn't exist.
      if (operation === 'search' && indexer) {
        if (typeof query !== 'string' || !query.trim() || query.length > 512) {
          throw new WorkspaceError(400, 'Enter a search query.');
        }
        const max = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 50) : 50;
        const { crates: listed, incomplete: unlisted } = await discovery.list(viewer);
        const crates = listed.filter(crate => crate.mode !== 'vault');
        let incomplete = Boolean(unlisted);
        const found = [];
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(32, crates.length) }, async () => {
          while (next < crates.length) {
            const crate = crates[next++];
            const tag = document => ({ space: crate.space, crateName: crate.name, ...editable(viewer, crate)(document) });
            try {
              const hits = await searchIndexed(viewer, crate.space, query);
              const rows = hits ? hits.map(hit => ({ score: hit.score, match: tag(metadata(hit.document)) }))
                : (await searchLive(viewer, crate.space, query)).map(match => ({ score: 0, match: tag(match) }));
              const shown = new Map((await visible(crate, rows.map(row => row.match))).map(match => [match.uri, match]));
              for (const row of rows) if (shown.has(row.match.uri)) found.push({ ...row, match: shown.get(row.match.uri) });
            } catch {
              incomplete = true;
            }
          }
        }));
        found.sort((a, b) => b.score - a.score || (a.match.createdAt < b.match.createdAt ? 1 : a.match.createdAt > b.match.createdAt ? -1 : 0));
        return { matches: await named(found.slice(0, max).map(row => row.match)), incomplete };
      }
      if (operation === 'get_record') {
        if (typeof space !== 'string' || typeof uri !== 'string' || !uri.startsWith(space + '/')) {
          throw new WorkspaceError(400, 'The document must belong to the selected Crate.');
        }
        const [repo, nsid, key, ...rest] = uri.slice(space.length + 1).split('/');
        if (!didPattern.test(repo) || nsid !== collection || !recordKey.test(key) || rest.length) {
          throw new WorkspaceError(400, 'Invalid document reference.');
        }
        const crate = await find(viewer, space);
        const { body } = await reader(viewer, space).getRecord(collection, key, { repo, signal: AbortSignal.timeout(8000) });
        const record = showRecord({ ...body, repo });
        if (!record || record.uri !== uri) throw new WorkspaceError(404, 'Document unavailable.');
        const [shown] = await visible(crate, [record]);
        if (!shown) throw new WorkspaceError(404, 'Document unavailable.');
        return { ...shown, authorHandle: await handleOf(repo), canEdit: canWriteTo(crate) && repo === viewer.did };
      }
      throw new WorkspaceError(400, 'Unknown operation.');
    },
  };
}
