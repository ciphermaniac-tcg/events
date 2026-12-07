const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const scripts = [
  'format:check',
  'typecheck',
  'typecheck:backend',
  'typecheck:node',
  'typecheck:domain',
  'lint',
  'check:design',
  'check:translations',
  'knip',
  'knip:production',
  'check:architecture',
  'lint:workflows',
  'check:generated'
];

/** The static checks as steps for runSteps, each one of the package scripts. */
export function staticSteps() {
  return scripts.map(script => ({ label: script, commands: [[npm, ['run', script]]] }));
}
