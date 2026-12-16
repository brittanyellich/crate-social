// One-time: generate the search index key and set it as a secret on the crate-workspace Worker.
// Usage: node scripts/generate-index-key.mjs [--dry-run] [--out <file>]
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const day = new Date().toISOString().slice(0, 10).replaceAll('-', '');
const config = join(dirname(fileURLToPath(import.meta.url)), '..', 'deploy', 'workspace', 'wrangler.jsonc');

// 32 random bytes, base64: what scripts/crate-hosted/crate-index.mjs expects.
export const generateIndexKey = () => randomBytes(32).toString('base64');

export function writeBackup(out, key) {
  // wx: never overwrite an earlier backup. 0600: owner only.
  writeFileSync(out, JSON.stringify({ CRATE_INDEX_KEY: key }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

function put(name, value) {
  execFileSync('npx', ['--yes', 'wrangler@4.173.1', 'secret', 'put', name, '--config', config], { input: value, stdio: ['pipe', 'inherit', 'inherit'] });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : join(homedir(), `crate-index-key-${day}.json`);
  const key = generateIndexKey();
  writeBackup(out, key);
  process.stdout.write(`Wrote the new key to ${out} (owner-only).\n`);
  if (dryRun) {
    process.stdout.write('Dry run: no Worker secrets were changed.\n');
  } else {
    put('CRATE_INDEX_KEY', key);
    process.stdout.write('Set CRATE_INDEX_KEY on crate-workspace.\n');
  }
  process.stdout.write(`\nNow save the value in ${out} to 1Password as "Crate prod – index key",\n`
    + 'then delete the file: rm ' + out + '\n'
    + 'Cloudflare cannot show this value again. Search stays off until CRATE_INDEX_ENABLED is "true".\n');
}
