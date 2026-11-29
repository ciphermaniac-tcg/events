/**
 * A single-elimination event (TOM's root type 1) as the site reads it: one
 * bracket, over once its scheduled final has a winner and not before.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { winWrites } from '../../functions/lib/tournaments/winWrites.ts';
import type { D1Like } from '../../functions/lib/types.ts';
import type { Command } from '../../shared/tournament/commands.ts';
import { emptyTournament } from '../../shared/tournament/create.ts';
import { firstPlaces } from '../../shared/tournament/tdf.ts';
import { DEFAULT_SETTINGS } from '../../shared/tournament/view.ts';
import { tdfText } from '../../src/lib/tournament/exportTdf.ts';
import { finalResults } from '../../src/lib/tournament/present.ts';
import { endGaps } from '../../src/lib/tournament/staff.ts';
import { commandRunner, freshContext } from '../__utils__/commands.ts';
import { FOUR_PLAYER_ROUNDS, singleElimination } from '../__utils__/singleElimination.ts';

const semifinals = singleElimination(4, FOUR_PLAYER_ROUNDS.slice(0, 1));
const final = singleElimination(4, FOUR_PLAYER_ROUNDS);
const masters = () => 'masters' as const;

test('ending between bracket rounds is an early end that names the next stage', () => {
  const ending = (tournament: typeof final) => ({
    tournament,
    pending: [],
    mode: 'tom' as const,
    settings: DEFAULT_SETTINGS
  });
  assert.deepEqual(endGaps(ending(semifinals)), [{ where: null, detail: 'Next: Pair the final' }]);
  assert.deepEqual(endGaps(ending(final)), []);
});

test('an early end downloads in progress, and a played-out bracket finalized', () => {
  const early = tdfText({ tournament: semifinals, pending: [], finished: true });
  assert.doesNotMatch(early, /<standings>|stage="5"/);
  assert.match(
    tdfText({ tournament: final, pending: [], finished: true }),
    /<tournament type="1" stage="5"[^]*<standings>/
  );
});

test('a final entered on the site and not yet in TOM ends the event as played out', () => {
  const open = structuredClone(final);
  const [match] = open.pods[0]!.rounds[1]!.matches;
  match!.outcome = 'pending';
  const entered = { pod: 'mixed' as const, round: 2, ...match!, outcome: 'p1' as const, at: 0 };
  const ending = { tournament: open, mode: 'tom' as const, settings: DEFAULT_SETTINGS };
  assert.deepEqual(endGaps({ ...ending, pending: [entered] }), []);
  assert.deepEqual(endGaps({ ...ending, pending: [] }), [{ where: null, detail: 'Final: 1 match open' }]);
});

test('an event TOM declares single elimination, ended before round 1, downloads unfinalized', () => {
  const registered = singleElimination(4, []);
  assert.doesNotMatch(tdfText({ tournament: registered, pending: [], finished: true }), /<standings>|stage="5"/);
});

test('a bye beside the scheduled final leaves its one match the final', () => {
  const tournament = singleElimination(4, [
    FOUR_PLAYER_ROUNDS[0]!,
    [
      ['1000002', null],
      ['1000001', '1000003']
    ]
  ]);
  const ending = { tournament, pending: [], mode: 'tom' as const, settings: DEFAULT_SETTINGS };
  assert.deepEqual(endGaps(ending), []);
  assert.equal(finalResults(tournament, masters)[0]?.winner.playerId, '1000001');
});

test('a Swiss event’s summary waits for TOM, as its standings do, whatever is entered on the site', () => {
  const players: Command[] = ['1', '2', '3', '4'].map(n => ({
    type: 'addPlayer',
    player: { firstName: 'Fake', lastName: n }
  }));
  const run = commandRunner(freshContext(1, '10/10/2026 10:00:00'));
  const swiss = run(emptyTournament({ name: 'Swiss' }), ...players, { type: 'pairRound', pod: 'masters' });
  const [match] = swiss.pods[0]!.rounds[0]!.matches;
  const entered = { pod: 'masters' as const, round: 1, ...match!, outcome: 'p2' as const, at: 0 };
  const winner = (pending: (typeof entered)[]) => finalResults(swiss, masters, pending)[0]?.winner.playerId;
  assert.equal(winner([entered]), winner([]));
  const binds: unknown[][] = [];
  const db = { prepare: () => ({ bind: (...values: unknown[]) => binds.push(values) }) } as unknown as D1Like;
  const row = { code: 'SWISS1', version: 1, tournament: swiss, pending: [entered], settings: { finished: false } };
  winWrites(db, row, { ...row, settings: { finished: true } });
  assert.equal(binds.at(-1)?.[3], JSON.stringify(firstPlaces(swiss)), 'the winners index too');
});

test('an early end names no winner', () => {
  assert.deepEqual(finalResults(semifinals, masters), []);
  assert.deepEqual(
    finalResults(final, masters).map(result => result.winner.playerId),
    ['1000001']
  );
});
