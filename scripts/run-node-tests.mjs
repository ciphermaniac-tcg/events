import { readdir } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const testsRoot = join(projectRoot, 'tests');
const suite = process.argv[2] ?? 'node';
if (!['unit', 'api', 'node', 'files'].includes(suite)) {
  throw new Error(`Unknown test suite "${suite}". Expected unit, api, node, or files.`);
}
const excludedDirectories = new Set(['e2e', 'mobile', 'perf', ...(suite === 'unit' ? ['api'] : [])]);

async function collectTestFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) {
      if (!excludedDirectories.has(entry.name) || directory !== testsRoot) {
        files.push(...(await collectTestFiles(join(directory, entry.name))));
      }
      continue;
    }
    if (entry.isFile() && /\.test\.(?:ts|mjs)$/.test(entry.name)) {
      files.push(join(directory, entry.name));
    }
  }
  return files;
}

// `files` runs the test files named after it, as the commit hook selects them.
const named = suite === 'files';
const files = named
  ? process.argv.slice(3).map(file => resolve(file))
  : await collectTestFiles(suite === 'api' ? join(testsRoot, 'api') : testsRoot);
const options = named ? [] : process.argv.slice(3);
if (files.length === 0) {
  throw new Error(`No Node test files found for suite "${suite}".`);
}

// CPU-bound sweeps that c8 slows several-fold while adding almost no lines the
// other tests miss. They run beside the measured run, outside coverage. Node
// copies NODE_V8_COVERAGE into a child's env unless the env names it, so the
// plain run names it empty rather than leaving it out.
const unmeasured = new Set(['conformance-properties.test.ts', 'conformance-round-trip.test.ts']);
const runs = [
  [files.filter(file => !unmeasured.has(basename(file))), process.env],
  [files.filter(file => unmeasured.has(basename(file))), { ...process.env, NODE_V8_COVERAGE: '' }]
].filter(([selected]) => selected.length > 0);

/** Runs one `node --test` child and resolves to its exit status. */
function runTests(selected, env) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['--test', '--import', 'tsx', ...options, ...selected], {
      cwd: projectRoot,
      env,
      stdio: 'inherit'
    });
    child.once('error', fail);
    child.once('exit', code => done(code ?? 1));
  });
}

const codes = await Promise.all(runs.map(([selected, env]) => runTests(selected, env)));
process.exit(Math.max(...codes));
