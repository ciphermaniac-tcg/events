/**
 * Single-elimination events as TOM 1.86 saved them (the conformance
 * archive): the site reads their end the way TOM does.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { knockedOut } from '../../shared/tournament/rounds.ts';
import { firstPlaces, parseTdf } from '../../shared/tournament/tdf.ts';
import { DEFAULT_SETTINGS } from '../../shared/tournament/view.ts';
import { winWrites } from '../../functions/lib/tournaments/winWrites.ts';
import type { D1Like } from '../../functions/lib/types.ts';
import { tdfText } from '../../src/lib/tournament/exportTdf.ts';
import { finalResults } from '../../src/lib/tournament/present.ts';
import { endGaps } from '../../src/lib/tournament/staff.ts';
import { REGRESSIONS } from './conformance-bulk-regression-list.ts';
import { fixtureBytes, type FixtureScenario, loadRegression, loadScenarios } from './conformance-fixtures.ts';

const scenarios = loadScenarios();
const FIRST = /<player\b(?=[^>]*\bplace="1")[^>]*\bid="([^"]*)"/;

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

test('every type-1 event TOM finalized is decided: no early end, and its indexed winner is TOM’s first place', () => {
  const regressions = Object.entries(REGRESSIONS).map(([id, { sha256 }]) => loadRegression(id, sha256));
  let finalized = 0;
  for (const scenario of [...scenarios, ...regressions]) {
    for (const operation of scenario.operations) {
      const xml = fixtureBytes(scenario, operation).toString('utf8');
      const first = /<tournament[^>]*type="1"/.test(xml) && FIRST.exec(xml)?.[1];
      if (!first) {
        continue;
      }
      finalized += 1;
      const tournament = parseTdf(xml);
      const where = `${scenario.id}/${operation.fixture}`;
      assert.deepEqual(endGaps({ tournament, pending: [], mode: 'tom', settings: DEFAULT_SETTINGS }), [], where);
      assert.equal(firstPlaces(tournament)[0], first, where);
    }
  }
  assert.ok(finalized >= 60, `${finalized} finalized files`);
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
