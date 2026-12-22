/** A choice saved as it is made: shown at once, sent one at a time ending on the newest, and put back with why when refused. */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createChoice } from '../../src/pages/tournaments/choice.ts';
import { deferred } from '../__utils__/deferred.ts';

/** A choice whose saves wait, in turn, for `answers`. */
function choosing(count: number) {
  const sent: string[] = [];
  const answers = Array.from({ length: count }, () => deferred<void>());
  const choice = createChoice((value: string) => answers[sent.push(value) - 1]!.promise);
  return { ...choice, sent, answers };
}

test('of the picks made while one is saved, only the newest follows, whatever the first is answered', async () => {
  const { put, error, choose, sent, answers } = choosing(2);
  const done = choose('Dana');
  void choose('None');
  void choose('Sam');
  assert.equal(put(), 'Sam');
  assert.deepEqual(sent, ['Dana']);
  answers[0]!.resolve(Promise.reject(new Error('Try again later')));
  answers[1]!.resolve();
  await done;
  assert.deepEqual(sent, ['Dana', 'Sam']);
  assert.equal(put(), undefined);
  assert.equal(error(), null);
});

test('a refused pick goes back and says why, until the next one is made', async () => {
  const { put, error, choose, answers } = choosing(2);
  answers[0]!.resolve(Promise.reject(new Error('Try again later')));
  await choose('Dana');
  assert.equal(put(), undefined);
  assert.equal(error(), 'Try again later');
  const next = choose('Sam');
  assert.equal(error(), null);
  answers[1]!.resolve();
  await next;
  assert.equal(error(), null);
});
