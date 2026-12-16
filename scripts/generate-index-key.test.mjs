import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generateIndexKey, writeBackup } from './generate-index-key.mjs';

const script = new URL('./generate-index-key.mjs', import.meta.url).pathname;

test('the key is 32 random bytes of base64', () => {
  const key = generateIndexKey();
  assert.equal(Buffer.from(key, 'base64').length, 32);
  assert.notEqual(key, generateIndexKey());
});

test('the backup is owner-only and never overwrites an earlier one', () => {
  const out = join(mkdtempSync(join(tmpdir(), 'index-key-')), 'key.json');
  writeBackup(out, 'first');
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.throws(() => writeBackup(out, 'second'), { code: 'EEXIST' });
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).CRATE_INDEX_KEY, 'first');
});

test('--dry-run writes the backup and changes no secrets', () => {
  const out = join(mkdtempSync(join(tmpdir(), 'index-key-')), 'key.json');
  const printed = execFileSync(process.execPath, [script, '--dry-run', '--out', out], { encoding: 'utf8' });
  assert.match(printed, /Dry run: no Worker secrets were changed/);
  assert.match(printed, /Crate prod – index key/);
  assert.equal(Buffer.from(JSON.parse(readFileSync(out, 'utf8')).CRATE_INDEX_KEY, 'base64').length, 32);
});

test('it refuses to run over an existing backup', () => {
  const out = join(mkdtempSync(join(tmpdir(), 'index-key-')), 'key.json');
  writeFileSync(out, 'keep me');
  assert.throws(() => execFileSync(process.execPath, [script, '--dry-run', '--out', out], { stdio: 'pipe' }));
  assert.equal(readFileSync(out, 'utf8'), 'keep me');
});
