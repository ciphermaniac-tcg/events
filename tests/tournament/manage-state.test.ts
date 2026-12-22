/**
 * The console's copy of the event: a request's answer replaces it, an older
 * answer never does, and a refusal is shown rather than applied.
 */

import assert from 'node:assert/strict';
import test, { afterEach, mock } from 'node:test';

import type { Manage } from '../../src/lib/tournament/api.ts';
import { createManage } from '../../src/pages/tournaments/manageState.ts';

const event = (version: number, code = 'EVENT1') => ({ code, version }) as unknown as Manage;
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => mock.restoreAll());

test('a read takes the event and clears an earlier failure', async () => {
  const fetches = mock.method(globalThis, 'fetch', async () => answer(event(3)));
  const manage = createManage(() => 'EVENT1');
  assert.equal(await manage.load(), true);
  assert.equal(manage.data()?.version, 3);
  assert.equal(manage.freshness().failure, null);
  assert.equal(await manage.load(), true);
  assert.match(String(fetches.mock.calls[1].arguments[0]), /\?since=3$/, 'the second read asks only for news');
});

test('a read that fails is reported and keeps the copy shown', async () => {
  const manage = createManage(() => 'EVENT1');
  mock.method(globalThis, 'fetch', async () => answer(event(3)));
  await manage.load();
  mock.restoreAll();
  mock.method(globalThis, 'fetch', async () => answer({ error: 'Not today.' }, 503));
  assert.equal(await manage.load(), false);
  assert.equal(manage.data()?.version, 3);
  assert.equal(manage.loadError()?.status, 503);
  assert.equal(manage.freshness().failure, 'unavailable');
});

test('an answer older than the copy shown is not taken', () => {
  const manage = createManage(() => 'EVENT1');
  manage.take(event(5));
  manage.take(event(4));
  assert.equal(manage.data()?.version, 5);
  manage.take(event(6));
  assert.equal(manage.data()?.version, 6);
  manage.take(event(1, 'EVENT2'));
  assert.equal(manage.data()?.code, 'EVENT2', 'another event replaces it whatever its version');
});

test('a command takes the server answer, and a refusal is shown with the copy untouched', async () => {
  const manage = createManage(() => 'EVENT1');
  manage.take(event(1));
  mock.method(globalThis, 'fetch', async () => answer(event(2)));
  assert.equal(await manage.send({ type: 'start-round' } as never), true);
  assert.equal(manage.data()?.version, 2);
  assert.equal(manage.busy(), false);
  mock.restoreAll();
  mock.method(globalThis, 'fetch', async () => answer({ error: 'Too late.' }, 409));
  assert.equal(await manage.send({ type: 'start-round' } as never), false);
  assert.equal(manage.error(), 'Too late.');
  assert.equal(manage.data()?.version, 2);
  manage.clearError();
  assert.equal(manage.error(), null);
  manage.fail('Pick a player first.');
  assert.equal(manage.error(), 'Pick a player first.');
});

test('run takes a request that answers with the event, and shows why one that throws did not', async () => {
  const manage = createManage(() => 'EVENT1');
  assert.equal(await manage.run(async () => event(7)), true);
  assert.equal(manage.data()?.version, 7);
  assert.equal(
    await manage.run(() => {
      throw new Error('Nothing sent.');
    }),
    false
  );
  assert.equal(manage.error(), 'Nothing sent.');
  assert.equal(await manage.act(Promise.resolve()), true);
  assert.equal(manage.error(), null, 'a request that goes through clears the last failure');
});

const pairing = { type: 'pairRound', pod: 'masters', after: 3 } as const;
const isPaired = (now: Manage) => now.version > 1;

/** A console at version 1 whose commands get no answer, or a `refusal`, and whose reads then find `found`: a copy, or no connection. */
function unanswered(found: Manage | null, refusal?: Response) {
  const manage = createManage(() => 'EVENT1');
  manage.take(event(1));
  const sent: string[] = [];
  mock.method(globalThis, 'fetch', async (url: string) => {
    sent.push(url);
    if (url.endsWith('/commands') && refusal) {
      return refusal;
    }
    if (url.endsWith('/commands') || !found) {
      throw new TypeError('Failed to fetch');
    }
    return answer(found);
  });
  return { manage, sent };
}
const NO_ANSWER = 'Couldn’t reach the site. Check your connection.';

test('a command whose answer was lost is not a failure when the event shows it landed', async () => {
  const { manage, sent } = unanswered(event(2));
  assert.equal(await manage.send(pairing, isPaired), true);
  assert.equal(manage.error(), null);
  assert.equal(sent.filter(url => url.endsWith('/commands')).length, 1, 'sent once');
});

test('a lost command that does not show says why, until a later look finds it', async () => {
  const { manage } = unanswered(event(1));
  assert.equal(await manage.deliver(pairing, isPaired), null);
  assert.equal(manage.error(), NO_ANSWER);
  manage.take(event(2));
  assert.equal(manage.error(), null);
});

test('a lost command nothing can vouch for shows the event as it is now, and still says why', async () => {
  const { manage } = unanswered(event(2));
  assert.equal(await manage.send({ type: 'adjustClock', pod: 'masters', seconds: 60 }), false);
  assert.equal(manage.data()?.version, 2, 'read again');
  assert.equal(manage.error(), NO_ANSWER);
});

test('a command the site was too busy to take is one to send again, not one refused', async () => {
  const { manage } = unanswered(event(1), answer({ error: 'Busy; try again' }, 409));
  assert.equal(await manage.deliver(pairing, isPaired), null);
});

test('a command that landed leaves another’s refusal on screen', async () => {
  const { manage } = unanswered(event(2));
  const lost = manage.send(pairing, isPaired);
  manage.fail('This result was changed on another device.');
  assert.equal(await lost, true);
  assert.equal(manage.error(), 'This result was changed on another device.');
});

test('out of reach, a command is never said to have landed, whatever the old copy shows', async () => {
  const { manage } = unanswered(null);
  assert.equal(await manage.send(pairing, () => true), false);
  assert.equal(manage.error(), NO_ANSWER);
});
