import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkoutCommit } from './quality/index-snapshot.mjs';

const windows = process.platform === 'win32';
const npm = windows ? 'npm.cmd' : 'npm';

// Git writes "<local ref> <local sha> <remote ref> <remote sha>" for each ref
// it pushes; a deleted ref sends the all-zero sha and has nothing to test.
const commits = new Set(
  readFileSync(0, 'utf8')
    .split('\n')
    .map(line => line.split(' ')[1])
    .filter(sha => sha && !/^0+$/.test(sha))
);
const localVariables = new Set(
  execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).trim().split('\n')
);
const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !localVariables.has(key)));

/** Run every browser spec against the commit's own tree; resolves to the exit status. */
function checkCommit(commit) {
  console.log(`pre-push: every browser spec on ${commit.slice(0, 8)}`);
  const directory = mkdtempSync(join(tmpdir(), 'ciphermaniac-push-'));
  try {
    checkoutCommit(process.cwd(), directory, commit);
    const result = spawnSync(npm, ['run', 'test:e2e:local'], {
      shell: windows,
      cwd: directory,
      stdio: 'inherit',
      env: environment
    });
    return result.status ?? 1;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

process.exitCode = [...commits].reduce((status, commit) => status || checkCommit(commit), 0);
