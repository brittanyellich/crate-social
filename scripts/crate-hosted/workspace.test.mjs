import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHostedWorkspace, maxMarkdownBytes } from './workspace.mjs';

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
        async listRecords(options) { return { body: { records: options.repo === repo ? [{ collection, rkey, cid: 'revision', value }] : [] } }; },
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

test('a returning member still sees their own documents after the authority drops them from the writer set', async () => {
  const space = 'at:space/did:plc:group/social.crate.experimental.documents/team';
  const collection = 'social.crate.experimental.document';
  const member = 'did:plc:member';
  const repos = {
    'did:plc:group': [{ rkey: '3mbyjror2u222', path: 'README.md' }],
    [member]: [{ rkey: '3mbyjror2u223', path: 'test-file.md' }],
  };
  const reader = () => ({
    async *writers() {
      yield { $type: 'com.atproto.space.defs#repoWrite', repo: 'did:plc:group' };
      yield { $type: 'com.atproto.space.defs#repoRemoved', repo: member };
    },
    async listRecords({ repo }) {
      return { body: { records: (repos[repo] ?? []).map(({ rkey, path }) => ({
        collection, rkey, cid: 'bafy' + rkey,
        value: { $type: collection, path, markdown: '# ' + path, createdAt: '2026-12-11T00:00:00Z' },
      })) } };
    },
  });
  const workspace = (viewerDid) => createHostedWorkspace({
    handleOf: async did => did,
    discovery: { async list() { return { crates: [{ space, mode: 'group' }], incomplete: false }; } },
    reader,
  });
  const paths = async did => (await workspace(did).run({ did }, 'list_documents', { space })).documents.map(d => d.path).sort();
  assert.deepEqual(await paths(member), ['README.md', 'test-file.md']);
  assert.deepEqual(await paths('did:plc:other'), ['README.md']);
});

test('a member removed from the group cannot write, even by calling the operation directly', async () => {
  const space = 'at:space/did:plc:group/social.crate.experimental.documents/team';
  let writes = 0;
  const viewer = { did: 'did:plc:member', session: { async fetchHandler() { writes++; return Response.json({}); } } };
  const workspace = createHostedWorkspace({
    handleOf: async did => did,
    discovery: { async list() { return { crates: [], incomplete: false }; } },
    reader() { throw new Error('unused'); },
  });
  await assert.rejects(workspace.run(viewer, 'add_record', { space, path: 'a.md', markdown: 'x' }), { status: 403 });
  await assert.rejects(workspace.run(viewer, 'update_record', {
    space, uri: space + '/did:plc:member/social.crate.experimental.document/3mbyjror2u223', markdown: 'x',
  }), { status: 403 });
  assert.equal(writes, 0);
});

test('opening a crate checks access once, for that crate only, and lists writers concurrently as metadata', async () => {
  const space = 'at:space/did:plc:group/social.crate.experimental.documents/team';
  const collection = 'social.crate.experimental.document';
  const writers = ['did:plc:a', 'did:plc:b', 'did:plc:c'];
  const checks = [];
  let inFlight = 0;
  let peak = 0;
  const workspace = createHostedWorkspace({
    handleOf: async did => did,
    discovery: {
      async list() { throw new Error('opening a crate must not re-list every crate'); },
      async check(_viewer, selected) {
        checks.push(selected);
        return { crate: selected === space ? { space, mode: 'group' } : undefined, incomplete: false };
      },
    },
    reader: () => ({
      async *writers() { for (const repo of writers) yield { repo }; },
      async listRecords({ repo }) {
        peak = Math.max(peak, ++inFlight);
        await new Promise(resolve => setTimeout(resolve, 5));
        inFlight--;
        return { body: { records: [{ collection, rkey: '3mbyjror2u222', cid: 'bafy', value: {
          $type: collection, path: repo.slice(-1) + '.md', markdown: '# secret body', createdAt: '2026-12-11T00:00:00Z',
        } }] } };
      },
    }),
  });
  const { documents } = await workspace.run({ did: 'did:plc:a' }, 'list_documents', { space });
  assert.deepEqual(checks, [space]);
  assert.ok(peak > 1, 'writers are listed concurrently');
  assert.deepEqual(documents.map(doc => doc.path).sort(), ['a.md', 'b.md', 'c.md']);
  assert.ok(documents.every(doc => doc.markdown === undefined));
  await assert.rejects(workspace.run({ did: 'did:plc:a' }, 'list_documents', { space: space + 'x' }), { status: 403 });
});

test('documents up to the 512 KB limit save; larger ones are refused before writing with the size and the limit', async () => {
  const space = 'at:space/did:plc:group/social.crate.experimental.documents/team';
  const writes = [];
  const viewer = { did: 'did:plc:member', session: { async fetchHandler(path, init) {
    writes.push(JSON.parse(init.body).record.markdown.length);
    return Response.json({ uri: 'at://did:plc:member/social.crate.experimental.document/3mbyjror2u222', cid: 'bafy' });
  } } };
  const workspace = createHostedWorkspace({
    handleOf: async did => did,
    discovery: { async list() { return { crates: [{ space, mode: 'group' }], incomplete: false }; } },
    reader() { throw new Error('unused'); },
  });
  assert.equal(maxMarkdownBytes, 524288);
  await workspace.run(viewer, 'add_record', { space, path: 'big.md', markdown: 'x'.repeat(150_000) });
  await workspace.run(viewer, 'add_record', { space, path: 'max.md', markdown: 'x'.repeat(maxMarkdownBytes) });
  await assert.rejects(workspace.run(viewer, 'add_record', { space, path: 'over.md', markdown: 'é'.repeat(maxMarkdownBytes / 2 + 1) }),
    { status: 413, code: 'too_large', message: /too large: 524,290 of 524,288 bytes/ });
  assert.deepEqual(writes, [150_000, maxMarkdownBytes]);
});

test('access observations recheck admission and distinguish denial, uncertainty and a readable empty listing', async () => {
  const viewer = { did: 'did:plc:viewer' };
  const space = 'at:space/did:plc:owner/social.crate.experimental.documents/test';
  let admission = { incomplete: true };
  let reads = 0;
  const workspace = createHostedWorkspace({
    discovery: { async check(actor, target, options) {
      assert.equal(actor, viewer);
      assert.equal(target, space);
      assert.equal(options.fresh, true);
      return admission;
    } },
    indexer: { async documents() { reads++; return reads === 1 ? [] : undefined; } },
    reader() { throw new Error('private error'); },
  });
  const inspect = () => workspace.inspectAccess(viewer, space);
  assert.deepEqual(await inspect(), { listing: 'unknown', writeReported: null });
  admission = { incomplete: false };
  assert.deepEqual(await inspect(), { listing: 'denied', writeReported: null });
  assert.equal(reads, 0);
  admission = { crate: { space, mode: 'invited', write: true } };
  assert.deepEqual(await inspect(), { listing: 'observed', writeReported: true });
  assert.deepEqual(await inspect(), { listing: 'unknown', writeReported: true });
});
