import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import documentLexicon from '../../../lexicons/social.crate.experimental.document.json' with { type: 'json' };

const kitPath = process.env.AAK_KIT_ROOT;
assert.ok(kitPath, 'Set AAK_KIT_ROOT to the agent-app-kit checkout');
const client = pathToFileURL(resolve(kitPath, 'examples/acceptance/kit-client.mjs'));
const { checkRecord, denied, request, signIn, success } = await import(client.href);

const collection = documentLexicon.id;
const key = '3mbyjror2u222';
const value = {
  $type: collection,
  path: 'weekly-plan/onboarding-review.md',
  markdown: '# Onboarding review\n\nOnboarding review moved to Thursday at 2.',
  createdAt: '2026-12-10T12:00:00Z',
};

async function verifyRead(f, space, written, reader, author) {
  checkRecord(
    await success(f.read(space, reader, author, collection, key)),
    written, value, f.actors[author].did, collection, key, space,
  );
}

async function actorGroups(f, role, token) {
  return success(request(f.config.groupHost, '/xrpc/org.atgrp.internal.getActorGroups', {
    token,
    query: { actor: f.actors[role].did },
  }));
}

export default [
  {
    id: 'crate-atmosphere-group',
    async wire(f) {
      const group = await success(f.groups('create', 'owner', { displayName: 'Crate Weekly Plan' }));
      // Exercise storage in the fixture's member Space. A production Crate can use its own collection and Space.
      const space = group.members;
      const written = await success(f.write(space, 'owner', collection, key, value));
      await denied(f.read(space, 'member', 'owner', collection, key));
      await denied(f.read(space, 'outsider', 'owner', collection, key));

      const memberToken = await signIn(f.config, f.actors.member);
      assert.equal((await actorGroups(f, 'member', memberToken)).groups.length, 0);
      const joined = await success(f.groups('join', 'member'));
      assert.equal(joined.did, f.actors.member.did);
      const directory = await actorGroups(f, 'member', memberToken);
      assert.ok(directory.groups.some(entry => entry.did === group.did));
      await verifyRead(f, space, written, 'member', 'owner');
      const contributionKey = '3mbyjror2u223';
      const context = {
        ...value,
        path: 'weekly-plan/prep-deadline.md',
        markdown: '# Review prep deadline\n\nNoon Pacific.',
      };
      const contribution = await success(f.write(space, 'member', collection, contributionKey, context));
      checkRecord(
        await success(f.read(space, 'owner', 'member', collection, contributionKey)),
        contribution, context, f.actors.member.did, collection, contributionKey, space,
      );
      await denied(f.read(space, 'outsider', 'member', collection, contributionKey));

      await success(f.groups('remove', 'owner'));
      assert.equal((await actorGroups(f, 'member', memberToken)).groups.length, 0);
      await denied(f.read(space, 'member', 'owner', collection, key, { fresh: true }));
      await denied(f.read(space, 'member', 'owner', collection, key));
      await verifyRead(f, space, written, 'owner', 'owner');
    },
  },
  {
    id: 'crate-invited-person',
    async wire(f) {
      const space = await f.create('app.example.crate.invitedSpace');
      const written = await success(f.write(space, 'owner', collection, key, value));
      await denied(f.read(space, 'member', 'owner', collection, key));
      await f.grant(space, 'owner', 'member', false);
      await verifyRead(f, space, written, 'member', 'owner');
      await denied(f.write(space, 'member', collection, key, value));
      await denied(f.read(space, 'outsider', 'owner', collection, key));
      await denied(f.write(space, 'outsider', collection, key, value));

      await f.remove(space, 'owner', 'member');
      await denied(f.read(space, 'member', 'owner', collection, key, { fresh: true }));
      await f.revoke(space, 'owner', 'member', 'owner');
      await denied(f.read(space, 'member', 'owner', collection, key));
      await verifyRead(f, space, written, 'owner', 'owner');
    },
  },
];
