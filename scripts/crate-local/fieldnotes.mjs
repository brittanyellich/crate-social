// Offline conversion only. One source Space per invocation, never a credential.
// The converter is fieldnotes-core.mjs; this binds it to Node.
import MarkdownIt from 'markdown-it';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { headingId } from '../../web/crate-local/doc-links.js';
import { fieldnotesConverter } from './fieldnotes-core.mjs';

const fail = () => { throw new Error('Invalid or ambiguous snapshot'); };
export const { plan, localPath, frontmatter } = fieldnotesConverter({
  MarkdownIt, headingId, sha256: seed => createHash('sha256').update(seed).digest(),
});

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) fail();
      chunks.push(chunk);
    }
    const result = plan(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks))));
    const detailed = process.argv.includes('--private-plan');
    if (detailed && process.stdout.isTTY) fail();
    console.log(JSON.stringify(detailed ? result : { pages: result.sources.length,
      blocks: result.records.length - result.sources.length,
      flagged: result.sources.filter(s => s.warnings.length).length }));
  } catch {
    console.error('Cannot convert this snapshot. Check size, source revisions, paths and private output destination.');
    process.exitCode = 1;
  }
}
