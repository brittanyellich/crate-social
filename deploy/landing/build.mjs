import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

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
const content = html.replace(/(?<![\w/])\/?(intro-art\/|crate-social\.svg)/g, (_, name) => prefix + name);
await writeFile(new URL('index.html', dist), content);
console.log('Built Riley landing with ' + references.length + ' verified artwork references.');
