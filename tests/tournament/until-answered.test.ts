import assert from 'node:assert/strict';
import test, { afterEach, beforeEach, mock } from 'node:test';
import { createRoot } from 'solid-js';

import { ApiError } from '../../src/lib/tournament/api.ts';
import { createSender } from '../../src/pages/tournaments/untilAnswered.ts';

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'] }));
afterEach(() => mock.timers.reset());

/** Lets the sender take each answer, then moves the clock on a second at a time. */
async function pass(seconds: number) {
  for (let second = 0; second <= seconds; second++) {
    await new Promise(resolve => {
      setImmediate(resolve);
    });
    mock.timers.tick(second < seconds ? 1000 : 0);
  }
}

const lost = () => Promise.reject(new ApiError('Could not reach the site', 0));
const page = () => createRoot(leave => ({ send: createSender(), leave }));

test('a write whose answers are lost is sent again until one comes', async () => {
  const send = mock.fn(lost);
  send.mock.mockImplementationOnce(() => Promise.reject(new DOMException('Too long', 'TimeoutError')), 1);
  send.mock.mockImplementationOnce(() => Promise.reject(new ApiError('Something went wrong', 503)), 2);
  send.mock.mockImplementationOnce((() => Promise.resolve('answer')) as unknown as typeof lost, 3);
  const answer = page().send(send);
  await pass(7);
  assert.equal(await answer, 'answer');
  assert.equal(send.mock.callCount(), 4);
});

test('a refusal is an answer: it is not sent again', async () => {
  const send = mock.fn(() => Promise.reject(new ApiError('Your report has locked', 400)));
  await assert.rejects(page().send(send), /locked/);
  assert.equal(send.mock.callCount(), 1);
});

test('it is not sent again once it is over', async () => {
  const send = mock.fn(lost);
  const given = assert.rejects(
    page().send(send, () => send.mock.callCount() === 2),
    /reach the site/
  );
  await pass(10);
  await given;
  assert.equal(send.mock.callCount(), 2);
});

test('it gives up within a minute, however slowly each try fails', async () => {
  for (const [slow, most] of [
    [0, 14],
    [12.5, 4],
    [15, 3]
  ] as const) {
    const send = mock.fn(
      () =>
        new Promise((_, fail) => {
          setTimeout(() => fail(new DOMException('Too long', 'TimeoutError')), slow * 1000);
        })
    );
    let over = false;
    const given = assert.rejects(page().send(send), /Too long/).then(() => {
      over = true;
    });
    await pass(60);
    assert.ok(over, `given up on tries of ${slow} s`);
    await given;
    assert.ok(send.mock.callCount() > 2 && send.mock.callCount() <= most, `${send.mock.callCount()} tries`);
  }
});

test('a phone that slept through the wait does not send on waking', async () => {
  const send = mock.fn(lost);
  const given = assert.rejects(page().send(send), /reach the site/);
  await pass(0);
  // Its timers stood still while the clock went on, so the wait ends ten minutes late.
  mock.timers.setTime(600_000);
  await pass(1);
  await given;
  assert.equal(send.mock.callCount(), 1);
});

test('nothing is sent once its page is gone', async () => {
  const send = mock.fn(lost);
  const left = page();
  const gone = assert.rejects(left.send(send), /reach the site/);
  await pass(0);
  left.leave();
  await pass(10);
  await gone;
  assert.equal(send.mock.callCount(), 1);
});
