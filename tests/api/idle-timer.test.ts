/** The timer Worker calls the sweep with its token, and fails its run when the sweep does. */

import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import worker from '../../functions/lib/idleTimer.ts';

test('the timer calls the sweep with its token, and a refusal fails the run', async () => {
  const answers = [new Response('{}'), new Response('Forbidden', { status: 403 })];
  const called = mock.method(globalThis, 'fetch', async () => answers.shift() as Response);
  const run = () => worker.scheduled(null, { IDLE_SWEEP_TOKEN: 'the-token' });
  await run();
  await assert.rejects(run(), /answered 403/);
  const [url, init] = called.mock.calls[0]?.arguments as unknown as [string, RequestInit];
  assert.equal(url, 'https://ciphermaniac-events.pages.dev/api/tournaments/idle');
  assert.equal(init.method, 'POST');
  assert.deepEqual(init.headers, { Authorization: 'Bearer the-token' });
});
