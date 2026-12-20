import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { containerRevision, readContainerRevision } from './revision.mjs';

test('only short lowercase hex passes; anything else is "local"', () => {
  for (const ok of ['abc1234', 'c523eca', '0123456789abcdef0123456789abcdef01234567', 'abc1234\n', ' abc1234 '])
    assert.equal(containerRevision(ok), ok.trim());
  for (const bad of [undefined, null, 42, '', 'local\n', 'abc123', 'ABC1234', 'abc1234g', 'abc1234\r\nSet-Cookie: x=1',
    'abc1234\nX: y', 'abc 1234', '0123456789abcdef0123456789abcdef012345678', 'v1.2.3', '../abc1234'])
    assert.equal(containerRevision(bad), 'local', JSON.stringify(bad));
});

test('the revision is read from a file, and a missing or bad file is "local"', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'crate-revision-'));
  try {
    const file = pathToFileURL(join(dir, 'REVISION'));
    assert.equal(await readContainerRevision(file), 'local');
    await writeFile(file, 'c523eca\n');
    assert.equal(await readContainerRevision(file), 'c523eca');
    await writeFile(file, 'c523eca\r\nX-Injected: 1\n');
    assert.equal(await readContainerRevision(file), 'local');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the committed REVISION is "local" and the image and deploy wire it up', async () => {
  assert.equal(await readFile(new URL('./REVISION', import.meta.url), 'utf8'), 'local\n');
  assert.equal(await readContainerRevision(), 'local');
  const dockerfile = await readFile(new URL('../../deploy/workspace/Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^COPY scripts\/crate-hosted\/REVISION scripts\/crate-hosted\/$/m);
  const deploy = await readFile(new URL('../../.github/workflows/deploy.yml', import.meta.url), 'utf8');
  const write = deploy.indexOf('git rev-parse --short HEAD > ../../scripts/crate-hosted/REVISION');
  assert.ok(write > 0 && write < deploy.indexOf('wrangler@4.173.1 deploy --var WORKSPACE_REVISION'), 'written before the workspace build');
});
