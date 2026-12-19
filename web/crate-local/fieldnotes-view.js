// Reconstruct a single vault from a complete snapshot. Keep writers separate
// until each entity's winner (including a deletion) has been selected.
function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
function newer(a, b) {
  return a.value.clock - b.value.clock ||
    compare(a.value.updatedAt, b.value.updatedAt) || compare(a.repo, b.repo);
}
function order(a, b) {
  return compare(a.value.pos, b.value.pos) || compare(a.rkey, b.rkey);
}

export function readPages(records) {
  const winners = new Map(), seen = new Set();
  for (const row of records) {
    const { collection, repo, rkey, value } = row;
    if (!['ink.fieldnotes.page', 'ink.fieldnotes.block'].includes(collection) ||
        collection !== value?.$type || typeof repo !== 'string' || typeof rkey !== 'string' ||
        !Number.isSafeInteger(value.clock) || value.clock < 0 ||
        typeof value.updatedAt !== 'string' || typeof value.pos !== 'string' ||
        (collection === 'ink.fieldnotes.page' ? typeof value.title !== 'string' :
          typeof value.text !== 'string' || typeof value.page !== 'string')) throw new Error('Invalid record');
    const id = JSON.stringify([collection, rkey]);
    const version = JSON.stringify([repo, id]);
    if (seen.has(version)) throw new Error('Duplicate writer record');
    seen.add(version);
    const old = winners.get(id);
    if (!old || newer(row, old) > 0) winners.set(id, row);
  }
  const pages = new Map();
  for (const row of winners.values()) {
    if (row.collection === 'ink.fieldnotes.page' && !row.value.deleted)
      pages.set(row.rkey, { ...row, blocks: [] });
  }
  for (const row of winners.values()) {
    if (row.collection === 'ink.fieldnotes.block' && !row.value.deleted)
      pages.get(row.value.page)?.blocks.push(row);
  }
  for (const item of pages.values()) item.blocks.sort(order);
  return [...pages.values()].sort(order);
}
