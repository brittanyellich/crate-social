import { createHash, randomBytes } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export const browserSessionMs = 7 * 24 * 60 * 60 * 1000;

const digest = value => createHash('sha256').update(value).digest('hex');

export function openLocalState(path) {
  closeSync(openSync(path, 'a', 0o600));
  const database = new DatabaseSync(path);
  database.exec(`
    CREATE TABLE IF NOT EXISTS crates (
      space TEXT PRIMARY KEY, name TEXT NOT NULL, mode TEXT NOT NULL, key TEXT UNIQUE
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, did TEXT NOT NULL, access TEXT NOT NULL,
      refresh TEXT NOT NULL, expires INTEGER NOT NULL
    );
  `);

  return {
    crates: () => database.prepare('SELECT space, name, mode, key FROM crates ORDER BY name').all(),
    saveCrate({ space, name, mode, key }) {
      database.prepare('INSERT INTO crates VALUES (?, ?, ?, ?)').run(space, name, mode, key);
    },
    createSession({ did, accessJwt, refreshJwt }) {
      const id = randomBytes(32).toString('base64url');
      database.prepare('DELETE FROM sessions WHERE expires <= ?').run(Date.now());
      database.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)')
        .run(digest(id), did, accessJwt, refreshJwt, Date.now() + browserSessionMs);
      return id;
    },
    session: id => database.prepare('SELECT * FROM sessions WHERE id = ? AND expires > ?')
      .get(digest(id), Date.now()),
    renewSession(id, { accessJwt, refreshJwt }) {
      database.prepare('UPDATE sessions SET access = ?, refresh = ? WHERE id = ?')
        .run(accessJwt, refreshJwt, digest(id));
    },
    revokeSession: id => database.prepare('DELETE FROM sessions WHERE id = ?').run(digest(id)),
  };
}
