import { roots } from './import-graph.mjs';

const everyRun = ['package.json', 'package-lock.json', /^tsconfig.*\.json$/];

// Files that change what every node test runs against or how it is measured.
const sharedByNodeTests = [
  ...everyRun,
  '.c8rc.json',
  'scripts/run-node-tests.mjs',
  'scripts/check-coverage.mjs',
  /^config\/(?!quality\/)/,
  /^tests\/fixtures\//
];

const shippedToBrowser = [
  ...everyRun,
  /^(?:src|shared|static)\//,
  'index.html',
  'vite.config.ts',
  'config/quality/bundle-budgets.json',
  'scripts/check-bundle-budget.mjs',
  'scripts/quality/bundle-budget.mjs'
];

// Files the tests in tests/static/ open by path, which no import shows.
const readByStaticTests = ['index.html', 'vite.config.ts', /^static\//];

const matches = (file, patterns) =>
  patterns.some(pattern => (typeof pattern === 'string' ? pattern === file : pattern.test(file)));

const touches = (files, patterns) => files.some(file => matches(file, patterns));

const lintable = /\.(?:[cm]?[jt]s|tsx)$/;
// Inputs ESLint reads for every file that no import shows: rule code, JSON
// (package and tsconfig settings, typed JSON imports) and ambient types.
const lintedByEverything = [/\.json$/, /\.d\.ts$/, 'scripts/quality/maintainability.mjs'];

// Files ESLint and its type programs never open, so a change to one lints only what imports it.
const unseenByLint = [/^(?:static|\.husky)\//, /\.(?:css|html|md|sql|ya?ml)$/, 'config/quality/bundle-budgets.json'];

const insideRoots = file => roots.some(root => file.startsWith(`${root}/`));

const declaresGlobally = text => /^\s*declare\s+(?:global|module)\b/m.test(text ?? '');

/** Whether a change can alter lint results in files that do not import it; `previous` holds HEAD's text. */
function reachesEveryFile(file, sources, previous) {
  if (matches(file, unseenByLint)) {
    return false;
  }
  if (!insideRoots(file) || matches(file, lintedByEverything)) {
    return true;
  }
  const text = sources.get(file);
  // A deleted module leaves importers the graph can no longer find, and an
  // added or removed global declaration reaches files that never import it.
  if (text === undefined && lintable.test(file)) {
    return true;
  }
  return declaresGlobally(text) || declaresGlobally(previous.get(file));
}

function lintTargets(changed, affected, sources, previous) {
  if (changed.some(file => reachesEveryFile(file, sources, previous))) {
    return 'all';
  }
  return [...affected].filter(file => lintable.test(file) && sources.has(file)).sort();
}

function nodeTests(changed, affected, tests) {
  const page = touches(changed, readByStaticTests);
  return touches(changed, sharedByNodeTests)
    ? 'all'
    : tests.filter(test => affected.has(test) || (page && test.startsWith('tests/static/')));
}

/**
 * What a commit must pass locally; browser specs wait for the pre-push hook.
 * `changed` is the staged diff, `affected` adds everything that imports it,
 * `sources` maps each module in the graph to its text, `previous` maps each
 * changed file to its text at HEAD, and `tests` lists the
 * node test files. `inCoverageScope` says whether a file counts toward
 * changed-line coverage, so a commit with no such file runs its related tests
 * without measuring them. ESLint takes the affected files, or everything when
 * the change reaches files no import shows.
 */
export function commitPlan({ changed, affected, sources, previous = new Map(), tests, inCoverageScope }) {
  return {
    build: touches(changed, shippedToBrowser),
    lint: lintTargets(changed, affected, sources, previous),
    tests: nodeTests(changed, affected, tests),
    coverage: changed.some(inCoverageScope)
  };
}
