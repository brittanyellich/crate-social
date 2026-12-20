import test from 'node:test';
import assert from 'node:assert/strict';
import MarkdownIt from '../crate-local/node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs';
import { taskLists } from '../../web/crate-local/markdown-rules.js';
import { vaultRenderer } from './vault-render.mjs';
import { reassemble } from './vault-reassemble.mjs';

// The main app's renderer setup (crate.js) for the parts that matter here.
const appRenderer = () => {
  const md = new MarkdownIt({ html: false });
  md.renderer.rules.image = (tokens, index) => md.utils.escapeHtml(tokens[index].content);
  taskLists(md);
  return md;
};
const renderers = { app: appRenderer(), vault: vaultRenderer(MarkdownIt, [taskLists]) };
const box = checked => '<input type="checkbox" class="task-checkbox" disabled' + (checked ? ' checked' : '') + '> ';

for (const [name, md] of Object.entries(renderers)) {
  test(name + ': "[ ]", "[x]" and "[X]" at the start of a bullet item become read-only checkboxes', () => {
    assert.equal(md.render('- [ ] open\n- [x] done\n- [X] *also* done\n- plain\n'),
      '<ul class="task-list">\n' +
      '<li class="task-list-item">' + box(false) + 'open</li>\n' +
      '<li class="task-list-item">' + box(true) + 'done</li>\n' +
      '<li class="task-list-item">' + box(true) + '<em>also</em> done</li>\n' +
      '<li>plain</li>\n</ul>\n');
    // Nested lists and loose (paragraph) items too.
    assert.match(md.render('- a\n  - [x] nested\n'), /<ul class="task-list">\n<li class="task-list-item"><input type="checkbox" class="task-checkbox" disabled checked> nested/);
    assert.match(md.render('- [ ] loose\n\n- [x] items\n'), /<li class="task-list-item">\n<p><input type="checkbox" class="task-checkbox" disabled> loose<\/p>/);
  });

  test(name + ': anything else stays text', () => {
    for (const source of [
      '1. [ ] ordered\n', '- [y] other\n', '- [] empty\n', '- [ ]no space\n', '- [ ]\n', '- text [ ] later\n',
      '- *[x]* emphasised\n', '- `[x]` code\n', '- \\[x] escaped\n', '[ ] not a list\n',
    ]) {
      assert.doesNotMatch(md.render(source), /<input|task-list/, JSON.stringify(source));
    }
  });

  test(name + ': escaping holds after the marker, and the checkbox carries nothing from the text', () => {
    const html = md.render('- [x] <img src=x onerror=alert(1)> <script>alert(1)</script> [a](javascript:alert(1)) "quote" & ![i](https://x.example/i.png)\n- [ ] " checked onclick="alert(1)\n');
    // The only tags are the list's and the two fixed checkboxes; the rest is escaped text.
    for (const tag of html.match(/<[^>]*>/g)) assert.match(tag, /^<\/?(?:ul|li|em)(?: class="task-list(?:-item)?")?>$|^<input type="checkbox" class="task-checkbox" disabled(?: checked)?>$/, tag);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt; &lt;script&gt;/);
    assert.match(html, /disabled> &quot; checked onclick=&quot;alert\(1\)/);
    // Every input is exactly one of the two fixed strings.
    for (const input of html.match(/<input[^>]*>/g)) assert.ok(input === box(true).trim() || input === box(false).trim(), input);
    assert.doesNotMatch(html, /style=/);
  });
}

test('FieldNotes todo blocks reassemble to the same Markdown, so both formats render alike', () => {
  const A = 'did:plc:' + 'a'.repeat(24), T = '2026-12-01T00:00:00.000Z';
  const page = { repo: A, rkey: 'pg', value: { $type: 'ink.fieldnotes.page', title: 'Page', pos: 'a', clock: 1, createdAt: T, updatedAt: T } };
  const blk = (rkey, pos, value) => ({ repo: A, rkey, value: { $type: 'ink.fieldnotes.block', page: 'pg', pos, clock: 1, updatedAt: T, ...value } });
  const out = reassemble({ pages: [page], page: 'pg', blocks: [blk('b1', 'a', { kind: 'todo', text: 'open' }), blk('b2', 'b', { kind: 'todo', text: 'done', checked: true })] });
  assert.match(out.markdown, /- \[ \] open\n- \[x\] done/);
  const vault = renderers.vault.render(out.markdown);
  assert.match(vault, new RegExp('<li class="task-list-item">' + box(false) + 'open</li>\\n<li class="task-list-item">' + box(true) + 'done</li>'));
  assert.equal(renderers.app.render('- [ ] open\n- [x] done\n'), renderers.vault.render('- [ ] open\n- [x] done\n'));
});
