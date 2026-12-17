import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeSpaceHost, rkey } from './crate-index-fixture.mjs';
import { createHostedWorkspace } from './workspace.mjs';

const space = 'at:space/did:plc:owner/social.crate.experimental.documents/team';
const owner = 'did:plc:owner', author = 'did:plc:author', other = 'did:plc:other';
const roles = { [owner]: { mode: 'owned' }, [author]: { mode: 'invited', write: true }, [other]: { mode: 'invited', write: true } };

// Each viewer's session writes into the fake host, as their own account.
function setup() {
  const host = fakeSpaceHost();
  const writes = [];
  const viewer = did => ({ did, session: { async fetchHandler(path, init) {
    const body = JSON.parse(init.body);
    writes.push([did, path.split('.').pop(), body.rkey]);
    if (body.repo !== did) return Response.json({ error: 'InvalidRequest' }, { status: 400 });
    if (path.endsWith('deleteRecord')) { host.del(did, body.rkey); return Response.json({}); }
    const key = body.rkey ?? rkey();
    const cid = host.put(did, key, body.record);
    return Response.json({ uri: `at://${did}/${body.collection}/${key}`, cid: String(cid) });
  } } });
  const discovery = { async check(v, s) { return { crate: s === space && roles[v.did] ? { space, name: 'Team', ...roles[v.did] } : undefined, incomplete: false }; } };
  const workspace = createHostedWorkspace({ discovery, reader: host.reader, handleOf: async did => did });
  for (const did of Object.keys(roles)) host.allow(space, did);
  const add = async (did, path) => {
    const { uri, cid } = await workspace.run(viewer(did), 'add_record', { space, path, markdown: '# ' + path });
    return { uri, cid };
  };
  const paths = async did => (await workspace.run(viewer(did), 'list_documents', { space })).documents.map(d => d.path).sort();
  return { workspace, viewer, add, paths, writes };
}

test('delete: the author deletes with the current CID; a non-author and the crate owner are refused; a stale CID or none deletes nothing', async () => {
  const { workspace, viewer, add, paths } = setup();
  const doc = await add(author, 'notes/a.md');
  await assert.rejects(workspace.run(viewer(other), 'delete_record', { space, uri: doc.uri, expectedCid: doc.cid }), { status: 403, code: 'not_author' });
  await assert.rejects(workspace.run(viewer(owner), 'delete_record', { space, uri: doc.uri, expectedCid: doc.cid }), { status: 403, code: 'not_author', message: /Only its author can delete/ });
  await assert.rejects(workspace.run(viewer(author), 'delete_record', { space, uri: doc.uri }), { status: 400, code: 'cid_required' });
  const edited = await workspace.run(viewer(author), 'update_record', { space, uri: doc.uri, expectedCid: doc.cid, markdown: 'newer' });
  await assert.rejects(workspace.run(viewer(author), 'delete_record', { space, uri: doc.uri, expectedCid: doc.cid }), { status: 409, code: 'stale_cid' });
  assert.deepEqual(await paths(owner), ['notes/a.md']);
  assert.deepEqual(await workspace.run(viewer(author), 'delete_record', { space, uri: doc.uri, expectedCid: edited.cid }), { deleted: doc.uri });
  assert.deepEqual(await paths(owner), []);
  const own = await add(owner, 'owner.md');
  await workspace.run(viewer(owner), 'delete_record', { space, uri: own.uri, expectedCid: own.cid });
  assert.deepEqual(await paths(author), []);
});

test('update can rename or move a document in the same write, keeping its uri; a taken path is a conflict', async () => {
  const { workspace, viewer, add, paths, writes } = setup();
  const doc = await add(author, 'drafts/intro.md');
  await add(other, 'team/taken.md');
  const moved = await workspace.run(viewer(author), 'update_record', { space, uri: doc.uri, expectedCid: doc.cid, markdown: '# Intro v2', path: ' team/intro.md ' });
  assert.equal(moved.uri, doc.uri);
  assert.equal(moved.path, 'team/intro.md');
  const record = await workspace.run(viewer(other), 'get_record', { space, uri: doc.uri });
  assert.equal(record.path, 'team/intro.md');
  assert.equal(record.markdown, '# Intro v2');
  assert.equal(writes.filter(([, op]) => op === 'putRecord').length, 1, 'one write for content and path');
  const before = writes.length;
  await assert.rejects(workspace.run(viewer(author), 'update_record', { space, uri: doc.uri, expectedCid: moved.cid, markdown: 'x', path: 'team/taken.md' }), { status: 409, code: 'path_taken' });
  await assert.rejects(workspace.run(viewer(author), 'update_record', { space, uri: doc.uri, expectedCid: moved.cid, markdown: 'x', path: '../up.md' }), { status: 400 });
  assert.equal(writes.length, before, 'refusals write nothing');
  const same = await workspace.run(viewer(author), 'update_record', { space, uri: doc.uri, expectedCid: moved.cid, markdown: 'kept', path: 'team/intro.md' });
  assert.equal(same.path, 'team/intro.md');
  assert.deepEqual(await paths(owner), ['team/intro.md', 'team/taken.md']);
});
