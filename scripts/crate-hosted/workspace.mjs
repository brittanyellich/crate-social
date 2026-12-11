import { SpaceReader } from '@atproto/lex-space';
import { SpaceRef } from '@atproto/syntax';
import lexicon from '../../lexicons/social.crate.experimental.document.json' with { type: 'json' };
import { discoveryCredentials } from './discovery.mjs';
import { publicFetch } from './public-network.mjs';

const spaceType = 'social.crate.experimental.documents';
const collection = lexicon.id;
const limits = lexicon.defs.main.record.properties;
const recordKey = /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/;
const didPattern = /^did:[a-z0-9]+:[A-Za-z0-9.:%_-]+$/;

export class WorkspaceError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readSpace(viewer, space) {
  return new SpaceReader({ spaceType, collections: [] }, SpaceRef.parse(space), {
    fetch: publicFetch,
    credentialProvider: discoveryCredentials(viewer.session),
  });
}

function showRecord({ uri, cid, repo, value }) {
  if (value?.$type !== collection ||
      typeof value.path !== 'string' || Buffer.byteLength(value.path) > limits.path.maxLength ||
      /[\\\x00-\x1f\x7f]/.test(value.path) ||
      value.path.split('/').some(segment => !segment.trim() || segment === '.' || segment === '..') ||
      typeof value.markdown !== 'string' || Buffer.byteLength(value.markdown) > limits.markdown.maxLength ||
      typeof value.createdAt !== 'string') return undefined;
  return {
    uri, cid, path: value.path, markdown: value.markdown,
    createdAt: value.createdAt, authorDid: repo, authorHandle: repo, canEdit: false,
  };
}

export function createReadOnlyWorkspace({ discovery, reader = readSpace }) {
  async function open(viewer, space) {
    const { crates, incomplete } = await discovery.list(viewer);
    if (!crates.some(crate => crate.space === space)) {
      if (incomplete) throw new WorkspaceError(503, 'Crate access could not be confirmed.');
      throw new WorkspaceError(403, 'Crate access denied.');
    }
    return reader(viewer, space);
  }

  async function records(viewer, space) {
    const client = await open(viewer, space);
    const signal = AbortSignal.timeout(12_000);
    const writers = new Set();
    // This pilot scans a bounded document collection on demand.
    for await (const entry of client.writers({ limit: 100, signal })) {
      if (entry.$type === 'com.atproto.space.defs#repoRemoved') writers.delete(entry.repo);
      else writers.add(entry.repo);
      if (writers.size > 100) throw new WorkspaceError(503, 'This Crate exceeds the pilot search limit.');
    }
    const records = [];
    for (const repo of writers) {
      let cursor;
      for (let page = 0; page < 10; page++) {
        const result = await client.listRecords({ repo, collection, cursor, limit: 100, signal });
        for (const row of result.body.records) {
          if (row.collection !== collection || !recordKey.test(row.rkey)) continue;
          const uri = [space, repo, collection, row.rkey].join('/');
          const record = showRecord({ uri, cid: row.cid, repo, value: row.value });
          if (record) records.push(record);
          if (records.length > 1000) throw new WorkspaceError(503, 'This Crate exceeds the pilot search limit.');
        }
        const next = result.body.cursor;
        if (!next) break;
        if (next === cursor || page === 9) {
          throw new WorkspaceError(503, 'This Crate exceeds the pilot search limit.');
        }
        cursor = next;
      }
    }
    return records;
  }

  const metadata = ({ markdown: _markdown, ...record }) => record;

  return {
    async run(viewer, operation, { space, uri, query } = {}) {
      if (operation === 'list_crates') return discovery.list(viewer);
      if (operation === 'list_documents') {
        return { documents: (await records(viewer, space)).map(metadata), canWrite: false };
      }
      if (operation === 'search_crate') {
        if (typeof query !== 'string' || !query.trim() || query.length > 512) {
          throw new WorkspaceError(400, 'Enter a search query.');
        }
        const term = query.trim().toLowerCase();
        return { matches: (await records(viewer, space))
          .filter(record => (record.path + '\n' + record.markdown).toLowerCase().includes(term))
          .slice(0, 50).map(metadata) };
      }
      if (operation === 'get_record') {
        if (typeof space !== 'string' || typeof uri !== 'string' || !uri.startsWith(space + '/')) {
          throw new WorkspaceError(400, 'The document must belong to the selected Crate.');
        }
        const [repo, nsid, key, ...rest] = uri.slice(space.length + 1).split('/');
        if (!didPattern.test(repo) || nsid !== collection || !recordKey.test(key) || rest.length) {
          throw new WorkspaceError(400, 'Invalid document reference.');
        }
        const client = await open(viewer, space);
        const { body } = await client.getRecord(collection, key, { repo, signal: AbortSignal.timeout(8000) });
        const record = showRecord({ ...body, repo });
        if (!record || record.uri !== uri) throw new WorkspaceError(404, 'Document unavailable.');
        return record;
      }
      throw new WorkspaceError(403, 'The hosted pilot grants document reads only.');
    },
  };
}
