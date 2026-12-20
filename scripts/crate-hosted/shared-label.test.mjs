import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const script = readFileSync(new URL('../../web/crate-local/crate.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../../web/crate-local/crate.css', import.meta.url), 'utf8');

// An invite grants access at once, and accepted members keep mode 'invited',
// so the sidebar must not show a yellow "Invited" badge for crates you're in.
test('crates shared with you are labelled Shared, not a pending yellow Invited', () => {
  assert.match(script, /tag\.className = 'shared';\n\s+tag\.textContent = 'Shared';/);
  assert.doesNotMatch(script, /tag\.textContent = 'Invited';/);
  assert.doesNotMatch(css, /\.crate-icon\.invited \{[^}]*--warn/);
  assert.doesNotMatch(css, /span\.shared \{[^}]*--warn/);
});

const sharedTitle = new Function(script.match(/function sharedTitle\(crate\) {[\s\S]*?\n}/)[0] + '\nreturn sharedTitle;')();

test('the Shared tooltip promises adding documents only when the crate is writable', () => {
  assert.match(script, /tag\.title = sharedTitle\(crate\);/);
  assert.equal(sharedTitle({ mode: 'invited', write: true }), 'Shared with you · you can read and add documents');
  assert.equal(sharedTitle({ mode: 'invited', write: false }), 'Shared with you · read only');
  assert.equal(sharedTitle({ mode: 'invited' }), 'Shared with you · read only');
  assert.equal(sharedTitle({ mode: 'invited', write: 'true' }), 'Shared with you · read only');
});
