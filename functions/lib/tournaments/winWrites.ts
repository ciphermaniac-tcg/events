/**
 * The winners index (`event_wins`): who placed first in each division of a
 * finished event, by player ID, for the Won badge (shared/accounts/achievements.ts).
 * Reading an event's standings takes its whole document, too much to do for
 * every event on a profile, so they are read once here, as the event ends,
 * and again as a finished event changes. Reopening it takes them away.
 */

import { finalUndecided, finalWinner, singleElim } from '../../../shared/tournament/rounds.js';
import { firstPlaces } from '../../../shared/tournament/tdf.js';
import type { Tournament } from '../../../shared/tournament/types.js';
import { applyPending, type PendingResult } from '../../../shared/tournament/view.js';
import type { D1Like, D1Statement } from '../types.js';

/** What this reads of an event's row (store.ts's TournamentRow), before and after a write. */
interface EventRow {
  code: string;
  version: number;
  tournament: Tournament;
  /** Results entered on the site and not yet in TOM's file, which an event ended meanwhile keeps as final. */
  pending: readonly PendingResult[];
  settings: { finished: boolean };
}

/** The event's row stands at the version this write made, finished or not as `finished` says. */
const LANDED =
  'EXISTS (SELECT 1 FROM tournaments WHERE code = ?1 AND version = ?2 ' +
  "AND coalesce(json_extract(settings, '$.finished'), 0) = ?3)";

/**
 * What a write from `row` to `next` does to the index, landing only where the
 * write itself did. Nothing while the event is unfinished and stays so, or
 * when a finished event's change leaves its results alone.
 */
export function winWrites(db: D1Like, row: EventRow, next: EventRow): D1Statement[] {
  const { finished } = next.settings;
  const results = next.tournament !== row.tournament;
  if (finished === row.settings.finished && !(finished && results)) {
    return [];
  }
  const version = row.version + 1;
  const clear = db
    .prepare(`DELETE FROM event_wins WHERE code = ?1 AND ${LANDED}`)
    .bind(row.code, version, Number(finished));
  // A single-elimination event ended before its final crowns no one; a final entered on the site counts.
  const ended = next.tournament.pods.some(singleElim) ? applyPending(next.tournament, next.pending) : next.tournament;
  if (!finished || ended.pods.some(pod => finalUndecided(ended, pod))) {
    return [clear];
  }
  const add = db
    .prepare(
      `INSERT OR IGNORE INTO event_wins (code, player_id) SELECT ?1, ids.value FROM json_each(?4) AS ids WHERE ${LANDED}`
    )
    .bind(row.code, version, 1, JSON.stringify(winnersOf(ended)));
  return [clear, add];
}

/**
 * The winner the index credits a decided single-elimination event (see winnersOf), results entered on the site
 * counted; none while its bracket is still undecided, or for any other event.
 */
export function creditedWinner(tournament: Tournament, pending: readonly PendingResult[]): string | undefined {
  if (!tournament.pods.some(singleElim)) {
    return undefined;
  }
  const ended = applyPending(tournament, pending);
  const pods = ended.pods.filter(singleElim);
  return pods.length && !pods.some(pod => finalUndecided(ended, pod)) ? winnersOf(ended)[0] : undefined;
}

/**
 * The event's first places (see firstPlaces); where TOM's ranking refuses a third-place comparison, a
 * single-elimination event's final winner, which needs no lower place.
 */
export function winnersOf(tournament: Tournament): string[] {
  try {
    return firstPlaces(tournament);
  } catch {
    return tournament.pods.filter(singleElim).flatMap(pod => finalWinner(tournament, pod) ?? []);
  }
}
