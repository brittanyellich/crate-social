import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export function openOAuthStorage(path, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('Expected a 32-byte OAuth storage key');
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

  function scoped(partition, kind, expiresAt) {
    const associatedData = key => Buffer.from(JSON.stringify([partition, kind, key]));
    return {
      async set(id, value) {
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', key, iv);
        cipher.setAAD(associatedData(id));
        const encrypted = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
        db.prepare('INSERT OR REPLACE INTO oauth VALUES (?, ?, ?, ?, ?)')
          .run(partition, kind, id, expiresAt, Buffer.concat([iv, cipher.getAuthTag(), encrypted]));
      },
      async get(id) {
        const row = db.prepare('SELECT value FROM oauth WHERE partition = ? AND kind = ? AND key = ? AND expires_at > ?')
          .get(partition, kind, id, Date.now());
        if (!row) return undefined;
        const bytes = Buffer.from(row.value);
        const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
        decipher.setAAD(associatedData(id));
        decipher.setAuthTag(bytes.subarray(12, 28));
        return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]));
      },
      async del(id) {
        db.prepare('DELETE FROM oauth WHERE partition = ? AND kind = ? AND key = ?').run(partition, kind, id);
      },
    };
  }

  return {
    scoped,
    clear(partition) {
      db.prepare('DELETE FROM oauth WHERE partition = ?').run(partition);
    },
    prune() {
      db.prepare('DELETE FROM oauth WHERE expires_at <= ?').run(Date.now());
    },
    close() { db.close(); },
  };
}
