const everyRun = ['package.json', 'package-lock.json', /^tsconfig.*\.json$/];

// Files that change what every node test runs against or how it is measured.
const sharedByNodeTests = [...everyRun, '.c8rc.json', 'scripts/run-node-tests.mjs', /^config\//, /^tests\/fixtures\//];

const shippedToBrowser = [
  ...everyRun,
  /^(?:src|shared|static)\//,
  'index.html',
  'vite.config.ts',
  'config/quality/bundle-budgets.json',
  'scripts/check-bundle-budget.mjs',
  'scripts/quality/bundle-budget.mjs'
];

const matches = (file, patterns) =>
  patterns.some(pattern => (typeof pattern === 'string' ? pattern === file : pattern.test(file)));

const touches = (files, patterns) => files.some(file => matches(file, patterns));

function nodeTests(changed, affected, tests) {
  return touches(changed, sharedByNodeTests) ? 'all' : tests.filter(test => affected.has(test));
}

/**
 * What a commit must pass locally; browser specs wait for the pre-push hook.
 * `changed` is the staged diff, `affected` adds everything that imports it, and
 * `tests` lists the node test files. `inCoverageScope` says whether a file
 * counts toward changed-line coverage, so a commit with no such file runs its
 * related tests without measuring them.
 */
export function commitPlan({ changed, affected, tests, inCoverageScope }) {
  return {
    build: touches(changed, shippedToBrowser),
    tests: nodeTests(changed, affected, tests),
    coverage: changed.some(inCoverageScope)
  };
}
