import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { ContainerLifecycle, retryable, SIGTERM, workspaceRevision } from './container-lifecycle.mjs';
import { keepWarm } from './keep-warm.mjs';

// A fake DO-managed container: start() picks the image revision, signal(SIGTERM)
// exits the process (like server.mjs's handler), destroy() kills it.
function fakeContainer({ image = 'new', ignoreSigterm = false, header = image => image, handler } = {}) {
  const c = {
    running: false, image, starts: 0, signals: [], destroys: 0, requests: [],
    exit() { c.running = false; c.onExit?.(); },
    start() { c.running = true; c.starts++; c.serving = c.image; },
    monitor() { return new Promise(resolve => { c.onExit = resolve; }); },
    signal(signo) { c.signals.push(signo); if (!ignoreSigterm) queueMicrotask(() => c.exit()); },
    async destroy() { c.destroys++; c.exit(); },
    getTcpPort: () => ({
      fetch: async request => {
        if (!c.running) throw new Error('container is not listening');
        const served = c.serving;
        const body = request.body ? await request.text() : '';
        c.requests.push({ method: request.method, body });
        if (handler) await handler(request, c);
        const value = header(served);
        return new Response('ok', { headers: value === undefined ? {} : { 'X-Crate-Container-Revision': value } });
      },
    }),
  };
  return c;
}

const fakeStorage = (initial = {}) => {
  const map = new Map(Object.entries(initial));
  return { map, get: async keys => new Map(keys.filter(k => map.has(k)).map(k => [k, map.get(k)])), put: async (k, v) => { map.set(k, v); } };
};

function setup({ revision = 'new', stored = { startedRevision: 'old' }, running = true, ...opts } = {}) {
  const container = fakeContainer({ image: revision, ...opts });
  if (running) { container.running = true; container.serving = stored.startedRevision; }
  const storage = fakeStorage(stored);
  const warnings = [];
  const lifecycle = new ContainerLifecycle({
    container, storage, revision, port: 8080, startContainer: async () => container.start(),
    log: { warn: (...a) => warnings.push(a) }, drainMs: 300, graceMs: 100, retryMs: 1, pollMs: 5,
  });
  return { container, storage, warnings, lifecycle };
}

const get = () => new Request('https://crate.social/api/session');

test('a stale running container is replaced once; concurrent fetches share the replace and are both served', async () => {
  const { container, storage, lifecycle, warnings } = setup();
  const [a, b] = await Promise.all([lifecycle.fetch(get()), lifecycle.fetch(get())]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual(container.signals, [SIGTERM]);
  assert.equal(container.destroys, 0, 'graceful SIGTERM, no hard destroy');
  assert.equal(container.starts, 1);
  assert.equal(storage.map.get('startedRevision'), 'new');
  assert.equal(storage.map.get('replacedFor'), 'new');
  assert.equal(a.headers.get('X-Crate-Container-Revision'), 'new');
  assert.deepEqual(warnings, []);
});

test('a container that ignores SIGTERM is destroyed after the grace period', async () => {
  const { container, lifecycle } = setup({ ignoreSigterm: true });
  assert.equal((await lifecycle.fetch(get())).status, 200);
  assert.equal(container.destroys, 1);
  assert.equal(container.starts, 1);
});

test('same revision: no stop, no destroy, no restart', async () => {
  const { container, lifecycle } = setup({ stored: { startedRevision: 'new' } });
  for (let i = 0; i < 3; i++) assert.equal((await lifecycle.fetch(get())).status, 200);
  assert.deepEqual(container.signals, []);
  assert.equal(container.destroys, 0);
  assert.equal(container.starts, 0);
});

test('a missing or garbled header never causes a restart', async () => {
  for (const value of [undefined, '', 'garbage', 'abc1234, def5678', 'old']) {
    const { container, lifecycle } = setup({ stored: { startedRevision: 'new' }, header: () => value });
    for (let i = 0; i < 3; i++) assert.equal((await lifecycle.fetch(get())).status, 200);
    assert.equal(container.signals.length + container.destroys + container.starts, 0, JSON.stringify(value));
  }
});

test('a mismatch after the replace alerts once and keeps serving, with no second replace', async () => {
  const { container, lifecycle, warnings } = setup({ header: () => 'Set-Cookie: x=1' });
  for (let i = 0; i < 3; i++) assert.equal((await lifecycle.fetch(get())).status, 200);
  assert.equal(container.signals.length, 1);
  assert.equal(container.starts, 1);
  assert.deepEqual(warnings, [['CRATE_CONTAINER_REVISION_MISMATCH', { expected: 'new', header: 'invalid' }]]);
});

test('already replaced for this revision: a stale container keeps serving (no loop across DO restarts)', async () => {
  const { container, lifecycle, warnings } = setup({ stored: { startedRevision: 'old', replacedFor: 'new' } });
  assert.equal((await lifecycle.fetch(get())).status, 200);
  assert.equal(container.signals.length + container.destroys + container.starts, 0);
  assert.equal(warnings[0][0], 'CRATE_CONTAINER_REPLACE_SKIPPED');
});

test('a failed stop is not retried for the same revision', async () => {
  const { container, storage, lifecycle } = setup({ ignoreSigterm: true });
  container.destroy = async () => { container.destroys++; throw new Error('boom'); };
  await assert.rejects(lifecycle.fetch(get()), /boom/);
  assert.equal(storage.map.get('replacedFor'), 'new');
  assert.equal((await lifecycle.fetch(get())).status, 200);
  assert.equal(container.destroys, 1);
});

test('a POST in flight during a replace completes once and is not duplicated', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { container, storage, lifecycle } = setup({
    stored: { startedRevision: 'new' },
    handler: request => request.method === 'POST' ? gate : undefined,
  });
  const post = lifecycle.fetch(new Request('https://crate.social/api/operations', { method: 'POST', body: '{"op":1}' }));
  await new Promise(resolve => setTimeout(resolve, 10));
  // A deploy happens: the next fetch comes from a Durable Object with the new revision.
  storage.map.set('startedRevision', 'old');
  lifecycle.revision = 'next';
  lifecycle.checked = false;
  const later = lifecycle.fetch(get());
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(container.signals, [], 'drain waits for the in-flight POST');
  release();
  assert.equal((await post).status, 200);
  assert.equal((await later).status, 200);
  assert.deepEqual(container.signals, [SIGTERM]);
  assert.equal(container.requests.filter(r => r.method === 'POST').length, 1);
});

test('a POST that loses its connection fails cleanly and is not retried', async () => {
  const { container, lifecycle } = setup({ stored: { startedRevision: 'new' } });
  let posts = 0;
  container.getTcpPort = () => ({ fetch: async () => { posts++; throw new Error('Network connection lost.'); } });
  await assert.rejects(lifecycle.fetch(new Request('https://crate.social/api/operations', { method: 'POST', body: 'x' })), /connection lost/);
  assert.equal(posts, 1);
  assert.equal(lifecycle.inflight, 0);
});

test('drain is bounded: a stuck request does not block the replace forever', async () => {
  const { container, lifecycle, warnings } = setup({ stored: { startedRevision: 'new' }, handler: () => new Promise(() => {}) });
  lifecycle.fetch(get());
  await new Promise(resolve => setTimeout(resolve, 5));
  lifecycle.revision = 'next';
  lifecycle.checked = false;
  container.getTcpPort = () => ({ fetch: async () => new Response('ok') });
  assert.equal((await lifecycle.fetch(get())).status, 200);
  assert.equal(warnings[0][0], 'CRATE_CONTAINER_DRAIN_TIMEOUT');
  assert.deepEqual(container.signals, [SIGTERM]);
});

test('retry only before the connection is made for non-idempotent requests', () => {
  for (const message of ['The container is not listening on port 8080', 'connection refused', 'connect ECONNREFUSED 10.0.0.1:8080'])
    assert.equal(retryable('POST', new Error(message)), true, message);
  for (const message of ['Network connection lost.', 'connection reset by peer', 'socket closed', 'Failed to connect: aborted', 'boom', undefined])
    assert.equal(retryable('POST', new Error(message)), false, message);
  assert.equal(retryable('GET', new Error('connection reset')), true, 'GET keeps the start-up retry');
});

test('the cron keep-warm goes through the same replace path', async () => {
  const { container, lifecycle } = setup();
  const status = await keepWarm({ WORKSPACE: { getByName: () => ({ fetch: request => lifecycle.fetch(request) }) } });
  assert.equal(status, 200);
  assert.deepEqual(container.signals, [SIGTERM]);
  assert.equal(container.starts, 1);
});

test('first start records the revision; a stopped container is started, not replaced', async () => {
  const { container, storage, lifecycle } = setup({ running: false, stored: {} });
  assert.equal((await lifecycle.fetch(get())).status, 200);
  assert.equal(storage.map.get('startedRevision'), 'new');
  assert.equal(storage.map.has('replacedFor'), false);
  assert.deepEqual(container.signals, []);
  assert.equal(workspaceRevision({}), 'local');
  assert.equal(workspaceRevision({ WORKSPACE_REVISION: 'c523eca' }), 'c523eca');
});

test('the worker wires the lifecycle into the constructor and fetch, and server.mjs handles SIGTERM', async () => {
  const worker = await readFile(new URL('./worker.mjs', import.meta.url), 'utf8');
  assert.match(worker, /ctx\.waitUntil\(this\.lifecycle\.ensure\(\)/);
  assert.match(worker, /fetch\(request\) \{\s*return this\.lifecycle\.fetch\(request\);/);
  assert.doesNotMatch(worker, /blockConcurrencyWhile/);
  const server = await readFile(new URL('../../scripts/crate-hosted/server.mjs', import.meta.url), 'utf8');
  assert.match(server, /process\.once\('SIGTERM'[\s\S]*server\.close\(/);
});
