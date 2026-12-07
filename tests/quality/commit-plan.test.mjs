import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commitPlan } from '../../scripts/quality/commit-plan.mjs';

const tests = ['tests/api/stores.test.ts', 'tests/quality/x.test.mjs'];

function plan(changed, affected = changed, inCoverageScope = () => false) {
  return commitPlan({ changed, affected: new Set(affected), tests, inCoverageScope });
}

test('a page stylesheet builds and runs no node tests', () => {
  const css = 'src/styles/pages/tournament-console.css';
  assert.deepEqual(plan([css], [css, 'src/pages/tournaments/Console.tsx']), {
    build: true,
    tests: [],
    coverage: false
  });
});

test('a changed spec needs neither a build nor node tests', () => {
  assert.deepEqual(plan(['tests/e2e/stores.spec.ts']), { build: false, tests: [], coverage: false });
});

test('a backend change runs the tests that import it and checks its coverage', () => {
  const changed = ['functions/api/stores.ts'];
  assert.deepEqual(
    plan(changed, [...changed, 'tests/api/stores.test.ts'], () => true),
    {
      build: false,
      tests: ['tests/api/stores.test.ts'],
      coverage: true
    }
  );
});

test('a test-only change runs that test without measuring coverage', () => {
  const changed = ['tests/api/stores.test.ts'];
  assert.deepEqual(plan(changed), { build: false, tests: changed, coverage: false });
});

test('an untested in-scope change still runs the coverage check', () => {
  const result = plan(['functions/api/new.ts'], ['functions/api/new.ts'], () => true);
  assert.deepEqual(result.tests, []);
  assert.equal(result.coverage, true);
});

test('shared files run every node test', () => {
  for (const file of ['package.json', 'tsconfig.json']) {
    assert.deepEqual(plan([file]), { build: true, tests: 'all', coverage: false });
  }
  assert.equal(plan(['tests/fixtures/e2e/reports/a.json']).tests, 'all');
  assert.equal(plan(['config/quality/bundle-budgets.json']).build, true);
});

test('docs-only changes run neither tests nor build', () => {
  assert.deepEqual(plan(['DESIGN.md']), { build: false, tests: [], coverage: false });
});
