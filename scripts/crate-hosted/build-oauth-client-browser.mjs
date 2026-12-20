// Builds vendor/oauth-client-browser.js, the vault reader's OAuth client, from
// the exact @atproto/oauth-client-browser version pinned in package.json.
// The output is committed; oauth-client-browser.test.mjs rebuilds it and
// fails if the bytes differ. Run: node scripts/crate-hosted/build-oauth-client-browser.mjs
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

export const bundlePath = new URL('./vendor/oauth-client-browser.js', import.meta.url);

export async function buildOAuthClientBrowser() {
  const result = await build({
    stdin: { contents: "export * from '@atproto/oauth-client-browser';", resolveDir: fileURLToPath(new URL('.', import.meta.url)), loader: 'js' },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    legalComments: 'none',
    sourcemap: false,
    charset: 'utf8',
    write: false,
    logLevel: 'silent',
  });
  return Buffer.from(result.outputFiles[0].contents);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await writeFile(bundlePath, await buildOAuthClientBrowser());
}
