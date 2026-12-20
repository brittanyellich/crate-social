// `node --test` exits 0 when its glob matches nothing, so a broken pattern
// would pass silently. This runs as `pretest`: it reads the glob from the
// `test` script itself (the one place it is defined), expands it the same
// way and fails unless enough test files match.
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MIN_TEST_FILES = 20;

export function testPattern(script) {
  const match = /^node --test "([^"]+)"$/.exec(script ?? '');
  if (!match) throw new Error('package.json "test" must be: node --test "<glob>"');
  return match[1];
}

export function testFiles(pattern, cwd) {
  return globSync(pattern, { cwd, exclude: path => path.split(/[\\/]/).includes('node_modules') });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = new URL('..', import.meta.url);
  const { scripts } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  const pattern = testPattern(scripts.test);
  const files = testFiles(pattern, fileURLToPath(root));
  if (files.length < MIN_TEST_FILES) {
    console.error(`check-tests: "${pattern}" matched ${files.length} test file(s); expected at least ${MIN_TEST_FILES}.`);
    process.exit(1);
  }
  console.log(`check-tests: ${files.length} test files match.`);
}
