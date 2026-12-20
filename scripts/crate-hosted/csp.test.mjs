import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { appSecurityHeaders } from './csp.mjs';

// The enforced policy, exactly. Any change to it must change this snapshot.
const expectedPolicy = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' https://cdn.bsky.app; font-src 'self'; manifest-src 'self'; connect-src 'self' https:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https:; require-trusted-types-for 'script'; trusted-types crate-markdown";

test('the app CSP is enforced with the exact policy, on any app origin, and nothing is report-only', () => {
  for (const origin of ['https://crate.example', 'https://vault.crate.example', 'http://127.0.0.1:3000']) {
    assert.deepEqual(appSecurityHeaders(origin), { 'Content-Security-Policy': expectedPolicy });
  }
  assert.throws(() => appSecurityHeaders('not a url'));
  assert.throws(() => appSecurityHeaders('javascript:alert(1)'));
});

const html = readFileSync(new URL('../../web/crate-local/index.html', import.meta.url), 'utf8');
const source = readFileSync(new URL('../../web/crate-local/theme-init.js', import.meta.url), 'utf8');

test('index.html has no inline script, and loads the theme script before styles and modules', () => {
  for (const [, attributes, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
    assert.match(attributes, /\ssrc="/);
    assert.equal(body.trim(), '');
  }
  const at = html.indexOf('<script src="/app/theme-init.js"></script>');
  assert.ok(at > html.indexOf('<meta name="theme-color"'), 'runs after the theme-color meta exists');
  assert.ok(at < html.indexOf('<link rel="stylesheet"'), 'runs before first paint');
  assert.doesNotMatch(html.slice(0, at), /<script/);
});

const runTheme = ({ saved, dark = false, storageThrows = false }) => {
  const meta = { content: '#f8f7fc' };
  const root = { dataset: {} };
  runInNewContext(source, {
    localStorage: { getItem: key => { if (storageThrows) throw new Error('blocked'); return key === 'crate.theme' ? saved : null; } },
    matchMedia: query => ({ matches: query === '(prefers-color-scheme: dark)' && dark }),
    document: { documentElement: root, querySelector: selector => selector === 'meta[name=theme-color]' ? meta : null },
  });
  return [root.dataset.theme, meta.content];
};

test('the theme script applies the saved or system theme before first paint', () => {
  assert.deepEqual(runTheme({ saved: 'dark' }), ['dark', '#13111d']);
  assert.deepEqual(runTheme({ saved: 'light', dark: true }), ['light', '#f8f7fc']);
  assert.deepEqual(runTheme({ saved: 'system', dark: true }), ['dark', '#13111d']);
  assert.deepEqual(runTheme({ saved: null, dark: false }), ['light', '#f8f7fc']);
  assert.deepEqual(runTheme({ saved: 'bogus', dark: true }), ['dark', '#13111d']);
  assert.deepEqual(runTheme({ storageThrows: true, dark: true }), ['dark', '#13111d']);
});

// The workspace Worker adds its own fallback policy only to responses that
// have none, so on /app ours replaces it. Ours must cover all three of its
// directives at least as strictly.
test('the Worker keeps an existing CSP, and the app policy covers its fallback', () => {
  const worker = readFileSync(new URL('../../deploy/workspace/workspace-proxy.mjs', import.meta.url), 'utf8');
  const sets = [...worker.matchAll(/headers\.set\('Content-Security-Policy'/g)];
  assert.equal(sets.length, 1);
  assert.match(worker, /if \(!out\.headers\.has\('Content-Security-Policy'\)\) out\.headers\.set\('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'self'; object-src 'none'"\);/);
  const policy = appSecurityHeaders('https://crate.example')['Content-Security-Policy'].split('; ');
  for (const directive of ["frame-ancestors 'none'", "base-uri 'none'", "object-src 'none'"]) assert.ok(policy.includes(directive), directive);
});
