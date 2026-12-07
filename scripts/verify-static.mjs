import { fileURLToPath } from 'node:url';
import { runSteps } from './quality/run-steps.mjs';
import { staticSteps } from './quality/static-checks.mjs';

process.exitCode = await runSteps(staticSteps(), { cwd: fileURLToPath(new URL('..', import.meta.url)) });
