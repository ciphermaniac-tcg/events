import { readFileSync } from 'node:fs';
import { matchesGlob, relative } from 'node:path';
import coverage from 'istanbul-lib-coverage';

// Thresholds sit at the measured baseline, as c8 compared them: global, then the domain layer.
const scopes = [
  { name: 'global', glob: '**', thresholds: { statements: 80, branches: 77, functions: 86, lines: 80 } },
  {
    name: 'shared/data',
    glob: 'shared/data/**/*.ts',
    thresholds: { statements: 92, branches: 76, functions: 98, lines: 92 }
  }
];

const map = coverage.createCoverageMap(JSON.parse(readFileSync('coverage/coverage-final.json', 'utf8')));

/** Why a scope fails its thresholds; an empty scope fails rather than passing at 100%. */
function failures({ name, glob, thresholds }) {
  const files = map.files().filter(file => matchesGlob(relative(process.cwd(), file), glob));
  if (files.length === 0) {
    return [`ERROR: no ${name} files in coverage/coverage-final.json`];
  }
  const summary = coverage.createCoverageSummary();
  for (const file of files) {
    summary.merge(map.fileCoverageFor(file).toSummary());
  }
  return Object.entries(thresholds)
    .filter(([key, minimum]) => summary[key].pct < minimum)
    .map(([key, minimum]) => `ERROR: ${name} coverage for ${key} (${summary[key].pct}%) is under ${minimum}%`);
}

const messages = scopes.flatMap(failures);
for (const message of messages) {
  console.error(message);
}
process.exitCode = messages.length ? 1 : 0;
