import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commitPlan } from '../../scripts/quality/commit-plan.mjs';

const tests = ['tests/api/stores.test.ts', 'tests/quality/x.test.mjs', 'tests/static/headers.test.mjs'];

function plan(changed, affected = changed, inCoverageScope = () => false, sources = undefined) {
  const modules = sources ?? new Map(affected.map(file => [file, '']));
  return commitPlan({ changed, affected: new Set(affected), sources: modules, tests, inCoverageScope });
}

test('a page stylesheet builds and runs no node tests', () => {
  const css = 'src/styles/pages/tournament-console.css';
  assert.deepEqual(plan([css], [css, 'src/pages/tournaments/Console.tsx']), {
    build: true,
    lint: ['src/pages/tournaments/Console.tsx'],
    tests: [],
    coverage: false
  });
});

test('a changed spec needs neither a build nor node tests', () => {
  assert.deepEqual(plan(['tests/e2e/stores.spec.ts']), {
    build: false,
    lint: ['tests/e2e/stores.spec.ts'],
    tests: [],
    coverage: false
  });
});

test('a backend change runs the tests that import it and checks its coverage', () => {
  const changed = ['functions/api/stores.ts'];
  assert.deepEqual(
    plan(changed, [...changed, 'tests/api/stores.test.ts'], () => true),
    {
      build: false,
      lint: ['functions/api/stores.ts', 'tests/api/stores.test.ts'],
      tests: ['tests/api/stores.test.ts'],
      coverage: true
    }
  );
});

test('a test-only change runs that test without measuring coverage', () => {
  const changed = ['tests/api/stores.test.ts'];
  assert.deepEqual(plan(changed), { build: false, lint: changed, tests: changed, coverage: false });
});

test('an untested in-scope change still runs the coverage check', () => {
  const result = plan(['functions/api/new.ts'], ['functions/api/new.ts'], () => true);
  assert.deepEqual(result.tests, []);
  assert.equal(result.coverage, true);
});

test('the page and its headers run the tests that hold them together', () => {
  for (const file of ['index.html', 'vite.config.ts', 'static/_headers']) {
    assert.deepEqual(plan([file]).tests, ['tests/static/headers.test.mjs'], file);
  }
});

test('shared files run every node test', () => {
  for (const file of ['package.json', 'tsconfig.json']) {
    assert.deepEqual(plan([file]), { build: true, lint: 'all', tests: 'all', coverage: false });
  }
  assert.equal(plan(['tests/fixtures/e2e/reports/a.json']).tests, 'all');
  assert.equal(plan(['config/d1/tournaments.sql']).tests, 'all');
});

test('files ESLint never opens build without linting everything', () => {
  for (const file of ['config/quality/bundle-budgets.json', 'index.html', 'static/_headers']) {
    const result = plan([file]);
    assert.deepEqual([result.build, result.lint], [true, []], file);
  }
  assert.deepEqual(plan(['.github/workflows/quality-gates.yml', '.husky/pre-commit']).lint, []);
});

test('docs-only changes run neither tests nor build', () => {
  assert.deepEqual(plan(['DESIGN.md']), { build: false, lint: [], tests: [], coverage: false });
});

test('ESLint takes every file when a change reaches files that do not import it', () => {
  const changes = [
    'eslint.config.mjs',
    'scripts/quality/maintainability.mjs',
    'config/quality/maintainability.json',
    'src/locales/en.json',
    'types/env.d.ts',
    'shared/cardTypes.d.ts'
  ];
  for (const file of changes) {
    assert.equal(plan([file]).lint, 'all', file);
  }
  assert.equal(plan(['src/lib/gone.ts'], ['src/lib/gone.ts'], () => false, new Map()).lint, 'all', 'deleted');
  const globals = new Map([['src/lib/clerk.ts', 'declare global {\n  interface Window {}\n}']]);
  assert.equal(plan(['src/lib/clerk.ts'], ['src/lib/clerk.ts'], () => false, globals).lint, 'all', 'declare global');
  const removed = commitPlan({
    changed: ['src/lib/clerk.ts'],
    affected: new Set(['src/lib/clerk.ts']),
    sources: new Map([['src/lib/clerk.ts', 'export {};']]),
    previous: globals,
    tests,
    inCoverageScope: () => false
  });
  assert.equal(removed.lint, 'all', 'a declaration the commit removes');
});
