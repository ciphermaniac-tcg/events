import { fileURLToPath } from 'node:url';
import { runSteps, stopOnInterrupt } from './quality/run-steps.mjs';
import { staticSteps } from './quality/static-checks.mjs';
import { toolsReady } from './quality/tools.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
stopOnInterrupt();
process.exitCode = toolsReady(root) ? await runSteps(staticSteps(), { cwd: root }) : 1;
