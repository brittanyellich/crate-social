import test from 'node:test';
import assert from 'node:assert/strict';
import { plan } from './fieldnotes.mjs';
import { readPages } from '../../web/crate-local/fieldnotes-view.js';
import { createEmptyVault, vaultTarget } from './vault-target.mjs';

const owner = 'did:plc:' + 'a'.repeat(24), other = 'did:plc:' + 'b'.repeat(24);
const space = 'at:space/' + owner + '/social.crate.experimental.documents/demo';
function doc(path, authorDid, markdown) {
  return { uri: space + '/' + authorDid + '/social.crate.experimental.document/3n4tmyebor7v2',
    authorDid, cid: 'bafy' + 'a'.repeat(55), path, markdown, createdAt: '2026-12-01T00:00:00Z' };
}
const first = doc('notes/demo.md', owner, '🍊 **bold** [other](../other.md)');
const second = doc('other.md', other, '## Title\r\n\r\nBody');
const snapshot = { space, documents: [first, second] };

test('one private member vault per owner and source, with no copied permissions', async () => {
  const target = vaultTarget(owner, space, 'Demo');
  // vlpds resolves self to the granting DID in issued scopes.
  assert.equal(target.scope, 'space:ink.fieldnotes.vault?authority=' + owner +
    '&skey=' + target.create.skey + '&collection=ink.fieldnotes.info&action=create&manage=create');
  assert.notEqual(target.space, vaultTarget(owner, space + '2', 'Demo').space);
  assert.equal(target.space, vaultTarget(owner, space, 'Renamed').space);
  assert.throws(() => vaultTarget(other, space, 'Demo'));
  const calls = [];
  await createEmptyVault(owner, space, 'Demo', async (method, args) => {
    calls.push(method);
    if (method.endsWith('createSpace')) {
      assert.equal(args.spaceType, 'ink.fieldnotes.vault');
      assert.equal(args.policy.publicRead, false);
      assert.equal(args.policy.publicWrite, false);
      return { space: target.space };
    }
    assert.equal(args.record.name, 'Demo');
    return { uri: target.space + '/' + owner + '/ink.fieldnotes.info/self', cid: 'fixture' };
  });
  assert.deepEqual(calls, ['com.atproto.space.createSpace', 'com.atproto.space.createRecord']);
  await assert.rejects(createEmptyVault(owner, space, 'Demo', async () => ({ space })), /destination/);
});

test('source identities survive rename and byte offsets follow UTF-8', () => {
  const { records, sources } = plan(snapshot);
  const [a, b] = readPages(records);
  assert.equal(a.rkey, plan({ space, documents: [{ ...first, path: 'rename.md' }] }).sources[0].page);
  assert.equal(sources[1].markdown, second.markdown);
  assert.equal(b.repo, other);
  assert.deepEqual(a.blocks[0].value.facets[0].index, { byteStart: 5, byteEnd: 9 });
  assert.equal(a.blocks[0].value.facets[1].features[0].page, b.rkey);
  assert.equal(b.blocks[0].value.kind, 'heading1');
});

test('reject cross-Space records, conflicting revisions and mistaken author', () => {
  for (const d of [{ ...second, authorDid: owner }, { ...second, path: first.path },
    { ...first, path: 'another.md' }, { ...second, uri: second.uri.replace('/demo/', '/else/') }])
    assert.throws(() => plan({ space, documents: [first, d] }));
});

test('clock, time, writer and deletion converge regardless of delivery order', () => {
  const { records } = plan(snapshot);
  const original = readPages(records)[0].blocks[0];
  const edit = { ...original, repo: other, value: { ...original.value, text: 'edited', facets: [] } };
  const all = [...records, edit];
  assert.equal(readPages(all)[0].blocks[0].repo, other);
  assert.deepEqual(readPages(all), readPages(all.toReversed()));
  edit.value.updatedAt = '2025-01-01T00:00:00Z';
  assert.equal(readPages(all)[0].blocks[0].repo, owner);
  edit.value.clock++;
  edit.value.deleted = true;
  assert.equal(readPages(all)[0].blocks.length, 0);
  assert.equal(readPages(records)[0].blocks[0].repo, owner);
});
