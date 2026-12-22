/**
 * A player's writes over a bad signal: ones that arrive late, or land with
 * their answer lost and are sent again. What must hold: a report counts only
 * for the pairing its page showed, and sending one again changes nothing.
 */

import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';

import { apiSuite } from '../__utils__/apiCalls.ts';
import { eventCalls } from '../__utils__/eventCalls.ts';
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
