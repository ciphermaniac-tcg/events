import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { missingTools } from '../../scripts/quality/tools.mjs';

test('a tool counts as installed from the checkout .venv or from PATH', () => {
  const root = mkdtempSync(join(tmpdir(), 'tools-'));
  try {
    const venv = join(root, '.venv', 'bin');
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(venv, { recursive: true });
    mkdirSync(elsewhere);
    assert.deepEqual(missingTools(root, ''), ['actionlint', 'shellcheck']);
    writeFileSync(join(venv, 'actionlint'), '');
    writeFileSync(join(elsewhere, 'shellcheck'), '');
    chmodSync(join(elsewhere, 'shellcheck'), 0o755);
    assert.deepEqual(missingTools(root, ''), ['shellcheck']);
    assert.deepEqual(missingTools(root, elsewhere), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
