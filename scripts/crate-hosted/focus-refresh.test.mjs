import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const script = readFileSync(new URL('../../web/crate-local/crate.js', import.meta.url), 'utf8');

// Measured in a browser with /private/tmp/crate-focus-count.mjs (see PR); this
// guards the wiring so focus never re-lists unthrottled again.
test('returning to the tab re-lists at most once a minute; the refresh button always re-lists', () => {
  assert.match(script, /const returnRefreshMs = 60_000;/);
  assert.match(script, /async function loadCrates\(\) {\n  const current = \+\+directoryRequest;\n  cratesLoadedAt = Date\.now\(\);/);
  assert.match(script, /if \(Date\.now\(\) - cratesLoadedAt < returnRefreshMs\) return;/);
  assert.match(script, /window\.addEventListener\('focus', refreshOnReturn\);/);
  assert.match(script, /document\.addEventListener\('visibilitychange', refreshOnReturn\);/);
  assert.match(script, /element\('refresh-crates'\)\.addEventListener\('click', action\(loadCrates\)\);/);
  assert.doesNotMatch(script, /addEventListener\('focus', action\(/);
});
