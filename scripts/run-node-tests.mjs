import { readdir } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { constants } from 'node:os';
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
// plain run names it empty rather than leaving it out. Forwarded options, such
// as a reporter destination, apply to one run, so with options nothing splits.
const unmeasured = new Set(['conformance-properties.test.ts', 'conformance-round-trip.test.ts']);
const split = options.length === 0;
const sweeps = split ? files.filter(file => unmeasured.has(basename(file))) : [];
const runs = [
  { selected: files.filter(file => !sweeps.includes(file)), env: process.env },
  { selected: sweeps, env: { ...process.env, NODE_V8_COVERAGE: '' }, buffered: true }
].filter(run => run.selected.length > 0);
const children = new Set();
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => children.forEach(child => child.kill(signal)));
}

/** Runs one `node --test` child and resolves to its exit status; a buffered run's output is kept in `output`. */
function runTests({ selected, env, buffered }, output) {
  return new Promise(done => {
    const stdio = buffered ? ['ignore', 'pipe', 'pipe'] : 'inherit';
    const child = spawn(process.execPath, ['--test', '--import', 'tsx', ...options, ...selected], {
      cwd: projectRoot,
      env,
      stdio
    });
    children.add(child);
    child.stdout?.on('data', chunk => output.push(chunk));
    child.stderr?.on('data', chunk => output.push(chunk));
    child.once('error', error => {
      children.delete(child);
      output.push(Buffer.from(`${error.message}\n`));
      done(1);
    });
    child.once('close', (code, signal) => {
      children.delete(child);
      done(code ?? 128 + (constants.signals[signal] ?? 0));
    });
  });
}

// The sweeps' output prints after the measured run's, so the two never interleave.
const output = [];
const codes = await Promise.all(runs.map(run => runTests(run, output)));
process.stdout.write(Buffer.concat(output));
process.exitCode = Math.max(...codes);
