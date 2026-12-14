import { parseCid } from '@atproto/lex-data';
import { crateKeys, documentTerms, queryTokens } from './crate-index.mjs';
import { documentCollection } from './discovery.mjs';
import { showRecord } from './workspace.mjs';

// Builds and refreshes each crate's index with the requesting viewer's own
// credential (docs/design/crate-index.md, "Incremental refresh"). Only
// metadata (sealed) and blind tokens are stored; Markdown is tokenized here
// and dropped. The caller must have checked the viewer's access first.

const removedType = 'com.atproto.space.defs#repoRemoved';
export const freshMs = 15_000;
// The space host may forget removals after 72 hours: past that, list the whole
// writer set and drop repos that are missing from it.
export const fullListMs = 72 * 60 * 60 * 1000;
const budgetMs = 12_000;
// A denied viewer erases the index only if nobody was admitted for this long.
export const lostAccessGraceMs = 24 * 60 * 60 * 1000;
const goneErrors = ['SpaceNotFound', 'SpaceDeleted'];
const deniedErrors = ['NotAuthorized', 'AppNotAuthorized', 'UserNotAuthorized'];
const pullConcurrency = 8;
const chunkSize = 100;
// The same bounds as the live scan.
const maxWriters = 100;
const maxDocuments = 1000;

export function createCrateIndexer({ key, call, reader, now = Date.now, log = console.error }) {
  const derived = new Map();
  const keysFor = space => {
    if (!derived.has(space)) {
      if (derived.size > 1000) derived.delete(derived.keys().next().value);
      derived.set(space, crateKeys(key, space));
    }
    return derived.get(space);
  };
  const inflight = new Map();
  const dirty = new Set();
  // When each viewer's own repo was last pulled, for viewers outside the writer set.
  const selfPulled = new Map();

  async function sync(viewer, space, keys, state) {
    const started = now();
    const signal = AbortSignal.timeout(budgetMs);
    const client = reader(viewer, space);
    const full = !state.spaceRev || started - state.fullAt > fullListMs;
    const known = new Map(state.repos.map(row => [row.repo, row]));
    const latest = new Map();
    let spaceRev = state.spaceRev;
    try {
      for await (const entry of client.writers({ limit: 100, signal, ...(!full && { cursor: state.spaceRev }) })) {
        latest.set(entry.repo, entry);
        if (!spaceRev || entry.spaceRev > spaceRev) spaceRev = entry.spaceRev;
      }
    } catch (error) {
      if (goneErrors.includes(error?.error)) await call('purge', { space });
      else if (deniedErrors.includes(error?.error)) await lostAccess(space);
      throw error;
    }
    const writer = repo => latest.has(repo) ? latest.get(repo).$type !== removedType : !full && known.get(repo)?.writer === true;
    const jobs = [];
    for (const [repo, entry] of latest) {
      if (entry.$type === removedType) {
        if (known.has(repo) && repo !== viewer.did) jobs.push({ repo, drop: true });
      } else if (!(known.get(repo)?.writer && known.get(repo).rev === entry.repoRev)) {
        jobs.push({ repo, writer: true });
      }
    }
    if (full) for (const [repo, row] of known) if (row.writer && !latest.has(repo) && repo !== viewer.did) jobs.push({ repo, drop: true });
    if (!writer(viewer.did)) jobs.push({ repo: viewer.did, writer: false, own: true });
    const writers = new Set([...known.keys()].filter(writer));
    for (const [repo, entry] of latest) if (entry.$type !== removedType) writers.add(repo);
    if (writers.size > maxWriters) return false;

    let complete = true;
    let next = 0;
    const run = async job => {
      if (job.drop) return call('apply', { space, check: keys.check, repos: [{ repo: job.repo, drop: true }] });
      const row = known.get(job.repo);
      let cids;
      const lookup = async (collection, rkey) => {
        if (collection !== documentCollection) return null;
        cids ??= new Map((await call('cids', { space, check: keys.check, repo: job.repo })).rows.map(r => [r.rkey, r.cid]));
        return cids.has(rkey) ? parseCid(cids.get(rkey)) : null;
      };
      const head = row?.rev && row.state ? { rev: row.rev, state: new Uint8Array(Buffer.from(row.state, 'base64')) } : undefined;
      const pulled = await client.pullRepo({ repo: job.repo, signal, ...(head && { head, lookup }) });
      if (pulled.type === 'empty') {
        return call('apply', { space, check: keys.check, repos: [{ repo: job.repo, drop: true }] });
      }
      const upserts = [];
      const deletes = [];
      const entries = pulled.type === 'snapshot'
        ? pulled.records.map(record => ({ ...record, cid: record.cid }))
        : pulled.changes;
      for (const change of entries) {
        if (change.collection !== documentCollection) continue;
        if (change.cid === null) { deletes.push(change.rkey); continue; }
        const uri = [space, job.repo, documentCollection, change.rkey].join('/');
        const shown = showRecord({ uri, cid: change.cid.toString(), repo: job.repo, value: change.record });
        // Invalid records are kept as hidden rows so the next sync can match
        // their CIDs; they're never listed or searchable.
        upserts.push({
          rkey: change.rkey, cid: change.cid.toString(),
          sealed: keys.seal(job.repo, change.rkey, shown ? { path: shown.path, createdAt: shown.createdAt, size: Buffer.byteLength(shown.markdown) } : { hidden: true }),
          terms: shown ? documentTerms(keys, shown.path, shown.markdown) : [],
        });
      }
      if (upserts.length > maxDocuments) throw Object.assign(new Error('Crate index: repo over the pilot limit'), { limit: true });
      const reset = pulled.type === 'snapshot';
      for (let at = 0; at === 0 || at < upserts.length; at += chunkSize) {
        const last = at + chunkSize >= upserts.length;
        await call('apply', { space, check: keys.check, repos: [{
          repo: job.repo, reset: reset && at === 0, upserts: upserts.slice(at, at + chunkSize),
          deletes: at === 0 ? deletes : [],
          ...(last && { writer: job.writer, head: { rev: pulled.head.rev, state: Buffer.from(pulled.head.state).toString('base64') } }),
        }] });
      }
      if (job.own) selfPulled.set(space + '\n' + job.repo, now());
    };
    await Promise.all(Array.from({ length: Math.min(pullConcurrency, jobs.length) }, async () => {
      while (next < jobs.length) {
        const job = jobs[next++];
        if (now() - started > budgetMs) { complete = false; continue; }
        try {
          await run(job);
        } catch (error) {
          // A viewer outside the writer set may have no repo here at all.
          if (job.own) { selfPulled.set(space + '\n' + job.repo, now()); continue; }
          complete = false;
          log('Crate index refresh incomplete:', error?.name, error?.error ?? error?.status ?? '');
        }
      }
    }));
    const done = complete && now() - started <= budgetMs;
    await call('apply', {
      space, check: keys.check, repos: [], refreshedAt: now(), complete: done,
      ...(done && { spaceRev }), ...(done && full && { fullAt: started }),
    });
    return done;
  }

  async function lostAccess(space) {
    return call('lost_access', { space, graceMs: lostAccessGraceMs });
  }

  // Brings the crate's index up to date for this viewer. Returns false when the
  // index can't answer (the caller then uses the live scan).
  async function ensure(viewer, space) {
    const keys = keysFor(space);
    const state = await call('open', { space, check: keys.check });
    const isWriter = state.repos.some(row => row.repo === viewer.did && row.writer);
    const selfFresh = isWriter || now() - (selfPulled.get(space + '\n' + viewer.did) ?? 0) < freshMs;
    if (state.complete && now() - state.refreshedAt < freshMs && selfFresh && !dirty.has(space)) return true;
    const flight = space + '\n' + viewer.did;
    if (!inflight.has(flight)) {
      dirty.delete(space);
      inflight.set(flight, sync(viewer, space, keys, state).finally(() => inflight.delete(flight)));
    }
    return inflight.get(flight);
  }

  const toDocument = (space, keys, row) => {
    const value = keys.open(row.repo, row.rkey, row.sealed);
    if (value.hidden) return undefined;
    return {
      uri: [space, row.repo, documentCollection, row.rkey].join('/'), cid: row.cid, path: value.path,
      createdAt: value.createdAt, authorDid: row.repo, authorHandle: row.repo, canEdit: false,
    };
  };

  return {
    // Every document of the crate the viewer may see, or undefined to fall back.
    async documents(viewer, space) {
      if (!(await ensure(viewer, space))) return undefined;
      const keys = keysFor(space);
      const { docs } = await call('list', { space, check: keys.check, self: viewer.did });
      return docs.map(row => toDocument(space, keys, row)).filter(Boolean)
        .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    },
    // Matches for whole words and word prefixes in paths and Markdown, best
    // first (path hits count ×5, ties newest first), or undefined to fall back.
    async search(viewer, space, query, limit = 50) {
      const keys = keysFor(space);
      const tokens = queryTokens(keys, query);
      if (!tokens.length) return undefined;
      if (!(await ensure(viewer, space))) return undefined;
      const { rows } = await call('search', { space, check: keys.check, tokens, self: viewer.did, limit: 200 });
      return rows.map(row => ({ score: row.score, document: toDocument(space, keys, row) }))
        .filter(row => row.document)
        .sort((a, b) => b.score - a.score || (a.document.createdAt < b.document.createdAt ? 1 : a.document.createdAt > b.document.createdAt ? -1 : 0))
        .slice(0, limit);
    },
    // A write through this server: the next read refreshes at once.
    changed(space) {
      dirty.add(space);
    },
    // Access to the crate changed through this server (revoke, agent removal,
    // invite expiry). The removed viewer already fails the access check; this
    // drops rows indexed only for them and re-reads the writer set next time.
    async forget(space, did) {
      dirty.add(space);
      if (!did) return;
      selfPulled.delete(space + '\n' + did);
      if (derived.has(space)) await call('forget_repo', { space, repo: did });
    },
    // A viewer was denied at read. Only crates this process indexed are
    // touched, so probing random Space URIs creates nothing.
    async lostAccess(space) {
      if (derived.has(space)) await lostAccess(space);
    },
    ensure,
    keysFor,
    toDocument,
  };
}

// ownerActions' accessChanged hook: the access-check cache and the index are
// purged together.
export function accessChangedHook({ discovery, indexer, log = console.error }) {
  return (space, did) => {
    discovery.forget(space, did);
    indexer?.forget(space, did).catch(error => log('Crate index purge failed:', error?.name, error?.status ?? ''));
  };
}
