/**
 * A public profile's badges end to end, against the real schema in SQLite:
 * counted from the events the account played, won, ran and staffed to the
 * end, granted from `account_badges`, and gone with whatever they count.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as me from '../../functions/api/me.ts';
import * as profiles from '../../functions/api/profiles/[handle].ts';
import * as event from '../../functions/api/tournaments/[code]/index.ts';
import { launchGrant } from '../../functions/lib/auth/session.ts';
import { loadTournament } from '../../functions/lib/tournaments/store.ts';
import type { Badge } from '../../shared/accounts/achievements.ts';
import { latestRound } from '../../shared/tournament/rounds.ts';
import { firstPlaces } from '../../shared/tournament/tdf.ts';
import type { TournamentView } from '../../shared/tournament/view.ts';
import { finalResults } from '../../src/lib/tournament/present.ts';
import { apiSuite, type Handler } from '../__utils__/apiCalls.ts';
import { at, eventCalls } from '../__utils__/eventCalls.ts';
import { FOUR_PLAYER_ROUNDS, singleElimination } from '../__utils__/singleElimination.ts';
import { sqliteD1 } from '../__utils__/sqliteD1.ts';

const { env, hit, saveProfile, signIn } = apiSuite();
const { newSwiss, send, addPlayers, settle } = eventCalls(hit);

const db = () => env.TOURNAMENT_DB as ReturnType<typeof sqliteD1>;

const patchMe = (cookie: string, body: Record<string, unknown>) =>
  hit(me.onRequestPatch as Handler, '/api/me', {}, { method: 'PATCH', cookie, body });

/** The badges on the public profile at `handle`, all of them or only the counted ones. */
async function badgesAt(handle: string, all = false): Promise<Badge[]> {
  const shown = await hit(profiles.onRequestGet as Handler, `/api/profiles/${handle}`, { handle });
  assert.equal(shown.status, 200);
  const badges = shown.json.badges as Badge[];
  return all ? badges : badges.filter(badge => 'count' in badge);
}

/** Signs in an account with its profile public under `handle`. */
async function publicAccount(name: string, handle: string, role?: 'organizer'): Promise<string> {
  const cookie = await signIn(name, role);
  await patchMe(cookie, { handle });
  await patchMe(cookie, { publicProfile: true });
  return cookie;
}

/** A sanctioned Swiss event of four, one round played to the end with every first seat winning, then finished. */
async function playedEvent(owner: string): Promise<string> {
  const code = await newSwiss(owner);
  await addPlayers(code, owner, 4);
  assert.equal((await send(code, owner, { type: 'pairRound', pod: 'masters' })).status, 200);
  const row = await loadTournament(db(), code);
  const pod = row!.tournament.pods.find(p => p.rounds.length > 0)!;
  const round = latestRound(pod)!;
  for (const m of round.matches.filter(m => m.outcome === 'pending')) {
    const done = await send(code, owner, {
      type: 'reportResult',
      pod: pod.category,
      round: round.number,
      ...m,
      outcome: 'p1'
    });
    assert.equal(done.status, 200);
  }
  assert.equal((await settle(code, owner, { finished: true })).status, 200);
  return code;
}

const winnerOf = async (code: string) => firstPlaces((await loadTournament(db(), code))!.tournament);

const wins = (code: string) =>
  db().raw.prepare('SELECT player_id FROM event_wins WHERE code = ?').all(code) as { player_id: string }[];

test('a player who won a finished event has played and won it; one who lost has only played it', async () => {
  const owner = await signIn('Organizer', 'organizer');
  const code = await playedEvent(owner);
  const [winner] = await winnerOf(code);
  assert.deepEqual(
    wins(code).map(row => row.player_id),
    [winner]
  );
  const champ = await publicAccount('Pat Player', 'champ');
  await saveProfile(champ, winner!);
  assert.deepEqual(await badgesAt('champ'), [
    { key: 'played', count: 1, tier: 1 },
    { key: 'won', count: 1, tier: 1 }
  ]);
  const other = await publicAccount('Sam Player', 'other');
  await saveProfile(
    other,
    ['900', '901', '902', '903'].find(id => id !== winner)!
  );
  assert.deepEqual(await badgesAt('other'), [{ key: 'played', count: 1, tier: 1 }]);
});

test('an unfinished event counts for nothing, and reopening a finished one takes its win away', async () => {
  const owner = await signIn('Organizer', 'organizer');
  const code = await playedEvent(owner);
  const [winner] = await winnerOf(code);
  const champ = await publicAccount('Pat Player', 'champ');
  await saveProfile(champ, winner!);
  await settle(code, owner, { finished: false });
  assert.deepEqual(wins(code), []);
  assert.deepEqual(await badgesAt('champ'), []);
  await settle(code, owner, { finished: true });
  assert.equal((await badgesAt('champ')).length, 2, 'finishing again counts it again');
  await hit(event.onRequestDelete as Handler, '/', at(code), { method: 'DELETE', cookie: owner });
  assert.deepEqual(wins(code), [], 'a deleted event takes its winners with it');
  assert.deepEqual(await badgesAt('champ'), []);
});

test('a single-elimination event ended before its final crowns no one; one ended after it, its champion', async () => {
  const owner = await signIn('Organizer', 'organizer');
  const ended = async (rounds: typeof FOUR_PLAYER_ROUNDS) => {
    const code = await newSwiss(owner);
    const { players, pods, passthrough } = singleElimination(4, rounds);
    const row = await loadTournament(db(), code);
    const state = JSON.stringify({ ...row!.tournament, players, pods, passthrough });
    db().raw.prepare('UPDATE tournaments SET state = ? WHERE code = ?').run(state, code);
    assert.equal((await settle(code, owner, { finished: true })).status, 200);
    return wins(code).map(win => win.player_id);
  };
  assert.deepEqual(await ended([]), [], 'before round 1, TOM having declared it single elimination');
  assert.deepEqual(await ended(FOUR_PLAYER_ROUNDS.slice(0, 1)), []);
  assert.deepEqual(await ended(FOUR_PLAYER_ROUNDS), ['1000001']);
});

test('a final entered on the site and the event ended in Settings crowns its winner, on the page and in the index', async () => {
  const owner = await signIn('Organizer', 'organizer');
  const code = await newSwiss(owner);
  const { players, pods, passthrough } = singleElimination(4, FOUR_PLAYER_ROUNDS);
  const final = pods[0]!.rounds[1]!.matches[0]!;
  final.outcome = 'pending';
  const pending = [{ pod: 'mixed', round: 2, ...final, outcome: 'p1', at: 0 }];
  const row = await loadTournament(db(), code);
  const state = JSON.stringify({ ...row!.tournament, players, pods, passthrough });
  db()
    .raw.prepare("UPDATE tournaments SET state = ?, pending = ?, mode = 'tom' WHERE code = ?")
    .run(state, JSON.stringify(pending), code);
  assert.equal((await settle(code, owner, { finished: true })).status, 200);
  assert.deepEqual(
    wins(code).map(win => win.player_id),
    ['1000001']
  );
  const view = (await hit(event.onRequestGet as Handler, '/', at(code))).json as TournamentView;
  const shown = finalResults(view.tournament, () => 'masters', view.pending);
  assert.equal(view.tournament.players.find(p => p.id === shown[0]?.winner.playerId)?.lastName, '1000001');
});

test('running and staffing finished events count, and staffing one’s own event is only running it', async () => {
  const owner = await publicAccount('Olive Organizer', 'olive', 'organizer');
  await publicAccount('Hal Helper', 'hal');
  const first = await playedEvent(owner);
  await playedEvent(owner);
  const helperId = (db().raw.prepare("SELECT id FROM users WHERE handle = 'hal'").get() as { id: string }).id;
  const ownerId = (db().raw.prepare("SELECT id FROM users WHERE handle = 'olive'").get() as { id: string }).id;
  const staff = db().raw.prepare('INSERT INTO staff (code, user_id, joined_at) VALUES (?, ?, 0)');
  staff.run(first, helperId);
  staff.run(first, ownerId);
  assert.deepEqual(await badgesAt('olive'), [{ key: 'organized', count: 2, tier: 1 }]);
  assert.deepEqual(await badgesAt('hal'), [{ key: 'staffed', count: 1, tier: 1 }]);
});

test('events in two cities make a traveler; events at stores in one city do not', async () => {
  const owner = await signIn('Organizer', 'organizer');
  const codes = [await playedEvent(owner), await playedEvent(owner), await playedEvent(owner)];
  const store = db().raw.prepare(
    'INSERT INTO stores (id, league_id, status, name, address, city, region, country, time_zone, created_at, updated_at) ' +
      "VALUES (?, ?, 'active', 'Shop', '1 Main St', ?, 'TX', 'US', 'America/Chicago', 0, 0)"
  );
  store.run('s1', 'L1', 'Austin');
  store.run('s2', 'L2', 'AUSTIN');
  store.run('s3', 'L3', 'Dallas');
  const place = db().raw.prepare('UPDATE tournaments SET store_id = ? WHERE code = ?');
  place.run('s1', codes[0]);
  place.run('s2', codes[1]);
  const player = await publicAccount('Pat Player', 'pat');
  await saveProfile(player, (await winnerOf(codes[0]!))[0] === '900' ? '901' : '900');
  const traveler = async () => (await badgesAt('pat')).find(badge => badge.key === 'traveler');
  assert.equal(await traveler(), undefined, 'one city, however it is written');
  place.run('s3', codes[2]);
  assert.deepEqual(await traveler(), { key: 'traveler', count: 2, tier: 1 });
});

test('granted badges show before counted ones, and go when the account is deleted', async () => {
  const player = await publicAccount('Pat Player', 'pat');
  const { id } = db().raw.prepare("SELECT id FROM users WHERE handle = 'pat'").get() as { id: string };
  const grant = db().raw.prepare('INSERT INTO account_badges (user_id, badge, count, granted_at) VALUES (?, ?, ?, 0)');
  grant.run(id, 'creator', 1);
  grant.run(id, 'bug', 6);
  assert.deepEqual(await badgesAt('pat', true), [
    { key: 'creator' },
    { key: 'early' },
    { key: 'bug', count: 6, tier: 2 }
  ]);
  const gone = await hit(
    me.onRequestDelete as Handler,
    '/api/me',
    {},
    {
      method: 'DELETE',
      cookie: player,
      body: { confirm: 'pat' }
    }
  );
  assert.equal(gone.status, 204);
  assert.deepEqual(db().raw.prepare('SELECT badge FROM account_badges WHERE user_id = ?').all(id), []);
});

test('a new account adopts early after launch, and signing in again grants nothing more', async () => {
  await publicAccount('Pat Player', 'pat');
  await signIn('Pat Player');
  assert.deepEqual(await badgesAt('pat', true), [{ key: 'early' }]);
  assert.equal(db().raw.prepare('SELECT COUNT(*) AS n FROM account_badges').get()?.n, 1);
});

test('after launch, only the first hundred new accounts adopted early', async () => {
  const insert = db().raw.prepare("INSERT INTO account_badges (user_id, badge, granted_at) VALUES (?, 'early', 0)");
  for (let i = 0; i < 99; i++) {
    insert.run(`u${i}`);
  }
  await launchGrant(db(), 'hundredth', 'early').run();
  await launchGrant(db(), 'late', 'early').run();
  const held = (id: string) =>
    (db().raw.prepare('SELECT badge FROM account_badges WHERE user_id = ?').all(id) as { badge: string }[]).map(
      row => row.badge
    );
  assert.deepEqual(held('hundredth'), ['early']);
  assert.deepEqual(held('late'), [], 'no Beta tester either: the beta is over');
});
