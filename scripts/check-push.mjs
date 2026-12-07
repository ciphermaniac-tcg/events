import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkoutCommit } from './quality/index-snapshot.mjs';

const windows = process.platform === 'win32';
const npm = windows ? 'npm.cmd' : 'npm';

// Git writes "<local ref> <local sha> <remote ref> <remote sha>" for each ref
// it pushes; a deleted ref sends the all-zero sha and has nothing to test.
// Refs on the same tree, such as a branch and its tag, are tested once.
const trees = new Set(
  readFileSync(0, 'utf8')
    .split('\n')
    .map(line => line.split(' ')[1])
    .filter(sha => sha && !/^0+$/.test(sha))
    .map(sha => execFileSync('git', ['rev-parse', `${sha}^{tree}`], { encoding: 'utf8' }).trim())
);
const localVariables = new Set(
  execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).trim().split('\n')
);
const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !localVariables.has(key)));

// A signal stops the run in hand (the terminal's reaches npm too); the
// snapshot is still removed and no further tree starts.
let interrupted = 0;
const interrupt = signal => {
  interrupted = 128 + constants.signals[signal];
};
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, interrupt);
}

/** Run one npm command in the snapshot; returns its exit status. */
function npmIn(directory, args) {
  const result = spawnSync(npm, args, { shell: windows, cwd: directory, stdio: 'inherit', env: environment });
  if (result.error) {
    console.error(result.error.message);
  }
  return result.status ?? 1;
}

/** Install the pushed lockfile and run every browser spec on the pushed tree; returns the exit status. */
function checkTree(tree) {
  console.log(`pre-push: every browser spec on tree ${tree.slice(0, 8)}`);
  const directory = mkdtempSync(join(tmpdir(), 'ciphermaniac-push-'));
  try {
    checkoutCommit(process.cwd(), directory, tree);
    const install = ['ci', '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'];
    return npmIn(directory, install) || npmIn(directory, ['run', 'test:e2e:local', '--', '--forbid-only']);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

process.exitCode = [...trees].reduce((status, tree) => status || interrupted || checkTree(tree), 0) || interrupted;
