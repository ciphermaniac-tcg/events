/**
 * A standalone (unsanctioned) event's .tdf, the only copy of it an organizer
 * without TOM can keep: read back, it has the same roster, rounds and results,
 * TOM can open it, and an event ended early still downloads, unfinalized.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { Command } from '../../shared/tournament/commands.ts';
import { emptyTournament } from '../../shared/tournament/create.ts';
import { parseTdf as parseRaw, writeTdf } from '../../shared/tournament/tdf.ts';
import { isGeneratedId, type Tournament } from '../../shared/tournament/types.ts';
import { tdfFilename, tdfText } from '../../src/lib/tournament/exportTdf.ts';
import { parseTdf } from '../../src/pages/tournaments/tdfReader.ts';
import { commandRunner, freshContext } from '../__utils__/commands.ts';

const run = commandRunner(freshContext(5, '10/10/2026 10:00:00'));

function reportAll(t: Tournament): Tournament {
  const round = t.pods[0]!.rounds.at(-1)!;
  return run(
    t,
    ...round.matches
      .filter(m => m.p2 !== null && m.outcome === 'pending')
      .map((m, i): Command => ({
        type: 'reportResult',
        pod: t.pods[0]!.category,
        round: round.number,
        ...m,
        outcome: i % 3 === 2 ? 'tie' : 'p1'
      }))
  );
}

const players: Command[] = Array.from({ length: 7 }, (_, i) => ({
  type: 'addPlayer',
  player: { firstName: `Player${i + 1}`, lastName: 'Local' }
}));
const roundOne = reportAll(
  run(emptyTournament({ name: 'Friday Night' }), ...players, { type: 'pairRound', pod: 'masters' })
);
const dropped = run(roundOne, { type: 'dropPlayer', id: roundOne.players[0]!.id });
const played = reportAll(run(dropped, { type: 'pairRound', pod: 'masters' }));

/** What the organizer needs back from the file: who played, and every round's tables and results. */
const record = (t: Tournament) => ({
  players: t.players
    .map(p => ({ id: p.id, name: `${p.firstName} ${p.lastName}`, droppedAfter: p.droppedAfter }))
    .sort((a, b) => a.id.localeCompare(b.id)),
  rounds: t.pods.flatMap(pod =>
    pod.rounds.map(round => ({
      number: round.number,
      kind: round.kind,
      matches: round.matches.map(({ table, p1, p2, outcome }) => ({ table, p1, p2, outcome }))
    }))
  )
});

test('a standalone event read back from its .tdf has its roster, rounds and results', () => {
  assert.ok(
    played.players.every(p => isGeneratedId(p.id)),
    'players without Player IDs'
  );
  const back = parseTdf(tdfText({ tournament: played, pending: [], finished: false }));
  assert.deepEqual(record(back), record(played));
  assert.equal(record(back).rounds.length, 2);
});

test('TOM can open the file: IDs it can read, birth dates, an organizer ID', () => {
  // TOM refuses the whole file over one ID past 2147483647 or a blank organizer ID, and leaves out
  // anyone without a birth date.
  const typed = run(played, {
    type: 'addPlayer',
    player: { id: '1234567', firstName: 'Typed', lastName: 'Id', birthDate: '02/27/1980' }
  });
  const file = tdfText({ tournament: typed, pending: [], finished: true });
  assert.match(file, /<standings>/);
  assert.match(file, / popid="0"/);
  const roster = [...file.matchAll(/<player userid="(\d+)">/g)].map(m => m[1]);
  assert.equal(new Set(roster).size, typed.players.length);
  const ids = [...file.matchAll(/ (?:userid|id)="(\d+)"/g)].map(m => Number(m[1]));
  assert.ok(
    ids.every(id => id <= 2_147_483_647),
    'IDs TOM can read'
  );
  assert.ok(
    ids.every(id => roster.includes(String(id))),
    'matches and standings name the roster'
  );
  assert.ok(
    roster.some(id => /^1\d{9}$/.test(id ?? '')),
    'stand-ins written'
  );
  assert.doesNotMatch(file, /<birthdate><\/birthdate>/);
  const back = parseTdf(file);
  assert.equal(back.players.find(p => p.firstName === 'Typed')?.birthDate, '02/27/1980');
  assert.ok(
    back.players.filter(p => p.firstName !== 'Typed').every(p => p.birthDate === ''),
    'no year stays none'
  );
  assert.deepEqual(record(back), record(typed));
});

test('a file that is not a download read back keeps a typed 10-digit ID', () => {
  const typed = run(played, {
    type: 'addPlayer',
    player: { id: '1234567890', firstName: 'Typed', lastName: 'Long', birthDate: '02/27/1980' }
  });
  assert.equal(parseRaw(writeTdf(typed)).players.at(-1)?.id, '1234567890');
});

test('an event ended with a table open downloads unfinalized, and one played out finalized', () => {
  const open = run(played, { type: 'pairRound', pod: 'masters' });
  const early = tdfText({ tournament: open, pending: [], finished: true });
  assert.doesNotMatch(early, /<standings>/);
  assert.deepEqual(record(parseTdf(early)), record(open));
  assert.match(tdfText({ tournament: played, pending: [], finished: true }), /<standings>/);
});

test('the file is named for the event and the version it is a copy of', () => {
  assert.equal(tdfFilename(played, 14), 'Friday Night v14.tdf');
  assert.equal(tdfFilename(played), 'Friday Night.tdf');
});
