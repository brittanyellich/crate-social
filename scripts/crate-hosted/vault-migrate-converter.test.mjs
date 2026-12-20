// The converter build is served with the migration config and named in the
// preview and copy result text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { migrationConfig } from './migration-config.mjs';
import { converterText } from './vault-migrate-count.mjs';

test('the config names the deploy commit, or "local" for anything not short hex', () => {
  assert.equal(migrationConfig({}, '3ee6bff').converter, '3ee6bff');
  assert.equal(migrationConfig({}).converter, 'local');
  for (const bad of ['', 'HEAD', '3EE6BFF', 'abc', '3ee6bff\n<x>', undefined]) assert.equal(migrationConfig({}, bad).converter, 'local');
});

test('the result text carries the commit; a missing or odd value says unknown', () => {
  assert.equal(converterText({ converter: '3ee6bff' }), 'Converter 3ee6bff.');
  assert.equal(converterText({ converter: 'local' }), 'Converter local.');
  for (const config of [undefined, {}, { converter: '<b>' }, { converter: 7 }]) assert.equal(converterText(config), 'Converter unknown.');
});
