// Handle typeahead for atproto handle fields: suggests accounts as you type,
// using the public Bluesky AppView (no sign-in). Follows the ARIA combobox
// pattern: arrow keys move, Enter picks, Escape closes.
const endpoint = 'https://public.api.bsky.app/xrpc/app.bsky.actor.searchActorsTypeahead';
let lists = 0;

export function handleTypeahead(input, { limit = 6, onSelect = () => {}, fetch = globalThis.fetch } = {}) {
  const list = document.createElement('ul');
  list.id = 'handle-typeahead-' + ++lists;
  list.className = 'handle-typeahead';
  list.setAttribute('role', 'listbox');
  list.hidden = true;
  (input.closest('.copy-row') ?? input.closest('.handle-field, label') ?? input).after(list);
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', list.id);
  input.setAttribute('aria-expanded', 'false');

  let actors = [];
  let active = -1;
  let timer;
  let request;

  const close = () => {
    list.hidden = true;
    active = -1;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  };

  const highlight = index => {
    active = index;
    for (const [i, option] of [...list.children].entries()) option.setAttribute('aria-selected', String(i === index));
    if (index >= 0) input.setAttribute('aria-activedescendant', list.children[index].id);
    else input.removeAttribute('aria-activedescendant');
  };

  const choose = actor => {
    input.value = actor.handle;
    close();
    input.dispatchEvent(new Event('input', { bubbles: true }));
    onSelect(actor);
  };

  const render = () => {
    list.replaceChildren(...actors.map((actor, index) => {
      const option = document.createElement('li');
      option.id = list.id + '-' + index;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', 'false');
      const avatar = document.createElement('span');
      avatar.className = 'avatar';
      if (actor.avatar) {
        const image = document.createElement('img');
        image.src = actor.avatar;
        image.alt = '';
        image.referrerPolicy = 'no-referrer';
        avatar.append(image);
      } else {
        avatar.textContent = (actor.displayName || actor.handle)[0].toUpperCase();
      }
      const text = document.createElement('span');
      const name = document.createElement('strong');
      name.textContent = actor.displayName || actor.handle;
      const handle = document.createElement('small');
      handle.textContent = '@' + actor.handle;
      text.append(name, handle);
      option.append(avatar, text);
      option.addEventListener('mousedown', event => {
        event.preventDefault();
        choose(actor);
      });
      return option;
    }));
    list.hidden = !actors.length;
    input.setAttribute('aria-expanded', String(actors.length > 0));
    active = -1;
  };

  async function search(query) {
    request?.abort();
    request = new AbortController();
    try {
      const url = endpoint + '?' + new URLSearchParams({ q: query, limit: String(limit) });
      const response = await fetch(url, { signal: request.signal });
      if (!response.ok) return;
      const body = await response.json();
      actors = (body.actors ?? []).filter(actor => typeof actor.handle === 'string' && actor.handle !== 'handle.invalid');
      if (document.activeElement === input) render();
    } catch {
      // Suggestions are optional; typing a full handle still works.
    }
  }

  input.addEventListener('input', event => {
    if (!event.isTrusted) return;
    clearTimeout(timer);
    const query = input.value.trim().replace(/^@/, '');
    if (query.length < 2) {
      request?.abort();
      actors = [];
      return close();
    }
    timer = setTimeout(() => search(query), 150);
  });
  input.addEventListener('keydown', event => {
    if (list.hidden) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      highlight((active + step + actors.length) % actors.length);
    } else if (event.key === 'Enter' && active >= 0) {
      event.preventDefault();
      choose(actors[active]);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  });
  input.addEventListener('blur', close);
  return { close };
}
