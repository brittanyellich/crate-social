import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MIN_TEST_FILES, testFiles, testPattern } from './check-tests.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('the test glob matches this file and enough others, and pretest guards it', () => {
  const files = testFiles(testPattern(scripts.test), root);
  assert.ok(files.length >= MIN_TEST_FILES);
  assert.ok(files.some(file => file.endsWith('check-tests.test.mjs')));
  assert.ok(files.some(file => file.endsWith('place.test.mjs')));
  assert.ok(!files.some(file => file.includes('node_modules')));
  assert.equal(scripts.pretest, 'node scripts/check-tests.mjs');
});

test('a broken pattern matches nothing and an unexpected test script is rejected', () => {
  assert.equal(testFiles('{scripts,deploy}/**/*.tset.mjs', root).length, 0);
  assert.throws(() => testPattern('node --test'));
});
