import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { holdContainer, keepWarm } from './keep-warm.mjs';
import { createIndexStore, IndexRequestError } from './crate-index-store.mjs';
import { containerEnv } from './container-env.mjs';

const VAULT_HOST = 'oauth-vault.internal';
const INDEX_HOST = 'crate-index.internal';
const PORT = 8080;
const WORKSPACE_PATHS = [/^\/app(?:\/.*)?$/, /^\/oauth\/.+$/, /^\/api\/.+$/, /^\/assets\/markdown-it\.js$/, /^\/mcp\/?$/, /^\/\.well-known\/oauth-(?:protected-resource(?:\/mcp)?|authorization-server)$/];

// SQLite-backed store for encrypted OAuth state. It only ever sees ciphertext;
// the storage key lives in the container's runtime secret.
export class OAuthVault extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS oauth (
      partition TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
      expires_at INTEGER NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY (partition, kind, key))`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS oauth_expiry ON oauth(expires_at)');
  }

  async fetch(request) {
    const op = new URL(request.url).pathname.replace(/^\/v1\//, '');
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const body = await request.json();
    const text = value => typeof value === 'string' && value.length <= 512;
    switch (op) {
      case 'rotate': {
        const { grant, expected, rows } = body;
        if (!text(grant) || typeof expected !== 'string' || !Array.isArray(rows) || rows.length !== 3 ||
            !rows.every(row => Array.isArray(row) && row.length === 5 && row.slice(0, 3).every(text) &&
              Number.isSafeInteger(row[3]) && typeof row[4] === 'string' && row[4].length <= 64000)) break;
        const committed = this.ctx.storage.transactionSync(() => {
          const old = this.sql.exec("SELECT value FROM oauth WHERE partition=? AND kind='viewer' AND key='current' AND expires_at>?",
            grant, Date.now()).toArray()[0];
          if (!old || old.value !== expected) return false;
          for (const row of rows) this.sql.exec('INSERT OR REPLACE INTO oauth VALUES (?, ?, ?, ?, ?)', ...row);
          return true;
        });
        return Response.json({ committed });
      }
      case 'put':
        if (![body.partition, body.kind, body.key].every(text) || typeof body.value !== 'string') break;
        if (!Number.isSafeInteger(body.expiresAt) || body.value.length > 64_000) break;
        this.sql.exec('INSERT OR REPLACE INTO oauth VALUES (?, ?, ?, ?, ?)',
          body.partition, body.kind, body.key, body.expiresAt, body.value);
        return Response.json({});
      case 'get': {
        if (![body.partition, body.kind, body.key].every(text)) break;
        // Durable Object requests are serialized, and DELETE ... RETURNING is a
        // single statement, so a consumed value can only be returned once.
        const statement = body.consume
          ? 'DELETE FROM oauth WHERE partition = ? AND kind = ? AND key = ? AND expires_at > ? RETURNING value'
          : 'SELECT value FROM oauth WHERE partition = ? AND kind = ? AND key = ? AND expires_at > ?';
        const rows = this.sql.exec(statement, body.partition, body.kind, body.key, Date.now()).toArray();
        return Response.json({ value: rows[0]?.value });
      }
      case 'del':
        if (![body.partition, body.kind, body.key].every(text)) break;
        this.sql.exec('DELETE FROM oauth WHERE partition = ? AND kind = ? AND key = ?', body.partition, body.kind, body.key);
        return Response.json({});
      case 'list': {
        if (![body.partition, body.kind].every(text)) break;
        const rows = this.sql.exec('SELECT key, value FROM oauth WHERE partition = ? AND kind = ? AND expires_at > ? ORDER BY key LIMIT 1000',
          body.partition, body.kind, Date.now()).toArray();
        return Response.json({ rows });
      }
      case 'clear':
        if (!text(body.partition)) break;
        this.sql.exec('DELETE FROM oauth WHERE partition = ?', body.partition);
        return Response.json({});
      case 'cap':
        if (![body.partition, body.kind].every(text) || !Number.isSafeInteger(body.maxExpiresAt)) break;
        this.sql.exec('UPDATE oauth SET expires_at = ? WHERE partition = ? AND kind = ? AND expires_at > ?',
          body.maxExpiresAt, body.partition, body.kind, body.maxExpiresAt);
        return Response.json({});
      case 'prune':
        this.sql.exec('DELETE FROM oauth WHERE expires_at <= ?', Date.now());
        return Response.json({});
    }
    return new Response('Bad request', { status: 400 });
  }
}

// Outbound intercept: the container's only path to the vault. It is reachable
// from inside the container network, never from the public routes.
export class VaultBridge extends WorkerEntrypoint {
  fetch(request) {
    const url = new URL(request.url);
    if (url.hostname !== VAULT_HOST || !url.pathname.startsWith('/v1/')) return new Response(null, { status: 403 });
    return this.env.OAUTH_VAULT.getByName('crate').fetch(new Request('https://vault' + url.pathname, request));
  }
}

// One per crate (docs/design/crate-index.md). It holds only ciphertext and
// keyed hashes from the container, and has no public route.
export class CrateIndex extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.store = createIndexStore({
      sql: ctx.storage.sql,
      transaction: run => ctx.storage.transactionSync(run),
      destroy: async () => { await ctx.storage.deleteAlarm(); await ctx.storage.deleteAll(); },
      setAlarm: at => ctx.storage.setAlarm(at),
    });
  }

  async fetch(request) {
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    try {
      const op = new URL(request.url).pathname.replace(/^\/v1\//, '');
      return Response.json(await this.store.handle(op, await request.json()));
    } catch (error) {
      if (error instanceof IndexRequestError) return new Response(error.message, { status: error.status });
      if (error instanceof SyntaxError) return new Response('Bad request', { status: 400 });
      throw error;
    }
  }

  alarm() {
    return this.store.alarm();
  }
}

// Outbound intercept: the container's only path to the index. Each request is
// routed to the object of the crate it names.
export class IndexBridge extends WorkerEntrypoint {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.hostname !== INDEX_HOST || !/^\/v1\/[a-z_]+$/.test(url.pathname) || request.method !== 'POST') return new Response(null, { status: 403 });
    const body = await request.text();
    let space;
    try { space = JSON.parse(body).space; } catch {}
    if (typeof space !== 'string' || !space || space.length > 2048) return new Response('Bad request', { status: 400 });
    return this.env.CRATE_INDEX.getByName(space).fetch(new Request('https://index' + url.pathname, { method: 'POST', body }));
  }
}

export class CrateWorkspace extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // A restarted Durable Object (e.g. after a deploy) starts without a timeout.
    if (ctx.container?.running) ctx.waitUntil(holdContainer(ctx.container));
  }

  async start() {
    const container = this.ctx.container;
    if (container.running) return;
    await container.interceptOutboundHttp(VAULT_HOST, this.ctx.exports.VaultBridge);
    const env = containerEnv(this.env, { vault: 'http://' + VAULT_HOST, index: 'http://' + INDEX_HOST });
    if (env.CRATE_INDEX_URL) await container.interceptOutboundHttp(INDEX_HOST, this.ctx.exports.IndexBridge);
    container.start({ enableInternet: true, env });
    this.ctx.waitUntil(container.monitor().catch(() => {}));
    await holdContainer(container);
  }

  async fetch(request) {
    await this.start();
    const port = this.ctx.container.getTcpPort(PORT);
    // Buffer the body so a retry during container start can resend it.
    const body = ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer();
    for (let attempt = 0; ; attempt++) {
      try {
        return await port.fetch(new Request(request.url.replace(/^https:/, 'http:'), { method: request.method, headers: request.headers, body, redirect: 'manual' }));
      } catch (error) {
        if (attempt >= 40 || !/not listening|connect|refused/i.test(String(error?.message))) throw error;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
  }

  // Used only by the local acceptance harness (never routed in production).
  async replace() {
    if (this.ctx.container.running) await this.ctx.container.destroy();
  }
}

export default {
  // Cron trigger (wrangler.jsonc): keep the single container warm.
  scheduled(controller, env, ctx) {
    ctx.waitUntil(keepWarm(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    // Local acceptance hooks; ALLOW_TEST_HOOKS is never set in production.
    if (env.ALLOW_TEST_HOOKS === 'true' && url.pathname === '/__test/replace-container') {
      await env.WORKSPACE.getByName('crate').replace();
      return new Response(null, { status: 204 });
    }
    if (env.ALLOW_TEST_HOOKS === 'true' && url.pathname.startsWith('/__test/vault/v1/')) {
      return env.OAUTH_VAULT.getByName('crate')
        .fetch(new Request('https://vault' + url.pathname.slice('/__test/vault'.length), request));
    }
    if (!WORKSPACE_PATHS.some(pattern => pattern.test(url.pathname))) return new Response('Not found', { status: 404 });
    const response = await env.WORKSPACE.getByName('crate').fetch(request);
    const out = new Response(response.body, response);
    out.headers.set('X-Crate-Workspace-Revision', env.WORKSPACE_REVISION ?? 'local');
    out.headers.set('Strict-Transport-Security', 'max-age=31536000');
    out.headers.set('X-Content-Type-Options', 'nosniff');
    if (!out.headers.has('Referrer-Policy')) out.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (!out.headers.has('Content-Security-Policy')) out.headers.set('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'self'; object-src 'none'");
    return out;
  },
};
