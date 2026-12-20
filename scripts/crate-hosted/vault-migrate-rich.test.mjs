// The richBlocks setting in the migration: off unless exactly "true", and the
// preview's blocks by kind agree with the copy plan in both states.
import test from 'node:test';
import assert from 'node:assert/strict';
import MarkdownIt from '../crate-local/node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs';
import { headingId } from '../../web/crate-local/doc-links.js';
import { fieldnotesConverter } from '../crate-local/fieldnotes-core.mjs';
import { attributionBlocks, classifyDocument, previewCrate, sha256 } from './vault-migrate-count.mjs';
import { copyPlan } from './vault-migrate-run.mjs';
import { migrationConfig, migrationRichBlocks } from './migration-config.mjs';
import { containerEnv } from '../../deploy/workspace/container-env.mjs';

// Synthetic identifiers only.
const did = letter => 'did:plc:' + letter.repeat(24);
const owner = did('a'), colleague = did('c');
const space = 'at:space/' + owner + '/social.crate.experimental.documents/demo';
const doc = (key, path, authorDid, markdown) => ({
  uri: space + '/' + authorDid + '/social.crate.experimental.document/' + key,
  cid: 'bafy' + 'a'.repeat(55), authorDid, authorHandle: 'colleague.example', path, markdown, createdAt: '2026-12-01T00:00:00Z',
});
const documents = () => [
  doc('3n4tmyebor7v2', 'a.md', owner, '# A\n\nText.\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n[^1]: note\n\n```js\nx\n```'),
  doc('3n4tmyebor7v3', 'f/b.md', colleague, '> [!TIP] Try\n> this\n\n| c |\n| - |'),
];
const converter = fieldnotesConverter({ MarkdownIt, headingId, sha256 });
const md = new MarkdownIt();

for (const richBlocks of [false, true]) {
  test('preview blocks by kind add up and match the copy plan, rich blocks ' + (richBlocks ? 'on' : 'off'), () => {
    const shown = previewCrate({ converter, md, space, ownerDid: owner, documents: documents(), authors: [colleague], authorsValid: true, richBlocks });
    const plan = copyPlan({ converter, sha256, space, ownerDid: owner, documents: documents(), authors: [colleague], authorsValid: true, classifyDocument, attributionBlocks, richBlocks });
    const fromPlan = {};
    for (const d of plan.docs) for (const r of d.records.slice(1)) fromPlan[r.value.kind] = (fromPlan[r.value.kind] ?? 0) + 1;
    assert.deepEqual(Object.fromEntries(shown.kinds), fromPlan);
    assert.equal(shown.kinds.reduce((n, [, k]) => n + k, 0), shown.blocks);
    assert.equal(shown.blocks, plan.blocks);
    assert.equal(shown.richBlocks, richBlocks);
    assert.deepEqual(shown.kinds, richBlocks
      ? [['paragraph', 2], ['table', 2], ['callout', 1], ['code', 1], ['footnoteDefinition', 1]]
      // Off, as before this option, markdown-it reads `[^1]: note` as a link
      // reference definition, so it gives no block.
      : [['code', 3], ['paragraph', 2], ['quote', 1]]);
  });
}

test('the setting is on only for exactly "true", and absent from the config while off', () => {
  for (const value of [undefined, '', '1', 'TRUE', 'yes', ' true']) {
    assert.equal(migrationRichBlocks(value), false);
    assert.equal('richBlocks' in migrationConfig({ CRATE_MIGRATION_RICH_BLOCKS: value }), false);
  }
  assert.equal(migrationConfig({ CRATE_MIGRATION_RICH_BLOCKS: 'true' }).richBlocks, true);
});

test('the container gets the setting only with the vault reader on and the value exactly "true"', () => {
  const base = { CRATE_VAULT_READER: 'true', CRATE_VAULT_READER_OWNERS: owner };
  const run = env => containerEnv(env, { vault: 'https://vault.example', index: 'https://index.example' }, () => {});
  assert.equal(run({ ...base, CRATE_MIGRATION_RICH_BLOCKS: 'true' }).CRATE_MIGRATION_RICH_BLOCKS, 'true');
  assert.equal('CRATE_MIGRATION_RICH_BLOCKS' in run({ ...base, CRATE_MIGRATION_RICH_BLOCKS: 'yes' }), false);
  assert.equal('CRATE_MIGRATION_RICH_BLOCKS' in run({ ...base }), false);
  assert.equal('CRATE_MIGRATION_RICH_BLOCKS' in run({ CRATE_MIGRATION_RICH_BLOCKS: 'true' }), false);
});
