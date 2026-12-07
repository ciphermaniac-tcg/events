import { spawn } from 'node:child_process';

const windows = process.platform === 'win32';

/** Run one command with its output collected into `output`; resolves to the exit status. */
function runCommand([command, args], options, output) {
  return new Promise(resolve => {
    const child = spawn(command, args, { ...options, shell: windows, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', chunk => output.push(chunk));
    child.stderr.on('data', chunk => output.push(chunk));
    child.once('error', error => {
      output.push(Buffer.from(`${error.message}\n`));
      resolve(1);
    });
    child.once('close', code => resolve(code ?? 1));
  });
}

/** Run a step's commands in order, stopping at the first failure; print its output only if it failed. */
async function runStep({ label, commands }, options) {
  const started = performance.now();
  const output = [];
  let status = 0;
  for (const command of commands) {
    status = await runCommand(command, options, output);
    if (status !== 0) {
      break;
    }
  }
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  if (status === 0) {
    console.log(`passed ${label} (${seconds} s)`);
  } else {
    console.error(`\nfailed ${label} (${seconds} s)`);
    process.stderr.write(Buffer.concat(output));
  }
  return status;
}

/**
 * Run every step at once. A step is `{ label, commands }`, where each command is
 * `[executable, args]` and runs after the one before it passes. Resolves to the
 * first failing status, or 0 when every step passed.
 */
export async function runSteps(steps, options) {
  const statuses = await Promise.all(steps.map(step => runStep(step, options)));
  return statuses.find(status => status !== 0) ?? 0;
}
