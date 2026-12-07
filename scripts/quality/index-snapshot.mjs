import { execFileSync } from 'node:child_process';
import { existsSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';

/** Materialize the index so unstaged fixes cannot make a broken commit pass. */
export function checkoutIndex(repository, directory, env = process.env) {
  const git = args => execFileSync('git', args, { cwd: repository, encoding: 'utf8', env }).trim();
  git(['checkout-index', '--all', `--prefix=${directory}${sep}`]);
  writeFileSync(join(directory, '.git'), `gitdir: ${git(['rev-parse', '--absolute-git-dir'])}\n`);
  for (const name of ['node_modules', '.venv']) {
    const source = join(repository, name);
    if (existsSync(source)) {
      symlinkSync(source, join(directory, name), 'junction');
    }
  }
}

/** Materialize a commit's tree, whatever the index and working tree hold. */
export function checkoutCommit(repository, directory, commit) {
  const env = { ...process.env, GIT_INDEX_FILE: `${directory}.index` };
  try {
    execFileSync('git', ['read-tree', commit], { cwd: repository, env });
    checkoutIndex(repository, directory, env);
  } finally {
    rmSync(env.GIT_INDEX_FILE, { force: true });
  }
}
