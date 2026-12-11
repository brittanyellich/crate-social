import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHostedWorkspace } from './workspace.mjs';

test('read-only workspace checks current discovery before using a reader', async () => {
  const space = 'at:space/did:plc:owner/social.crate.experimental.documents/notes';
  const repo = 'did:plc:writer';
  const collection = 'social.crate.experimental.document';
  const rkey = '3mbyjror2u222';
  const uri = [space, repo, collection, rkey].join('/');
  const value = {
    $type: collection, path: 'plans/review.md', markdown: '# Review\n\nThursday.',
    createdAt: '2026-12-10T12:00:00Z',
  };
  const viewer = { did: 'did:plc:reader' };
  let allowed = true;
  let readers = 0;
  const workspace = createHostedWorkspace({
    handleOf: async did => did === 'did:plc:writer' ? 'writer.example' : did,
    discovery: {
      async list(actor) {
        assert.equal(actor, viewer);
        return { crates: allowed ? [{ space }] : [], incomplete: false };
      },
    },
    reader(actor, selected) {
      assert.equal(actor, viewer);
      assert.equal(selected, space);
      readers++;
      return {
        async *writers() { yield { repo }; },
        async listRecords() { return { body: { records: [{ collection, rkey, cid: 'revision', value }] } }; },
        async getRecord(type, key, options) {
          assert.equal(type, collection);
          assert.equal(key, rkey);
          assert.equal(options.repo, repo);
          return { body: { uri, cid: 'revision', value } };
        },
      };
    },
  });
  const { documents, canWrite } = await workspace.run(viewer, 'list_documents', { space });
  assert.equal(canWrite, false);
  assert.equal(documents[0].uri, uri);
  assert.equal(documents[0].markdown, undefined);
  assert.equal((await workspace.run(viewer, 'search_crate', { space, query: 'Thursday' })).matches.length, 1);
  assert.equal((await workspace.run(viewer, 'get_record', { space, uri })).markdown, value.markdown);
  await assert.rejects(workspace.run(viewer, 'update_record', { space, uri }), { status: 403 });
  allowed = false;
  await assert.rejects(workspace.run(viewer, 'list_documents', { space }), { status: 403 });
  await assert.rejects(workspace.run(viewer, 'get_record', { space, uri }), { status: 403 });
  assert.equal(readers, 3);
});

test('community crates let members add their own documents; invited crates stay read-only', async () => {
  const group = 'at:space/did:plc:group/social.crate.experimental.documents/team';
  const invited = 'at:space/did:plc:owner/social.crate.experimental.documents/notes';
  const writes = [];
  const viewer = {
    did: 'did:plc:member',
    session: {
      async fetchHandler(path, init) {
        writes.push([path, JSON.parse(init.body)]);
        return Response.json({ uri: 'at://did:plc:member/social.crate.experimental.document/3mbyjror2u222', cid: 'bafy' });
      },
    },
  };
  const workspace = createHostedWorkspace({
    handleOf: async did => did === 'did:plc:writer' ? 'writer.example' : did,
    discovery: { async list() { return { crates: [{ space: group, mode: 'group' }, { space: invited, mode: 'invited' }], incomplete: false }; } },
    reader() { throw new Error('unused'); },
  });
  const receipt = await workspace.run(viewer, 'add_record', { space: group, path: 'notes/a.md', markdown: '# A' });
  assert.equal(receipt.uri, group + '/did:plc:member/social.crate.experimental.document/3mbyjror2u222');
  assert.equal(writes[0][0], '/xrpc/com.atproto.space.createRecord');
  assert.equal(writes[0][1].repo, 'did:plc:member');
  await assert.rejects(workspace.run(viewer, 'add_record', { space: invited, path: 'a.md', markdown: 'x' }), { status: 403 });
  await assert.rejects(workspace.run(viewer, 'add_record', { space: group, path: '../a.md', markdown: 'x' }), { status: 400 });
  assert.equal(writes.length, 1);
});
