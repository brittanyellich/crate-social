// Browser tests for the main /app workspace under the enforced CSP, in Chrome
// through Playwright, with sign-in and the Crate API mocked here. Any CSP or
// Trusted Types violation, console CSP error or page error fails the test.
// Skipped unless CRATE_PLAYWRIGHT_MODULE points at playwright's index.mjs,
// and failed, not skipped, when CRATE_REQUIRE_BROWSER_TESTS=1 (as in CI,
// .github/workflows/vault-e2e.yml).
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { appSecurityHeaders } from './csp.mjs';

const playwright = process.env.CRATE_PLAYWRIGHT_MODULE;
const required = process.env.CRATE_REQUIRE_BROWSER_TESTS === '1';
const skip = playwright || required ? false : 'set CRATE_PLAYWRIGHT_MODULE to run the browser tests';

test('app browser tests run where they are required', () => {
  if (!required) return;
  assert.ok(playwright, 'CRATE_REQUIRE_BROWSER_TESTS=1 but CRATE_PLAYWRIGHT_MODULE is not set');
});

// Synthetic identifiers only.
const viewer = 'did:example:app-viewer';
const space = 'ats://did:example:app-viewer/com.example.space/self';
const uri = name => space + '/' + viewer + '/social.crate.doc/' + name;
const tableDoc = [
  '# Plan',
  '',
  '| Left | Centre | Right |',
  '|:-----|:------:|------:|',
  '| a | b | c |',
  '',
  'See [the notes](notes.md), [the web](https://example.com/), and [a section](#plan).',
  '',
  '<img src=x onerror="window.__xss=1"> <script>window.__xss=1</script> <b style="color:red">raw</b>',
  '',
  '![an image](https://example.com/i.png)',
  '',
  '```js',
  'const code = true;',
  '```',
  '',
  '- [ ] open task',
  '- [x] done task',
  '- plain item',
  '',
  '| File | What it holds in this crate, at some length so the column is squeezed |',
  '|------|------|',
  '| `README.md` | The overview of everything else in the crate, written out in full |',
].join('\n');
const documents = [
  { uri: uri('plan'), path: 'plan.md', cid: 'bafyplan' },
  { uri: uri('notes'), path: 'notes.md', cid: 'bafynotes' },
];
const records = {
  [uri('plan')]: { uri: uri('plan'), path: 'plan.md', cid: 'bafyplan', markdown: tableDoc, authorDid: viewer, authorHandle: 'me.example', canEdit: true },
  [uri('notes')]: { uri: uri('notes'), path: 'notes.md', cid: 'bafynotes', markdown: '# Notes\n\nPlain *notes*.', authorDid: viewer, authorHandle: 'me.example', canEdit: true },
};
const operations = {
  list_crates: () => ({ crates: [
    { space, name: 'Test Crate', mode: 'owned', kind: 'invite', write: true },
    { space: space + '-shared', name: 'Shared Crate', mode: 'invited', kind: 'invite', write: true },
  ] }),
  list_members: () => ({ members: [] }),
  list_invite_requests: () => ({ requests: [], membersCanInvite: true, agentsAllowed: false, autoApproveAgents: false }),
  list_documents: () => ({ documents, canWrite: true }),
  get_record: ({ uri: wanted }) => records[wanted],
  can_create: () => ({ community: false }),
  profile: () => ({}),
};

async function harness() {
  const app = express();
  app.use(express.json());
  app.get('/api/session', (_req, res) => res.json({ did: viewer, handle: 'me.example', features: {} }));
  app.post('/api/operations/:name', (req, res) => {
    const handler = operations[req.params.name];
    if (!handler) return res.status(404).json({ error: 'fixture' });
    res.json(handler(req.body ?? {}));
  });
  app.all('/api/*rest', (_req, res) => res.status(503).json({ error: 'fixture' }));
  const markdownIt = await readFile(new URL('../crate-local/node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs', import.meta.url));
  app.get('/assets/markdown-it.js', (_req, res) => res.type('text/javascript').send(markdownIt));
  // The same /app headers as server.mjs: the enforced policy on everything.
  const headers = appSecurityHeaders('http://127.0.0.1');
  app.use('/app', (_req, res, next) => { res.set(headers); next(); });
  const index = (await readFile(new URL('../../web/crate-local/index.html', import.meta.url), 'utf8')).replace('<body>', '<body data-auth-mode="atproto">');
  app.get('/app/', (_req, res) => res.type('html').send(index));
  app.use('/app', express.static(new URL('../../web/crate-local/', import.meta.url).pathname, { index: false }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { origin: 'http://127.0.0.1:' + server.address().port, close: () => new Promise(r => server.close(r)) };
}

const watch = () => {
  window.__violations = [];
  document.addEventListener('securitypolicyviolation', event => {
    window.__violations.push(event.violatedDirective + ' ' + event.blockedURI + ' ' + (event.sample ?? ''));
  });
};

test('main app under the enforced CSP: crates, documents, tables, links, theme and editor with no violations', { skip }, async () => {
  const { chromium } = await import(pathToFileURL(resolve(playwright)));
  const browser = await chromium.launch({ ...(process.env.CRATE_PLAYWRIGHT_CHANNEL && { channel: process.env.CRATE_PLAYWRIGHT_CHANNEL }) });
  const server = await harness();
  const problems = [];
  try {
    const context = await browser.newContext();
    await context.addInitScript(watch);
    // External images and links never load in the test.
    await context.route('https://**', route => route.abort());
    const page = await context.newPage();
    page.on('pageerror', error => problems.push('pageerror: ' + error));
    page.on('console', message => {
      if (/content security policy|trusted ?type|refused to/i.test(message.text())) problems.push('console: ' + message.text());
    });
    const response = await page.goto(server.origin + '/app/');
    assert.match(response.headers()['content-security-policy'], /trusted-types crate-markdown/);

    // Crate list, then a document.
    await page.click('#crates [data-space] button, #crates button');
    await page.waitForSelector('#tree [data-uri]');
    await page.click('#tree [data-uri="' + uri('plan') + '"]');
    await page.waitForSelector('#markdown table');
    const table = await page.$eval('#markdown table', table => ({
      classes: [...table.querySelectorAll('th, td')].map(cell => cell.className),
      styled: table.querySelectorAll('[style]').length,
      aligns: [...table.querySelectorAll('tr:first-child th')].map(cell => getComputedStyle(cell).textAlign),
    }));
    assert.deepEqual(table.classes, ['align-left', 'align-center', 'align-right', 'align-left', 'align-center', 'align-right']);
    assert.equal(table.styled, 0);
    assert.deepEqual(table.aligns, ['left', 'center', 'right']);
    const raw = await page.evaluate(() => ({
      xss: window.__xss,
      tags: document.querySelectorAll('#markdown img, #markdown script, #markdown [style], #markdown [onerror]').length,
      text: document.getElementById('markdown').textContent,
    }));
    assert.equal(raw.xss, undefined);
    assert.equal(raw.tags, 0);
    assert.match(raw.text, /<script>/, 'raw HTML is shown as text');

    // Task lists: read-only checkboxes with the right state, no inline style.
    const boxes = await page.$$eval('#markdown input[type=checkbox]', inputs => inputs.map(input => {
      input.click();
      return { checked: input.checked, disabled: input.disabled, styled: input.hasAttribute('style'), item: input.closest('li').className };
    }));
    assert.deepEqual(boxes, [
      { checked: false, disabled: true, styled: false, item: 'task-list-item' },
      { checked: true, disabled: true, styled: false, item: 'task-list-item' },
    ]);
    // A real mouse click and the keyboard change nothing either.
    for (const nth of [0, 1]) {
      await page.click('#markdown .task-checkbox >> nth=' + nth, { force: true });
      await page.focus('#markdown .task-checkbox >> nth=' + nth).catch(() => {});
      await page.keyboard.press('Space');
    }
    assert.deepEqual(await page.$$eval('#markdown .task-checkbox', inputs => inputs.map(input => input.checked)), [false, true]);
    const bullets = await page.$$eval('#markdown li', items => Object.fromEntries(items.filter(item => /task|plain item/.test(item.textContent)).map(item => [item.textContent.trim(), getComputedStyle(item).listStyleType])));
    assert.deepEqual(bullets, { 'open task': 'none', 'done task': 'none', 'plain item': 'disc' });

    // Members: in the file-tree header next to the crate name, not the document toolbar.
    assert.equal(await page.$eval('#manage-people', button => button.closest('.files-heading') !== null && button.closest('#document-toolbar') === null && !button.hidden), true);
    assert.equal((await page.textContent('#manage-people')).trim(), 'Members');
    await page.click('#manage-people');
    await page.waitForSelector('#members-dialog[open]');
    assert.equal(await page.textContent('#members-title'), 'Members of this crate');
    if (process.env.CRATE_E2E_SCREENSHOTS) await page.screenshot({ path: resolve(process.env.CRATE_E2E_SCREENSHOTS, 'members-dialog.png'), caret: 'initial' });
    assert.equal(await page.textContent('#members-note'), 'Members of this crate can read everything in it, except documents hidden from members, and add documents.');
    await page.click('#members-dialog [data-close]');

    // Narrow screen: inline code in a table cell stays on one line, and the
    // table scrolls sideways instead.
    await page.setViewportSize({ width: 360, height: 760 });
    await page.waitForTimeout(100);
    const narrow = await page.evaluate(() => {
      const code = [...document.querySelectorAll('#markdown td code')].find(node => node.textContent === 'README.md');
      code.scrollIntoView();
      const table = code.closest('table');
      return { lines: code.getClientRects().length, height: code.getBoundingClientRect().height, line: parseFloat(getComputedStyle(code).lineHeight) || 24, overflow: getComputedStyle(table).overflowX };
    });
    assert.equal(narrow.lines, 1);
    assert.ok(narrow.height < narrow.line * 1.5, 'README.md wrapped: ' + JSON.stringify(narrow));
    assert.equal(narrow.overflow, 'auto');
    if (process.env.CRATE_E2E_SCREENSHOTS) await page.screenshot({ path: resolve(process.env.CRATE_E2E_SCREENSHOTS, 'narrow.png'), fullPage: true, caret: 'initial' });
    await page.setViewportSize({ width: 1280, height: 800 });

    // Links: an in-crate link opens the other document; a heading link stays.
    const hrefs = await page.$$eval('#markdown a[href]', links => links.map(link => link.getAttribute('href')));
    assert.ok(hrefs.some(href => href.startsWith('https://example.com')));
    await page.click('#markdown a:text("the notes")');
    await page.waitForSelector('#markdown h1:text("Notes")');
    await page.goBack();
    await page.waitForSelector('#markdown table');

    // Theme toggle.
    await page.click('#account summary');
    await page.check('input[name=theme][value=dark]');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
    await page.check('input[name=theme][value=light]');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light');
    await page.click('#account summary');

    // A member sees "Members of <crate>" and the same note.
    await page.click('#crates button:has-text("Shared Crate")');
    await page.waitForFunction(() => document.getElementById('space-title').textContent === 'Shared Crate');
    await page.waitForSelector('#manage-people:not([hidden])');
    await page.click('#manage-people');
    await page.waitForSelector('#members-dialog[open]');
    assert.equal(await page.textContent('#members-title'), 'Members of Shared Crate');
    assert.equal(await page.isVisible('#members-note'), true);
    await page.click('#members-dialog [data-close]');
    await page.click('#crates button:has-text("Test Crate")');
    await page.waitForSelector('#tree [data-uri="' + uri('plan') + '"]');
    await page.click('#tree [data-uri="' + uri('plan') + '"]');
    await page.waitForSelector('#markdown table');

    // Editor: the live preview goes through the same sink.
    await page.click('#edit-document');
    await page.waitForSelector('#edit-preview table');
    await page.fill('#draft', '| A | B |\n|--:|:--|\n| 1 | 2 |\n\n<i onclick="x()">hi</i>');
    await page.waitForFunction(() => document.querySelector('#edit-preview td')?.className === 'align-right');
    assert.equal(await page.$$eval('#edit-preview [style], #edit-preview [onclick], #edit-preview i', nodes => nodes.length), 0);

    // Everything the app did ran with zero violations. Reports are async, so
    // give any late one time to arrive.
    await page.waitForTimeout(500);
    assert.deepEqual(await page.evaluate(() => window.__violations), []);
    assert.deepEqual(problems, []);

    // No default policy exists, and no other policy can be made.
    const policies = await page.evaluate(() => {
      const out = { default: trustedTypes.defaultPolicy };
      try { trustedTypes.createPolicy('other', {}); out.other = 'created'; } catch { out.other = 'refused'; }
      try { document.body.insertAdjacentHTML('beforeend', '<b>x</b>'); out.sink = 'allowed'; } catch { out.sink = 'refused'; }
      return out;
    });
    assert.deepEqual(policies, { default: null, other: 'refused', sink: 'refused' });
    // Those two deliberate refusals are the only violations (reported async).
    await page.waitForFunction(() => window.__violations.length >= 2);
    const violations = await page.evaluate(() => window.__violations);
    assert.deepEqual(violations.map(v => v.split(' ')[0]).sort(), ['require-trusted-types-for', 'trusted-types']);
    const unexpected = problems.filter(problem => !/'other'|insertAdjacentHTML|TrustedHTML/.test(problem));
    assert.deepEqual(unexpected, []);
  } finally {
    await browser.close();
    await server.close();
  }
});
