import assert from 'node:assert/strict';
import test from 'node:test';
import { assertVerifiedCode, getVerificationState } from '../../.github/scripts/require-verified-code';

const sha = 'a'.repeat(40);
const required = ['quality-gates', 'lighthouse'];
const successfulChecks = required.map(name => ({
  name,
  conclusion: 'success',
  // eslint-disable-next-line camelcase -- GitHub's Checks API field name
  head_sha: sha,
  app: { slug: 'github-actions' }
}));

test('deployment accepts the current main commit only after both required checks pass', () => {
  assert.doesNotThrow(() => assertVerifiedCode(sha, sha, successfulChecks, required));
  assert.throws(() => assertVerifiedCode(sha, 'b'.repeat(40), successfulChecks, required), /obsolete/);
  assert.throws(() => assertVerifiedCode(sha, sha, successfulChecks.slice(0, 1), required), /lighthouse/);
  assert.throws(
    () =>
      assertVerifiedCode(
        sha,
        sha,
        successfulChecks.map(check => ({ ...check, conclusion: 'failure' })),
        required
      ),
    /quality-gates/
  );
});

test('similarly named checks from another app cannot authorize deployment', () => {
  const spoofed = successfulChecks.map(check => ({ ...check, app: { slug: 'third-party' } }));
  assert.throws(() => assertVerifiedCode(sha, sha, spoofed, required), /quality-gates/);
});

test('verification distinguishes checks that are pending from checks that failed', () => {
  assert.equal(getVerificationState(sha, sha, successfulChecks, required), 'success');
  assert.equal(getVerificationState(sha, sha, successfulChecks.slice(0, 1), required), 'pending');
  assert.equal(
    getVerificationState(
      sha,
      sha,
      successfulChecks.map(check => ({ ...check, conclusion: check.name === 'lighthouse' ? 'failure' : 'success' })),
      required
    ),
    'failure'
  );
});

test('each deployment waits only for the checks it names', () => {
  assert.equal(getVerificationState(sha, sha, successfulChecks, ['quality-gates']), 'success');
  assert.equal(getVerificationState(sha, sha, successfulChecks, ['quality-gates', 'demo']), 'pending');
});

test('an earlier pass on the commit stands beside a newer failed or unfinished run', () => {
  for (const conclusion of ['failure', null]) {
    const checks = [...successfulChecks.map(check => ({ ...check, conclusion })), ...successfulChecks];
    assert.equal(getVerificationState(sha, sha, checks, required), 'success');
  }
});
