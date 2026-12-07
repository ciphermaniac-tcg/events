import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inCoverageScope } from './quality/changed-coverage.mjs';
import { commitPlan } from './quality/commit-plan.mjs';
import { affectedFiles, importersOf, readSources } from './quality/import-graph.mjs';
import { checkoutIndex } from './quality/index-snapshot.mjs';
import { runSteps, stopOnInterrupt } from './quality/run-steps.mjs';
import { staticSteps } from './quality/static-checks.mjs';
import { toolsReady } from './quality/tools.mjs';

const windows = process.platform === 'win32';
const npx = windows ? 'npx.cmd' : 'npx';
const npm = windows ? 'npm.cmd' : 'npm';
const testFile = /^tests\/(?!e2e\/|mobile\/|perf\/).*\.test\.(?:ts|mjs)$/;
const node = process.execPath;

/** The paths the staged commit adds, changes, deletes or renames, or null without a HEAD. */
function stagedFiles() {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { stdio: 'ignore' });
  } catch {
    return null;
  }
  const diff = execFileSync('git', ['diff', '--cached', '--name-only', '--no-renames', '-z', 'HEAD'], {
    encoding: 'utf8'
  });
  return diff.split('\0').filter(Boolean);
}

const step = (label, ...commands) => ({ label, commands });
const build = step('the build and bundle budget', [npm, ['run', 'verify:build']]);

function fullSteps() {
  return [...staticSteps(), step('node tests with coverage', [npm, ['run', 'verify:tests']]), build];
}

/** The related node tests as `node` arguments, through the runner that keeps the sweeps outside c8. */
const relatedTests = tests => ['scripts/run-node-tests.mjs', 'files', ...tests];

function testSteps(plan) {
  if (plan.tests === 'all') {
    return [step('node tests with coverage', [npm, ['run', 'verify:tests']])];
  }
  if (!plan.coverage) {
    return plan.tests.length > 0
      ? [step(`${plan.tests.length} related node test files`, [node, relatedTests(plan.tests)])]
      : [];
  }
  // With no related tests, c8 still reports every in-scope file at 0%, so a
  // changed module nothing tests fails the changed-line check as it would in CI.
  const run = plan.tests.length > 0 ? relatedTests(plan.tests) : ['-e', '0'];
  return [
    step(
      `${plan.tests.length} related node test files and changed-line coverage`,
      [npx, ['c8', '--reporter=json', '--reporter=text-summary', node, ...run]],
      [npm, ['run', 'coverage:check:changed']]
    )
  ];
}

/** The HEAD text of each changed file that HEAD has. */
function headSources(changed) {
  const previous = new Map();
  for (const file of changed) {
    try {
      previous.set(file, execFileSync('git', ['show', `HEAD:${file}`], { encoding: 'utf8', stdio: 'pipe' }));
    } catch {
      // The commit adds it.
    }
  }
  return previous;
}

function incrementalSteps(directory, changed) {
  const sources = readSources(directory);
  const scope = JSON.parse(readFileSync(join(directory, '.c8rc.json'), 'utf8'));
  const plan = commitPlan({
    changed,
    affected: affectedFiles(changed, importersOf(sources)),
    sources,
    previous: headSources(changed),
    tests: [...sources.keys()].filter(file => testFile.test(file)).sort(),
    inCoverageScope: file => inCoverageScope(file, scope)
  });
  return [...staticSteps(plan.lint), ...testSteps(plan), ...(plan.build ? [build] : [])];
}

const directory = mkdtempSync(join(tmpdir(), 'ciphermaniac-commit-'));
// An interrupted hook stops its checks and removes the staged tree, as a finished one does.
stopOnInterrupt(() => rmSync(directory, { recursive: true, force: true }));
try {
  checkoutIndex(process.cwd(), directory);
  const changed = process.env.VERIFY_FULL === '1' ? null : stagedFiles();
  console.log(
    changed ? 'Verifying the staged tree (VERIFY_FULL=1 runs everything)...' : 'Verifying the staged tree in full...'
  );
  const localVariables = new Set(
    execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).trim().split('\n')
  );
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !localVariables.has(key)));
  const steps = changed ? incrementalSteps(directory, changed) : fullSteps();
  process.exitCode = toolsReady(directory)
    ? await runSteps(steps, { cwd: directory, env: { ...environment, QUALITY_BASE: 'HEAD' } })
    : 1;
} finally {
  rmSync(directory, { recursive: true, force: true });
}
