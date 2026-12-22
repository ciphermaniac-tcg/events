/**
 * A player's writes over a bad signal: ones that arrive late, or land with
 * their answer lost and are sent again. What must hold: a report counts only
 * for the pairing its page showed, and sending one again changes nothing.
 */

import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';

import * as report from '../../functions/api/tournaments/[code]/report.ts';
import { REPORT_WINDOW_MS } from '../../shared/tournament/reports.ts';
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
