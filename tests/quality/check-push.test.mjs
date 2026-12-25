import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const hook = join(root, 'scripts/check-push.mjs');

test('a push that only deletes a ref runs no browser specs', () => {
  const zero = '0'.repeat(40);
  const input = `(delete) ${zero} refs/heads/old-branch ${'a'.repeat(40)}\n`;
  const result = spawnSync(process.execPath, [hook], { cwd: root, input, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
});

test('a push of a commit the remote already has runs no browser specs', () => {
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const head = git(['rev-parse', 'HEAD']);
  // Worktrees share their refs, so each run names its own remote.
  const remote = `check-push-test-${process.pid}`;
  git(['update-ref', `refs/remotes/${remote}/x`, head]);
  try {
    const input = `refs/heads/x ${head} refs/heads/main ${'a'.repeat(40)}\n`;
    const result = spawnSync(process.execPath, [hook, remote], { cwd: root, input, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
  } finally {
    git(['update-ref', '-d', `refs/remotes/${remote}/x`]);
  }
});

test(
  'a push interrupted during the install runs no browser specs and removes its snapshot',
  { skip: process.platform === 'win32' },
  async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'check-push-test-'));
    const log = join(scratch, 'npm.log');
    // A stand-in npm whose install waits until interrupted, then exits 0 as a cut-short install can.
    writeFileSync(
      join(scratch, 'npm'),
      `#!/bin/sh\necho "$1" >> "$NPM_LOG"\n[ "$1" = ci ] || exit 0\ntrap 'exit 0' INT\nwhile :; do sleep 0.05; done\n`
    );
    chmodSync(join(scratch, 'npm'), 0o755);
    try {
      const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
      const child = spawn(process.execPath, [hook, 'no-such-remote'], {
        cwd: root,
        stdio: ['pipe', 'ignore', 'ignore'],
        env: { ...process.env, PATH: `${scratch}:${process.env.PATH}`, NPM_LOG: log, TMPDIR: scratch }
      });
      child.stdin.end(`refs/heads/x ${head} refs/heads/x ${head}\n`);
      const exited = once(child, 'close');
      while (!existsSync(log)) {
        await delay(50);
      }
      child.kill('SIGTERM');
      assert.deepEqual(await exited, [143, null]);
      assert.equal(readFileSync(log, 'utf8'), 'ci\n');
      assert.deepEqual(
        readdirSync(scratch).filter(name => name.startsWith('ciphermaniac-push-')),
        []
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
);
