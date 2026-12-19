import { readPages } from './fieldnotes-view.js';

const find = selector => document.querySelector(selector);
const input = find('input'), select = find('select'), panel = find('main > section');
let sequence = 0;
function clear() {
  sequence++;
  panel.hidden = find('button').hidden = true;
  input.value = '';
  select.onchange = null;
  select.replaceChildren();
  find('#blocks').replaceChildren();
  for (const key of ['#reference', 'pre', '#flags', '[role=status]']) find(key).textContent = '';
}
find('button').onclick = clear;
window.addEventListener('pagehide', clear);
input.onchange = async () => {
  const file = input.files[0];
  clear();
  const current = sequence;
  if (!file) return;
  try {
    if (file.size > 64 * 1024 * 1024) throw new Error();
    const plan = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(await file.arrayBuffer()));
    if (current !== sequence) return;
    const pages = readPages(plan.records);
    const sources = new Map(plan.sources.map(row => [row.page, row]));
    if (!pages.length || pages.some(row => !sources.has(row.rkey))) throw new Error();
    for (const row of pages) select.add(new Option(row.value.title, row.rkey));
    select.onchange = () => {
      const page = pages[select.selectedIndex];
      const source = sources.get(page.rkey);
      find('#reference').textContent = source.uri + '\n' + source.cid;
      find('pre').textContent = source.markdown;
      find('#flags').textContent = source.warnings.join(' · ');
      const blocks = find('#blocks');
      blocks.replaceChildren();
      for (const row of page.blocks) {
        const p = document.createElement('p'), meta = document.createElement('small');
        meta.textContent = row.value.kind + ' · ' + row.repo;
        p.append(meta, row.value.text);
        blocks.append(p);
      }
    };
    select.onchange();
    panel.hidden = find('button').hidden = false;
    find('[role=status]').textContent = pages.length + ' pages · Local preview only. Authorship is reported by the file.';
  } catch {
    if (current !== sequence) return;
    clear();
    find('[role=status]').textContent = 'Choose a valid Crate migration plan under 64 MiB.';
  }
};
