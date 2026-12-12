import assert from 'node:assert/strict';
import test from 'node:test';
import { keepWarm, KEEP_WARM_URL } from './keep-warm.mjs';

const env = fetch => ({ WORKSPACE: { getByName: name => (assert.equal(name, 'crate'), { fetch }) } });

test('scheduled keep-warm pings the workspace container through the DO', async () => {
  const seen = [];
  const status = await keepWarm(env(async request => (seen.push(request), new Response('{}'))));
  assert.equal(status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, KEEP_WARM_URL);
  assert.equal(seen[0].method, 'GET');
});

test('keep-warm swallows container errors', async () => {
  const warnings = [];
  const status = await keepWarm(env(async () => { throw new Error('container not listening'); }), { warn: (...a) => warnings.push(a) });
  assert.equal(status, 0);
  assert.equal(warnings.length, 1);
});

test('worker config schedules the ping every 5 minutes', async () => {
  const { readFile } = await import('node:fs/promises');
  const text = await readFile(new URL('./wrangler.jsonc', import.meta.url), 'utf8');
  assert.match(text, /"crons":\s*\[\s*"\*\/5 \* \* \* \*"\s*\]/);
  const worker = await readFile(new URL('./worker.mjs', import.meta.url), 'utf8');
  assert.match(worker, /scheduled\(controller, env, ctx\)\s*{\s*ctx\.waitUntil\(keepWarm\(env\)\)/);
});

test('holdContainer sets a 10 minute inactivity window and tolerates older runtimes', async () => {
  const { holdContainer, INACTIVITY_TIMEOUT_MS } = await import('./keep-warm.mjs');
  const calls = [];
  assert.equal(await holdContainer({ setInactivityTimeout: async ms => calls.push(ms) }), true);
  assert.deepEqual(calls, [INACTIVITY_TIMEOUT_MS]);
  assert.ok(INACTIVITY_TIMEOUT_MS > 5 * 60 * 1000, 'window outlasts the cron interval');
  assert.equal(await holdContainer({}), false);
  assert.equal(await holdContainer({ setInactivityTimeout: async () => { throw new Error('nope'); } }, { warn() {} }), false);
});
