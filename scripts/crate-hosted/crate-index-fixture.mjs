// Test double for the CrateIndex Durable Objects: the real store code on
// node:sqlite, one database per crate, reached through a fake bridge fetch.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { cidForRawHash } from '@atproto/lex-data';
import { createIndexStore, IndexRequestError } from '../../deploy/workspace/crate-index-store.mjs';

export function sqliteAdapter(db) {
  const bind = value => value instanceof ArrayBuffer ? new Uint8Array(value) : value;
  return {
    exec(query, ...params) {
      const rows = db.prepare(query).all(...params.map(bind));
      return { toArray: () => rows };
    },
  };
}

export function memoryIndexes({ now = Date.now } = {}) {
  const objects = new Map();
  const calls = [];
  function object(space) {
    if (!objects.has(space)) {
      const db = new DatabaseSync(':memory:');
      const sql = sqliteAdapter(db);
      const store = createIndexStore({
        sql, now,
        transaction(run) {
          db.exec('BEGIN');
          try { run(); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
        },
        async destroy() {
          for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) db.exec('DROP TABLE ' + name);
        },
      });
      objects.set(space, { db, store });
    }
    return objects.get(space);
  }
  async function fetch(url, init) {
    const op = new URL(url).pathname.replace(/^\/v1\//, '');
    const body = JSON.parse(init.body);
    calls.push({ op, space: body.space });
    try {
      return Response.json(await object(body.space).store.handle(op, body));
    } catch (error) {
      if (error instanceof IndexRequestError) return new Response(error.message, { status: error.status });
      throw error;
    }
  }
  // Every byte stored for every crate, for no-plaintext-at-rest checks.
  function dump() {
    const out = [];
    for (const [space, { db }] of objects) {
      for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
        for (const row of db.prepare('SELECT * FROM ' + name).all()) {
          for (const value of Object.values(row)) out.push({ space, table: name, value: value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : String(value) });
        }
      }
    }
    return out;
  }
  const rows = (space, table) => objects.has(space) ? objects.get(space).db.prepare('SELECT * FROM ' + table).all() : [];
  return { fetch, object, objects, calls, dump, rows };
}

// A Space host and its writers' PDSes, in memory: the writer set with space
// revisions, each repo's records and op log, and the reader calls Crate makes.
// Every reader call is counted and can be delayed to simulate latency.

const collection = 'social.crate.experimental.document';
export function fakeSpaceHost({ latencyMs = 0 } = {}) {
  let tick = 0;
  const nextRev = () => '3m' + String(++tick).padStart(11, '2');
  const writers = new Map();
  const repos = new Map();
  const allowed = new Map();
  const calls = {};
  let logFloor = '';
  const remote = async kind => {
    calls[kind] = (calls[kind] ?? 0) + 1;
    if (latencyMs) await new Promise(resolve => setTimeout(resolve, latencyMs));
  };
  const cidOf = value => cidForRawHash(createHash('sha256').update(JSON.stringify(value) + tick).digest());
  const repoOf = did => {
    if (!repos.has(did)) repos.set(did, { records: new Map(), log: [], rev: '' });
    return repos.get(did);
  };
  const touch = (did, removed = false) => writers.set(did, { spaceRev: nextRev(), removed });
  const host = {
    calls,
    allow(space, did) { if (!allowed.has(space)) allowed.set(space, new Set()); allowed.get(space).add(did); },
    deny(space, did) { allowed.get(space)?.delete(did); },
    put(did, rkey, value, { writer = true } = {}) {
      const repo = repoOf(did);
      const record = { $type: collection, createdAt: '2026-01-01T00:00:00.000Z', ...value };
      const cid = cidOf(record);
      const prev = repo.records.get(rkey)?.cid ?? null;
      repo.rev = nextRev();
      repo.records.set(rkey, { cid, record });
      repo.log.push({ rev: repo.rev, rkey, cid, prev, record });
      if (writer) touch(did);
      return cid;
    },
    del(did, rkey) {
      const repo = repoOf(did);
      const prev = repo.records.get(rkey)?.cid ?? null;
      repo.rev = nextRev();
      repo.records.delete(rkey);
      repo.log.push({ rev: repo.rev, rkey, cid: null, prev });
      touch(did);
    },
    removeWriter(did) { touch(did, true); },
    // Ops before now are no longer served: syncs from older heads must snapshot.
    truncateLogs() { logFloor = nextRev(); },
    reader(viewer, space) {
      const check = () => {
        if (!allowed.get(space)?.has(viewer.did)) throw Object.assign(new Error('denied'), { error: 'NotAuthorized' });
      };
      const head = repo => ({ rev: repo.rev, state: new TextEncoder().encode('state:' + repo.rev) });
      return {
        async *writers({ cursor } = {}) {
          await remote('listWriters'); check();
          const rows = [...writers].filter(([, row]) => !cursor || row.spaceRev > cursor).sort((a, b) => a[1].spaceRev < b[1].spaceRev ? -1 : 1);
          for (const [repo, row] of rows) {
            yield row.removed
              ? { $type: 'com.atproto.space.defs#repoRemoved', repo, spaceRev: row.spaceRev }
              : { $type: 'com.atproto.space.defs#repoWrite', repo, spaceRev: row.spaceRev, repoRev: repos.get(repo)?.rev };
          }
        },
        async pullRepo({ repo: did, head: known, lookup }) {
          check();
          const repo = repos.get(did);
          if (!repo || !repo.rev) { await remote('getRepo'); return { type: 'empty' }; }
          if (known && known.rev >= logFloor) {
            await remote('listRepoOps');
            const changes = new Map();
            for (const op of repo.log.filter(op => op.rev > known.rev)) {
              const before = changes.has(op.rkey) ? changes.get(op.rkey).cid : (await lookup(collection, op.rkey)) ?? null;
              if (String(before) !== String(op.prev)) { changes.clear(); known = undefined; break; }
              changes.set(op.rkey, { collection, rkey: op.rkey, cid: op.cid, prev: changes.get(op.rkey)?.prev ?? op.prev, record: op.record });
            }
            if (known) return { type: 'changes', head: head(repo), changes: [...changes.values()].filter(c => c.cid || c.prev) };
          }
          await remote('getRepo');
          return { type: 'snapshot', head: head(repo), records: [...repo.records].map(([rkey, { cid, record }]) => ({ collection, rkey, cid, record })) };
        },
        async listRecords({ repo: did, cursor }) {
          await remote('listRecords'); check();
          const rows = [...(repos.get(did)?.records ?? [])].sort((a, b) => a[0] < b[0] ? 1 : -1);
          const start = Number(cursor ?? 0);
          const page = rows.slice(start, start + 100);
          return { body: { records: page.map(([rkey, { cid, record }]) => ({ collection, rkey, cid: String(cid), value: record })), cursor: start + 100 < rows.length ? String(start + 100) : undefined } };
        },
        async getRecord(_collection, rkey, { repo: did }) {
          await remote('getRecord'); check();
          const row = repos.get(did)?.records.get(rkey);
          if (!row) throw Object.assign(new Error('missing'), { error: 'RecordNotFound' });
          return { body: { uri: [space, did, collection, rkey].join('/'), cid: String(row.cid), value: row.record } };
        },
      };
    },
    // discovery.check/list over the allowed sets, with an optional name per crate.
    discovery(spaces, names = {}) {
      const crate = space => ({ space, name: names[space] ?? space.split('/').pop(), mode: 'owned' });
      return {
        async check(viewer, space) {
          await remote('check');
          return { crate: spaces.includes(space) && allowed.get(space)?.has(viewer.did) ? crate(space) : undefined, incomplete: false };
        },
        async list(viewer) {
          await remote('discoveryList');
          return { crates: spaces.filter(space => allowed.get(space)?.has(viewer.did)).map(crate), incomplete: false };
        },
        forget() {},
      };
    },
  };
  return host;
}

let rkeyCounter = 0;
const base32 = '234567abcdefghijklmnopqrstuvwxyz';
export const rkey = () => { let n = ++rkeyCounter, out = ''; for (let i = 0; i < 6; i++, n = Math.floor(n / 32)) out = base32[n % 32] + out; return '3mbyjro' + out; };
