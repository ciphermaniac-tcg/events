import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkoutCommit, checkoutIndex } from '../../scripts/quality/index-snapshot.mjs';

test('checks staged contents even when the working tree contains a later fix', () => {
  const root = mkdtempSync(join(tmpdir(), 'quality-index-test-'));
  const repository = join(root, 'repository');
  const snapshot = join(root, 'snapshot');
  mkdirSync(repository);
  mkdirSync(snapshot);
  try {
    execFileSync('git', ['init', '--quiet', repository]);
    writeFileSync(join(repository, 'code.ts'), 'staged version');
    execFileSync('git', ['add', 'code.ts'], { cwd: repository });
    writeFileSync(join(repository, 'code.ts'), 'unstaged fix');
    checkoutIndex(repository, snapshot);
    assert.equal(readFileSync(join(snapshot, 'code.ts'), 'utf8'), 'staged version');
    assert.equal(readFileSync(join(repository, 'code.ts'), 'utf8'), 'unstaged fix');
    assert.equal(execFileSync('git', ['show', ':code.ts'], { cwd: snapshot, encoding: 'utf8' }), 'staged version');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('checks a commit as committed, whatever the index and working tree hold', () => {
  const root = mkdtempSync(join(tmpdir(), 'quality-index-test-'));
  const repository = join(root, 'repository');
  const snapshot = join(root, 'snapshot');
  mkdirSync(repository);
  mkdirSync(snapshot);
  const git = (...args) => execFileSync('git', args, { cwd: repository, encoding: 'utf8' }).trim();
  try {
    git('init', '--quiet');
    writeFileSync(join(repository, 'code.ts'), 'pushed version');
    git('add', 'code.ts');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '--quiet',
      '--no-verify',
      '-m',
      'test: x'
    );
    writeFileSync(join(repository, 'code.ts'), 'staged fix');
    git('add', 'code.ts');
    writeFileSync(join(repository, 'code.ts'), 'unstaged fix');
    mkdirSync(join(repository, 'node_modules'));
    checkoutCommit(repository, snapshot, git('rev-parse', 'HEAD'));
    assert.equal(readFileSync(join(snapshot, 'code.ts'), 'utf8'), 'pushed version');
    // Dependencies come from the commit's lockfile, not the working tree's install.
    assert.equal(existsSync(join(snapshot, 'node_modules')), false);
    assert.equal(git('show', ':code.ts'), 'staged fix');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
