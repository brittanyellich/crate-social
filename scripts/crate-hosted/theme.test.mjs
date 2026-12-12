import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../../web/crate-local/crate.css', import.meta.url), 'utf8');
const block = selector => {
  const start = css.indexOf(selector + ' {');
  assert.ok(start >= 0, selector + ' is missing');
  const body = css.slice(start + selector.length + 2, css.indexOf('}', start));
  return Object.fromEntries([...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(match => [match[1], match[2].trim()]));
};
const light = block(':root');
const dark = block(':root[data-theme="dark"]');
const systemDark = block('  :root:not([data-theme])');

const luminance = hex => {
  const value = hex.length === 4 ? hex.slice(1).replace(/./g, '$&$&') : hex.slice(1);
  const [r, g, b] = [0, 2, 4].map(at => parseInt(value.slice(at, at + 2), 16) / 255)
    .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

export const pairs = [
  ['ink', 'paper', 4.5], ['ink', 'card', 4.5], ['ink', 'selected', 4.5],
  ['muted', 'paper', 4.5], ['muted', 'card', 4.5], ['muted', 'files', 4.5], ['muted', 'chip', 4.5],
  ['link', 'card', 4.5], ['link', 'files', 4.5], ['link', 'selected', 4.5],
  ['on-accent', 'accent', 4.5], ['on-accent', 'link', 4.5], ['toast-ink', 'toast-bg', 4.5],
  ['warn-ink', 'warn-bg', 4.5], ['error-ink', 'error-bg', 4.5], ['ink', 'ok-bg', 4.5],
  ['ink', 'chip', 4.5], ['link', 'chip', 4.5],
  ['accent', 'card', 3], ['accent', 'paper', 3], ['logo-stroke', 'paper', 3], ['border', 'card', 3], ['border', 'paper', 3],
];

test('every palette colour has a dark override, also for system dark', () => {
  for (const name of Object.keys(light)) {
    assert.ok(dark[name], name + ' has no dark override');
    assert.equal(systemDark[name], dark[name], name + ' differs between data-theme and prefers-color-scheme dark');
  }
});

test('palette pairs meet WCAG AA in both themes', () => {
  for (const [palette, theme] of [[light, 'light'], [dark, 'dark']]) {
    for (const [fg, bg, min] of pairs) {
      const ratio = contrast(palette['--' + fg], palette['--' + bg]);
      assert.ok(ratio >= min, `${theme} ${fg} on ${bg} is ${ratio.toFixed(2)}:1, needs ${min}:1`);
    }
  }
});

test('the account menu offers the add-your-agent panel', () => {
  const html = readFileSync(new URL('../../web/crate-local/index.html', import.meta.url), 'utf8');
  const menu = html.slice(html.indexOf('<div class="menu">'), html.indexOf('</details>'));
  assert.match(menu, /id="connect-agent"[^>]*>.*Add your agent/);
  for (const text of ['claude mcp add --transport http crate', 'codex mcp add crate --url', 'Add custom connector', '"mcpServers"', 'role="tablist"'])
    assert.ok(html.includes(text), text);
});
