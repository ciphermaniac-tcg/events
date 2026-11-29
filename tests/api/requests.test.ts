/**
 * Players' requests to staff end to end, against the real schema in SQLite.
 * What must hold: only the device that reports for a player asks for them;
 * a request is public by the player's public key without who answered it;
 * staff answer the request they saw, once, by name, and a confirmed drop
 * drops the player in the same write; the player can cancel only
 * before then; an ended event takes no requests.
 */

import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';

import * as manage from '../../functions/api/tournaments/[code]/manage.ts';
import * as requests from '../../functions/api/tournaments/[code]/requests.ts';
import { playerRequestChanges } from '../../functions/lib/tournaments/requests.ts';
import type { TournamentRow } from '../../functions/lib/tournaments/store.ts';
import { apiSuite, type Handler } from '../__utils__/apiCalls.ts';
import { at, eventCalls } from '../__utils__/eventCalls.ts';
import { FOUR_PLAYER_ROUNDS, singleElimination } from '../__utils__/singleElimination.ts';
import { sqliteD1 } from '../__utils__/sqliteD1.ts';
import { REQUEST_COOLDOWN_MS, TOO_SOON } from '../../shared/tournament/requests.ts';
import type { Tournament } from '../../shared/tournament/types.ts';
import type { PendingResult } from '../../shared/tournament/view.ts';

const { env, hit, signIn } = apiSuite();
const { newSwiss, send, addPlayers, settle, playerSays, view } = eventCalls(hit);

afterEach(() => mock.timers.reset());

/** The event's stored version: what a write bumps and a publish follows. */
const versionOf = async (code: string) => (await view(code)).version;

/** An event with four players, its organizer, and the first player's phone, which holds their reporting seat. */
async function eventWithPhone() {
  const owner = await signIn('Organizer', 'organizer');
  const code = await newSwiss(owner);
  await addPlayers(code, owner, 4);
  // Drops are asked for once play starts: before round 1 a drop is a removal.
  assert.equal((await send(code, owner, { type: 'pairRound', pod: 'masters' })).status, 200);
  const popId = '900';
  const device = 'phone-900';
  const said = await playerSays(code, { popId, device });
  assert.equal(said.json.reporter, true);
  const reportToken = said.json.reportToken as string;
  const ask = (body: Record<string, unknown>) => playerSays(code, { popId, device, reportToken, ...body });
  const answer = (body: Record<string, unknown>) =>
    hit(requests.onRequestPut as Handler, '/requests', at(code), { method: 'PUT', cookie: owner, body });
  /** The player's request of `kind` as the public copy has it. */
  const shown = async (kind: string) => (await view(code)).requests?.find(request => request.kind === kind);
  const droppedAfter = async () =>
    (await view(code)).tournament.players.find(player => player.firstName === 'Player' && player.lastName === '0')
      ?.droppedAfter;
  return { owner, code, popId, ask, answer, shown, droppedAfter };
}

test('the reporting device asks to drop, publicly by key, and staff confirm it by name and ID', async () => {
  const { owner, code, popId, ask, answer, shown, droppedAfter } = await eventWithPhone();
  const asked = await ask({ request: 'drop' });
  assert.equal(asked.status, 200, JSON.stringify(asked.json));
  const key = asked.json.key as string;
  const open = await shown('drop');
  assert.deepEqual([open?.player, open?.status], [key, 'open']);
  const stranger = await playerSays(code, { popId, device: 'someone-else', request: 'drop' });
  assert.equal(stranger.status, 403, 'another device cannot ask for the player');
  assert.equal((await answer({ id: open?.id, status: 'done' })).status, 400, 'done answers nothing now');
  assert.equal((await answer({ id: 'unknown', status: 'accepted' })).status, 400);
  const before = await versionOf(code);
  const confirmed = await answer({ id: open?.id, status: 'accepted' });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
  assert.deepEqual(
    confirmed.json.requests.map(({ player, status, by }: Record<string, unknown>) => ({ player, status, by })),
    [{ player: popId, status: 'accepted', by: 'organizer' }]
  );
  assert.equal(await versionOf(code), before + 1, 'the drop and its answer are one write');
  assert.equal(await droppedAfter(), 1, 'confirming the drop dropped the player');
  assert.equal((await shown('drop'))?.by, undefined, 'the public copy does not name staff');
  assert.equal((await answer({ id: open?.id, status: 'declined' })).status, 400, 'answered once');
  const managed = await hit(manage.onRequestGet as Handler, '/manage', at(code), { cookie: owner });
  assert.equal(managed.json.requests[0].by, 'organizer');
});

test('a confirmation from a stale console does not drop a player who cancelled and asked again', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-18T17:00:00Z') });
  const { code, ask, answer, shown, droppedAfter } = await eventWithPhone();
  await ask({ request: 'drop' });
  const seen = await shown('drop');
  assert.equal((await ask({ request: 'drop', cancel: true })).status, 200);
  const before = await versionOf(code);
  const stale = await answer({ id: seen?.id, status: 'accepted' });
  assert.equal(stale.status, 400);
  assert.equal(await droppedAfter(), null, 'nothing dropped');
  assert.equal(await versionOf(code), before, 'nothing written');
  mock.timers.tick(REQUEST_COOLDOWN_MS);
  assert.equal((await ask({ request: 'drop' })).status, 200);
  const again = await shown('drop');
  assert.notEqual(again?.id, seen?.id, 'a new request has a new ID');
  assert.equal((await answer({ id: seen?.id, status: 'accepted' })).status, 400, 'the old answer still misses');
  assert.equal(await droppedAfter(), null);
  assert.equal((await answer({ id: again?.id, status: 'accepted' })).status, 200);
  assert.equal(await droppedAfter(), 1);
});

test('asking again for an open request writes nothing, and cancelling then asking waits for the cooldown', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-18T17:00:00Z') });
  const { code, ask } = await eventWithPhone();
  await ask({ request: 'drop' });
  const version = await versionOf(code);
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await ask({ request: 'drop' })).status, 200);
  }
  assert.equal(await versionOf(code), version, 'repeats change nothing');
  const cancelled = await ask({ request: 'drop', cancel: true });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.view.requests[0].status, 'cancelled');
  const soon = await ask({ request: 'drop' });
  assert.equal(soon.status, 429);
  assert.equal(soon.json.error, TOO_SOON);
  mock.timers.tick(REQUEST_COOLDOWN_MS - 1);
  assert.equal((await ask({ request: 'drop' })).status, 429);
  mock.timers.tick(1);
  assert.equal((await ask({ request: 'drop' })).status, 200);
});

test('a player cancels only an unanswered request, and asks again at once after an answer', async () => {
  const { ask, answer, shown } = await eventWithPhone();
  await ask({ request: 'drop' });
  assert.equal((await answer({ id: (await shown('drop'))?.id, status: 'declined' })).status, 200);
  assert.equal((await ask({ request: 'drop', cancel: true })).status, 400);
  const again = await ask({ request: 'drop' });
  assert.equal(again.status, 200);
  assert.equal(again.json.view.requests[0].status, 'open');
  assert.equal((await ask({ request: 'judge' })).status, 400);
  assert.equal((await ask({ request: 'staff' })).status, 400, 'players call staff over in the room');
});

test('a dropped player or an ended event takes no drop request', async () => {
  const { owner, code, popId, ask } = await eventWithPhone();
  assert.equal((await send(code, owner, { type: 'dropPlayer', id: popId })).status, 200);
  const out = await ask({ request: 'drop' });
  assert.equal(out.status, 400);
  assert.match(out.json.error, /already out/);
  await settle(code, owner, { finished: true });
  assert.equal((await ask({ request: 'drop' })).status, 400);
});

test('only staff answer requests', async () => {
  const { code, ask, shown } = await eventWithPhone();
  await ask({ request: 'drop' });
  const player = await signIn('Player', null);
  const refused = await hit(requests.onRequestPut as Handler, '/requests', at(code), {
    method: 'PUT',
    cookie: player,
    body: { id: (await shown('drop'))?.id, status: 'accepted' }
  });
  assert.equal(refused.status, 403);
});

test('a request stored before requests had IDs stays answerable, and keeps its ID once written', async () => {
  const { code, ask, answer, shown, droppedAfter } = await eventWithPhone();
  await ask({ request: 'drop' });
  const db = (env.TOURNAMENT_DB as ReturnType<typeof sqliteD1>).raw;
  const stored = () =>
    JSON.parse(
      (db.prepare('SELECT requests FROM tournaments WHERE code = ?').get(code) as { requests: string }).requests
    ) as {
      id?: string;
      at: number;
    }[];
  // As c9bcd32 found them: the same request, stored with no ID.
  const legacy = stored().map(({ id: _id, ...request }) => request);
  db.prepare('UPDATE tournaments SET requests = ? WHERE code = ?').run(JSON.stringify(legacy), code);
  const read = await shown('drop');
  assert.equal(read?.id, `legacy:900:drop:${legacy[0]?.at}`, 'an ID from what the request holds');
  assert.equal((await shown('drop'))?.id, read?.id, 'the same on every read');
  const version = await versionOf(code);
  assert.equal((await ask({ request: 'drop' })).status, 200);
  assert.equal(await versionOf(code), version, 'asking again while it is open still writes nothing');
  assert.equal((await shown('drop'))?.id, read?.id);
  const confirmed = await answer({ id: read?.id, status: 'accepted' });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
  assert.notEqual(await droppedAfter(), null);
  assert.equal(stored()[0]?.id, read?.id, 'the answer wrote the ID with it');
});

test('staff answer only with an answer some request takes', async () => {
  const { ask, answer, shown } = await eventWithPhone();
  await ask({ request: 'drop' });
  const id = (await shown('drop'))?.id;
  for (const status of ['open', 'cancelled', 'maybe', 1, null]) {
    const refused = await answer({ id, status });
    assert.deepEqual([refused.status, refused.json.error], [400, 'Not an answer to a request'], String(status));
  }
  assert.equal((await answer({ id, status: 'done' })).status, 400, 'a drop is confirmed or declined, not done');
  assert.equal((await answer({ id, status: 'declined' })).status, 200);
});

test('a player out of a single-elimination event takes no drop request; one still in can ask', () => {
  const row = {
    settings: { finished: false },
    requests: [],
    pending: [],
    tournament: singleElimination(4, FOUR_PLAYER_ROUNDS)
  };
  const ask = (player: string) =>
    playerRequestChanges(row as unknown as TournamentRow, { id: 'r1', player, kind: 'drop', cancel: false, at: 0 });
  assert.match(String(ask('1000004')), /already out/, 'lost round 1');
  assert.equal(typeof ask('1000001'), 'object');
});

test('a semifinal loser with the match for third to play can still ask to drop; once it is played, not', () => {
  const ask = (rounds: [string, string | null][][], third: 'p1' | 'pending' | null) => {
    const tournament = singleElimination(4, rounds);
    const pod = tournament.pods[0]!;
    pod.playoff3rd4th = true;
    const final = pod.rounds[1];
    if (final && third) {
      final.matches.push({ table: 2, p1: '1000004', p2: '1000002', outcome: third, timestamp: '' });
    }
    const row = { settings: { finished: false }, requests: [], pending: [], tournament };
    return playerRequestChanges(row as unknown as TournamentRow, {
      id: 'r1',
      player: '1000004',
      kind: 'drop',
      cancel: false,
      at: 0
    });
  };
  assert.equal(typeof ask(FOUR_PLAYER_ROUNDS.slice(0, 1), null), 'object', 'before the final round');
  assert.equal(typeof ask(FOUR_PLAYER_ROUNDS, 'pending'), 'object', 'the match for third open');
  assert.match(String(ask(FOUR_PLAYER_ROUNDS, 'p1')), /already out/, 'the match for third played');
});

test('a semifinal loser with no match for third left to play is out, and so is one whose loss was entered on the site', () => {
  const ask = (tournament: Tournament, pending: PendingResult[] = []) =>
    playerRequestChanges(
      { settings: { finished: false }, requests: [], pending, tournament } as unknown as TournamentRow,
      {
        id: 'r1',
        player: '1000004',
        kind: 'drop',
        cancel: false,
        at: 0
      }
    );
  // The final paired without one, as TOM pairs it once the other semifinal loser has dropped.
  const noThird = singleElimination(4, FOUR_PLAYER_ROUNDS);
  noThird.pods[0]!.playoff3rd4th = true;
  assert.match(String(ask(noThird)), /already out/);
  const semifinals = singleElimination(4, FOUR_PLAYER_ROUNDS.slice(0, 1));
  const [match] = semifinals.pods[0]!.rounds[0]!.matches;
  match!.outcome = 'pending';
  assert.equal(typeof ask(semifinals), 'object', 'still playing their semifinal');
  const entered = { pod: 'mixed' as const, round: 1, ...match!, outcome: 'p1' as const, at: 0 };
  assert.match(String(ask(semifinals, [entered])), /already out/, 'their loss entered on the site');
});

test('at three players, the round-1 loser beside the bye is out at once: there is no semifinal pair to play for third', () => {
  const tournament = singleElimination(3, [
    [
      ['1000001', null],
      ['1000002', '1000003']
    ]
  ]);
  tournament.pods[0]!.playoff3rd4th = true;
  const row = { settings: { finished: false }, requests: [], pending: [], tournament } as unknown as TournamentRow;
  const ask = playerRequestChanges(row, { id: 'r1', player: '1000003', kind: 'drop', cancel: false, at: 0 });
  assert.match(String(ask), /already out/);
});
