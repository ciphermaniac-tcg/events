import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));

test('a push that only deletes a ref runs no browser specs', () => {
  const zero = '0'.repeat(40);
  const input = `(delete) ${zero} refs/heads/old-branch ${'a'.repeat(40)}\n`;
  const result = spawnSync(process.execPath, [join(root, 'scripts/check-push.mjs')], {
    cwd: root,
    input,
    encoding: 'utf8'
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
});
