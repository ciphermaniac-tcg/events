/**
 * A player's writes over a bad signal: ones that arrive late, or land with
 * their answer lost and are sent again. What must hold: a report counts only
 * for the pairing its page showed, sending one again changes nothing, and one
 * sent before the player's last word never undoes it.
 */

import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';

import * as report from '../../functions/api/tournaments/[code]/report.ts';
import { type PlayerReport, REPORT_WINDOW_MS } from '../../shared/tournament/reports.ts';
import { apiSuite, type Handler } from '../__utils__/apiCalls.ts';
import { at, eventCalls } from '../__utils__/eventCalls.ts';
import type { Match } from '../../shared/tournament/types.ts';

const { hit, signIn } = apiSuite();
const { newSwiss, send, addPlayers, settle, playerSays, view } = eventCalls(hit);

afterEach(() => mock.timers.reset());

/** A round of two tables where players report, and phones that name the match their page showed, opponent and all. */
async function reportingRound() {
  const owner = await signIn('Organizer', 'organizer');
  const code = await newSwiss(owner);
  await addPlayers(code, owner, 4);
  await settle(code, owner, { playerReporting: true });
  const paired = await send(code, owner, { type: 'pairRound', pod: 'masters' });
  const [first, second] = paired.json.tournament.pods[0].rounds[0].matches as [Match, Match];
  const phoneOf = async (popId: string) => {
    const device = `phone-${popId}`;
    const said = await playerSays(code, { popId, device });
    const as = { popId, device, reportToken: said.json.reportToken };
    return { key: said.json.key as string, says: (body: object) => playerSays(code, { ...as, ...body }) };
  };
  return { owner, code, first, second, phoneOf };
}

test('a report or its withdrawal is refused once the same table seats another opponent', async () => {
  const { owner, code, first, second, phoneOf } = await reportingRound();
  const phone = await phoneOf(first.p1);
  const opponent = await phoneOf(first.p2 as string);
  const seat = { pod: 'masters', round: 1, table: first.table };
  const match = { ...seat, opponent: opponent.key };
  assert.equal((await phone.says({ result: 'win', match })).status, 200, 'the pairing shown takes it');
  assert.equal((await phone.says({ withdraw: true, match })).status, 200);
  const swapped = await send(code, owner, { type: 'swapPlayers', pod: 'masters', a: first.p2, b: second.p2 });
  assert.equal(swapped.status, 200, JSON.stringify(swapped.json));
  for (const late of [{ result: 'win' }, { withdraw: true }]) {
    const refused = await phone.says({ ...late, match });
    assert.equal(refused.status, 400);
    assert.match(refused.json.error, /pairing has changed/);
  }
  assert.deepEqual((await view(code)).reports, [], 'nothing was filed against the new opponent');
  assert.equal((await phone.says({ result: 'win', match: seat })).status, 200, 'an older page names no opponent');
});

test('a report sent again keeps its time and one record, locked or settled, and never repeats another answer', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-18T17:00:00Z') });
  const { owner, code, first, phoneOf } = await reportingRound();
  const phone = await phoneOf(first.p1);
  const opponent = await phoneOf(first.p2 as string);
  const seat = { pod: 'masters', round: 1, table: first.table };
  const won = { result: 'win', match: { ...seat, opponent: opponent.key } };
  const records = async () =>
    (await hit(report.onRequestGet as Handler, '/report', at(code), { cookie: owner })).json.history.length;

  const landed = await phone.says(won);
  for (const wait of [REPORT_WINDOW_MS / 2, REPORT_WINDOW_MS]) {
    mock.timers.tick(wait);
    const again = await phone.says(won);
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.deepEqual(again.json.view.reports, landed.json.view.reports, 'its time to change is not started over');
    assert.equal(again.json.view.version, landed.json.view.version);
  }
  assert.equal(await records(), 1);
  assert.equal((await phone.says({ ...won, result: 'loss' })).status, 400, 'a locked report still cannot change');

  const agreed = await opponent.says({ result: 'loss', match: { ...seat, opponent: phone.key } });
  assert.equal(agreed.json.view.tournament.pods[0].rounds[0].matches[0].outcome, 'p1', 'both agree, so it settles');
  const settled = await phone.says(won);
  assert.deepEqual([settled.status, settled.json.view.version], [200, agreed.json.view.version]);
  assert.equal((await phone.says({ ...won, result: 'loss' })).status, 400, 'not the result the match has');
  assert.equal((await phone.says({ result: 'win', match: seat })).status, 400, 'an older page is told as before');
  assert.equal(await records(), 2);
});

test('taking back a report twice writes once', async () => {
  const { code, first, phoneOf } = await reportingRound();
  const phone = await phoneOf(first.p1);
  await phone.says({ result: 'win' });
  const taken = await phone.says({ withdraw: true });
  const again = await phone.says({ withdraw: true });
  assert.deepEqual([again.status, again.json.view.reports], [200, []]);
  assert.equal((await view(code)).version, taken.json.view.version);
});

/** A round where players report, and what each phone sends for a tap: what its page shows then goes with it. */
async function tapping() {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-18T17:00:00Z') });
  const { code, first, phoneOf } = await reportingRound();
  const phones = [await phoneOf(first.p1), await phoneOf(first.p2 as string)] as const;
  const tapOf = (me: number) => async (body: object) => {
    const { version, reports } = await view(code);
    const own = reports.find((report: PlayerReport) => report.by === phones[me]!.key);
    const opponent = phones[1 - me]!.key;
    const match = { pod: 'masters', round: 1, table: first.table, opponent, reported: own?.at ?? 0, version };
    return () => phones[me]!.says({ ...body, match });
  };
  /** A copy that lands late: refused, with the event left as it was. */
  const late = async (send: Awaited<ReturnType<ReturnType<typeof tapOf>>>) => {
    const before = await view(code);
    const answer = await send();
    assert.equal(answer.status, 409, JSON.stringify(answer.json));
    assert.match(answer.json.error, /match has changed/);
    assert.deepEqual(await view(code), before);
  };
  const outcomes = async () => {
    const { reports, tournament } = await view(code);
    return [reports.map((report: PlayerReport) => report.outcome), tournament.pods[0].rounds[0].matches[0].outcome];
  };
  return { tap: tapOf(0), opponentTaps: tapOf(1), late, outcomes };
}

test('what a player sent before their last word never undoes it', async () => {
  const { tap, late, outcomes } = await tapping();
  const win = await tap({ result: 'win' });
  assert.equal((await win()).status, 200);
  const takeBackWin = await tap({ withdraw: true });
  // Changed within the same millisecond: the two reports carry one time.
  const loss = await tap({ result: 'loss' });
  assert.equal((await loss()).status, 200);
  await late(takeBackWin);
  await late(win);
  assert.equal((await loss()).status, 200, 'the last word, sent again');
  assert.deepEqual(await outcomes(), [['p2'], 'pending']);
  mock.timers.tick(1000);
  // A tie that never landed, then the loss taken back: no report stands, nor is one filed since.
  const tie = await tap({ result: 'tie' });
  assert.equal((await (await tap({ withdraw: true }))()).status, 200);
  await late(tie);
  assert.deepEqual(await outcomes(), [[], 'pending']);
});

test('a report taken back stays taken back when a late copy of it would agree with the opponent’s', async () => {
  const { tap, opponentTaps, late, outcomes } = await tapping();
  const win = await tap({ result: 'win' });
  assert.equal((await win()).status, 200);
  assert.equal((await (await tap({ withdraw: true }))()).status, 200);
  await late(win);
  assert.equal((await (await opponentTaps({ result: 'loss' }))()).status, 200);
  await late(win);
  assert.deepEqual(await outcomes(), [['p1'], 'pending'], 'only the opponent has reported, and nothing is settled');
  assert.equal((await (await tap({ result: 'win' }))()).status, 200, 'reporting it again is theirs to do');
  assert.deepEqual((await outcomes())[1], 'p1');
});
