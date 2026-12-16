/**
 * Sending TOM's saves: the file as it is now follows on from one whose answer
 * was lost, a save that only moved TOM's timer sends nothing, and a copy the
 * site turned down waits before it is sent again.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { revisionOf } from '../../shared/tournament/revision.ts';
import { parseTdf } from '../../shared/tournament/tdf.ts';
import type { Match, Tournament } from '../../shared/tournament/types.ts';
import type { ApiError, Manage } from '../../src/lib/tournament/api.ts';
import { createDelivery, keepsAll, othersEvent } from '../../src/lib/tournament/tomDelivery.ts';

const FILE = readFileSync(new URL('../fixtures/tdf/challenge-midevent.tdf', import.meta.url), 'utf8');
const A = parseTdf(FILE);
const named = (name: string): Tournament => ({ ...A, info: { ...A.info, name } });
/** The same copy as TOM saves it a while later. */
const timerOn = (t: Tournament): Tournament => ({ ...t, passthrough: { ...t.passthrough!, timeElapsed: '9999' } });

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** The same match, won by the other player. */
const flipped = (t: Tournament): Tournament => ({
  ...t,
  pods: t.pods.map(pod => ({
    ...pod,
    rounds: pod.rounds.map(round => ({
      ...round,
      matches: round.matches.map(m => ({ ...m, outcome: m.outcome === 'p1' ? ('p2' as const) : m.outcome }))
    }))
  }))
});

/** The first two matches of each round with their second players changed over, still to be played. */
const reseated = (t: Tournament): Tournament => ({
  ...t,
  pods: t.pods.map(pod => ({
    ...pod,
    rounds: pod.rounds.map(round => {
      const [a, b, ...rest] = round.matches as [Match, Match, ...Match[]];
      const swapped = [
        { ...a, p2: b.p2 },
        { ...b, p2: a.p2 }
      ].map(m => ({ ...m, outcome: 'pending' as const }));
      return { ...round, matches: [...swapped, ...rest] };
    })
  }))
});

/**
 * A site that takes a copy only if it follows on from the one it holds. `lose`
 * drops the next answer after the copy landed, `down` before it did, `refuse`
 * turns every copy down, and `hold` keeps the next request waiting.
 */
function site() {
  const state = {
    holds: A,
    sent: [] as string[],
    lose: false,
    down: false,
    /** Goes down once it has turned a copy down. */
    downNext: false,
    refuse: 0,
    /** Another tab's copy, which lands as this one sends its second. */
    landsFirst: null as Tournament | null,
    hold: null as Promise<void> | null
  };
  const answer = async () => ({ code: 'ABC', tournament: state.holds, revision: await revisionOf(state.holds) });
  const put = async (body: { tournament: Tournament; base: string }) => {
    state.sent.push(body.tournament.info.name);
    await state.hold;
    if (state.down) {
      state.down = false;
      throw new TypeError('Failed to fetch');
    }
    if (state.landsFirst && body.base === (await revisionOf(state.holds))) {
      state.holds = state.landsFirst;
      state.landsFirst = null;
    }
    const held = await revisionOf(state.holds);
    const conflict = body.base !== held && (await revisionOf(body.tournament)) !== held;
    if (state.refuse || conflict) {
      state.down = state.downNext;
      state.downNext = false;
      return Response.json({ error: 'No' }, { status: state.refuse || 409 });
    }
    state.holds = body.tournament;
    if (state.lose) {
      state.lose = false;
      throw new TypeError('Failed to fetch');
    }
    return Response.json(await answer());
  };
  globalThis.fetch = (async (_url: string, init?: RequestInit) =>
    init?.method === 'PUT' ? put(JSON.parse(String(init.body))) : Response.json(await answer())) as typeof fetch;
  /** The console's copy, which a poll may move on. */
  const shown = { code: 'ABC', tournament: A, lastImportAt: 1000 } as unknown as Manage;
  const delivery = createDelivery(
    () => shown,
    async next => {
      shown.tournament = next.tournament;
    }
  );
  return { state, shown, delivery };
}

/** The linked file has not been saved again. */
const still = async () => null;

const conflicts = (sending: Promise<void>) =>
  assert.rejects(sending, (error: unknown) => (error as ApiError).status === 409);

test('a save whose answer was lost is followed by the file as it is now, never sent again in its place', async () => {
  const { state, delivery } = site();
  await delivery.send(named('one'), still);
  state.lose = true;
  await assert.rejects(delivery.send(named('two'), still));
  assert.equal(state.holds.info.name, 'two', 'the copy landed');
  await delivery.send(named('three'), still);
  assert.deepEqual(state.sent, ['one', 'two', 'three', 'three']);
  state.down = true;
  await assert.rejects(delivery.send(named('four'), still));
  await delivery.send(named('three'), still);
  assert.deepEqual(state.sent.slice(4), ['four', 'three'], 'TOM went back on a save that never landed');
  assert.equal(state.holds.info.name, 'three');
});

test('another device’s copy is a conflict, even one the console picked up after a send that failed', async () => {
  const { state, shown, delivery } = site();
  state.down = true;
  await assert.rejects(delivery.send(named('one'), still));
  state.holds = flipped(named('another device'));
  shown.tournament = state.holds;
  await conflicts(delivery.send(named('two'), still));
  assert.equal(state.holds.info.name, 'another device');
});

test('a second tab sending the same save with the timer moved on is no conflict', async () => {
  const { state, shown, delivery } = site();
  await delivery.send(named('one'), still);
  state.holds = timerOn(named('one'));
  await delivery.send(named('two'), still);
  assert.deepEqual(state.sent, ['one', 'two', 'two']);
  // Here the other tab has the new save in first, its timer moved on too.
  state.holds = timerOn(named('three'));
  await delivery.send(named('three'), still);
  assert.deepEqual(state.sent.slice(3), ['three'], 'which is left as it is');
  assert.deepEqual(shown.tournament, JSON.parse(JSON.stringify(state.holds)), 'and shown');
  // Here it sent a save this one missed, which the file keeps all of.
  state.holds = named('between');
  await delivery.send(named('four'), still);
  assert.equal(state.holds.info.name, 'four');
  // Here it sent one this tab missed, then the new save just as this one sends it again.
  state.holds = named('missed');
  state.landsFirst = timerOn(named('both'));
  await delivery.send(named('both'), still);
  assert.equal(state.holds.info.name, 'both');
  assert.equal(state.landsFirst, null);
  // TOM took something back while the site was asked: the next look sends that save, not this one.
  state.holds = named('missed again');
  const before = state.sent.length;
  await conflicts(delivery.send(named('taken back'), async () => ({})));
  assert.equal(state.sent.length, before + 1);
  // A save that says the same after all goes at once, not held back as one the site turned down.
  await delivery.send(named('taken back'), still);
  assert.equal(state.holds.info.name, 'taken back');
  await delivery.send(named('back'), still);
  assert.equal(state.holds.info.name, 'back');
  // The same when the second send never reached the site.
  state.holds = flipped(A);
  state.downNext = true;
  await assert.rejects(delivery.send({ ...flipped(A), info: named('cut off').info }, still), /reach the site/);
  await conflicts(delivery.send(named('lacking'), still));
  assert.deepEqual(state.holds, flipped(A));
  // And that save is checked for itself: what let this one follow on says nothing of it.
  state.holds = flipped(A);
  await conflicts(delivery.send({ ...flipped(A), info: named('kept').info }, async () => ({})));
  await conflicts(delivery.send(named('lacking'), still));
  assert.deepEqual(state.holds, flipped(A));
  state.holds = A;
  // Tables 1 and 2 paired again on the site, with nothing entered for them yet.
  const dropped = { ...A, players: A.players.map(p => ({ ...p, droppedAfter: 1 })) };
  const disqualified = { ...A, players: dropped.players.map(p => ({ ...p, disqualified: true as const })) };
  assert.equal(keepsAll(dropped, disqualified), false, 'a disqualification is more than a drop');
  for (const lost of [
    dropped,
    reseated(A),
    flipped(A),
    { ...A, players: [...A.players, { ...A.players[0]!, id: '999' }] }
  ]) {
    state.holds = lost;
    await conflicts(delivery.send(named('five'), still));
  }
});

test('a save that only moved TOM’s timer sends nothing', async () => {
  const { state, delivery } = site();
  await delivery.send(A, still);
  const later = parseTdf(
    FILE.replace(/<timeelapsed>\d+/, '<timeelapsed>9999').replace(/<timeleft>\d+/g, '<timeleft>7')
  );
  assert.notDeepEqual(later, A);
  await delivery.send(later, still);
  assert.equal(state.sent.length, 1);
  await delivery.send(later, null);
  assert.equal(state.sent.length, 2, 'an upload the organizer chose always goes');
});

test('a copy the site turned down waits, unless it changes or is asked for', async () => {
  const { state, delivery } = site();
  state.refuse = 413;
  await assert.rejects(delivery.send(named('big'), still), /No/);
  await assert.rejects(delivery.send(named('big'), still), /No/);
  assert.equal(state.sent.length, 1);
  await assert.rejects(delivery.send(named('bigger'), still), /No/);
  delivery.retry();
  await assert.rejects(delivery.send(named('bigger'), still), /No/);
  assert.deepEqual(state.sent, ['big', 'bigger', 'bigger']);
});

test('a link started over sends nothing more for the one before it', async () => {
  const { state, delivery } = site();
  await delivery.send(named('one'), still);
  state.holds = timerOn(named('one'));
  let release = () => {};
  state.hold = new Promise(resolve => {
    release = resolve;
  });
  const sending = delivery.send(named('two'), still);
  await delay(5);
  delivery.restart();
  release();
  await conflicts(sending);
  const first = delivery.send(named('three'), still);
  delivery.restart();
  await first;
  assert.deepEqual(state.sent, ['one', 'two'], 'not the refused copy again, nor one not yet on its way');
});

test('another event’s file is told by its sanction ID, when both have one', () => {
  const other = { ...A, info: { ...A.info, sanctionId: '99-99-999999' } };
  assert.equal(othersEvent(other, A), true);
  assert.equal(othersEvent(A, A), false);
  assert.equal(othersEvent({ ...A, info: { ...A.info, sanctionId: '' } }, A), false);
});
