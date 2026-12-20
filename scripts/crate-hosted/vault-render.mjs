// The vault reader's renderer, served at /app/vault-render.js. Vault pages are
// untrusted: they come from FieldNotes records, through the reassembler as
// Markdown, and are rendered here with the app's markdown-it configuration
// (html: false, images as text) into one element.
//
// The only HTML sink is that element's innerHTML, fed only by markdown-it's
// output through the named Trusted Types policy `crate-markdown` (the vault
// page's CSP allows that policy and no other, and no default policy). Table
// alignment becomes a class, since the CSP refuses inline styles. Links are
// checked again after rendering; mentions the caller marked become
// highlighted text, never links.
//
// This module has no imports and keeps nothing: the caller passes markdown-it
// in and clears the element when it is done.

export const policyName = 'crate-markdown';
const alignments = new Set(['left', 'center', 'right']);

let policy;
export function markdownPolicy(trustedTypes = globalThis.trustedTypes) {
  if (!trustedTypes?.createPolicy) return undefined;
  policy ??= trustedTypes.createPolicy(policyName, { createHTML: html => html });
  return policy;
}

// rules: markdown-it plugins from /app/markdown-rules.js (task lists), passed
// in so this module keeps no imports.
export function vaultRenderer(MarkdownIt, rules = []) {
  const md = new MarkdownIt({ html: false });
  for (const rule of rules) rule(md);
  md.renderer.rules.image = (tokens, index) => md.utils.escapeHtml(tokens[index].content);
  md.core.ruler.push('vault_align_classes', state => {
    for (const token of state.tokens) {
      if (token.type !== 'th_open' && token.type !== 'td_open') continue;
      const style = token.attrGet('style');
      if (style === null) continue;
      token.attrs = token.attrs.filter(([name]) => name !== 'style');
      const align = /^text-align:(left|center|right)$/.exec(style)?.[1];
      if (alignments.has(align)) token.attrJoin('class', 'align-' + align);
    }
  });
  return md;
}

// http(s) links leave the page with no referrer; in-page anchors the caller
// made stay. Anything else is shown as its text.
const safeHref = (href, isPageLink) => /^https?:\/\//i.test(href) || isPageLink(href);

export function renderVaultPage({ root, markdown, md, mentionPrefix, isPageLink = () => false, trustedTypes = globalThis.trustedTypes }) {
  const html = md.render(markdown);
  const tt = markdownPolicy(trustedTypes);
  root.innerHTML = tt ? tt.createHTML(html) : html;
  const doc = root.ownerDocument;
  for (const link of [...root.querySelectorAll('a')]) {
    const href = link.getAttribute('href') ?? '';
    if (mentionPrefix && href.startsWith(mentionPrefix)) {
      const mark = doc.createElement('mark');
      mark.className = 'vault-mention';
      mark.textContent = link.textContent;
      link.replaceWith(mark);
    } else if (!safeHref(href, isPageLink)) {
      link.replaceWith(doc.createTextNode(link.textContent));
    } else if (isPageLink(href)) {
      // In-page links keep only the page; block anchors are not shown.
      link.setAttribute('href', '#' + href.split('#')[1]);
    } else {
      link.setAttribute('rel', 'noopener noreferrer');
      link.setAttribute('referrerpolicy', 'no-referrer');
      link.setAttribute('target', '_blank');
    }
  }
}
