// Storage for one crate's index, inside its own CrateIndex Durable Object
// (SQLite). It only ever holds ciphertext, keyed hashes and repo DIDs; it has
// no keys and no notion of viewers, and never decides access.

export const idleMs = 14 * 24 * 60 * 60 * 1000;
const schema = [
  'CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v)',
  'CREATE TABLE IF NOT EXISTS repos (repo TEXT PRIMARY KEY, rev TEXT, state BLOB, writer INTEGER NOT NULL, updated_at INTEGER)',
  'CREATE TABLE IF NOT EXISTS docs (repo TEXT NOT NULL, rkey TEXT NOT NULL, cid TEXT NOT NULL, sealed BLOB NOT NULL, PRIMARY KEY (repo, rkey))',
  'CREATE TABLE IF NOT EXISTS terms (token BLOB NOT NULL, repo TEXT NOT NULL, rkey TEXT NOT NULL, field INTEGER NOT NULL, hits INTEGER NOT NULL, PRIMARY KEY (token, repo, rkey, field)) WITHOUT ROWID',
  'CREATE INDEX IF NOT EXISTS terms_doc ON terms(repo, rkey)',
];

const toBytes = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0)).buffer;
const fromBytes = bytes => {
  const view = new Uint8Array(bytes);
  let text = '';
  for (let i = 0; i < view.length; i += 0x8000) text += String.fromCharCode(...view.subarray(i, i + 0x8000));
  return btoa(text);
};

export class IndexRequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const text = (value, max = 2048) => typeof value === 'string' && value.length > 0 && value.length <= max;
const b64 = value => typeof value === 'string' && value.length <= 200_000 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
const did = value => text(value, 512) && /^did:[a-z0-9]+:[A-Za-z0-9.:%_-]+$/.test(value);
const rkey = value => text(value, 512);

// sql.exec(query, ...params) → { toArray() }; destroy() erases all storage.
export function createIndexStore({ sql, transaction = run => run(), destroy, setAlarm = async () => {}, now = Date.now }) {
  const init = () => { for (const statement of schema) sql.exec(statement); };
  init();
  const get = k => sql.exec('SELECT v FROM meta WHERE k = ?', k).toArray()[0]?.v;
  const set = (k, v) => sql.exec('INSERT OR REPLACE INTO meta VALUES (?, ?)', k, v);
  async function wipe() {
    await destroy();
    init();
  }

  async function bound(body, { create = false } = {}) {
    if (!text(body.space) || !b64(body.check ?? '') || !body.check) throw new IndexRequestError(400, 'Bad request');
    const space = get('space');
    if (space !== undefined && space !== body.space) throw new IndexRequestError(400, 'Wrong index');
    if (get('check') !== body.check) {
      if (!create) throw new IndexRequestError(409, 'Index key changed');
      // A rotated key: the old rows are unreadable, so the cache starts over.
      if (space !== undefined) await wipe();
      set('space', body.space);
      set('check', body.check);
      set('schema', 1);
    }
  }
  async function read() {
    set('last_admitted_read_at', now());
    await setAlarm(now() + idleMs);
  }

  const ops = {
    async open(body) {
      await bound(body, { create: true });
      await read();
      return {
        spaceRev: get('space_rev') ?? null,
        refreshedAt: get('refreshed_at') ?? 0,
        fullAt: get('full_at') ?? 0,
        complete: get('complete') === 1,
        repos: sql.exec('SELECT repo, rev, state, writer FROM repos').toArray()
          .map(row => ({ repo: row.repo, rev: row.rev, state: row.state == null ? null : fromBytes(row.state), writer: row.writer === 1 })),
      };
    },
    async cids(body) {
      await bound(body);
      if (!did(body.repo)) throw new IndexRequestError(400, 'Bad request');
      return { rows: sql.exec('SELECT rkey, cid FROM docs WHERE repo = ?', body.repo).toArray() };
    },
    async apply(body) {
      await bound(body);
      const repos = Array.isArray(body.repos) ? body.repos : [];
      for (const repo of repos) {
        if (!did(repo.repo) || !Array.isArray(repo.upserts ?? []) || !Array.isArray(repo.deletes ?? [])) throw new IndexRequestError(400, 'Bad request');
        if (repo.head && (!text(repo.head.rev, 128) || !b64(repo.head.state))) throw new IndexRequestError(400, 'Bad request');
        for (const doc of repo.upserts ?? []) {
          if (!rkey(doc.rkey) || !text(doc.cid, 256) || !b64(doc.sealed) || !Array.isArray(doc.terms)) throw new IndexRequestError(400, 'Bad request');
          for (const term of doc.terms) {
            if (!Array.isArray(term) || !b64(term[0]) || ![0, 1].includes(term[1]) || !Number.isSafeInteger(term[2])) throw new IndexRequestError(400, 'Bad request');
          }
        }
        if (!(repo.deletes ?? []).every(rkey)) throw new IndexRequestError(400, 'Bad request');
      }
      transaction(() => {
        const drop = (repo, key) => {
          sql.exec('DELETE FROM terms WHERE repo = ? AND rkey = ?', repo, key);
          sql.exec('DELETE FROM docs WHERE repo = ? AND rkey = ?', repo, key);
        };
        for (const repo of repos) {
          if (repo.drop || repo.reset) {
            sql.exec('DELETE FROM terms WHERE repo = ?', repo.repo);
            sql.exec('DELETE FROM docs WHERE repo = ?', repo.repo);
          }
          if (repo.drop) {
            sql.exec('DELETE FROM repos WHERE repo = ?', repo.repo);
            continue;
          }
          for (const key of repo.deletes ?? []) drop(repo.repo, key);
          for (const doc of repo.upserts ?? []) {
            drop(repo.repo, doc.rkey);
            sql.exec('INSERT INTO docs VALUES (?, ?, ?, ?)', repo.repo, doc.rkey, doc.cid, toBytes(doc.sealed));
            for (const [token, field, hits] of doc.terms) {
              sql.exec('INSERT OR REPLACE INTO terms VALUES (?, ?, ?, ?, ?)', toBytes(token), repo.repo, doc.rkey, field, hits);
            }
          }
          if (repo.head || repo.writer !== undefined) {
            const current = sql.exec('SELECT rev, state, writer FROM repos WHERE repo = ?', repo.repo).toArray()[0];
            sql.exec('INSERT OR REPLACE INTO repos VALUES (?, ?, ?, ?, ?)', repo.repo,
              repo.head ? repo.head.rev : current?.rev ?? null,
              repo.head ? toBytes(repo.head.state) : current?.state ?? null,
              repo.writer === undefined ? current?.writer ?? 0 : repo.writer ? 1 : 0, now());
          }
        }
        if (body.spaceRev !== undefined) set('space_rev', body.spaceRev);
        if (Number.isSafeInteger(body.refreshedAt)) set('refreshed_at', body.refreshedAt);
        if (Number.isSafeInteger(body.fullAt)) set('full_at', body.fullAt);
        if (typeof body.complete === 'boolean') set('complete', body.complete ? 1 : 0);
      });
      return {};
    },
    // `self` is the reading viewer: their own repo is shown to them even when
    // the authority has dropped it from the writer set (as the live scan does).
    async list(body) {
      await bound(body);
      await read();
      return {
        docs: sql.exec('SELECT d.repo, d.rkey, d.cid, d.sealed FROM docs d JOIN repos r ON r.repo = d.repo WHERE r.writer = 1 OR d.repo = ?', String(body.self ?? '')).toArray()
          .map(row => ({ repo: row.repo, rkey: row.rkey, cid: row.cid, sealed: fromBytes(row.sealed) })),
      };
    },
    async search(body) {
      await bound(body);
      const tokens = Array.isArray(body.tokens) ? body.tokens : [];
      if (!tokens.length || tokens.length > 16 || !tokens.every(b64)) throw new IndexRequestError(400, 'Bad request');
      const limit = Math.min(Number.isSafeInteger(body.limit) && body.limit > 0 ? body.limit : 200, 1000);
      await read();
      const rows = sql.exec(`SELECT t.repo, t.rkey, SUM(CASE t.field WHEN 0 THEN t.hits * 5 ELSE t.hits END) AS score,
          COUNT(DISTINCT t.token) AS matched, d.cid, d.sealed
        FROM terms t JOIN repos r ON r.repo = t.repo JOIN docs d ON d.repo = t.repo AND d.rkey = t.rkey
        WHERE t.token IN (${tokens.map(() => '?').join(', ')}) AND (r.writer = 1 OR t.repo = ?)
        GROUP BY t.repo, t.rkey HAVING matched = ? ORDER BY score DESC LIMIT ?`,
      ...tokens.map(toBytes), String(body.self ?? ''), tokens.length, limit).toArray();
      return { rows: rows.map(row => ({ repo: row.repo, rkey: row.rkey, cid: row.cid, score: row.score, sealed: fromBytes(row.sealed) })) };
    },
    // Rows of a repo that is only indexed for its own author (not a writer).
    async forget_repo(body) {
      if (!text(body.space) || !did(body.repo)) throw new IndexRequestError(400, 'Bad request');
      if (get('space') !== body.space) return { removed: false };
      const row = sql.exec('SELECT writer FROM repos WHERE repo = ?', body.repo).toArray()[0];
      if (!row || row.writer === 1) return { removed: false };
      transaction(() => {
        sql.exec('DELETE FROM terms WHERE repo = ?', body.repo);
        sql.exec('DELETE FROM docs WHERE repo = ?', body.repo);
        sql.exec('DELETE FROM repos WHERE repo = ?', body.repo);
      });
      return { removed: true };
    },
    // A viewer was denied: drop the index unless someone was admitted recently.
    async lost_access(body) {
      if (!text(body.space) || !Number.isSafeInteger(body.graceMs)) throw new IndexRequestError(400, 'Bad request');
      if (get('space') === undefined) return { purged: false };
      if (get('space') !== body.space) throw new IndexRequestError(400, 'Wrong index');
      if ((get('last_admitted_read_at') ?? 0) > now() - body.graceMs) return { purged: false };
      await wipe();
      return { purged: true };
    },
    async purge(body) {
      if (!text(body.space)) throw new IndexRequestError(400, 'Bad request');
      if (get('space') !== undefined && get('space') !== body.space) throw new IndexRequestError(400, 'Wrong index');
      await wipe();
      return { purged: true };
    },
  };

  return {
    async handle(op, body) {
      if (!Object.hasOwn(ops, op) || typeof body !== 'object' || body === null) throw new IndexRequestError(400, 'Bad request');
      return ops[op](body);
    },
    async alarm() {
      const last = get('last_admitted_read_at');
      if (last === undefined) return;
      if (last <= now() - idleMs) return wipe();
      await setAlarm(last + idleMs);
    },
    wipe,
  };
}
