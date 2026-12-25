import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkoutCommit } from './quality/index-snapshot.mjs';

const windows = process.platform === 'win32';
const npm = windows ? 'npm.cmd' : 'npm';

/** Whether the commit is already the tip of a branch on the remote being pushed to. */
const onRemote = sha =>
  execFileSync('git', ['for-each-ref', '--count=1', '--points-at', sha, `refs/remotes/${process.argv[2]}/`]).length > 0;

// Git writes "<local ref> <local sha> <remote ref> <remote sha>" for each ref
// it pushes; a deleted ref sends the all-zero sha and has nothing to test. A
// commit that is already a branch's tip on the remote was tested when it was pushed there.
// Refs on the same tree, such as a branch and its tag, are tested once.
const trees = new Set(
  readFileSync(0, 'utf8')
    .split('\n')
    .map(line => line.split(' ')[1])
    .filter(sha => sha && !/^0+$/.test(sha) && !onRemote(sha))
    .map(sha => execFileSync('git', ['rev-parse', `${sha}^{tree}`], { encoding: 'utf8' }).trim())
);
const localVariables = new Set(
  execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).trim().split('\n')
);
const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !localVariables.has(key)));

// The npm command in hand leads its own process group. A signal to the hook
// interrupts that group, which Playwright answers by stopping its servers;
// then the snapshot is removed and no further tree starts.
let interrupted = 0;
let active = null;
const interrupt = signal => {
  interrupted = 128 + constants.signals[signal];
  try {
    process.kill(windows ? active.pid : -active.pid, 'SIGINT');
  } catch {
    // Nothing is running.
  }
};
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, interrupt);
}

/** Run one npm command in the snapshot; resolves to its exit status. */
function npmIn(directory, args) {
  return new Promise(resolve => {
    active = spawn(npm, args, {
      shell: windows,
      cwd: directory,
      detached: !windows,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: environment
    });
    active.once('error', error => {
      console.error(error.message);
      resolve(1);
    });
    active.once('close', code => resolve(code ?? 1));
  }).finally(() => {
    active = null;
  });
}

/** Install the pushed lockfile and run every browser spec on the pushed tree; resolves to the exit status. */
async function checkTree(tree) {
  console.log(`pre-push: every browser spec on tree ${tree.slice(0, 8)}`);
  const directory = mkdtempSync(join(tmpdir(), 'ciphermaniac-push-'));
  try {
    checkoutCommit(process.cwd(), directory, tree);
    const install = ['ci', '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'];
    return (
      // An install a signal cut short can still exit 0, so check before starting the browsers.
      (await npmIn(directory, install)) ||
      interrupted ||
      (await npmIn(directory, ['run', 'test:e2e:local', '--', '--forbid-only']))
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

let status = 0;
for (const tree of trees) {
  status = interrupted || (await checkTree(tree));
  if (status !== 0) {
    break;
  }
}
process.exitCode = interrupted || status;
