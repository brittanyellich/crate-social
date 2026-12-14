// Test double for the CrateIndex Durable Objects: the real store code on
// node:sqlite, one database per crate, reached through a fake bridge fetch.
import { DatabaseSync } from 'node:sqlite';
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
