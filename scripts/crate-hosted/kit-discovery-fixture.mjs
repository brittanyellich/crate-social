import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDiscovery, groupMembershipMethod } from './discovery.mjs';

const collection = 'social.crate.experimental.document';
const spaceType = 'social.crate.experimental.documents';
const recordKey = '3mbyjror2u222';
const testHost = { origin: 'https://group-host.example', audience: 'did:web:group-host.example' };

export async function prepareKitDiscovery(descriptor, kitRoot) {
  assert.ok(kitRoot, 'Set AAK_KIT_ROOT with CRATE_OAUTH_KIT_DESCRIPTOR');
  const config = JSON.parse(await readFile(descriptor, 'utf8'));
  const { fixture, signIn, success, checkRecord } =
    await import(pathToFileURL(resolve(kitRoot, 'examples/acceptance/kit-client.mjs')));
  const f = await fixture(config, 'crate-oauth-discovery');
  const group = await success(f.groups('create', 'owner', { displayName: 'Team Weekly Plan' }));
  await success(f.groups('join', 'member'));
  const groupWire = await f.create(spaceType, 'owner', 'team');
  const namedWire = await f.create(spaceType, 'owner', 'notes');
  const spaceUri = key => ['at:space', f.actors.owner.did, spaceType, key].join('/');
  const groupSpace = spaceUri('team');
  const namedSpace = spaceUri('notes');
  // Retain the alpha URI for wire requests and expose the beta form to the
  // production discovery code. The two forms represent these same Spaces.
  const wireUris = new Map([[groupSpace, groupWire], [namedSpace, namedWire]]);
  const entries = [
    { space: groupSpace, mode: 'group', name: 'Team Weekly Plan', host: testHost.audience, groupDid: group.did },
    { space: namedSpace, mode: 'invited', name: 'Invited Notes', recipientDid: f.actors.member.did },
  ];

  const records = new Map();
  for (const { space: uri, name } of entries) {
    const space = wireUris.get(uri);
    await f.grant(space, 'owner', 'member', false);
    const value = {
      $type: collection, path: 'verify.md', markdown: '# ' + name,
      createdAt: '2026-12-10T12:00:00Z',
    };
    records.set(space, { value, write: await success(f.write(space, 'owner', collection, recordKey, value)) });
  }
  const groupToken = await signIn(config, f.actors.member);
  const mcpToken = await signIn(config, f.actors.member);
  const require = createRequire(resolve(kitRoot, 'local-test-kit/package.json'));
  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

  const discovery = createDiscovery({
    entries,
    groupHosts: [testHost],
    async fetch(url, init) {
      assert.equal(url.origin, testHost.origin);
      assert.equal(url.searchParams.get('actor'), f.actors.member.did);
      const groupUrl = new URL(url.pathname + url.search, config.groupHost);
      return fetch(groupUrl, init);
    },
    credentials: session => async ref => {
      assert.equal(session.did, f.actors.member.did);
      const space = wireUris.get(ref.toString());
      const response = await f.read(space, 'member', 'owner', collection, recordKey, { fresh: true });
      if (!response.ok) {
        if (![400, 401, 403].includes(response.status) || !/auth|member|denied|permission|credential/i.test(response.data?.error)) {
          throw new Error('Unexpected fixture Space failure');
        }
        throw Object.assign(new Error('No current Space access'), { error: 'UserNotAuthorized' });
      }
      const { value, write } = records.get(space);
      checkRecord(response.data, write, value, f.actors.owner.did, collection, recordKey, space);
    },
  });

  const kit = {
    account: f.actors.member,
    pds: config.pds,
    discovery,
    forGroupHost(viewer) {
      if (!viewer) return viewer;
      assert.equal(viewer.did, f.actors.member.did);
      return {
        ...viewer,
        session: {
          did: viewer.session.did,
          async fetchHandler(path) {
            const rpc = new URL(path, config.pds);
            assert.equal(rpc.pathname, '/xrpc/com.atproto.server.getServiceAuth');
            assert.equal(rpc.searchParams.get('aud'), testHost.audience);
            assert.equal(rpc.searchParams.get('lxm'), groupMembershipMethod);
            // The alpha kit uses legacy PDS session auth at its Group Host
            // endpoint. Hosted discovery requests a method-bound service JWT.
            return Response.json({ token: groupToken });
          },
        },
      };
    },
    installMcp(app) {
      app.post('/test/mcp', async (req, res) => {
        if (req.headers.authorization !== 'Bearer ' + mcpToken) return res.sendStatus(401);
        const checked = await fetch(config.pds + '/xrpc/com.atproto.server.getSession', {
          headers: { Authorization: 'Bearer ' + mcpToken },
        });
        if (!checked.ok || (await checked.json()).did !== f.actors.member.did) return res.sendStatus(401);
        const server = new McpServer({ name: 'crate-discovery-fixture', version: '1.0.0' });
        server.registerTool('list_crates', { description: 'List the authorized Crates of the fixture actor.' }, async () => {
          const did = f.actors.member.did;
          const result = await discovery.list(kit.forGroupHost({ did, session: { did } }));
          return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
        });
        const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
        res.once('close', () => { void server.close(); });
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      });
    },
    async connectMcp(origin) {
      const client = new Client({ name: 'crate-discovery-acceptance', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL('/test/mcp', origin), {
        requestInit: { headers: { Authorization: 'Bearer ' + mcpToken } },
      }));
      return client;
    },
    async removeGroup() {
      await success(f.groups('remove', 'owner'));
      // Keep the connected document Space intact to prove loss of group
      // membership independently removes the directory entry.
    },
    async removeInvite() {
      await f.remove(namedWire, 'owner', 'member');
      await f.revoke(namedWire, 'owner', 'member', 'owner');
    },
  };
  return kit;
}
