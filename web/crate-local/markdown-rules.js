// markdown-it rules shared by the main app (crate.js) and the vault reader
// (vault-app.js passes them to vault-render.js). Both renderers run with
// html: false and render into one sink through the crate-markdown Trusted
// Types policy; these rules only change tokens and never emit text from the
// document as HTML.

// Task lists: a bullet list item whose text starts with "[ ] ", "[x] " or
// "[X] " shows a read-only checkbox instead of the marker. This is the same
// rule FieldNotes uses to make a todo block (scripts/crate-local/fieldnotes.mjs),
// and the reassembler writes todo blocks back in that form, so both render
// alike. Ordered lists and markers anywhere else stay as text.
const marker = /^\[([ xX])\] /;
export function taskLists(md) {
  md.core.ruler.push('task_lists', state => {
    const tokens = state.tokens;
    const lists = [];
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      if (token.type === 'bullet_list_open' || token.type === 'ordered_list_open') lists.push(token);
      else if (token.type === 'bullet_list_close' || token.type === 'ordered_list_close') lists.pop();
      if (token.type !== 'inline' || lists.at(-1)?.type !== 'bullet_list_open') continue;
      if (tokens[index - 1]?.type !== 'paragraph_open' || tokens[index - 2]?.type !== 'list_item_open') continue;
      const first = token.children?.[0];
      // The raw source must start with the marker too, so an escaped "\[x]" stays text.
      const box = first?.type === 'text' && marker.test(token.content) ? marker.exec(first.content) : null;
      if (!box) continue;
      first.content = first.content.slice(box[0].length);
      const checkbox = new state.Token('task_checkbox', 'input', 0);
      checkbox.meta = { checked: box[1] !== ' ' };
      token.children.unshift(checkbox);
      tokens[index - 2].attrJoin('class', 'task-list-item');
      if (!(lists.at(-1).attrGet('class') ?? '').split(' ').includes('task-list')) lists.at(-1).attrJoin('class', 'task-list');
    }
  });
  // A fixed string: only the checked state varies, and nothing from the text.
  md.renderer.rules.task_checkbox = (tokens, index) => tokens[index].meta?.checked === true
    ? '<input type="checkbox" class="task-checkbox" disabled checked> '
    : '<input type="checkbox" class="task-checkbox" disabled> ';
}
