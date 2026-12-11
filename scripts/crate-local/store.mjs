import documentLexicon from '../../lexicons/social.crate.experimental.document.json' with { type: 'json' };

const collection = documentLexicon.id;
const spaceType = 'social.crate.experimental.documents';
const properties = documentLexicon.defs.main.record.properties;
const roles = ['owner', 'member', 'outsider'];

export class CrateError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function text(value, max, label, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || Buffer.byteLength(value) > max) {
    throw new CrateError('Invalid ' + label);
  }
  return value;
}

function documentPath(value) {
  const path = text(value, properties.path.maxLength, 'path');
  if (/[\\\x00-\x1f\x7f]/.test(path) ||
      path.split('/').some(segment => !segment.trim() || segment === '.' || segment === '..')) {
    throw new CrateError('Use a Crate-relative path with named segments');
  }
  return path;
}

export function createStore({ config, lease, request, state }) {
  const spaces = new Map(state.crates().map(crate => [crate.space, crate]));
  let operations = Promise.resolve();

  async function call(origin, path, body) {
    const response = await request(origin, path, { body: { id: lease, ...body }, token: config.control });
    if (!response.ok) {
      if (response.data?.error === 'invalid_token') {
        throw new CrateError('The local test kit’s Space authorization expired. Restart the demo with a fresh fixture lease.', 503);
      }
      throw new CrateError(response.data?.error ?? 'Fixture operation failed', response.status);
    }
    return response.data;
  }

  const spaceCall = (action, role, body) => call(config.broker, '/space', { action, role, ...body });
  const groupCall = (action, role, body) => call(config.groupHost, '/groups', { action, role, ...body });
  const ready = call(config.broker, '/lease', {});

  function steward(role) {
    if (role !== 'owner') throw new CrateError('Space management requires the steward', 403);
  }

  function spaceEntry(uri) {
    if (!spaces.has(uri)) throw new CrateError('Crate unavailable', 404);
    return spaces.get(uri);
  }

  const flags = (space, role) => spaceCall('checkMember', 'owner', { space, member: role });

  async function requireAccess(space, role, action) {
    spaceEntry(space);
    if (!(await flags(space, role))[action]) throw new CrateError('Crate access denied', 403);
  }

  async function roleForDid(did) {
    const actors = await ready;
    const role = roles.find(candidate => actors[candidate].did === did);
    if (!role) throw new CrateError('Account is outside the disposable lease', 403);
    return role;
  }

  async function documents(space, role) {
    await requireAccess(space, role, 'read');
    const actors = await ready;
    const records = [];
    for (const author of roles) {
      const repo = actors[author].did;
      let cursor;
      do {
        const page = await spaceCall('list', role, { space, repo, collection, cursor });
        for (const record of page.records) {
          records.push({
            uri: [space, repo, collection, record.rkey].join('/'),
            cid: record.cid,
            authorDid: repo,
            authorHandle: actors[author].handle,
            ...pickDocument(record.value),
            rkey: record.rkey,
          });
        }
        cursor = page.cursor;
      } while (cursor);
    }
    return records;
  }

  function pickDocument(value) {
    const { path, markdown, createdAt } = value;
    return { path, markdown, createdAt };
  }

  function metadata({ rkey: _rkey, markdown: _markdown, ...record }) {
    return record;
  }

  async function editableRecord(role, { space, uri, expectedCid }, verb) {
    await requireAccess(space, role, 'write');
    const record = (await documents(space, role)).find(entry => entry.uri === uri);
    if (!record) throw new CrateError('Document unavailable', 404);
    if (record.authorDid !== (await ready)[role].did) {
      throw new CrateError('Only the author can ' + verb + ' this document', 403);
    }
    if (expectedCid !== record.cid) throw new CrateError('Document revision changed. Reopen the current version and review it.', 409);
    return record;
  }

  const handlers = {
    async list_crates(role) {
      const crates = [];
      for (const crate of spaces.values()) {
        if ((await flags(crate.space, role)).read) crates.push(crate);
      }
      return { crates };
    },
    async setup_space(role, { name, mode, key, confirm }) {
      steward(role);
      text(name, 64, 'name');
      if (!['invited', 'group'].includes(mode) || !/^[a-z0-9-]{1,48}$/.test(key ?? '')) {
        throw new CrateError('Specify a mode and a lowercase Crate key');
      }
      if (confirm !== true) throw new CrateError('Space creation requires confirmation');
      const existing = [...spaces.values()].find(crate => crate.key === key);
      if (existing) {
        if (existing.name === name && existing.mode === mode) return existing;
        throw new CrateError('Crate key already in use', 409);
      }
      if (mode === 'group' && [...spaces.values()].some(crate => crate.mode === 'group')) {
        throw new CrateError('The fixture supports one Atmosphere Group per lease', 409);
      }
      const result = mode === 'group'
        ? await groupCall('create', role, { displayName: name })
        : await spaceCall('create', role, { spaceType, skey: key });
      const crate = { space: result.members ?? result.uri, name, mode, key };
      state.saveCrate(crate);
      spaces.set(crate.space, crate);
      return crate;
    },
    async connect_space(role, { space, name, confirm }) {
      steward(role);
      text(name, 64, 'name');
      if (confirm !== true) throw new CrateError('Connecting a Space requires confirmation');
      const type = space.split('/').at(-2);
      const mode = type === spaceType ? 'invited' : type === 'org.atgrp.members' ? 'group' : undefined;
      if (!mode) throw new CrateError('This Space type is outside the local Crate pilot');
      if (!(await flags(space, role)).read) throw new CrateError('Crate access denied', 403);
      if (spaces.has(space)) return spaces.get(space);
      const key = 'connected-' + space.split('/').at(-1);
      const crate = { space, name, mode, key };
      if ([...spaces.values()].some(entry => entry.key === key || (mode === 'group' && entry.mode === mode))) {
        throw new CrateError('A Crate already uses this key or group slot', 409);
      }
      state.saveCrate(crate);
      spaces.set(space, crate);
      return crate;
    },
    async list_members(role, { space }) {
      steward(role);
      spaceEntry(space);
      const actors = await ready;
      return { members: await Promise.all(roles.map(async member => ({
        did: actors[member].did,
        handle: actors[member].handle,
        ...await flags(space, member),
      }))) };
    },
    async add_member(role, { space, did, write, confirm }) {
      steward(role);
      const crate = spaceEntry(space);
      const target = await roleForDid(did);
      if (target === 'owner' || typeof write !== 'boolean' || confirm !== true) {
        throw new CrateError('Confirm an exact non-owner DID and write capability');
      }
      if (crate.mode === 'group') {
        if (target !== 'member' || !write) throw new CrateError('The Group Host fixture has one joinable writer');
        if (!(await flags(space, target)).write) await groupCall('join', target);
      } else {
        await spaceCall('members', role, { space, members: [{ did, read: true, write }] });
      }
      return { space, did, ...await flags(space, target) };
    },
    async remove_member(role, { space, did, confirm }) {
      steward(role);
      const crate = spaceEntry(space);
      const target = await roleForDid(did);
      if (target === 'owner' || confirm !== true) throw new CrateError('Confirm an exact non-owner DID');
      if (crate.mode === 'group') {
        if (target !== 'member') throw new CrateError('The Group Host fixture has one joinable member');
        await groupCall('remove', role);
      } else {
        await spaceCall('remove', role, { space, dids: [did] });
        try {
          await spaceCall('revoke', role, { space, member: target });
        } catch (error) {
          if (error.message !== 'NoIssuedCredential') throw error;
        }
      }
      return { space, did, ...await flags(space, target) };
    },
    async list_documents(role, { space }) {
      return { documents: (await documents(space, role)).map(metadata), canWrite: (await flags(space, role)).write };
    },
    async add_record(role, { space, path, markdown }) {
      const validPath = documentPath(path);
      text(markdown, properties.markdown.maxLength, 'Markdown', true);
      await requireAccess(space, role, 'write');
      if ((await documents(space, role)).some(record => record.path === validPath)) {
        throw new CrateError('A document already uses this path', 409);
      }
      return spaceCall('write', role, {
        space, collection,
        record: { $type: collection, path: validPath, markdown, createdAt: new Date().toISOString() },
      });
    },
    async search_crate(role, { space, query }) {
      const term = text(query, 512, 'query').trim().toLowerCase();
      return {
        matches: (await documents(space, role))
          .filter(record => (record.path + '\n' + record.markdown).toLowerCase().includes(term))
          .slice(0, 50)
          .map(metadata),
      };
    },
    async get_record(role, { space, uri }) {
      const record = (await documents(space, role)).find(entry => entry.uri === uri);
      if (!record) throw new CrateError('Document unavailable', 404);
      const { rkey: _rkey, ...result } = record;
      const canEdit = record.authorDid === (await ready)[role].did && (await flags(space, role)).write;
      return { ...result, canEdit };
    },
    async update_record(role, { space, uri, expectedCid, markdown }) {
      text(markdown, properties.markdown.maxLength, 'Markdown', true);
      const record = await editableRecord(role, { space, uri, expectedCid }, 'edit');
      const saved = await spaceCall('put', role, {
        space, collection, rkey: record.rkey,
        record: { $type: collection, path: record.path, markdown, createdAt: record.createdAt },
      });
      return { uri: saved.uri, cid: saved.cid };
    },
    async delete_record(role, { space, uri, expectedCid }) {
      const record = await editableRecord(role, { space, uri, expectedCid }, 'delete');
      await spaceCall('delete', role, { space, collection, rkey: record.rkey });
      return { uri, deleted: true };
    },
  };

  return {
    async actorDirectory() {
      const actors = await ready;
      return roles.map(role => ({ role, did: actors[role].did, handle: actors[role].handle }));
    },
    roleForDid,
    run(role, operation, args = {}) {
      if (!roles.includes(role) || !Object.hasOwn(handlers, operation)) {
        throw new CrateError('Unknown Crate operation', 404);
      }
      // Serialize local writes with search and deletion checks.
      const current = operations.then(() => handlers[operation](role, args));
      operations = current.catch(() => {});
      return current;
    },
  };
}
