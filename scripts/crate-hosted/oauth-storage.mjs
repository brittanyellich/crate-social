import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

// Callback state is single-use: reading it deletes it atomically, so a replayed
// or concurrent callback cannot consume the same authorization request twice.
const consumedOnRead = new Set(['state']);

export function sqliteBackend(path) {
  closeSync(openSync(path, 'a', 0o600));
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS oauth (
      partition TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
      expires_at INTEGER NOT NULL, value BLOB NOT NULL,
      PRIMARY KEY (partition, kind, key)
    );
    CREATE INDEX IF NOT EXISTS oauth_expiry ON oauth(expires_at);
  `);
  return {
    async rotate(grant, expected, rows) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const old = db.prepare("SELECT value FROM oauth WHERE partition=? AND kind='viewer' AND key='current' AND expires_at>?")
          .get(grant, Date.now());
        const matches = old && Buffer.from(old.value).equals(expected);
        if (matches) for (const row of rows) db.prepare('INSERT OR REPLACE INTO oauth VALUES (?, ?, ?, ?, ?)').run(...row);
        db.exec('COMMIT');
        return Boolean(matches);
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    async put(partition, kind, key, expiresAt, value) {
      db.prepare('INSERT OR REPLACE INTO oauth VALUES (?, ?, ?, ?, ?)').run(partition, kind, key, expiresAt, value);
    },
    async get(partition, kind, key, consume) {
      const sql = (consume ? 'DELETE' : 'SELECT value') +
        ' FROM oauth WHERE partition = ? AND kind = ? AND key = ? AND expires_at > ?' + (consume ? ' RETURNING value' : '');
      const row = db.prepare(sql).get(partition, kind, key, Date.now());
      return row ? Buffer.from(row.value) : undefined;
    },
    async del(partition, kind, key) {
      db.prepare('DELETE FROM oauth WHERE partition = ? AND kind = ? AND key = ?').run(partition, kind, key);
    },
    async list(partition, kind) {
      return db.prepare('SELECT key, value FROM oauth WHERE partition = ? AND kind = ? AND expires_at > ? ORDER BY key LIMIT 1000')
        .all(partition, kind, Date.now()).map(row => ({ key: row.key, value: Buffer.from(row.value) }));
    },
    async clear(partition) {
      db.prepare('DELETE FROM oauth WHERE partition = ?').run(partition);
    },
    async prune() {
      db.prepare('DELETE FROM oauth WHERE expires_at <= ?').run(Date.now());
    },
    async cap(partition, kind, maxExpiresAt) {
      db.prepare('UPDATE oauth SET expires_at = ? WHERE partition = ? AND kind = ? AND expires_at > ?').run(maxExpiresAt, partition, kind, maxExpiresAt);
    },
    close() { db.close(); },
  };
}

// Talks to the OAuth vault Durable Object through the Worker outbound intercept.
// Only ciphertext crosses this boundary.
export function remoteBackend(base, fetchImpl = fetch) {
  async function call(op, body) {
    const response = await fetchImpl(base.replace(/\/$/, '') + '/v1/' + op, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error('OAuth vault ' + op + ' failed with ' + response.status);
    return response.json();
  }
  return {
    async put(partition, kind, key, expiresAt, value) {
      await call('put', { partition, kind, key, expiresAt, value: value.toString('base64') });
    },
    async rotate(grant, expected, rows) {
      const result = await call('rotate', {
        grant, expected: expected.toString('base64'),
        rows: rows.map(([p, k, id, expiry, bytes]) => [p, k, id, expiry, bytes.toString('base64')]),
      });
      return result.committed;
    },
    async get(partition, kind, key, consume) {
      const { value } = await call('get', { partition, kind, key, consume });
      return value ? Buffer.from(value, 'base64') : undefined;
    },
    async del(partition, kind, key) { await call('del', { partition, kind, key }); },
    async list(partition, kind) {
      const { rows } = await call('list', { partition, kind });
      return rows.map(row => ({ key: row.key, value: Buffer.from(row.value, 'base64') }));
    },
    async clear(partition) { await call('clear', { partition }); },
    async prune() { await call('prune', {}); },
    async cap(partition, kind, maxExpiresAt) { await call('cap', { partition, kind, maxExpiresAt }); },
    close() {},
  };
}

export function createOAuthStorage(backend, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('Expected a 32-byte OAuth storage key');

  function scoped(partition, kind, expiresAt) {
    const associatedData = id => Buffer.from(JSON.stringify([partition, kind, id]));
    const open = (id, bytes) => {
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAAD(associatedData(id));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]));
    };
    return {
      sealed(id, value) {
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', key, iv);
        cipher.setAAD(associatedData(id));
        const encrypted = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
        return [partition, kind, id, expiresAt, Buffer.concat([iv, cipher.getAuthTag(), encrypted])];
      },
      async set(id, value) { await backend.put(...this.sealed(id, value)); },
      async peek(id) {
        const bytes = await backend.get(partition, kind, id, false);
        return bytes && { value: open(id, bytes), bytes };
      },
      async get(id) {
        const bytes = await backend.get(partition, kind, id, consumedOnRead.has(kind));
        return bytes ? open(id, bytes) : undefined;
      },
      async list() {
        return (await backend.list(partition, kind)).map(row => ({ key: row.key, value: open(row.key, row.value) }));
      },
      async del(id) { await backend.del(partition, kind, id); },
    };
  }

  return {
    scoped,
    rotate: (grant, expected, rows) => backend.rotate(grant, expected, rows),
    clear: partition => backend.clear(partition),
    prune: () => backend.prune(),
    // Lowers expiries above the cap and never raises any, so repeating it is harmless.
    capExpiry: async (partition, kind, maxExpiresAt) => { await backend.cap(partition, kind, maxExpiresAt); },
    close: () => backend.close(),
  };
}

export function openOAuthStorage(path, key) {
  return createOAuthStorage(sqliteBackend(path), key);
}
