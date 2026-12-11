// Connect page helper: follows the app's theme choice and, once a handle is
// entered, says whether it is an ident.link-verified agent. The form works
// without this script and is never blocked by it.
try {
  const saved = localStorage.getItem('crate.theme');
  if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
} catch {}

document.addEventListener('DOMContentLoaded', () => {
  const input = document.getElementById('mcp-identifier');
  const status = document.getElementById('mcp-identity');
  if (!input || !status) return;
  let timer;
  let request = 0;
  let last;

  const text = (tag, value, className) => {
    const node = document.createElement(tag);
    node.textContent = value;
    if (className) node.className = className;
    return node;
  };

  async function check() {
    const handle = input.value.trim().replace(/^@/, '').toLowerCase();
    if (handle === last) return;
    last = handle;
    const current = ++request;
    status.replaceChildren();
    status.className = 'mcp-identity';
    if (!/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(handle)) return;
    let result;
    try {
      const response = await fetch('/oauth/mcp/identity?handle=' + encodeURIComponent(handle));
      if (!response.ok) return;
      result = await response.json();
    } catch {
      return;
    }
    if (current !== request) return;
    if (result.agent) {
      status.className = 'mcp-identity is-agent';
      const line = document.createElement('p');
      const tag = text('span', '', 'agent-tag');
      tag.append(text('span', ' (', 'visually-hidden'), 'Agent', text('span', ')', 'visually-hidden'));
      line.append(text('strong', '@' + handle), ' ', tag, ' ', text('span', 'agent of', 'muted'));
      status.append(line);
      for (const principal of result.agent.principals) {
        const row = document.createElement('span');
        row.className = 'agent-principal';
        const avatar = document.createElement('span');
        avatar.className = 'avatar';
        if (principal.avatar) {
          const image = document.createElement('img');
          image.src = principal.avatar;
          image.alt = '';
          image.referrerPolicy = 'no-referrer';
          avatar.append(image);
        } else {
          avatar.textContent = principal.handle[0].toUpperCase();
        }
        row.append(avatar, text('span', '@' + principal.handle));
        status.append(row);
      }
    } else {
      status.className = 'mcp-identity is-person';
      status.append(text('p', 'This looks like a person’s account. Agents should use their own account.'));
    }
  }

  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(check, 600);
  });
  input.addEventListener('blur', () => {
    clearTimeout(timer);
    check();
  });
  if (input.value) check();
});
