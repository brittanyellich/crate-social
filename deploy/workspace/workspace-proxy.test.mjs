import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { ContainerLifecycle, retryable } from './container-lifecycle.mjs';
import { proxyWorkspace, STUB_RETRY_MS, UNAVAILABLE_CODE } from './workspace-proxy.mjs';

// The workspace Durable Object stub as the Worker sees it: a fetch that runs
// ContainerLifecycle.fetch, so any rejection reaches proxyWorkspace.
function harness({ fetch, ensure, retries } = {}) {
  const calls = [];
  const container = { running: true, getTcpPort: () => ({ fetch: async request => { calls.push(request.method); return fetch(request, calls.length); } }) };
  const storage = { get: async () => new Map([['startedRevision', 'rev1']]), put: async () => {} };
  const lifecycle = new ContainerLifecycle({ container, storage, revision: 'rev1', port: 8080, startContainer: async () => {}, retryMs: 0, log: {} });
  if (ensure) lifecycle.ensure = ensure;
  const warnings = [];
  const env = { WORKSPACE_REVISION: 'rev1', WORKSPACE: { getByName: () => ({ fetch: request => lifecycle.fetch(request) }) } };
  const send = (method = 'GET', body) => proxyWorkspace(new Request('https://crate.example/app/', { method, body }), env, { warn: (...a) => warnings.push(a) });
  return { calls, send, warnings, lifecycle };
}

async function assertUnavailable(response, warnings) {
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Retry-After'), '2');
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('X-Crate-Workspace-Revision'), 'rev1');
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  const body = await response.text();
  assert.equal(body, 'Workspace is restarting. Try again shortly.\n');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0][0], UNAVAILABLE_CODE);
  assert.deepEqual(Object.keys(warnings[0][1]), ['name', 'retryable', 'overloaded']);
}

const lost = () => { throw new Error('Network connection lost.'); };

test('a GET that loses its connection during a replace is retried and succeeds', async () => {
  const { calls, send } = harness({ fetch: (_, n) => n < 3 ? lost() : new Response('ok') });
  const response = await send();
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'ok');
  assert.equal(response.headers.get('X-Crate-Workspace-Revision'), 'rev1');
  assert.deepEqual(calls, ['GET', 'GET', 'GET']);
});

test('the same error on a POST is not retried and gets the handled 503', async () => {
  const { calls, send, warnings } = harness({ fetch: lost });
  await assertUnavailable(await send('POST', '{"op":1}'), warnings);
  assert.deepEqual(calls, ['POST']);
  assert.deepEqual(warnings[0][1], { name: 'Error', retryable: false, overloaded: false });
});

test('ensure() rejecting gives the 503 with headers and no error details', async () => {
  const { calls, send, warnings } = harness({ ensure: async () => { throw new TypeError('secret-ish detail did:example:1'); } });
  const response = await send();
  await assertUnavailable(response, warnings);
  assert.deepEqual(warnings[0][1], { name: 'TypeError', retryable: false, overloaded: false });
  assert.deepEqual(calls, []);
});

test('retries running out gives the 503', async () => {
  const { calls, send, warnings, lifecycle } = harness({ fetch: () => { throw new Error('Container is not listening to port 8080'); } });
  await assertUnavailable(await send(), warnings);
  assert.equal(calls.length, 41);
  assert.equal(lifecycle.inflight, 0);
});

test('a throwing stub or getTcpPort never escapes fetch()', async () => {
  const warnings = [];
  const log = { warn: (...a) => warnings.push(a) };
  for (const fetch of [() => { throw new Error('Durable Object reset because its code was updated.'); }, () => Promise.reject('not an Error')]) {
    const env = { WORKSPACE: { getByName: () => ({ fetch }) } };
    const response = await proxyWorkspace(new Request('https://crate.example/app/'), env, log);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('X-Crate-Workspace-Revision'), 'local');
  }
  assert.deepEqual(warnings.map(w => w[1]), [{ name: 'Error', retryable: false, overloaded: false }, { name: 'unknown', retryable: false, overloaded: false }]);
  const { lifecycle } = harness();
  lifecycle.container.getTcpPort = () => { throw new Error('container destroyed'); };
  await assert.rejects(lifecycle.fetch(new Request('https://crate.example/app/')));
  assert.equal(lifecycle.inflight, 0);
});

test('connection-dropped errors are retried for GET/HEAD only', () => {
  for (const message of ['Network connection lost.', 'Container suddenly disconnected, try again', 'connection reset by peer', 'read ECONNRESET']) {
    assert.equal(retryable('GET', new Error(message)), true, message);
    assert.equal(retryable('HEAD', new Error(message)), true, message);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.equal(retryable(method, new Error(message)), false, method + ' ' + message);
  }
  assert.equal(retryable('GET', new Error('boom')), false);
});

test('the Worker routes workspace paths through proxyWorkspace', async () => {
  const worker = await readFile(new URL('./worker.mjs', import.meta.url), 'utf8');
  assert.match(worker, /return proxyWorkspace\(request, env\);/);
  assert.doesNotMatch(worker, /getByName\('crate'\)\.fetch\(request\)/);
  assert.doesNotMatch(worker, /CRATE_CONTAINER_ENSURE_FAILED', String\(error/, 'ensure failures log the name only');
});

// A Durable Object stub as Cloudflare documents its errors: .retryable and
// .overloaded flags on the thrown Error. Synthetic messages only.
const doError = (flags, message = 'synthetic DO failure did:example:2') => Object.assign(new Error(message), flags);

function stubHarness(outcomes) {
  const attempts = [];
  const stubs = [];
  const waits = [];
  const warnings = [];
  const env = { WORKSPACE_REVISION: 'rev1', WORKSPACE: { getByName: () => {
    const stub = { fetch: async request => {
      attempts.push({ method: request.method, request });
      const next = outcomes[attempts.length - 1];
      if (next instanceof Error) throw next;
      return new Response(request.method === 'HEAD' ? null : 'ok');
    } };
    stubs.push(stub);
    return stub;
  } } };
  const send = (method = 'GET', body) => proxyWorkspace(new Request('https://crate.example/app/', { method, body }), env,
    { warn: (...a) => warnings.push(a) }, async ms => { waits.push(ms); });
  return { attempts, stubs, waits, warnings, send };
}

for (const method of ['GET', 'HEAD']) {
  test(`a retryable ${method} succeeds on the second attempt with a fresh stub`, async () => {
    const h = stubHarness([doError({ retryable: true })]);
    const response = await h.send(method);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('X-Crate-Workspace-Revision'), 'rev1');
    assert.deepEqual(h.attempts.map(a => a.method), [method, method]);
    assert.notEqual(h.attempts[0].request, h.attempts[1].request, 'first attempt gets a clone');
    assert.equal(h.stubs.length, 2);
    assert.deepEqual(h.waits, [STUB_RETRY_MS]);
    assert.deepEqual(h.warnings, [[UNAVAILABLE_CODE, { name: 'Error', retryable: true, overloaded: false }]]);
  });
}

test('POST and other non-idempotent methods are never retried', async () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const h = stubHarness([doError({ retryable: true }), undefined]);
    await assertUnavailable(await h.send(method, method === 'DELETE' ? undefined : '{"op":1}'), h.warnings);
    assert.equal(h.attempts.length, 1, method);
    assert.deepEqual(h.waits, []);
  }
});

test('an overloaded or non-retryable GET is not retried', async () => {
  for (const flags of [{ retryable: true, overloaded: true }, { retryable: true, overloaded: 'yes' }, { retryable: true, overloaded: 1 }, { overloaded: true }, { retryable: false }, {}, { retryable: 'true' }, { retryable: 1 }]) {
    const h = stubHarness([doError(flags), undefined]);
    await assertUnavailable(await h.send(), h.warnings);
    assert.equal(h.attempts.length, 1, JSON.stringify(flags));
    assert.deepEqual(h.waits, []);
    assert.deepEqual(h.warnings[0][1], { name: 'Error', retryable: flags.retryable === true, overloaded: flags.overloaded === true });
  }
});

test('a second failure gives the 503, with exactly 2 attempts at most', async () => {
  for (const second of [doError({ retryable: true }), doError({ retryable: true, overloaded: true }), new TypeError('x')]) {
    const h = stubHarness([doError({ retryable: true }), second, doError({ retryable: true }), undefined]);
    const response = await h.send();
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('Retry-After'), '2');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(h.attempts.length, 2);
    assert.deepEqual(h.waits, [STUB_RETRY_MS]);
    assert.equal(h.warnings.length, 2);
  }
});

test('the log carries only {name, retryable, overloaded} as booleans, never the message', async () => {
  const h = stubHarness([doError({ retryable: 'yes', overloaded: 'no', remote: true }), undefined]);
  await h.send();
  for (const [code, fields] of h.warnings) {
    assert.equal(code, UNAVAILABLE_CODE);
    assert.deepEqual(Object.keys(fields), ['name', 'retryable', 'overloaded']);
    assert.equal(typeof fields.retryable, 'boolean');
    assert.equal(typeof fields.overloaded, 'boolean');
    assert.doesNotMatch(JSON.stringify(fields), /synthetic|did:/);
  }
});
