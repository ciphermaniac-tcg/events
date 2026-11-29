/**
 * POST /api/tournaments/idle — marks events idle after two hours without a
 * write. Completed events end then; abandoned events end after seven days.
 * A scheduled workflow calls this with the sweep token because Pages Functions
 * have no timer, so it also deletes sign-ups that ran out waiting for their
 * age check (lib/auth/signup.ts).
 */

import { divisionLookup } from '../../../shared/tournament/divisions.js';
import {
  attendees,
  cutPodsOf,
  finalUndecided,
  roundComplete,
  singleElim,
  swissAttendance
} from '../../../shared/tournament/rounds.js';
import { bracketMatches, eliminationResult } from '../../../shared/tournament/standings.js';
import { eventTypeOf, recommendedStructure } from '../../../shared/tournament/structure.js';
import { DIVISIONS, isDivision, type Pod, type Round } from '../../../shared/tournament/types.js';
import { jsonError } from '../../lib/api/responses.js';
import { purgeClerkDeletions } from '../../lib/auth/clerk.js';
import type { Context } from '../../lib/auth/env.js';
import { sha256 } from '../../lib/auth/session.js';
import { purgeProofs } from '../../lib/auth/rejection.js';
import { sweepSignups } from '../../lib/auth/signup.js';
import { privateJson } from '../../lib/tournaments/access.js';
import { publishAfter } from '../../lib/tournaments/publish.js';
import { loadIdle, mutate, type TournamentRow } from '../../lib/tournaments/store.js';
import type { D1Like } from '../../lib/types.js';

const IDLE_END_MS = 2 * 60 * 60 * 1000;
const MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000;

/** Enough for any weekend; the rest wait for the next sweep, which keeps one run's work small. */
const MAX_PER_SWEEP = 10;

async function authorized({ request, env }: Context): Promise<boolean> {
  const token = env.IDLE_SWEEP_TOKEN;
  const sent = request.headers.get('Authorization') ?? '';
  // Hashing both sides keeps the comparison from telling how much of the token matched.
  return Boolean(token) && (await sha256(sent)) === (await sha256(`Bearer ${token}`));
}

/** Still idle as the row stands now: a change since the sweep read it keeps the event going. */
const stillIdle = (row: TournamentRow, before: number, expiredBefore: number): boolean =>
  !row.settings.finished &&
  (!row.settings.idle || row.updatedAt <= expiredBefore) &&
  row.updatedAt < before &&
  row.tournament.pods.some(pod => pod.rounds.length > 0);

/** A resolved round must have results, including a winner for each cut match. */
function resolvedRound(round: Round): boolean {
  return (
    round.status === 'finished' &&
    round.matches.length > 0 &&
    roundComplete(round) &&
    (round.kind !== 'elimination' || round.matches.every(match => eliminationResult(match) !== null))
  );
}

function cutComplete(pod: Pod): boolean {
  const final = pod.rounds.at(-1);
  return final?.kind === 'elimination' && bracketMatches(pod, final).length === 1;
}

/** Combined Swiss pods must not finish while another division's cut is unpaired. */
function divisionCutsPaired(row: TournamentRow, pod: Pod): boolean {
  const divisionOf = divisionLookup(row.tournament);
  const entrants = attendees(pod);
  const cuts = cutPodsOf(row.tournament, pod);
  return DIVISIONS.every(division => {
    const count = entrants.filter(id => divisionOf(id) === division).length;
    const planned = recommendedStructure(count, eventTypeOf(row.tournament));
    return planned.cut === 0 || cuts.some(cut => cut.category === division);
  });
}

function stagesComplete(row: TournamentRow, pod: Pod): boolean {
  if (pod.prereleaseConcluded) {
    return true;
  }
  if (pod.cutOf) {
    return cutComplete(pod);
  }
  // A single-elimination event has no Swiss rounds to count: it is over once its scheduled final has a winner.
  if (singleElim(pod)) {
    return !finalUndecided(row.tournament, pod);
  }
  const planned = recommendedStructure(swissAttendance(pod), eventTypeOf(row.tournament));
  const swiss = pod.rounds.filter(round => round.kind === 'swiss');
  if (swiss.length < (row.settings.roundCap || planned.rounds)) {
    return false;
  }
  if (pod.cut > 0) {
    return cutComplete(pod);
  }
  return isDivision(pod.category)
    ? planned.cut === 0
    : divisionCutsPaired(row, pod) && cutPodsOf(row.tournament, pod).every(cutComplete);
}

function podComplete(row: TournamentRow, pod: Pod): boolean {
  if (pod.playerIds.length === 0 && pod.rounds.length === 0) {
    return true;
  }
  return pod.rounds.length > 0 && pod.rounds.every(resolvedRound) && stagesComplete(row, pod);
}

const completed = (row: TournamentRow): boolean =>
  row.pending.length === 0 && row.reports.length === 0 && row.tournament.pods.every(pod => podComplete(row, pod));

/** Untouched since `before`: idle; since `expiredBefore`: ended. */
interface Cutoff {
  before: number;
  expiredBefore: number;
}

/** Marks an event idle, and ended once it has sat long enough or has nothing left to play; null if it moved meanwhile. */
async function settleIdle(context: Context, db: D1Like, read: TournamentRow, cutoff: Cutoff) {
  const { before, expiredBefore } = cutoff;
  const outcome = await mutate(db, read, row =>
    stillIdle(row, before, expiredBefore)
      ? {
          settings: { ...row.settings, idle: true, finished: row.updatedAt <= expiredBefore || completed(row) },
          updatedAt: row.updatedAt
        }
      : 'No longer idle'
  );
  if (!('row' in outcome)) {
    return null;
  }
  await publishAfter(context, outcome.row);
  return outcome.row;
}

export async function onRequestPost(context: Context): Promise<Response> {
  const db = context.env.TOURNAMENT_DB;
  if (!db) {
    return jsonError('Tournaments are not available', 503);
  }
  if (!(await authorized(context))) {
    return jsonError('Forbidden', 403);
  }
  const now = Date.now();
  // Sign-ups that ran out waiting for their age check go here too, so none outlives its fifteen minutes by much.
  await Promise.all([
    sweepSignups(db, now).run(),
    purgeProofs(db, context.env.PROOFS),
    purgeClerkDeletions(db, context.env)
  ]);
  const before = now - IDLE_END_MS;
  const expiredBefore = now - MAX_IDLE_MS;
  const settled = await Promise.all(
    (await loadIdle(db, before, MAX_PER_SWEEP, expiredBefore)).map(read =>
      settleIdle(context, db, read, { before, expiredBefore })
    )
  );
  const swept = settled.filter(row => row !== null);
  const ended = swept.filter(row => row.settings.finished).map(row => row.code);
  const idle = swept.filter(row => !row.settings.finished).map(row => row.code);
  return privateJson({ ended, idle });
}
