import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../scripts/check-coverage.mjs', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'check-coverage-test-'));
after(() => rmSync(root, { recursive: true, force: true }));
mkdirSync(join(root, 'coverage'));

/** Istanbul coverage for one file with `covered` of its 100 statements run. */
function file(path, covered) {
  const statementMap = {};
  const s = {};
  for (let index = 0; index < 100; index++) {
    statementMap[index] = { start: { line: index + 1, column: 0 }, end: { line: index + 1, column: 1 } };
    s[index] = index < covered ? 1 : 0;
  }
  const absolute = join(root, path);
  return { [absolute]: { path: absolute, statementMap, s, fnMap: {}, f: {}, branchMap: {}, b: {} } };
}

function check(map) {
  writeFileSync(join(root, 'coverage/coverage-final.json'), JSON.stringify(map));
  return spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
}

test('passes at the thresholds and fails each scope below them', () => {
  assert.equal(check({ ...file('src/lib/a.ts', 68), ...file('shared/data/b.ts', 92) }).status, 0);
  const global = check({ ...file('src/lib/a.ts', 67), ...file('shared/data/b.ts', 92) });
  assert.equal(global.status, 1);
  assert.match(global.stderr, /global coverage for lines \(79\.5%\) is under 80%/);
  assert.doesNotMatch(global.stderr, /shared\/data/);
  const domain = check({ ...file('src/lib/a.ts', 100), ...file('shared/data/b.ts', 91) });
  assert.equal(domain.status, 1);
  assert.match(domain.stderr, /shared\/data coverage for statements \(91%\) is under 92%/);
});

test('fails on a missing or empty map and on an empty domain scope', () => {
  const empty = check({});
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /no global files/);
  const noDomain = check(file('src/lib/a.ts', 100));
  assert.equal(noDomain.status, 1);
  assert.match(noDomain.stderr, /no shared\/data files/);
  rmSync(join(root, 'coverage/coverage-final.json'));
  assert.notEqual(spawnSync(process.execPath, [script], { cwd: root }).status, 0);
});
