import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { setTimeout } from 'node:timers/promises';

interface CheckRun {
  name: string;
  conclusion: string | null;
  head_sha: string;
  app?: { slug?: string };
}

type VerificationState = 'failure' | 'pending' | 'success';

/** One passing run is enough: a second branch on the same commit, or a rerun, adds another run of the name. */
function checkState(name: string, sha: string, checks: CheckRun[]): VerificationState {
  const conclusions = checks
    .filter(run => run.name === name && run.head_sha === sha && run.app?.slug === 'github-actions')
    .map(run => run.conclusion);
  if (conclusions.includes('success')) {
    return 'success';
  }
  return conclusions.length === 0 || conclusions.includes(null) ? 'pending' : 'failure';
}

export function getVerificationState(
  sha: string,
  mainSha: string,
  checks: CheckRun[],
  required: string[]
): VerificationState {
  if (sha !== mainSha) {
    return 'failure';
  }
  const states = required.map(name => checkState(name, sha, checks));
  return (['failure', 'pending'] as const).find(state => states.includes(state)) ?? 'success';
}

export function assertVerifiedCode(sha: string, mainSha: string, checks: CheckRun[], required: string[]): void {
  if (sha !== mainSha) {
    throw new Error('Refusing to deploy an obsolete or non-main commit');
  }
  const missing = required.find(name => checkState(name, sha, checks) !== 'success');
  if (missing) {
    throw new Error(`${missing} has not passed for ${sha}`);
  }
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

function api<T>(path: string): T {
  return JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 })) as T;
}

async function main(): Promise<void> {
  const required = process.argv.slice(2);
  if (required.length === 0) {
    throw new Error('Name the checks to require');
  }
  const repository = requireEnv('GITHUB_REPOSITORY');
  const sha = requireEnv('GITHUB_SHA');
  for (let attempt = 0; attempt < 70; attempt++) {
    const head = api<{ sha: string }>(`repos/${repository}/commits/main`);
    // Asked for by name: the idle sweep adds a run to main's commit each time, enough to fill a page.
    const checks = required.flatMap(
      name =>
        api<{ check_runs: CheckRun[] }>(
          `repos/${repository}/commits/${sha}/check-runs?check_name=${name}&filter=latest&per_page=100`
        ).check_runs
    );
    const state = getVerificationState(sha, head.sha, checks, required);
    if (state === 'success') {
      console.log(`Verified ${required.join(', ')} for ${sha}`);
      return;
    }
    if (state === 'failure') {
      assertVerifiedCode(sha, head.sha, checks, required);
    }
    if (attempt === 69) {
      throw new Error(`Timed out waiting for checks on ${sha}`);
    }
    if (attempt === 0) {
      console.log(`Waiting for ${required.join(', ')} on ${sha}`);
    }
    await setTimeout(15_000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
