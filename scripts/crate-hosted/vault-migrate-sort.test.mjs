import test from 'node:test';
import assert from 'node:assert/strict';
import { byTitle, naturalCompare } from './vault-migrate-run.mjs';

const order = titles => titles.map((title, i) => ({ title, rkey: 'k' + i })).sort(byTitle).map(x => x.title);

test('digit runs sort as numbers', () => {
  assert.deepEqual(order(['11 ·', '10 ·', '2 ·', '1 ·']), ['1 ·', '2 ·', '10 ·', '11 ·']);
  assert.deepEqual(order(['ch10b', 'ch2', 'Ch1', 'ch10a', 'ch']), ['ch', 'Ch1', 'ch2', 'ch10a', 'ch10b']);
});

test('leading zeros and 40-digit runs neither throw nor overflow', () => {
  const big = '9'.repeat(40), bigger = '1' + '0'.repeat(40);
  assert.deepEqual(order([bigger, big, '007', '7', '08']), ['007', '7', '08', big, bigger]);
  assert.equal(naturalCompare('0' + big, big), 0);
});

test('ties fall back to lowercase, exact, then rkey: total and deterministic', () => {
  const items = [{ title: 'a', rkey: 'z' }, { title: 'A', rkey: 'y' }, { title: 'a', rkey: 'b' }, { title: '01', rkey: 'q' }, { title: '1', rkey: 'r' }];
  const sorted = [...items].sort(byTitle).map(x => x.title + x.rkey);
  assert.deepEqual(sorted, ['01q', '1r', 'Ay', 'ab', 'az']);
  for (let n = 0; n < 20; n++) assert.deepEqual([...items].reverse().sort(byTitle).map(x => x.title + x.rkey), sorted);
  for (const a of items) for (const b of items) assert.equal(Math.sign(byTitle(a, b)), -Math.sign(byTitle(b, a)) || 0);
});
