// Test-only oracle: vlpds src/oauth/scopes.rs (667cea1) SPACE parse, format,
// with_resolved_authority and SpacePermission::matches, ported for these
// tests. Nothing here is used by src.
const SPACE_ACTIONS = ['read_self', 'read', 'create', 'update', 'delete'];
const DEFAULT_ACTIONS = ['read', 'create', 'update', 'delete'];
export function parseSpace(scope) {
  const match = /^space:([^?]+)(?:\?(.*))?$/.exec(scope);
  if (!match) return undefined;
  const params = new URLSearchParams(match[2] ?? '');
  const one = (name, fallback) => {
    const values = params.getAll(name);
    if (values.length > 1) throw new Error('duplicate ' + name);
    return values[0] ?? fallback;
  };
  const many = name => params.getAll(name);
  let collection = many('collection');
  collection = collection.length ? (collection.includes('*') && collection.length > 1 ? ['*'] : [...new Set(collection)].sort()) : undefined;
  const actions = many('action');
  const action = SPACE_ACTIONS.filter(a => (actions.length ? actions : DEFAULT_ACTIONS).includes(a));
  const manage = many('manage');
  return { type: match[1], authority: one('authority', 'self'), skey: one('skey', '*'), collection, action, manage: manage.length ? manage : undefined };
}
export const resolve = (p, did) => ({ ...p, authority: p.authority === 'self' ? did : p.authority });
export function formatSpace(p) {
  const params = [];
  if (p.authority !== 'self') params.push(['authority', p.authority]);
  if (p.skey !== '*') params.push(['skey', p.skey]);
  for (const c of p.collection ?? []) params.push(['collection', c]);
  if (!(p.action.length === DEFAULT_ACTIONS.length && DEFAULT_ACTIONS.every(a => p.action.includes(a)))) for (const a of p.action) params.push(['action', a]);
  for (const m of p.manage ?? []) params.push(['manage', m]);
  const query = new URLSearchParams(params).toString().replaceAll('%3A', ':').replaceAll('%2F', '/');
  return 'space:' + p.type + (query ? '?' + query : '');
}
export function matches(p, target, access) {
  if (p.type !== '*' && p.type !== target.type) return false;
  if (p.authority !== '*' && p.authority !== target.authority) return false;
  if (p.skey !== '*' && p.skey !== target.skey) return false;
  const has = a => p.action.includes(a);
  if (access.manage) return p.manage?.includes(access.manage) ?? false;
  if (access.read) return has('read');
  return has(access.action) && (p.collection?.some(c => c === '*' || c === access.collection) ?? false);
}
// The token's grant as vlpds builds it (lexicon.rs build_token_scope_cached).
export const issued = (scope, did) => scope.split(' ').map(s => (s.startsWith('space:') ? formatSpace(resolve(parseSpace(s), did)) : s)).join(' ');
export const allowed = (tokenScope, target, access) =>
  tokenScope.split(' ').filter(s => s.startsWith('space:')).some(s => matches(parseSpace(s), target, access));
