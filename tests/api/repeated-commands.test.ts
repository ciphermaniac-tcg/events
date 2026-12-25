/**
 * A command sent again because its answer was lost takes effect once: the
 * repeat is answered with the event as it stands, and writes nothing.
 */

import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import type { TournamentEnv } from '../../functions/lib/auth/env.ts';
import { loadTournament } from '../../functions/lib/tournaments/store.ts';
import type { Match } from '../../shared/tournament/types.ts';
import { apiCalls } from '../__utils__/apiCalls.ts';
import { eventCalls } from '../__utils__/eventCalls.ts';
import { sqliteD1 } from '../__utils__/sqliteD1.ts';

let env: TournamentEnv;
const { hit, signIn } = apiCalls(() => env);
const { newSwiss, addPlayers, send } = eventCalls(hit);

beforeEach(() => {
  env = { TOURNAMENT_DB: sqliteD1('tournaments.sql'), DEV_LOGIN: 'true' };
});

const rowOf = async (code: string) => (await loadTournament(env.TOURNAMENT_DB!, code))!;
const pair = (after?: number) => ({ type: 'pairRound', pod: 'masters', ...(after === undefined ? {} : { after }) });

async function pairedEvent() {
  const owner = await signIn('Organizer', 'organizer');
  const code = await newSwiss(owner);
  await addPlayers(code, owner, 4);
  assert.equal((await send(code, owner, pair(0))).status, 200);
  const matches = async (): Promise<Match[]> => (await rowOf(code)).tournament.pods[0]!.rounds.at(-1)!.matches;
  const result = ({ table, p1, p2 }: Match, round: number, outcome: string, expected = 'pending') => ({
    type: 'reportResult',
    pod: 'masters',
    ...{ round, table, p1, p2, outcome, expected }
  });
  const finish = async (round: number) => {
    for (const match of await matches()) {
      assert.equal((await send(code, owner, result(match, round, 'p1'))).status, 200);
    }
  };
  return { owner, code, matches, result, finish };
}

test('a pairing repeated while its round plays, or once it is over, pairs no other round', async () => {
  const { owner, code, finish } = await pairedEvent();
  const before = await rowOf(code);
  const playing = await send(code, owner, pair(0));
  assert.deepEqual([playing.status, playing.json.version], [200, before.version], 'answered, and nothing written');
  await finish(1);
  const over = await send(code, owner, pair(0));
  assert.equal(over.status, 200);
  assert.equal((await rowOf(code)).tournament.pods[0]!.rounds.length, 1, 'round 2 was never asked for');
  assert.equal((await send(code, owner, pair(1))).status, 200);
  assert.equal((await rowOf(code)).tournament.pods[0]!.rounds.length, 2);
  await finish(2);
  const older = await send(code, owner, pair());
  assert.equal(older.json.tournament.pods[0].rounds.length, 3, 'a console that names no round pairs as before');
});

test('round 1 asked for again from a pod that starting split is answered, and pairs nothing', async () => {
  const { owner, code } = await pairedEvent();
  const before = await rowOf(code);
  // As a console still showing Juniors and Seniors together sends it, once they have a pod each.
  const again = await send(code, owner, { type: 'pairRound', pod: 'junior-senior', after: 0 });
  assert.deepEqual([again.status, again.json.version], [200, before.version]);
  assert.equal((await send(code, owner, { type: 'pairRound', pod: 'junior-senior', after: 1 })).status, 400);
  assert.equal((await send(code, owner, pair(-1))).status, 400, 'no round comes before the first');
});

test('a pairing asked from a round deleted since is refused', async () => {
  const { owner, code, finish } = await pairedEvent();
  await finish(1);
  const refused = await send(code, owner, pair(2));
  assert.deepEqual(
    [refused.status, refused.json.error],
    [400, 'The event changed since you looked. Look again and try once more.']
  );
});

test('a result repeated after it landed is answered without a write, and another result is still refused', async () => {
  const { owner, code, matches, result } = await pairedEvent();
  const [match] = await matches();
  const first = await send(code, owner, result(match!, 1, 'p1'));
  const again = await send(code, owner, result(match!, 1, 'p1'));
  assert.deepEqual([again.status, again.json.version], [200, first.json.version]);
  assert.equal((await send(code, owner, result(match!, 1, 'p2'))).status, 400);
});

test('a list of results is taken whole in one write, or not at all', async () => {
  const { owner, code, matches, result } = await pairedEvent();
  const [a, b] = (await matches()) as [Match, Match];
  const outcomes = async () => (await matches()).map(match => match.outcome);
  const before = await rowOf(code);
  const stale = await send(code, owner, [result(a, 1, 'p1'), result(b, 1, 'p2', 'p1')]);
  assert.equal(stale.status, 400);
  assert.deepEqual([await outcomes(), (await rowOf(code)).version], [['pending', 'pending'], before.version]);
  const list = [result(a, 1, 'p1'), result(b, 1, 'p2')];
  const taken = await send(code, owner, list);
  assert.deepEqual([taken.status, taken.json.version, await outcomes()], [200, before.version + 1, ['p1', 'p2']]);
  assert.equal((await send(code, owner, list)).json.version, before.version + 1, 'a repeat writes nothing');
  assert.equal((await send(code, owner, [result(a, 1, 'p1'), pair(1)])).status, 400, 'only results go in a list');
});
