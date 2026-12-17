import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { CRATE, forAgentsBlock, llmsTxt } from '../../scripts/crate-hosted/for-agents.mjs';

const source = new URL('../../public/', import.meta.url);
const dist = new URL('./dist/', import.meta.url);
const publicAssets = new URL('./community-landing/', dist);
const html = await readFile(new URL('index.html', source), 'utf8');
const prefix = '/community-landing/';
const references = [...new Set(html.match(/(?:intro-art\/[\w./-]+|crate-social\.svg)/g))];
if (!html.includes('Riley') || references.length < 2) throw new Error('Unexpected Riley landing source');
await Promise.all(references.map(path => readFile(new URL(path, source))));

await rm(dist, { recursive: true, force: true });
await mkdir(publicAssets, { recursive: true });
await cp(new URL('intro-art/', source), new URL('intro-art/', publicAssets), { recursive: true });
await cp(new URL('crate-social.svg', source), new URL('crate-social.svg', publicAssets));
await cp(new URL('icons/', source), dist, { recursive: true });
await cp(new URL('favicon.ico', source), new URL('favicon.ico', dist));
await cp(new URL('favicon.svg', source), new URL('favicon.svg', dist));
await writeFile(new URL('llms.txt', dist), llmsTxt(CRATE));
await writeFile(new URL('site.webmanifest', dist), JSON.stringify({
  name: 'Crate', short_name: 'Crate', description: 'A crate for your agent context on atproto.',
  start_url: '/app/', scope: '/', display: 'standalone', background_color: '#f8f7fc', theme_color: '#f8f7fc',
  icons: [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
    { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
}, null, 2));
await writeFile(new URL('sitemap.xml', dist), '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://crate.social/</loc></url></urlset>\n');
if (!html.includes('<!-- for-agents -->')) throw new Error('Missing the For agents marker');
const content = html.replace('<!-- for-agents -->', forAgentsBlock(CRATE)).replace(/(?<![\w/])\/?(intro-art\/|crate-social\.svg)/g, (_, name) => prefix + name);
await writeFile(new URL('index.html', dist), content);
console.log('Built Riley landing with ' + references.length + ' verified artwork references.');
