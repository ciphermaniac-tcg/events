/**
 * What History shows of each event an account played, read out of the
 * event's public copy by the player's key: their division, place, record,
 * deck and every round. Built from the same standings and match history the
 * event page draws (see present.ts), so the two always agree; the event
 * page's player sheet takes its place from here too.
 */

import type { HistoryEntry } from '../../../shared/accounts/types';
import { parseTomDate } from '../../../shared/tournament/divisions';
import { playerPod } from '../../../shared/tournament/rounds';
import { type MatchRecord, type Standing, thirdPlaceMatch } from '../../../shared/tournament/standings';
import type { Division, Pod } from '../../../shared/tournament/types';
import { decksVisible, isSanctioned, type PublishedView } from '../../../shared/tournament/view';
import { isWallClock } from '../../../shared/tournament/timeZone';
import { intlLocale, t } from '../i18n';
import { type HistoryRow, matchHistory, namesById, podStandings, roundLabel } from './present';

const sameYear = (date: Date) => date.getFullYear() === new Date().getFullYear();

/** "Sat, Oct 3", with the year only outside this one. */
export const dayLabel = (date: Date, timeZone?: string) =>
  date.toLocaleDateString(intlLocale(), {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(sameYear(date) ? {} : { year: 'numeric' }),
    ...(timeZone ? { timeZone } : {})
  });

/** The day an event is on: the organizer's start time, else TOM's start date; '' with neither. */
export function eventDay(startsAt: string, startDate: string): string {
  // A start stored before times were checked may name no real day; TOM's date stands in for it.
  if (isWallClock(startsAt)) {
    return dayLabel(new Date(startsAt));
  }
  const tom = parseTomDate(startDate);
  return tom ? dayLabel(tom, 'UTC') : '';
}

/** How one player's event went, as the public copy of it says. */
export interface PlayerFinish {
  /** Their division at a sanctioned event; null at an unsanctioned one, which plays as one. */
  division: Division | null;
  /** Where they stand in their division, its top cut counted; null until their pod has played a round. */
  place: number | null;
  /** Their Swiss record, as the standings show it; null with their place, and at a single-elimination event. */
  record: MatchRecord | null;
  /** At a single-elimination event, how far they went, as the standings say it (Winner, Semifinals); else null. */
  finish: string | null;
  /** Their archetype, while the public may see it. */
  deck: string | null;
  dropped: boolean;
  /** Every round they played, the top cut's included, each with its name ("Round 2", "Semifinals"). */
  rounds: (HistoryRow & { label: string })[];
}

/** A player's row in the standings of the pod they played in, top cut included (see playerPod), with any Finish. */
function finishOf(view: PublishedView, pod: Pod, key: string): { row?: Standing; finish: string | null } {
  const divisionOf = (id: string) => view.divisions[id] ?? 'masters';
  const group = podStandings(view.tournament, pod, divisionOf, view.pending).find(g =>
    g.rows.some(row => row.playerId === key)
  );
  return { row: group?.rows.find(row => row.playerId === key), finish: group?.finish?.get(key) ?? null };
}

/** What the copy says of a player beside their results: their division where it names one, and a deck the public may see. */
function shownOf(view: PublishedView, key: string): Pick<PlayerFinish, 'division' | 'deck'> {
  return {
    division: isSanctioned(view) ? (view.divisions[key] ?? null) : null,
    deck: decksVisible(view) ? (view.decks[key] ?? null) : null
  };
}

/** A player's rounds, each named as the event page names it. */
function namedRounds(pod: Pod, key: string): PlayerFinish['rounds'] {
  const labels = new Map(pod.rounds.map(round => [round.number, roundLabel(round, pod)]));
  // The match for third shares the final's round, so it is named for itself.
  const third = new Set(
    pod.rounds.flatMap(round => {
      const match = thirdPlaceMatch(pod, round);
      return match && (match.p1 === key || match.p2 === key) ? [round.number] : [];
    })
  );
  return matchHistory(pod, key).map(row => ({
    ...row,
    label: third.has(row.round) ? t('Third place') : (labels.get(row.round) ?? t('Round {n}', { n: row.round }))
  }));
}

/**
 * One player's event, by their public key: their place, record, deck and
 * every round, from the same standings the event page draws, so a History
 * entry and the page it links to always agree. Results entered on the site
 * and not yet in TOM's file count here as they do in the page's standings:
 * not until TOM has them, but for a single-elimination event's Finish, which
 * counts them as TOM will. Null when the copy has no player by that key.
 */
export function playerResult(view: PublishedView, key: string): PlayerFinish | null {
  const player = view.tournament.players.find(p => p.id === key);
  if (!player) {
    return null;
  }
  const pod = playerPod(view.tournament, key);
  const { row, finish } = pod?.rounds.length ? finishOf(view, pod, key) : { finish: null };
  return {
    ...shownOf(view, key),
    // A single-elimination Finish, even a blank one, takes the place and record's place.
    place: finish === null ? (row?.place ?? null) : null,
    record: finish === null ? (row?.record ?? null) : null,
    finish,
    dropped: player.droppedAfter !== null,
    rounds: pod ? namedRounds(pod, key) : []
  };
}

/** One entry's event as its History row shows it, once the copy is in. */
export interface EntryResult {
  finish: PlayerFinish;
  /** Everyone's name by public key, for the opponents in the rounds. */
  names: Map<string, string>;
  /** Everyone's deck by public key, while the public may see them. */
  decks: Record<string, string>;
}

/** The entry's event, or null when its copy has no player by the entry's key (a row left behind). */
export function readEntry(entry: HistoryEntry, view: PublishedView): EntryResult | null {
  const finish = playerResult(view, entry.key);
  return finish ? { finish, names: namesById(view.tournament), decks: decksVisible(view) ? view.decks : {} } : null;
}
