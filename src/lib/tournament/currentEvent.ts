/**
 * The event someone is at right now, for the row under the site's head (see
 * components/CurrentEvent): one they run or staff, else one they play in
 * where players report their own results. An event counts while it is under
 * way and has not gone quiet (the idle sweep marks one untouched for two
 * hours), and before round 1 on its own day. Running an event comes before
 * playing in one, and an event under way before one still to start.
 */

import type { OwnHistory } from './api';
import { parseTomDate } from '../../../shared/tournament/divisions';
import { DAY_MS } from '../../../shared/tournament/limits';
import { hasStarted, livePods } from '../../../shared/tournament/rounds';
import { isWallClock } from '../../../shared/tournament/timeZone';
import type { PublishedView } from '../../../shared/tournament/view';
import { intlLocale, t, tn } from '../i18n';
import { allInWords, namesById, playingWords, podProgress } from './present';
import { playerResult } from './history';

/** An event to look at: as its player under `key`, or, with none, as one who runs it. */
export interface Candidate {
  code: string;
  key: string | null;
}

/** What the row says, and where it goes. */
export interface CurrentRow {
  href: string;
  title: string;
  detail: string;
}

/** A finished event a day on: a device no longer needs to know who it was there, as the event page has it. */
export const pastEvent = (view: PublishedView, now: number) => view.settings.finished && now - view.updatedAt > DAY_MS;

/** A date as YYYY-MM-DD, in the reader's own day. */
export const localDay = (now: Date) =>
  `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

/** The day an event is on, as YYYY-MM-DD: the organizer's start time, else TOM's date; '' with neither. */
function dayOf(startsAt: string, startDate: string): string {
  if (isWallClock(startsAt)) {
    return startsAt.slice(0, 10);
  }
  return parseTomDate(startDate)?.toISOString().slice(0, 10) ?? '';
}

interface Listed extends Candidate {
  status: 'upcoming' | 'live' | 'finished';
  day: string;
}

/** The account's events worth a look, in the order the row prefers them. */
export function candidatesOf(history: OwnHistory, today: string): Candidate[] {
  const running: Listed[] = (history.activity ?? []).map(a => ({
    code: a.code,
    key: null,
    status: a.status,
    day: dayOf(a.startsAt, a.startDate)
  }));
  const playing: Listed[] = history.entries.map(e => ({
    code: e.code,
    key: e.key,
    status: e.status,
    day: dayOf(e.startsAt, e.startDate)
  }));
  const live = (list: Listed[]) => list.filter(c => c.status === 'live');
  const todays = (list: Listed[]) => list.filter(c => c.status === 'upcoming' && c.day === today);
  return [...live(running), ...live(playing), ...todays(running), ...todays(playing)].map(({ code, key }) => ({
    code,
    key
  }));
}

const eventName = (view: PublishedView) => view.tournament.info.name || view.code;

/** A wall-clock time as the organizer set it, in the event's own zone, whatever the reader's. */
const wallTime = (at: string) =>
  new Date(`${at}:00Z`).toLocaleTimeString(intlLocale(), { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });

/** Running it, under way: how many tables are still playing across its divisions, named for one still playing. */
function runningNow(view: PublishedView): CurrentRow | null {
  const pods = livePods(view.tournament)
    .filter(p => p.rounds.length > 0)
    .map(p => podProgress(p, view.pending));
  const shown = pods.find(p => p.open > 0) ?? pods[0];
  if (!shown) {
    return null;
  }
  const open = pods.reduce((sum, p) => sum + p.open, 0);
  const kind = shown.round?.kind ?? 'swiss';
  return {
    href: `/host/${view.code}`,
    title: open > 0 ? playingWords(open, kind) : allInWords(shown.tables, kind),
    detail: `${eventName(view)} · ${shown.label}`
  };
}

/** Running it, before round 1: when it starts, and who is registered. */
function runningSoon(view: PublishedView): CurrentRow {
  const { startsAt } = view.settings;
  const players = view.tournament.players.filter(player => player.droppedAfter === null).length;
  return {
    href: `/host/${view.code}`,
    title: isWallClock(startsAt) ? t('Round 1 at {time}', { time: wallTime(startsAt) }) : t('Registration'),
    detail: `${eventName(view)} · ${tn(players, '{n} player', '{n} players')}`
  };
}

/** Playing in it, under way: their table and opponent, as the Playing tab shows them. */
function playingNow(view: PublishedView, key: string): CurrentRow | null {
  const finish = playerResult(view, key);
  if (!finish) {
    return null;
  }
  // The round still being played is the one without a result, as the Playing tab reads it.
  const row = [...finish.rounds].reverse().find(round => !round.mark) ?? null;
  const opponent = row?.opponent ? namesById(view.tournament).get(row.opponent) : undefined;
  const table = row && row.table > 0 ? `${t('Table {n}', { n: row.table })} ` : '';
  const match = opponent ? t('vs {name}', { name: opponent }) : t('Waiting on pairings');
  return {
    href: `/t/${view.code}`,
    title: row ? `${table}${match}` : t('In progress'),
    detail: row ? `${eventName(view)} · ${row.label}` : eventName(view)
  };
}

/** Playing in it, before round 1: when check-in is. */
function playingSoon(view: PublishedView, key: string): CurrentRow | null {
  const { checkInAt } = view.settings;
  return view.tournament.players.some(player => player.id === key && player.droppedAfter === null)
    ? {
        href: `/t/${view.code}`,
        title: isWallClock(checkInAt) ? t('Check-in {time}', { time: wallTime(checkInAt) }) : t('Registered'),
        detail: eventName(view)
      }
    : null;
}

/** Under way and not gone quiet, or still to start today. */
function stage(view: PublishedView, now: Date): 'now' | 'soon' | null {
  if (hasStarted(view.tournament)) {
    return view.settings.idle ? null : 'now';
  }
  return dayOf(view.settings.startsAt, view.tournament.info.startDate) === localDay(now) ? 'soon' : null;
}

/** The row for one candidate as its event's copy has it; null when it does not count now. */
export function rowFor(candidate: Candidate, view: PublishedView, now: Date): CurrentRow | null {
  const { key } = candidate;
  const when = view.settings.finished ? null : stage(view, now);
  if (when === null) {
    return null;
  }
  if (key === null) {
    return when === 'now' ? runningNow(view) : runningSoon(view);
  }
  if (!view.settings.playerReporting) {
    return null;
  }
  return when === 'now' ? playingNow(view, key) : playingSoon(view, key);
}
