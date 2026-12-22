/**
 * A player's taps over a bad signal, landing in every order there is: each
 * may never land, land once or land twice, before or after the taps that
 * follow it, its answer seen or lost, with the opponent's report or a
 * result from staff anywhere in between. What must hold: once everything has
 * landed, what stands is the player's last tap, unless the match was decided
 * before that tap arrived, which the player is told.
 */

import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';

import type { PlayerReport, PlayerResult } from '../../shared/tournament/reports.ts';
import type { Match } from '../../shared/tournament/types.ts';
import { resetRateLimiters } from '../../functions/lib/api/rateLimiter.ts';
import { apiSuite } from '../__utils__/apiCalls.ts';
import { eventCalls } from '../__utils__/eventCalls.ts';
import type { sqliteD1 } from '../__utils__/sqliteD1.ts';

const { env, hit, signIn } = apiSuite();
const { newSwiss, send, addPlayers, settle, playerSays, view } = eventCalls(hit);

afterEach(() => mock.timers.reset());

/**
 * Holds up the next write of an event, as a slow server does between its
 * read and its write, until `resume`.
 */
function holdUp() {
  const db = env.TOURNAMENT_DB as ReturnType<typeof sqliteD1>;
  let resume = () => {};
  const resumed = new Promise<void>(resolve => {
    resume = resolve;
  });
  const reached = new Promise<void>(resolve => {
    let next = false;
    env.TOURNAMENT_DB = {
      ...db,
      prepare: sql => {
        next ||= sql.startsWith('UPDATE tournaments SET');
        return db.prepare(sql);
      },
      batch: async statements => {
        if (next) {
          env.TOURNAMENT_DB = db;
          next = false;
          resolve();
          await resumed;
        }
        return db.batch(statements);
      }
    };
  });
  return { reached, resume };
}

/** What a tap asks for; null takes the report back. */
type Wants = PlayerResult | null;
/** The next tap; a copy of tap `copy` landing, its answer `seen` or lost; the opponent reporting; or staff entering a tie. */
type Step = 'tap' | 'opponent' | 'staff' | { copy: number; seen: boolean };

const NEXT = { opponent: 'opponent', staff: 'staff' } as const;

/** Every order of `taps` taps, up to two copies of each landing after it and the last at least once, with `other` somewhere. */
function* orders(
  taps: number,
  seen: boolean,
  other?: 'opponent' | 'staff',
  landed: readonly number[] = []
): Generator<Step[]> {
  const steps: [Step, () => Generator<Step[]>][] = [];
  if (landed.length < taps) {
    steps.push(['tap', () => orders(taps, seen, other, [...landed, 0])]);
  }
  for (const [copy, times] of landed.entries()) {
    if (times < 2) {
      const after = landed.map((n, i) => (i === copy ? n + 1 : n));
      steps.push([{ copy, seen }, () => orders(taps, seen, other, after)]);
    }
  }
  if (other && landed.length > 0) {
    steps.push([NEXT[other], () => orders(taps, seen, undefined, landed)]);
  }
  if (!other && landed.length === taps && landed.at(-1)! > 0) {
    yield [];
  }
  for (const [step, rest] of steps) {
    for (const order of rest()) {
      yield [step, ...order];
    }
  }
}

/** A paired round with both phones known, and the way back to it as it was, for the next order to start from. */
async function round() {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-18T17:00:00Z') });
  const owner = await signIn('Organizer', 'organizer');
  const code = await newSwiss(owner);
  await addPlayers(code, owner, 4);
  await settle(code, owner, { playerReporting: true });
  const paired = await send(code, owner, { type: 'pairRound', pod: 'masters' });
  const [match] = paired.json.tournament.pods[0].rounds[0].matches as [Match];
  const phoneOf = async (popId: string) => {
    const device = `phone-${popId}`;
    const { json } = await playerSays(code, { popId, device });
    const as = { popId, device, reportToken: json.reportToken };
    return { key: json.key as string, says: (body: object) => playerSays(code, { ...as, ...body }) };
  };
  const me = await phoneOf(match.p1);
  const opponent = await phoneOf(match.p2 as string);
  const { raw } = env.TOURNAMENT_DB as ReturnType<typeof sqliteD1>;
  raw.exec('CREATE TEMP TABLE kept AS SELECT * FROM tournaments');
  const restart = () => {
    raw.exec(
      'DELETE FROM report_history; UPDATE tournaments SET (state, reports, version) = (SELECT state, reports, version FROM kept)'
    );
    resetRateLimiters();
  };
  const staffEnter = () => {
    const { p1, p2 } = match;
    const result = { outcome: 'tie', expected: 'pending', pod: 'masters', round: 1, table: match.table, p1, p2 };
    return send(code, owner, { type: 'reportResult', ...result });
  };
  return { code, table: match.table, me, opponent, staffEnter, restart };
}

type Round = Awaited<ReturnType<typeof round>>;

/** What the event holds of the player's match, as they would say it, and whether it is decided. */
async function standing({ code, me }: Round) {
  const { tournament, reports, version } = await view(code);
  const { outcome } = tournament.pods[0]!.rounds[0]!.matches[0]!;
  const decided = outcome !== 'pending';
  const said = decided ? outcome : reports.find((report: PlayerReport) => report.by === me.key)?.outcome;
  const holds: Wants = said
    ? (({ p1: 'win', p2: 'loss', tie: 'tie' } as const)[said as PlayerReport['outcome']] ?? null)
    : null;
  return { decided, version, holds };
}

/**
 * Lives through one order from the player's page, which knows only what its
 * answers told it: 'right' when their last tap stands, 'told' when each copy
 * of it was refused, and 'wrong' when neither.
 */
async function live(
  at: Round,
  wants: readonly Wants[],
  order: readonly Step[],
  opponentSays: PlayerResult,
  stalls = false
) {
  at.restart();
  let { version } = await standing(at);
  const sent: object[] = [];
  let taken = false;
  let decidedFirst = false;
  let stalled = () => Promise.resolve();
  for (const step of order) {
    mock.timers.tick(1000);
    if (step === 'tap') {
      const wanted = wants[sent.length]!;
      const match = { pod: 'masters', round: 1, table: at.table, opponent: at.opponent.key, version };
      const body = { ...(wanted ? { result: wanted } : { withdraw: true }), match, tap: Date.now() };
      sent.push(body);
      if (stalls && sent.length === 1) {
        const { reached, resume } = holdUp();
        const answer = at.me.says(body);
        await reached;
        stalled = async () => {
          resume();
          await answer;
        };
      }
    } else if (step === 'opponent') {
      await at.opponent.says({ result: opponentSays });
    } else if (step === 'staff') {
      await at.staffEnter();
    } else {
      const before = await standing(at);
      const { status, json } = await at.me.says(sent[step.copy]!);
      if (step.copy === wants.length - 1) {
        taken ||= status === 200;
        decidedFirst ||= !taken && before.decided;
      }
      if (step.seen) {
        // A 409 has the page read the event again.
        version = Math.max(
          version,
          status === 200 ? json.view.version : status === 409 ? (await standing(at)).version : 0
        );
      }
    }
  }
  await stalled();
  const { holds, decided } = await standing(at);
  const overruled = taken && decided && order.includes('staff');
  if (holds === wants.at(-1) || overruled) {
    return 'right';
  }
  return taken || !decidedFirst ? 'wrong' : 'told';
}

const say = (wants: readonly Wants[]) => wants.map(wanted => wanted ?? 'take back').join(', ');

/** The taps, what else happens meanwhile, and what the opponent says. */
const TABLE: [Wants[], ('opponent' | 'staff')?, PlayerResult?][] = [
  [['loss', 'win']],
  [['win', null]],
  [['win', 'win']],
  [['loss', 'win'], 'opponent', 'win'],
  [['loss', 'win'], 'opponent', 'loss'],
  [['win', null], 'opponent', 'loss'],
  [['loss', 'win'], 'staff'],
  [['win', null], 'staff']
];

for (const [wants, other, opponentSays = 'win'] of TABLE) {
  const meanwhile = { opponent: `, the opponent reporting a ${opponentSays}`, staff: ', staff entering a tie' };
  test(`the last tap stands in every order: ${say(wants)}${other ? meanwhile[other] : ''}`, async () => {
    const at = await round();
    // An answer that is lost leaves the page behind, so that is what goes with the rest.
    for (const seen of other ? [false] : [true, false]) {
      for (const order of orders(wants.length, seen, other)) {
        const end = await live(at, wants, order, opponentSays);
        assert.ok(end === 'right' || (other && end === 'told'), `${end}: ${JSON.stringify(order)}`);
      }
    }
  });
}

for (const [wants, other, opponentSays] of [
  [['loss', 'win'], 'opponent', 'win'],
  [['win', null], 'opponent', 'loss'],
  [['win', null]]
] as typeof TABLE) {
  test(`nor does a copy the server held up change it: ${say(wants)}${other ? ', the opponent agreeing' : ''}`, async () => {
    const at = await round();
    for (const order of orders(wants.length, true, other)) {
      const end = await live(at, wants, order, opponentSays ?? 'win', true);
      assert.ok(end === 'right' || (other && end === 'told'), `${end}: ${JSON.stringify(order)}`);
    }
  });
}
