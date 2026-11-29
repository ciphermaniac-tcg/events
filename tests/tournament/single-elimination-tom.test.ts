/**
 * Single-elimination events as TOM 1.86 saved them (the conformance
 * archive): the site reads their end the way TOM does.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { knockedOut } from '../../shared/tournament/rounds.ts';
import { bracketMatches } from '../../shared/tournament/standings.ts';
import { parseTdf, savedOrder, writeTdf } from '../../shared/tournament/tdf.ts';
import type { Tournament } from '../../shared/tournament/types.ts';
import { DEFAULT_SETTINGS, type PendingResult } from '../../shared/tournament/view.ts';
import { publicViewOf } from '../../functions/lib/tournaments/access.ts';
import { creditedWinner, winnersOf, winWrites } from '../../functions/lib/tournaments/winWrites.ts';
import type { D1Like } from '../../functions/lib/types.ts';
import { tdfText } from '../../src/lib/tournament/exportTdf.ts';
import { finalResults, podStandings } from '../../src/lib/tournament/present.ts';
import { endGaps } from '../../src/lib/tournament/staff.ts';
import { REGRESSIONS } from './conformance-bulk-regression-list.ts';
import { fixtureBytes, type FixtureScenario, loadRegression, loadScenarios } from './conformance-fixtures.ts';
import { completed, context, generatedEvent, operated } from './conformance-generated.ts';

const scenarios = loadScenarios();
const FIRST = /<player\b(?=[^>]*\bplace="1")[^>]*\bid="([^"]*)"/;

/** The copy the site publishes of an event, built by the server as it publishes it (see publicViewOf). */
const published = (tournament: Tournament, pending: PendingResult[] = []) =>
  publicViewOf({
    code: 'TOMSEE',
    ownerId: 'owner',
    mode: 'tom',
    tournament,
    pending,
    reports: [],
    requests: [],
    settings: { ...DEFAULT_SETTINGS, finished: true },
    keys: Object.fromEntries(tournament.players.map(p => [p.id, p.id])),
    decks: {},
    checkins: {},
    inferredDecks: {},
    staffToken: '',
    version: 1,
    updatedAt: 0,
    storeId: null,
    communityDay: null
  }).tournament;

/** Every type-1 checkpoint TOM finalized (root stage 5) after a round, across the archive and the bulk regressions. */
function finalizedFiles(): { where: string; xml: string; tournament: Tournament }[] {
  const regressions = Object.entries(REGRESSIONS).map(([id, { sha256 }]) => loadRegression(id, sha256));
  return [...scenarios, ...regressions].flatMap(scenario =>
    scenario.operations.flatMap(operation => {
      const xml = fixtureBytes(scenario, operation).toString('utf8');
      const where = `${scenario.id}/${operation.fixture}`;
      const tournament = /<tournament\b(?=[^>]*\btype="1")(?=[^>]*\bstage="5")/.test(xml) ? parseTdf(xml) : null;
      // A file TOM finalized with no round played is no bracket.
      return tournament?.pods[0]?.rounds.length ? [{ where, xml, tournament }] : [];
    })
  );
}

/** One checkpoint TOM saved, read as the site reads an upload. */
function read(scenario: FixtureScenario, fixture: string) {
  const operation = scenario.operations.find(op => op.fixture === fixture)!;
  return parseTdf(fixtureBytes(scenario, operation).toString('utf8'));
}

const saved = (id: string, fixture: string) =>
  read(
    scenarios.find(s => s.id === id)!,
    fixture
  );

test('a bracket short of its scheduled final is an early end, whoever won its lone match', () => {
  // Nine registered schedule four rounds; a late entrant's forced loss leaves round 3 one match.
  const tournament = saved('v14a-elimination-forced-loss-entrant-unfinished', '0018-view-records.tdf');
  assert.deepEqual(endGaps({ tournament, pending: [], mode: 'tom', settings: DEFAULT_SETTINGS }), [
    { where: null, detail: 'Next: Pair the final' }
  ]);
});

test('every type-1 event TOM finalized is decided: no early end, and the page names the winner the index credits', () => {
  const files = finalizedFiles();
  for (const { where, xml, tournament } of files) {
    const [winner] = winnersOf(tournament);
    assert.deepEqual(endGaps({ tournament, pending: [], mode: 'tom', settings: DEFAULT_SETTINGS }), [], where);
    assert.equal(finalResults(published(tournament), () => 'masters')[0]?.winner.playerId, winner, where);
    assert.equal(winner, FIRST.exec(xml)?.[1] ?? winner, `${where}: TOM's first place`);
  }
  assert.ok(files.length >= 70, `${files.length} finalized files`);
});

test('a final repeated after its round by the match for third alone is still the final, still open', () => {
  const tournament = saved('v19-elimination-pending-final-playoff-only', '0011-probe-pair.tdf');
  const [third] = tournament.pods[0]!.rounds[2]!.matches;
  const pending = [{ pod: 'mixed' as const, round: 3, ...third!, outcome: 'p1' as const, at: 0 }];
  assert.deepEqual(endGaps({ tournament, pending, mode: 'tom', settings: DEFAULT_SETTINGS }), [
    { where: null, detail: 'Final: 1 match open' }
  ]);
  assert.deepEqual(
    finalResults(tournament, () => 'masters', pending),
    []
  );
});

test('TOM’s ranking refusing a third-place comparison stops neither the end nor the download', () => {
  const regression = loadRegression('s2-depart-loser-306450', REGRESSIONS['s2-depart-loser-306450']!.sha256);
  const entrant = scenarios.find(s => s.id === 'v14a-elimination-entrant-byes-to-end-third-place')!;
  const decided: [FixtureScenario, string, string][] = [
    [regression, '0010-record-results.tdf', '1000003'],
    [regression, '0011-view-standings.tdf', '1000003'],
    ...['0022-record-results.tdf', '0023-view-standings.tdf', '0024-reload.tdf', '0025-probe-finish.tdf'].map(
      (fixture): [FixtureScenario, string, string] => [entrant, fixture, '1000013']
    )
  ];
  const binds: unknown[][] = [];
  const db = { prepare: () => ({ bind: (...values: unknown[]) => binds.push(values) }) } as unknown as D1Like;
  for (const [scenario, fixture, champion] of decided) {
    const tournament = read(scenario, fixture);
    const row = { code: 'TOMEND', version: 1, tournament, pending: [], settings: { finished: false } };
    winWrites(db, row, { ...row, settings: { finished: true } });
    assert.deepEqual(binds.at(-1)?.[3], JSON.stringify([champion]), fixture);
    assert.doesNotMatch(tdfText({ tournament, pending: [], finished: true }), /<tournament[^>]*stage="5"/, fixture);
  }
});

test('the losers of semifinals played beside a bye stay in for the match for third, before it is paired and while it is open', () => {
  for (const fixture of ['0015-view-records.tdf', '0016-pair.tdf']) {
    const tournament = saved('v14a-random-elimination-return', fixture);
    const out = knockedOut(tournament.pods[0]!);
    assert.deepEqual([out.has('1000001'), out.has('1000003')], [false, false], fixture);
  }
});

test('a file TOM finalized downloads with its stage and the standings TOM saved', () => {
  const tournament = saved('elimination-only', '0023-finish.tdf');
  const flat = (xml: string) => xml.replace(/\s+/g, '');
  const standings = flat(tournament.passthrough!.standings!.xml);
  for (const finished of [true, false]) {
    const text = tdfText({ tournament, pending: [], finished });
    assert.match(text, /<tournament type="1" stage="5"/);
    assert.ok(flat(text).includes(standings));
  }
});

test('the standings lead with the deepest finish, TOM’s saved order within each, and never interleave a finish', () => {
  for (const { where, tournament } of finalizedFiles()) {
    const order = savedOrder(tournament);
    if (!order) {
      continue;
    }
    const [table] = podStandings(published(tournament), tournament.pods[0]!, () => 'masters');
    const finishes = table!.rows.map(row => table!.finish!.get(row.playerId)!);
    const runs = finishes.filter((finish, i) => finish !== finishes[i - 1]);
    assert.deepEqual(runs, [...new Set(finishes)], `${where}: ${finishes.join(', ')}`);
    for (const finish of runs) {
      const ids = table!.rows.filter(row => table!.finish!.get(row.playerId) === finish).map(row => row.playerId);
      assert.deepEqual(
        ids,
        order.filter(id => ids.includes(id)),
        `${where}: ${finish}`
      );
    }
  }
});

test('standings read without TOM’s third-place comparison, which refuses some TOM states', () => {
  const regression = (id: string) => loadRegression(id, REGRESSIONS[id]!.sha256);
  const checkpoints: [FixtureScenario, string][] = [
    [regression('s2-depart-loser-306450'), '0010-record-results.tdf'],
    [regression('s2-depart-loser-306450'), '0011-view-standings.tdf'],
    [regression('s2-depart-loser-306450'), '0012-finish.tdf'],
    [regression('by1-degenerate-01580'), '0005-late-entry.tdf'],
    [scenarios.find(s => s.id === 'v14a-elimination-entrant-byes-to-end-third-place')!, '0012-record-results.tdf'],
    [scenarios.find(s => s.id === 'v14a-elimination-entrant-final-third-place-fails')!, '0012-record-results.tdf'],
    [scenarios.find(s => s.id === 'v17-elimination-third-place-bye-finalist-departed-candidate')!, '0014-drop.tdf']
  ];
  for (const [scenario, fixture] of checkpoints) {
    const tournament = read(scenario, fixture);
    for (const copy of [tournament, published(tournament)]) {
      const [table] = podStandings(copy, copy.pods[0]!, () => 'masters');
      assert.equal(table!.rows.length, copy.pods[0]!.playerIds.length, `${scenario.id}/${fixture}`);
    }
  }
  // TOM finished this one with a bye beside its final: its champion is TOM's first place.
  const finish = read(regression('s2-depart-loser-306450'), '0012-finish.tdf');
  assert.equal(finalResults(published(finish), () => 'masters')[0]?.winner.playerId, '1000003');
});

test('the page and its Winner name the player the winners index credits, whatever the bracket recorded', () => {
  // Both finalists disqualified after a played-out final: TOM's ranking credits the match for third's winner.
  const ctx = context(1);
  let generated = operated(generatedEvent(8, ctx, { type: 1, thirdPlace: true }), { type: 'start' }, ctx);
  for (let round = 0; round < 2; round += 1) {
    generated = operated(operated(completed(generated, ctx), { type: 'viewRecords' }, ctx), { type: 'pair' }, ctx);
  }
  generated = completed(generated, ctx);
  const [final] = bracketMatches(generated.pods[0]!, generated.pods[0]!.rounds.at(-1)!);
  for (const id of [final!.p2, final!.p1]) {
    generated = operated(generated, { type: 'drop', id: id!, disqualified: true, timestamp: ctx.localTime }, ctx);
  }
  // A late entrant's byes into the final, which they win on the site before TOM has it.
  const late = saved('v10-elimination-unpaired-entrant', '0021-start-round.tdf');
  const [match] = late.pods[0]!.rounds[3]!.matches;
  const entered = [{ pod: 'mixed' as const, round: 4, ...match!, outcome: 'p1' as const, at: 0 }];
  const dropped = read(loadRegression('bx4-returns-52260', REGRESSIONS['bx4-returns-52260']!.sha256), '0023-drop.tdf');
  for (const [where, tournament, pending, expected] of [
    ['disqualified finalists', parseTdf(writeTdf(generated, { now: ctx.now })), [], '5'],
    ['late entrant', late, entered, '1000005'],
    ['bx4-returns-52260/0023-drop', dropped, [], '1000001']
  ] as const) {
    const credited = creditedWinner(tournament, pending);
    const copy = published(tournament, [...pending]);
    const [table] = podStandings(copy, copy.pods[0]!, () => 'masters', pending);
    const winnerRow = table!.rows.find(row => table!.finish!.get(row.playerId) === 'Winner');
    assert.equal(credited, expected, where);
    assert.equal(finalResults(copy, () => 'masters', pending)[0]?.winner.playerId, credited, where);
    assert.equal(winnerRow?.playerId, credited, where);
  }
});

test('a result entered on an earlier round leaves the open final the final, never a bye beside it', () => {
  const reopened = read(loadRegression('by2-reopen-08308', REGRESSIONS['by2-reopen-08308']!.sha256), '0028-pair.tdf');
  const pending = reopened.pods[0]!.rounds[0]!.matches.filter(match => match.p2 !== null)
    .slice(0, 1)
    .map(match => ({ pod: 'mixed' as const, round: 1, ...match, outcome: 'p1' as const, at: 0 }));
  assert.equal(creditedWinner(reopened, pending), undefined);
  assert.deepEqual(
    finalResults(published(reopened, pending), () => 'masters', pending),
    []
  );
});
