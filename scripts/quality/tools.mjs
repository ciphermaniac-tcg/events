import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

const windows = process.platform === 'win32';
// The tools npm run lint:workflows needs from .github/scripts/requirements-quality.txt.
const required = ['actionlint', 'shellcheck'];

/** The required tools found neither in the checkout's .venv nor on PATH. */
export function missingTools(root, path = process.env.PATH ?? '') {
  const directories = [join(root, '.venv', windows ? 'Scripts' : 'bin'), ...path.split(delimiter).filter(Boolean)];
  return required.filter(
    tool => !directories.some(directory => existsSync(join(directory, windows ? `${tool}.exe` : tool)))
  );
}

/** Print the setup command and return false when a required tool is missing. */
export function toolsReady(root) {
  const missing = missingTools(root);
  if (missing.length > 0) {
    console.error(`Missing ${missing.join(' and ')}. Run npm run setup:tools, then try again.`);
  }
  return missing.length === 0;
}
