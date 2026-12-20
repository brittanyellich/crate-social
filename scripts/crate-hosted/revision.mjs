import { readFile } from 'node:fs/promises';

// The deploy workflow overwrites REVISION with `git rev-parse --short HEAD`
// before wrangler builds the image; the committed file says "local". Anything
// that is not short lowercase hex becomes "local", so it is always header-safe.
export function containerRevision(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  return /^[0-9a-f]{7,40}$/.test(value) ? value : 'local';
}

export async function readContainerRevision(file = new URL('./REVISION', import.meta.url)) {
  try {
    return containerRevision(await readFile(file, 'utf8'));
  } catch {
    return 'local';
  }
}
